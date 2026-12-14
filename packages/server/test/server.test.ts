import * as fs from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  createId,
  createToolCallId,
  parseGateId,
  parseSessionId,
  type CanonicalEvent,
  type ModelAdapter,
  type ModelConfig,
  type ModelRequest,
  type ModelResponse,
  type ProviderRegistry,
  type ServerEvent,
  type SessionId,
  type StreamChunk,
} from "@harness/contracts";
import {
  createHarnessServer,
  PermissionPromptBroker,
  type HarnessServer,
} from "../src/index.js";

class FakeModelAdapter implements ModelAdapter {
  readonly id = "fake-coder";
  readonly provider = "openai" as const;
  readonly model = "fake-model";
  readonly capabilities = {
    streaming: false,
    tools: true,
    reasoning: false,
    promptCaching: false,
  };

  private readonly responder: (request: ModelRequest, callIndex: number) => ModelResponse;
  private callIndex = 0;

  constructor(
    responder: (request: ModelRequest, callIndex: number) => ModelResponse,
  ) {
    this.responder = responder;
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const idx = this.callIndex;
    this.callIndex += 1;
    return this.responder(request, idx);
  }

  async *stream(request: ModelRequest): AsyncIterable<StreamChunk> {
    const response = await this.generate(request);
    for (const part of response.message.parts) {
      if (part.type === "text") {
        yield { type: "text_delta", delta: part.text };
      }
    }
    yield {
      type: "finish",
      finishReason: response.finishReason,
      usage: response.usage,
    };
  }
}

function createFakeProviderRegistry(adapter: ModelAdapter): ProviderRegistry {
  const config: ModelConfig = {
    id: adapter.id,
    provider: adapter.provider,
    model: adapter.model,
    supportsTools: adapter.capabilities.tools,
    supportsCaching: adapter.capabilities.promptCaching,
    supportsReasoning: adapter.capabilities.reasoning,
  };

  return {
    getAdapter: async () => adapter,
    getAdapterForRole: async () => adapter,
    listProfiles: () => [config],
    resolveModelConfig: () => config,
  };
}

function connectWs(wsUrl: string): Promise<{
  ws: WebSocket;
  events: ServerEvent[];
  waitFor: (
    predicate: (event: ServerEvent) => boolean,
    timeoutMs?: number,
  ) => Promise<ServerEvent>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const events: ServerEvent[] = [];
    const waiters: Array<{
      predicate: (event: ServerEvent) => boolean;
      resolve: (event: ServerEvent) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }> = [];

    ws.on("message", (data) => {
      const parsed = JSON.parse(data.toString("utf8")) as ServerEvent;
      events.push(parsed);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const waiter = waiters[i];
        if (waiter !== undefined && waiter.predicate(parsed)) {
          clearTimeout(waiter.timer);
          waiters.splice(i, 1);
          waiter.resolve(parsed);
        }
      }
    });

    const waitFor = (
      predicate: (event: ServerEvent) => boolean,
      timeoutMs = 5000,
    ): Promise<ServerEvent> => {
      const existing = events.find(predicate);
      if (existing !== undefined) {
        return Promise.resolve(existing);
      }
      return new Promise<ServerEvent>((res, rej) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === res);
          if (idx !== -1) {
            waiters.splice(idx, 1);
          }
          rej(new Error(`Timed out waiting for WebSocket event after ${timeoutMs}ms`));
        }, timeoutMs);
        waiters.push({ predicate, resolve: res, reject: rej, timer });
      });
    };

    ws.once("open", () => resolve({ ws, events, waitFor }));
    ws.once("error", reject);
  });
}

describe("@harness/server", () => {
  const tempDirs: string[] = [];
  const servers: HarnessServer[] = [];

  async function createTempEnv(): Promise<{
    dataDir: string;
    workspaceRoot: string;
  }> {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "harness-server-test-"));
    tempDirs.push(base);
    const dataDir = path.join(base, "data");
    const workspaceRoot = path.join(base, "workspace");
    await fs.mkdir(dataDir, { recursive: true });
    await fs.mkdir(workspaceRoot, { recursive: true });
    return { dataDir, workspaceRoot };
  }

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop();
      if (srv !== undefined) {
        await srv.stop();
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("handles PermissionPromptBroker listeners, timeout, abort, and dispose", async () => {
    const broker = new PermissionPromptBroker({ promptTimeoutMs: 40 });
    const handler = broker.createPromptHandler();
    const sessionId = parseSessionId("sess_broker_test");

    const noListenerOutcome = await handler({
      sessionId,
      toolCallId: createToolCallId(),
      toolName: "write_file",
      riskLevel: "write",
      source: "builtin",
      input: { path: "a.txt", content: "hi" },
      workspaceRoot: "/tmp",
    });
    expect(noListenerOutcome.approved).toBe(false);

    const unsub = broker.onPrompt(() => undefined);
    const timedOutOutcome = await handler({
      sessionId,
      toolCallId: createToolCallId(),
      toolName: "write_file",
      riskLevel: "write",
      source: "builtin",
      input: { path: "a.txt", content: "hi" },
      workspaceRoot: "/tmp",
    });
    expect(timedOutOutcome.approved).toBe(false);
    expect(timedOutOutcome.reason).toContain("timed out");

    const controller = new AbortController();
    const abortHandler = broker.createPromptHandler({ signal: controller.signal });
    const abortPromise = abortHandler({
      sessionId,
      toolCallId: createToolCallId(),
      toolName: "write_file",
      riskLevel: "write",
      source: "builtin",
      input: { path: "b.txt", content: "hi" },
      workspaceRoot: "/tmp",
    });
    controller.abort();
    const abortedOutcome = await abortPromise;
    expect(abortedOutcome.approved).toBe(false);
    expect(abortedOutcome.reason).toContain("aborted");

    const longBroker = new PermissionPromptBroker({ promptTimeoutMs: 5000 });
    longBroker.onPrompt(() => undefined);
    const pendingPromise = longBroker.createPromptHandler()({
      sessionId,
      toolCallId: createToolCallId(),
      toolName: "write_file",
      riskLevel: "write",
      source: "builtin",
      input: { path: "c.txt", content: "hi" },
      workspaceRoot: "/tmp",
    });
    longBroker.dispose();
    const disposedOutcome = await pendingPromise;
    expect(disposedOutcome.approved).toBe(false);
    expect(disposedOutcome.reason).toContain("disposed");

    unsub();
    broker.dispose();
  });

  it("serves /health, /sessions, and POST /commands (create, list, history, invalid)", async () => {
    const { dataDir, workspaceRoot } = await createTempEnv();
    const server = await createHarnessServer({
      port: 0,
      dataDir,
      defaultWorkspaceRoot: workspaceRoot,
    });
    servers.push(server);
    const addr = await server.start();

    const healthRes = await fetch(`${addr.url}/health`, {
      headers: { Origin: "http://localhost:5173" },
    });
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get("access-control-allow-origin")).toBe(
      "http://localhost:5173",
    );
    expect(await healthRes.json()).toEqual({
      ok: true,
      sandboxMode: "local",
      permissionMode: "ask",
    });

    server.runtime.setSandboxMode("docker");
    expect(server.runtime.getSandboxMode()).toBe("docker");
    server.runtime.setSandboxMode("local");

    const createRes = await fetch(`${addr.url}/commands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "session.create",
        requestId: "req_1",
        workspaceRoot,
        title: "Test Session",
      }),
    });
    expect(createRes.status).toBe(200);
    const createdAck = (await createRes.json()) as ServerEvent;
    expect(createdAck.type).toBe("ack");
    if (createdAck.type !== "ack" || createdAck.sessionId === undefined) {
      throw new Error("Expected ack with sessionId");
    }
    const sessionId = createdAck.sessionId;

    const listRes = await fetch(`${addr.url}/commands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "session.list", requestId: "req_2" }),
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as ServerEvent;
    expect(listBody.type).toBe("session.list.result");
    if (listBody.type === "session.list.result") {
      expect(listBody.sessions).toHaveLength(1);
      expect(listBody.sessions[0]?.sessionId).toBe(sessionId);
      expect(listBody.sessions[0]?.title).toBe("Test Session");
    }

    const sessionsHttpRes = await fetch(`${addr.url}/sessions`);
    expect(sessionsHttpRes.status).toBe(200);
    const sessionsHttpBody = (await sessionsHttpRes.json()) as {
      sessions: Array<{ sessionId: string }>;
    };
    expect(sessionsHttpBody.sessions).toHaveLength(1);

    const historyRes = await fetch(`${addr.url}/commands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "session.history",
        requestId: "req_3",
        sessionId,
      }),
    });
    expect(historyRes.status).toBe(200);
    const historyBody = (await historyRes.json()) as ServerEvent;
    expect(historyBody.type).toBe("session.history.result");
    if (historyBody.type === "session.history.result") {
      expect(historyBody.events).toHaveLength(1);
      expect(historyBody.events[0]?.type).toBe("session.created");
    }

    const eventsHttpRes = await fetch(
      `${addr.url}/sessions/${sessionId}/events`,
    );
    expect(eventsHttpRes.status).toBe(200);
    const eventsHttpBody = (await eventsHttpRes.json()) as {
      sessionId: string;
      events: CanonicalEvent[];
    };
    expect(eventsHttpBody.sessionId).toBe(sessionId);
    expect(eventsHttpBody.events).toHaveLength(1);

    const invalidRes = await fetch(`${addr.url}/commands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "unknown.command",
        requestId: "req_bad",
      }),
    });
    expect(invalidRes.status).toBe(400);
    const invalidBody = (await invalidRes.json()) as ServerEvent;
    expect(invalidBody.type).toBe("server.error");
    if (invalidBody.type === "server.error") {
      expect(invalidBody.requestId).toBe("req_bad");
      expect(invalidBody.error.code).toBe("VALIDATION_ERROR");
    }
  });

  it("executes turn.send over WebSocket with interactive permission prompt and populates metrics", async () => {
    const { dataDir, workspaceRoot } = await createTempEnv();
    const adapter = new FakeModelAdapter((_req, callIdx) => {
      if (callIdx === 0) {
        return {
          message: {
            id: createId("msg"),
            role: "assistant",
            createdAt: new Date().toISOString(),
            parts: [
              {
                type: "tool_call",
                toolCallId: createToolCallId(),
                toolName: "write_file",
                input: {
                  path: "hello.txt",
                  content: "hello from ws tool",
                },
              },
            ],
          },
          finishReason: "tool_calls",
          usage: {
            inputTokens: 100,
            outputTokens: 30,
            totalTokens: 130,
            estimatedCostUsd: 0.002,
          },
        };
      }
      return {
        message: {
          id: createId("msg"),
          role: "assistant",
          createdAt: new Date().toISOString(),
          parts: [{ type: "text", text: "File hello.txt written." }],
        },
        finishReason: "stop",
        usage: {
          inputTokens: 140,
          outputTokens: 20,
          totalTokens: 160,
          estimatedCostUsd: 0.003,
        },
      };
    });

    const server = await createHarnessServer({
      port: 0,
      dataDir,
      defaultWorkspaceRoot: workspaceRoot,
      providerRegistry: createFakeProviderRegistry(adapter),
    });
    servers.push(server);
    const addr = await server.start();

    const { ws, events, waitFor } = await connectWs(addr.wsUrl);
    try {
      ws.send(
        JSON.stringify({
          type: "session.create",
          requestId: "ws_create",
          workspaceRoot,
        }),
      );

      const createAck = await waitFor(
        (e) => e.type === "ack" && e.requestId === "ws_create",
      );
      if (createAck.type !== "ack" || createAck.sessionId === undefined) {
        throw new Error("Expected session.create ack");
      }
      const sessionId = createAck.sessionId;

      ws.send(
        JSON.stringify({
          type: "turn.send",
          requestId: "ws_turn",
          sessionId,
          content: "Write hello.txt",
        }),
      );

      const promptEvent = await waitFor((e) => e.type === "permission.prompt");
      if (promptEvent.type !== "permission.prompt") {
        throw new Error("Expected permission.prompt event");
      }
      expect(promptEvent.request.toolName).toBe("write_file");

      ws.send(
        JSON.stringify({
          type: "permission.respond",
          requestId: "ws_perm",
          sessionId,
          response: {
            requestId: promptEvent.request.requestId,
            approved: true,
          },
        }),
      );

      await waitFor(
        (e) => e.type === "ack" && e.requestId === "ws_perm",
      );
      await waitFor(
        (e) =>
          e.type === "canonical.event" && e.event.type === "tool.completed",
      );
      await waitFor(
        (e) =>
          e.type === "canonical.event" && e.event.type === "turn.completed",
      );
      await waitFor(
        (e) => e.type === "ack" && e.requestId === "ws_turn",
      );

      const written = await fs.readFile(
        path.join(workspaceRoot, "hello.txt"),
        "utf8",
      );
      expect(written).toBe("hello from ws tool");

      const toolCompleted = events.find(
        (e) =>
          e.type === "canonical.event" && e.event.type === "tool.completed",
      );
      expect(toolCompleted).toBeDefined();
      if (
        toolCompleted?.type === "canonical.event" &&
        toolCompleted.event.type === "tool.completed"
      ) {
        expect(toolCompleted.event.ok).toBe(true);
      }

      const metricsRes = await fetch(`${addr.url}/sessions/${sessionId}/metrics`);
      expect(metricsRes.status).toBe(200);
      const metrics = (await metricsRes.json()) as {
        sessionId: SessionId;
        totalLlmCalls: number;
        totalToolCalls: number;
        tokens: { totalTokens: number };
      };
      expect(metrics.sessionId).toBe(sessionId);
      expect(metrics.totalLlmCalls).toBe(2);
      expect(metrics.totalToolCalls).toBe(1);
      expect(metrics.tokens.totalTokens).toBe(290);
    } finally {
      ws.close();
    }
  });

  it("streams live canonical events over SSE /events", async () => {
    const { dataDir, workspaceRoot } = await createTempEnv();
    const server = await createHarnessServer({
      port: 0,
      dataDir,
      defaultWorkspaceRoot: workspaceRoot,
    });
    servers.push(server);
    const addr = await server.start();

    const abortController = new AbortController();
    const sseRes = await fetch(`${addr.url}/events`, {
      signal: abortController.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    const reader = sseRes.body?.getReader();
    if (reader === undefined) {
      throw new Error("Expected SSE response body reader");
    }

    const receivedEvents: ServerEvent[] = [];
    const decoder = new TextDecoder();
    let buffer = "";

    const readLoop = (async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split("\n\n");
        buffer = frames.pop() ?? "";
        for (const frame of frames) {
          for (const line of frame.split("\n")) {
            if (line.startsWith("data: ")) {
              receivedEvents.push(JSON.parse(line.slice(6)) as ServerEvent);
            }
          }
        }
        if (receivedEvents.length >= 1) {
          break;
        }
      }
    })();

    const createRes = await fetch(`${addr.url}/commands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "session.create",
        workspaceRoot,
        title: "SSE Test",
      }),
    });
    expect(createRes.status).toBe(200);

    await readLoop;
    abortController.abort();

    expect(receivedEvents.length).toBeGreaterThanOrEqual(1);
    const first = receivedEvents[0];
    expect(first?.type).toBe("canonical.event");
    if (first?.type === "canonical.event") {
      expect(first.event.type).toBe("session.created");
    }
  });

  it("runs explicit verify.run Write -> Verify -> Fix -> Pass loop over WebSocket", async () => {
    const { dataDir, workspaceRoot } = await createTempEnv();
    const adapter = new FakeModelAdapter((_req, callIdx) => {
      if (callIdx === 0) {
        return {
          message: {
            id: createId("msg"),
            role: "assistant",
            createdAt: new Date().toISOString(),
            parts: [
              {
                type: "tool_call",
                toolCallId: createToolCallId(),
                toolName: "write_file",
                input: {
                  path: "ok.txt",
                  content: "verified",
                },
              },
            ],
          },
          finishReason: "tool_calls",
          usage: { inputTokens: 80, outputTokens: 25, totalTokens: 105 },
        };
      }
      return {
        message: {
          id: createId("msg"),
          role: "assistant",
          createdAt: new Date().toISOString(),
          parts: [{ type: "text", text: "Created ok.txt to satisfy gate." }],
        },
        finishReason: "stop",
        usage: { inputTokens: 90, outputTokens: 15, totalTokens: 105 },
      };
    });

    const server = await createHarnessServer({
      port: 0,
      dataDir,
      defaultWorkspaceRoot: workspaceRoot,
      providerRegistry: createFakeProviderRegistry(adapter),
    });
    servers.push(server);
    const addr = await server.start();

    const { ws, events, waitFor } = await connectWs(addr.wsUrl);
    try {
      ws.send(
        JSON.stringify({
          type: "session.create",
          requestId: "verify_create",
          workspaceRoot,
        }),
      );
      const createAck = await waitFor(
        (e) => e.type === "ack" && e.requestId === "verify_create",
      );
      if (createAck.type !== "ack" || createAck.sessionId === undefined) {
        throw new Error("Expected session.create ack");
      }
      const sessionId = createAck.sessionId;

      const gateCommand =
        'node -e "const fs = require(\'node:fs\'); if (!fs.existsSync(\'ok.txt\')) process.exit(1);"';

      ws.send(
        JSON.stringify({
          type: "verify.run",
          requestId: "ws_verify",
          sessionId,
          goal: "Ensure ok.txt exists",
          mode: "standard",
          config: {
            maxIterations: 2,
            autoDetectGates: false,
            runIndependentReview: false,
            gates: [
              {
                id: parseGateId("check_ok_file"),
                name: "Check ok.txt",
                kind: "custom",
                command: gateCommand,
              },
            ],
          },
        }),
      );

      const promptEvent = await waitFor(
        (e) => e.type === "permission.prompt",
        10_000,
      );
      if (promptEvent.type !== "permission.prompt") {
        throw new Error("Expected permission.prompt during verify fix turn");
      }

      ws.send(
        JSON.stringify({
          type: "permission.respond",
          requestId: "verify_perm",
          sessionId,
          response: {
            requestId: promptEvent.request.requestId,
            approved: true,
          },
        }),
      );

      const verifyAck = await waitFor(
        (e) => e.type === "ack" && e.requestId === "ws_verify",
        10_000,
      );
      expect(verifyAck.type).toBe("ack");
      if (verifyAck.type === "ack") {
        expect(verifyAck.message).toContain("Verification passed (2/2 iterations)");
      }

      const canonicalEvents = events
        .filter(
          (e): e is Extract<ServerEvent, { type: "canonical.event" }> =>
            e.type === "canonical.event",
        )
        .map((e) => e.event);

      const verifyStarted = canonicalEvents.filter(
        (e) => e.type === "verify.started",
      );
      const gateEvents = canonicalEvents.filter(
        (e) => e.type === "verify.gate_completed",
      );
      const loopEvents = canonicalEvents.filter(
        (e) => e.type === "verify.loop_iteration",
      );

      expect(verifyStarted).toHaveLength(1);
      expect(gateEvents).toHaveLength(2);
      if (
        gateEvents[0]?.type === "verify.gate_completed" &&
        gateEvents[1]?.type === "verify.gate_completed"
      ) {
        expect(gateEvents[0].passed).toBe(false);
        expect(gateEvents[1].passed).toBe(true);
      }

      expect(loopEvents).toHaveLength(2);
      if (
        loopEvents[0]?.type === "verify.loop_iteration" &&
        loopEvents[1]?.type === "verify.loop_iteration"
      ) {
        expect(loopEvents[0].phase).toBe("fix");
        expect(loopEvents[0].passed).toBe(false);
        expect(loopEvents[1].phase).toBe("passed");
        expect(loopEvents[1].passed).toBe(true);
      }

      const okContent = await fs.readFile(
        path.join(workspaceRoot, "ok.txt"),
        "utf8",
      );
      expect(okContent).toBe("verified");
    } finally {
      ws.close();
    }

    await server.stop();
    await server.stop();
  });

  it("blocks disallowed HTTP origins, requires JSON content-type, validates encoded params, and reloads providers", async () => {
    const { dataDir, workspaceRoot } = await createTempEnv();
    const server = await createHarnessServer({
      dataDir,
      defaultWorkspaceRoot: workspaceRoot,
    });
    servers.push(server);
    const addr = await server.start();

    const badOriginRes = await fetch(`${addr.url}/health`, {
      headers: { Origin: "https://evil.example.com" },
    });
    expect(badOriginRes.status).toBe(403);

    const textPlainCmdRes = await fetch(`${addr.url}/commands`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ type: "session.list" }),
    });
    expect(textPlainCmdRes.status).toBe(400);

    const malformedParamRes = await fetch(`${addr.url}/sessions/%E0%A4%A/events`);
    expect(malformedParamRes.status).toBe(400);

    expect(server.runtime.getProviderRegistry().listProfiles()).toHaveLength(0);
    await server.runtime.getConfigStore().write({
      profiles: [
        {
          id: "live-openai",
          provider: "openai",
          model: "gpt-4o",
          apiKey: { type: "inline", value: "sk-live" },
        },
      ],
      routing: { defaultProfileId: "live-openai" },
    });

    const reloadRes = await fetch(`${addr.url}/providers/reload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(reloadRes.status).toBe(200);
    expect(server.runtime.getProviderRegistry().listProfiles()).toHaveLength(1);
    expect(server.runtime.getProviderRegistry().resolveModelConfig("coder").id).toBe(
      "live-openai",
    );
  });

  it("supports Web UI provider CRUD (redacted), routing, sandbox toggle, diff, traces, and pending permissions", async () => {
    const { dataDir, workspaceRoot } = await createTempEnv();
    const server = await createHarnessServer({
      dataDir,
      defaultWorkspaceRoot: workspaceRoot,
    });
    servers.push(server);
    const addr = await server.start();

    const putProfileRes = await fetch(`${addr.url}/providers/profiles`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "anthropic-main",
        provider: "anthropic",
        model: "claude-sonnet-4-20250514",
        apiKey: { type: "inline", value: "sk-ant-secret-9999" },
      }),
    });
    expect(putProfileRes.status).toBe(200);
    const putProfileBody = (await putProfileRes.json()) as {
      profiles: Array<{
        id: string;
        apiKeySource: string;
        apiKeyPreview?: string;
        hasApiKey: boolean;
      }>;
      routing: { defaultProfileId: string };
    };
    expect(putProfileBody.profiles).toHaveLength(1);
    expect(putProfileBody.profiles[0]?.apiKeySource).toBe("inline");
    expect(putProfileBody.profiles[0]?.apiKeyPreview).toBe("sk-a...9999");
    expect(putProfileBody.profiles[0]?.hasApiKey).toBe(true);
    expect(JSON.stringify(putProfileBody)).not.toContain("sk-ant-secret-9999");

    const routingRes = await fetch(`${addr.url}/providers/routing`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        defaultProfileId: "anthropic-main",
        roles: { reviewer: "anthropic-main" },
      }),
    });
    expect(routingRes.status).toBe(200);

    const sandboxRes = await fetch(`${addr.url}/runtime/sandbox`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "docker" }),
    });
    expect(sandboxRes.status).toBe(200);
    expect(await sandboxRes.json()).toEqual({ ok: true, sandboxMode: "docker" });

    const createRes = await fetch(`${addr.url}/commands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "session.create", workspaceRoot }),
    });
    const created = (await createRes.json()) as Extract<ServerEvent, { type: "ack" }>;
    const sessionId = created.sessionId!;

    const diffRes = await fetch(`${addr.url}/sessions/${sessionId}/diff`);
    expect(diffRes.status).toBe(200);
    expect(await diffRes.json()).toEqual({
      sessionId,
      isGitRepo: false,
      diff: "",
      files: [],
    });

    const tracesRes = await fetch(`${addr.url}/sessions/${sessionId}/traces?offset=0&limit=50`);
    expect(tracesRes.status).toBe(200);
    const tracesBody = (await tracesRes.json()) as { total: number; traces: unknown[] };
    expect(tracesBody.total).toBeGreaterThanOrEqual(1);

    const pendingRes = await fetch(`${addr.url}/sessions/${sessionId}/permissions/pending`);
    expect(pendingRes.status).toBe(200);
    expect(await pendingRes.json()).toEqual({ sessionId, pending: [] });

    const delRes = await fetch(`${addr.url}/providers/profiles/anthropic-main`, {
      method: "DELETE",
    });
    expect(delRes.status).toBe(200);
    const delBody = (await delRes.json()) as { profiles: unknown[] };
    expect(delBody.profiles).toHaveLength(0);
  });
});
