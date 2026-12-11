import * as fs from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  createEventId,
  createGateId,
  createId,
  createSessionId,
  createSubagentId,
  createToolCallId,
  ValidationError,
  type CanonicalEvent,
  type ModelAdapter,
  type ModelConfig,
  type ModelRequest,
  type ModelResponse,
  type ProviderRegistry,
} from "@harness/contracts";
import { FileConfigStore } from "@harness/providers";
import { createHarnessServer, type HarnessServer } from "@harness/server";
import {
  deriveHttpUrl,
  parseCliArgs,
  parseSlashCommand,
  runCliRepl,
  TerminalRenderer,
  WsHarnessClient,
} from "../src/index.js";

function createFakeAdapter(
  responder: (request: ModelRequest, callIndex: number) => ModelResponse,
): ModelAdapter {
  let callIndex = 0;
  return {
    id: "fake-coder",
    provider: "openai",
    model: "fake-model",
    capabilities: {
      streaming: false,
      tools: true,
      reasoning: false,
      promptCaching: false,
    },
    async generate(request) {
      const idx = callIndex;
      callIndex += 1;
      return responder(request, idx);
    },
    async *stream(request) {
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
    },
  };
}

function createFakeRegistry(adapter: ModelAdapter): ProviderRegistry {
  const config: ModelConfig = {
    id: adapter.id,
    provider: adapter.provider,
    model: adapter.model,
    supportsTools: true,
    supportsCaching: false,
    supportsReasoning: false,
  };
  return {
    getAdapter: async () => adapter,
    getAdapterForRole: async () => adapter,
    listProfiles: () => [config],
    resolveModelConfig: () => config,
  };
}

function waitForOutput(
  chunks: string[],
  predicate: (text: string) => boolean,
  timeoutMs = 5000,
): Promise<string> {
  const joined = chunks.join("");
  if (predicate(joined)) {
    return Promise.resolve(joined);
  }
  return new Promise<string>((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      const current = chunks.join("");
      if (predicate(current)) {
        clearInterval(timer);
        resolve(current);
        return;
      }
      if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`Timed out waiting for output. Captured:\n${current}`));
      }
    }, 20);
  });
}

describe("@harness/cli", () => {
  const tempDirs: string[] = [];
  const servers: HarnessServer[] = [];

  async function createTempEnv(): Promise<{
    dataDir: string;
    workspaceRoot: string;
  }> {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "harness-cli-test-"));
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

  describe("parseCliArgs", () => {
    it("parses all supported flags and defaults", () => {
      const parsed = parseCliArgs([
        "--workspace",
        "./repo",
        "--port",
        "4000",
        "--host",
        "0.0.0.0",
        "--data-dir",
        "./data",
        "--sandbox",
        "docker",
        "--prompt",
        "hello",
        "--verify",
        "quick",
        "--no-color",
      ]);

      expect(parsed).toEqual({
        workspace: "./repo",
        serve: false,
        port: 4000,
        host: "0.0.0.0",
        dataDir: "./data",
        sandbox: "docker",
        prompt: "hello",
        verify: "quick",
        noColor: true,
        help: false,
      });
    });

    it("supports bare --verify flag alongside other flags", () => {
      const parsed = parseCliArgs(["--verify", "--prompt", "check code"]);
      expect(parsed.verify).toBe(true);
      expect(parsed.prompt).toBe("check code");
    });

    it("rejects invalid port, sandbox, and conflicting --attach/--serve", () => {
      expect(() => parseCliArgs(["--port", "99999"])).toThrow(ValidationError);
      expect(() => parseCliArgs(["--sandbox", "vm"])).toThrow(ValidationError);
      expect(() =>
        parseCliArgs(["--attach", "ws://127.0.0.1:3100/ws", "--serve"]),
      ).toThrow(ValidationError);
    });
  });

  describe("parseSlashCommand", () => {
    it("returns null for regular prompt text", () => {
      expect(parseSlashCommand("hello world")).toBeNull();
    });

    it("parses /help, /compact, /abort, /new, /clear, /exit, /quit", () => {
      expect(parseSlashCommand("/help")).toEqual({ type: "help" });
      expect(parseSlashCommand("/compact")).toEqual({ type: "compact" });
      expect(parseSlashCommand("/abort user stopped")).toEqual({
        type: "abort",
        reason: "user stopped",
      });
      expect(parseSlashCommand('/new "Feature Work"')).toEqual({
        type: "new",
        title: "Feature Work",
      });
      expect(parseSlashCommand("/clear")).toEqual({ type: "new" });
      expect(parseSlashCommand("/exit")).toEqual({ type: "exit" });
      expect(parseSlashCommand("/quit")).toEqual({ type: "exit" });
    });

    it("parses /auth variants and validates provider/url", () => {
      expect(parseSlashCommand("/auth")).toEqual({
        type: "auth",
        subcommand: "interactive",
      });
      expect(parseSlashCommand("/auth list")).toEqual({
        type: "auth",
        subcommand: "list",
      });
      expect(
        parseSlashCommand(
          "/auth set local-llm openai-compatible llama3.2 OLLAMA_KEY --base-url http://localhost:11434/v1",
        ),
      ).toEqual({
        type: "auth",
        subcommand: "set",
        id: "local-llm",
        provider: "openai-compatible",
        model: "llama3.2",
        keyOrEnv: "OLLAMA_KEY",
        baseUrl: "http://localhost:11434/v1",
      });
      expect(parseSlashCommand("/auth set id badprovider model")?.type).toBe("invalid");
      expect(
        parseSlashCommand("/auth set id openai gpt-4o --base-url not-a-url")?.type,
      ).toBe("invalid");
    });

    it("parses /model, /verify, /sandbox, and /trace", () => {
      expect(parseSlashCommand("/model")).toEqual({
        type: "model",
        subcommand: "list",
      });
      expect(parseSlashCommand("/model use p1")).toEqual({
        type: "model",
        subcommand: "use",
        profileId: "p1",
      });
      expect(parseSlashCommand("/model role reviewer p2")).toEqual({
        type: "model",
        subcommand: "role",
        role: "reviewer",
        profileId: "p2",
      });
      expect(parseSlashCommand("/verify quick fix lint")).toEqual({
        type: "verify",
        mode: "quick",
        goal: "fix lint",
      });
      expect(parseSlashCommand("/verify check everything")).toEqual({
        type: "verify",
        goal: "check everything",
      });
      expect(parseSlashCommand("/sandbox docker")).toEqual({
        type: "sandbox",
        action: "set",
        mode: "docker",
      });
      expect(parseSlashCommand("/trace metrics")).toEqual({
        type: "trace",
        view: "metrics",
      });
      expect(parseSlashCommand("/trace path")).toEqual({
        type: "trace",
        view: "path",
      });
    });
  });

  describe("TerminalRenderer", () => {
    it("renders streaming deltas, tool diff previews, verify events, subagents, compaction, and errors", () => {
      const output: string[] = [];
      const renderer = new TerminalRenderer({
        write: (text) => output.push(text),
        color: true,
      });

      const sessionId = createSessionId();
      const base = {
        seq: 1,
        sessionId,
        timestamp: new Date().toISOString(),
      };

      const events: CanonicalEvent[] = [
        {
          ...base,
          eventId: createEventId(),
          type: "llm.delta",
          chunk: { type: "reasoning_delta", delta: "thinking" },
        },
        {
          ...base,
          eventId: createEventId(),
          type: "llm.delta",
          chunk: { type: "text_delta", delta: "Hello " },
        },
        {
          ...base,
          eventId: createEventId(),
          type: "llm.delta",
          chunk: { type: "text_delta", delta: "world" },
        },
        {
          ...base,
          eventId: createEventId(),
          type: "tool.requested",
          toolCallId: createToolCallId(),
          toolName: "edit_file",
          input: { path: "src/app.ts" },
        },
        {
          ...base,
          eventId: createEventId(),
          type: "tool.decision",
          toolCallId: createToolCallId(),
          toolName: "edit_file",
          decision: "ask",
          approved: true,
        },
        {
          ...base,
          eventId: createEventId(),
          type: "tool.completed",
          toolCallId: createToolCallId(),
          toolName: "edit_file",
          ok: true,
          durationMs: 12,
          content:
            'Edited "src/app.ts" (1 replacement).\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,1 @@\n-old\n+new',
        },
        {
          ...base,
          eventId: createEventId(),
          type: "verify.started",
          goal: "check types",
          maxIterations: 2,
        },
        {
          ...base,
          eventId: createEventId(),
          type: "verify.gate_completed",
          gateId: createGateId(),
          gateName: "typecheck",
          kind: "typecheck",
          passed: true,
          exitCode: 0,
          durationMs: 45,
        },
        {
          ...base,
          eventId: createEventId(),
          type: "verify.review_completed",
          passed: true,
          summary: "Looks good",
          issuesCount: 0,
          findings: [{ severity: "info", message: "Clean diff", file: "src/app.ts", line: 1 }],
        },
        {
          ...base,
          eventId: createEventId(),
          type: "verify.loop_iteration",
          iteration: 1,
          maxIterations: 2,
          phase: "passed",
          passed: true,
        },
        {
          ...base,
          eventId: createEventId(),
          type: "subagent.spawned",
          childSubagentId: createSubagentId(),
          role: "explorer",
          task: "inspect files",
          isolatedWorktree: true,
        },
        {
          ...base,
          eventId: createEventId(),
          type: "subagent.completed",
          childSubagentId: createSubagentId(),
          role: "explorer",
          ok: true,
          summary: "found 2 files",
          durationMs: 30,
        },
        {
          ...base,
          eventId: createEventId(),
          type: "context.compacted",
          strategy: "sliding",
          beforeTokens: 1000,
          afterTokens: 400,
          droppedMessageCount: 4,
        },
        {
          ...base,
          eventId: createEventId(),
          type: "turn.completed",
          role: "coder",
          finishReason: "stop",
          durationMs: 120,
          totalUsage: {
            inputTokens: 10,
            outputTokens: 20,
            totalTokens: 30,
            estimatedCostUsd: 0.0005,
          },
        },
        {
          ...base,
          eventId: createEventId(),
          type: "error",
          error: { code: "INTERNAL_ERROR", message: "boom", retryable: false },
          fatal: true,
        },
      ];

      for (const event of events) {
        renderer.render(event);
      }

      const combined = output.join("");
      expect(combined).toContain("[reasoning]");
      expect(combined).toContain("Hello world");
      expect(combined).toContain("edit_file");
      expect(combined).toContain("-old");
      expect(combined).toContain("+new");
      expect(combined).toContain("\x1b[32m");
      expect(combined).toContain("typecheck");
      expect(combined).toContain("Looks good");
      expect(combined).toContain("iteration 1/2");
      expect(combined).toContain("[worktree]");
      expect(combined).toContain("1000 -> 400 tokens");
      expect(combined).toContain("tokens=30");
      expect(combined).toContain("[fatal]");
    });
  });

  describe("WsHarnessClient", () => {
    it("derives HTTP URLs and communicates with HarnessServer over WS and HTTP", async () => {
      expect(deriveHttpUrl("ws://127.0.0.1:4100/ws")).toBe("http://127.0.0.1:4100");
      expect(deriveHttpUrl("wss://example.com:8443/api/ws?sessionId=s1")).toBe(
        "https://example.com:8443/api",
      );

      const { dataDir, workspaceRoot } = await createTempEnv();
      const adapter = createFakeAdapter(() => ({
        message: {
          id: createId("msg"),
          role: "assistant",
          createdAt: new Date().toISOString(),
          parts: [{ type: "text", text: "ok" }],
        },
        finishReason: "stop",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      }));

      const server = await createHarnessServer({
        dataDir,
        defaultWorkspaceRoot: workspaceRoot,
        providerRegistry: createFakeRegistry(adapter),
      });
      servers.push(server);
      const addr = await server.start();

      const client = new WsHarnessClient({ wsUrl: addr.wsUrl });
      await client.connect();

      const health = await client.getHealth();
      expect(health).toEqual({ ok: true, sandboxMode: "local" });

      const ack = await client.sendCommand({
        type: "session.create",
        workspaceRoot,
      });
      expect(ack.type).toBe("ack");
      if (ack.type === "ack" && ack.sessionId !== undefined) {
        const metrics = await client.getMetrics(ack.sessionId);
        expect(metrics.sessionId).toBe(ack.sessionId);
      }

      await expect(
        client.sendCommand({
          type: "turn.send",
          sessionId: createSessionId(),
          content: "missing session",
        }),
      ).rejects.toThrow();

      await client.close();
    });
  });

  describe("runCliRepl E2E", () => {
    it("runs /auth set, /model, tool prompt with permission approval, /verify quick, /trace, /compact, and /exit", async () => {
      const { dataDir, workspaceRoot } = await createTempEnv();
      await fs.mkdir(path.join(workspaceRoot, ".harness"), { recursive: true });
      await fs.writeFile(
        path.join(workspaceRoot, ".harness", "verify.json"),
        JSON.stringify({
          autoDetectGates: false,
          runIndependentReview: false,
          gates: [
            {
              name: "smoke-check",
              kind: "lint",
              command: 'node -e "process.exit(0)"',
            },
          ],
        }),
        "utf8",
      );

      const toolCallId = createToolCallId();
      const adapter = createFakeAdapter((_request, idx) => {
        if (idx === 0) {
          return {
            message: {
              id: createId("msg"),
              role: "assistant",
              createdAt: new Date().toISOString(),
              parts: [
                {
                  type: "tool_call",
                  toolCallId,
                  toolName: "write_file",
                  input: {
                    path: "greeting.txt",
                    content: "hello from harness cli\n",
                  },
                },
              ],
            },
            finishReason: "tool_calls",
            usage: { inputTokens: 15, outputTokens: 10, totalTokens: 25, estimatedCostUsd: 0.001 },
          };
        }
        return {
          message: {
            id: createId("msg"),
            role: "assistant",
            createdAt: new Date().toISOString(),
            parts: [{ type: "text", text: "Created greeting.txt successfully." }],
          },
          finishReason: "stop",
          usage: { inputTokens: 20, outputTokens: 8, totalTokens: 28, estimatedCostUsd: 0.001 },
        };
      });

      const input = new PassThrough();
      const output = new PassThrough();
      const errorOutput = new PassThrough();
      const outChunks: string[] = [];
      const errChunks: string[] = [];
      output.on("data", (chunk: Buffer) => outChunks.push(chunk.toString("utf8")));
      errorOutput.on("data", (chunk: Buffer) => errChunks.push(chunk.toString("utf8")));

      let activeSessionId: string | undefined;
      const replPromise = runCliRepl({
        workspace: workspaceRoot,
        dataDir,
        noColor: true,
        input,
        output,
        errorOutput,
        runtimeOptions: {
          providerRegistry: createFakeRegistry(adapter),
        },
        onReady: ({ sessionId }) => {
          activeSessionId = sessionId;
        },
      });

      await waitForOutput(outChunks, (txt) => txt.includes("Type /help for commands."));

      input.write("/auth set my-openai openai gpt-4o sk-test-key\n");
      await waitForOutput(outChunks, (txt) => txt.includes('Saved profile "my-openai"'));

      input.write("/model role reviewer my-openai\n");
      await waitForOutput(outChunks, (txt) =>
        txt.includes('Assigned role "reviewer" to profile "my-openai"'),
      );

      const store = new FileConfigStore(path.join(dataDir, "config.json"));
      const savedConfig = await store.read();
      expect(savedConfig.profiles).toHaveLength(1);
      expect(savedConfig.routing.defaultProfileId).toBe("my-openai");
      expect(savedConfig.routing.roles?.reviewer).toBe("my-openai");

      input.write("Write greeting.txt\n");
      await waitForOutput(outChunks, (txt) =>
        txt.includes('Approve tool "write_file"') && txt.includes("[y] allow once"),
      );

      input.write("y\n");
      await waitForOutput(outChunks, (txt) =>
        txt.includes("Created greeting.txt successfully."),
      );

      const written = await fs.readFile(
        path.join(workspaceRoot, "greeting.txt"),
        "utf8",
      );
      expect(written).toBe("hello from harness cli\n");

      input.write("/verify quick\n");
      await waitForOutput(outChunks, (txt) => txt.includes("Verification passed"));

      input.write("/trace\n");
      await waitForOutput(outChunks, (txt) => txt.includes("Trace file:"));

      input.write("/compact\n");
      await waitForOutput(outChunks, (txt) => txt.includes("Compacted"));

      input.write("/exit\n");
      const exitCode = await replPromise;
      expect(exitCode).toBe(0);
      expect(errChunks.join("")).toBe("");

      const traceFile = path.join(dataDir, "traces", `${activeSessionId}.jsonl`);
      const traceStat = await fs.stat(traceFile);
      expect(traceStat.isFile()).toBe(true);
    });

    it("supports --prompt one-shot mode and --serve/--attach mode", async () => {
      const { dataDir, workspaceRoot } = await createTempEnv();
      const adapter = createFakeAdapter(() => ({
        message: {
          id: createId("msg"),
          role: "assistant",
          createdAt: new Date().toISOString(),
          parts: [{ type: "text", text: "One-shot reply" }],
        },
        finishReason: "stop",
        usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
      }));

      const oneShotOut = new PassThrough();
      const oneShotChunks: string[] = [];
      oneShotOut.on("data", (c: Buffer) => oneShotChunks.push(c.toString("utf8")));

      const oneShotExit = await runCliRepl({
        workspace: workspaceRoot,
        dataDir,
        prompt: "hi",
        noColor: true,
        input: new PassThrough(),
        output: oneShotOut,
        errorOutput: new PassThrough(),
        runtimeOptions: {
          providerRegistry: createFakeRegistry(adapter),
        },
      });
      expect(oneShotExit).toBe(0);
      expect(oneShotChunks.join("")).toContain("One-shot reply");

      const serveController = new AbortController();
      const serveOut = new PassThrough();
      const serveChunks: string[] = [];
      serveOut.on("data", (c: Buffer) => serveChunks.push(c.toString("utf8")));
      let serverWsUrl = "";
      const servePromise = runCliRepl({
        serve: true,
        port: 0,
        workspace: workspaceRoot,
        dataDir,
        output: serveOut,
        errorOutput: new PassThrough(),
        signal: serveController.signal,
        runtimeOptions: {
          providerRegistry: createFakeRegistry(adapter),
        },
        onReady: ({ wsUrl }) => {
          serverWsUrl = wsUrl;
        },
      });

      await waitForOutput(
        serveChunks,
        (txt) => txt.includes("Harness server listening") && serverWsUrl.length > 0,
      );

      const attachIn = new PassThrough();
      const attachOut = new PassThrough();
      const attachChunks: string[] = [];
      attachOut.on("data", (c: Buffer) => attachChunks.push(c.toString("utf8")));

      const attachPromise = runCliRepl({
        attach: serverWsUrl,
        workspace: workspaceRoot,
        dataDir,
        noColor: true,
        input: attachIn,
        output: attachOut,
        errorOutput: new PassThrough(),
      });

      await waitForOutput(attachChunks, (txt) => txt.includes("Type /help for commands."));
      attachIn.write("/sandbox status\n");
      await waitForOutput(attachChunks, (txt) => txt.includes("Sandbox mode: local"));
      attachIn.write("/exit\n");

      expect(await attachPromise).toBe(0);
      serveController.abort();
      expect(await servePromise).toBe(0);
    });

    it("supports interactive /auth setup and /model use + /new session switching", async () => {
      const { dataDir, workspaceRoot } = await createTempEnv();
      const adapter = createFakeAdapter(() => ({
        message: {
          id: createId("msg"),
          role: "assistant",
          createdAt: new Date().toISOString(),
          parts: [{ type: "text", text: "ok" }],
        },
        finishReason: "stop",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      }));

      const input = new PassThrough();
      const output = new PassThrough();
      const outChunks: string[] = [];
      output.on("data", (c: Buffer) => outChunks.push(c.toString("utf8")));

      const replPromise = runCliRepl({
        workspace: workspaceRoot,
        dataDir,
        noColor: true,
        input,
        output,
        errorOutput: new PassThrough(),
        runtimeOptions: {
          providerRegistry: createFakeRegistry(adapter),
        },
      });

      await waitForOutput(outChunks, (txt) => txt.includes("Type /help for commands."));

      input.write("/auth\n");
      await waitForOutput(outChunks, (txt) => txt.includes("Profile ID [default]:"));
      input.write("custom-prof\n");
      await waitForOutput(outChunks, (txt) => txt.includes("Provider ("));
      input.write("anthropic\n");
      await waitForOutput(outChunks, (txt) => txt.includes("Model ID:"));
      input.write("claude-sonnet-4-20250514\n");
      await waitForOutput(outChunks, (txt) => txt.includes("Base URL"));
      input.write("\n");
      await waitForOutput(outChunks, (txt) => txt.includes("API key or env var"));
      input.write("ANTHROPIC_API_KEY\n");
      await waitForOutput(outChunks, (txt) => txt.includes('Saved profile "custom-prof"'));

      input.write("/model use custom-prof\n");
      await waitForOutput(outChunks, (txt) =>
        txt.includes('Default model profile set to "custom-prof"'),
      );

      input.write("/new Second Session\n");
      await waitForOutput(outChunks, (txt) => txt.includes("Switched to new session"));

      input.write("/exit\n");
      expect(await replPromise).toBe(0);

      const store = new FileConfigStore(path.join(dataDir, "config.json"));
      const config = await store.read();
      expect(config.profiles[0]).toEqual({
        id: "custom-prof",
        provider: "anthropic",
        model: "claude-sonnet-4-20250514",
        apiKey: { type: "env", envVar: "ANTHROPIC_API_KEY" },
      });
    });
  });
});
