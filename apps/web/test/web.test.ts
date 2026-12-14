import * as fs from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createEventId,
  createGateId,
  createSessionId,
  createToolCallId,
  type CanonicalEvent,
} from "@harness/contracts";
import { createHarnessServer, type HarnessServer } from "@harness/server";
import { deriveWsUrl, HarnessBrowserClient } from "../src/lib/harness-client.js";
import { BrowserHostAdapter } from "../src/lib/host-adapter.js";
import {
  buildSessionViewState,
  createEmptySessionViewState,
  reduceSessionEvent,
} from "../src/lib/session-reducer.js";

describe("@harness/web", () => {
  const servers: HarnessServer[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()?.stop();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("derives WebSocket URLs and supports BrowserHostAdapter defaults", () => {
    expect(deriveWsUrl("http://127.0.0.1:3100")).toBe("ws://127.0.0.1:3100/ws");
    expect(deriveWsUrl("https://harness.local:8443/api/")).toBe(
      "wss://harness.local:8443/api/ws",
    );

    const host = new BrowserHostAdapter();
    expect(host.platform).toBe("browser");
    expect(host.canPickDirectoryNatively).toBe(false);
    expect(host.getDefaultServerUrl()).toBe("http://127.0.0.1:3100");
  });

  it("reduces streaming, tool calls, and Trust Pyramid verification events into SessionViewState", () => {
    const sessionId = createSessionId();
    const toolCallId = createToolCallId();
    const gateId = createGateId();
    const ts = "2026-12-11T10:00:00.000Z";

    const events: CanonicalEvent[] = [
      {
        eventId: createEventId(),
        seq: 0,
        sessionId,
        timestamp: ts,
        type: "user.message",
        message: {
          id: "u1",
          role: "user",
          createdAt: ts,
          parts: [{ type: "text", text: "Fix bug" }],
        },
      },
      {
        eventId: createEventId(),
        seq: 1,
        sessionId,
        timestamp: ts,
        type: "turn.started",
        role: "coder",
      },
      {
        eventId: createEventId(),
        seq: 2,
        sessionId,
        timestamp: ts,
        ephemeral: true,
        type: "llm.delta",
        chunk: { type: "text_delta", delta: "Working on it." },
      },
      {
        eventId: createEventId(),
        seq: 3,
        sessionId,
        timestamp: ts,
        type: "tool.requested",
        toolCallId,
        toolName: "edit_file",
        input: { path: "a.ts" },
      },
      {
        eventId: createEventId(),
        seq: 4,
        sessionId,
        timestamp: ts,
        type: "tool.completed",
        toolCallId,
        toolName: "edit_file",
        ok: true,
        content: "Edited a.ts",
        durationMs: 12,
      },
      {
        eventId: createEventId(),
        seq: 5,
        sessionId,
        timestamp: ts,
        type: "turn.completed",
        role: "coder",
        finishReason: "stop",
        durationMs: 40,
        totalUsage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      },
      {
        eventId: createEventId(),
        seq: 6,
        sessionId,
        timestamp: ts,
        type: "verify.started",
        goal: "Fix bug",
        maxIterations: 2,
      },
      {
        eventId: createEventId(),
        seq: 7,
        sessionId,
        timestamp: ts,
        type: "verify.gate_completed",
        gateId,
        gateName: "typecheck",
        kind: "typecheck",
        passed: true,
        durationMs: 100,
      },
      {
        eventId: createEventId(),
        seq: 8,
        sessionId,
        timestamp: ts,
        type: "verify.loop_iteration",
        iteration: 1,
        maxIterations: 2,
        phase: "passed",
        passed: true,
      },
    ];

    const state = buildSessionViewState(events);
    expect(state.turnActive).toBe(false);
    expect(state.timeline).toHaveLength(2);
    expect(state.timeline[1]?.kind).toBe("assistant");
    if (state.timeline[1]?.kind === "assistant") {
      expect(state.timeline[1].text).toBe("Working on it.");
      expect(state.timeline[1].toolCalls[0]?.status).toBe("ok");
    }
    expect(state.verify.active).toBe(false);
    expect(state.verify.passed).toBe(true);
    expect(state.verify.gates).toHaveLength(1);
    expect(state.traces).toHaveLength(8);

    const errState = reduceSessionEvent(createEmptySessionViewState(), {
      eventId: createEventId(),
      seq: 0,
      sessionId,
      timestamp: ts,
      type: "error",
      error: { code: "INTERNAL_ERROR", message: "boom", retryable: false },
    });
    expect(errState.timeline[0]?.kind).toBe("system_notice");
  });

  it("communicates with HarnessServer via HTTP endpoints using HarnessBrowserClient", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "harness-web-test-"));
    tempDirs.push(base);
    const dataDir = path.join(base, "data");
    const workspaceRoot = path.join(base, "workspace");
    await fs.mkdir(dataDir, { recursive: true });
    await fs.mkdir(workspaceRoot, { recursive: true });

    const server = await createHarnessServer({
      dataDir,
      defaultWorkspaceRoot: workspaceRoot,
    });
    servers.push(server);
    const addr = await server.start();

    const client = new HarnessBrowserClient(addr.url);
    expect((await client.getHealth()).sandboxMode).toBe("local");
    expect(await client.setSandboxMode("docker")).toBe("docker");

    const updatedCfg = await client.upsertProviderProfile({
      id: "web-openai",
      provider: "openai",
      model: "gpt-4o",
      apiKey: { type: "inline", value: "sk-web-12345678" },
    });
    expect(updatedCfg.profiles[0]?.apiKeyPreview).toBe("sk-w...5678");

    const created = await client.sendCommand({
      type: "session.create",
      workspaceRoot,
      title: "Web UI Test",
    });
    expect(created.type).toBe("ack");
    if (created.type === "ack" && created.sessionId !== undefined) {
      const diff = await client.getSessionDiff(created.sessionId);
      expect(diff.isGitRepo).toBe(false);
      const traces = await client.getSessionTraces(created.sessionId);
      expect(traces.total).toBeGreaterThanOrEqual(1);
      const metrics = await client.getSessionMetrics(created.sessionId);
      expect(metrics.sessionId).toBe(created.sessionId);
    }
  }, 15_000);
});
