import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createEventId,
  createId,
  createSessionId,
  createToolCallId,
  createWorkspaceId,
  ProviderError,
  type AgentRole,
  type CacheStrategy,
  type CanonicalEvent,
  type CanonicalEventType,
  type CanonicalMessage,
  type ContextBuildInput,
  type ContextBuildOutput,
  type ContextManager,
  type EventBus,
  type EventListener,
  type EventStore,
  type ExecutionSandbox,
  type MetricsCollector,
  type MetricsSummary,
  type ModelAdapter,
  type ModelCapabilities,
  type ModelConfig,
  type ModelRequest,
  type ModelResponse,
  type ModelToolSpec,
  type PermissionPolicy,
  type PermissionRequest,
  type PermissionResolution,
  type PermissionRule,
  type ProviderRegistry,
  type SandboxExecOptions,
  type SandboxExecResult,
  type SessionId,
  type StreamChunk,
  type ToolDefinition,
  type ToolRegistry,
  type TraceSink,
  type Verifier,
  type VerifyGateConfig,
  type VerifyGateResult,
  type VerifyRunResult,
  type WorkspaceAcquireOptions,
  type WorkspaceHandle,
  type WorkspaceProvider,
} from "@harness/contracts";
import {
  AgentLoop,
  createSpawnSubagentTool,
  SessionEventEmitter,
  SessionManager,
  SubagentRunner,
  ToolDispatcher,
} from "../src/index.js";

class InMemoryEventStore implements EventStore {
  private readonly store = new Map<SessionId, CanonicalEvent[]>();

  async append(event: CanonicalEvent): Promise<void> {
    if (event.ephemeral === true) {
      return;
    }
    const list = this.store.get(event.sessionId) ?? [];
    list.push(event);
    this.store.set(event.sessionId, list);
  }

  async readSession(
    sessionId: SessionId,
    options?: { fromSeq?: number; includeEphemeral?: boolean },
  ): Promise<CanonicalEvent[]> {
    const events = this.store.get(sessionId) ?? [];
    const fromSeq = options?.fromSeq;
    const includeEphemeral = options?.includeEphemeral ?? false;
    return events
      .filter((e) => (fromSeq !== undefined ? e.seq >= fromSeq : true))
      .filter((e) => (includeEphemeral ? true : e.ephemeral !== true))
      .sort((a, b) => a.seq - b.seq);
  }

  async listSessions(): Promise<SessionId[]> {
    return [...this.store.keys()];
  }

  async getLastSeq(sessionId: SessionId): Promise<number> {
    const events = this.store.get(sessionId) ?? [];
    if (events.length === 0) {
      return -1;
    }
    return events.reduce((max, e) => (e.seq > max ? e.seq : max), -1);
  }
}

class InMemoryEventBus implements EventBus {
  readonly emitted: CanonicalEvent[] = [];
  private readonly listeners = new Set<EventListener>();
  private readonly typedListeners = new Map<
    CanonicalEventType,
    Set<(event: CanonicalEvent) => void | Promise<void>>
  >();

  async emit(event: CanonicalEvent): Promise<void> {
    this.emitted.push(event);
    for (const listener of this.listeners) {
      await listener(event);
    }
    const typed = this.typedListeners.get(event.type);
    if (typed) {
      for (const listener of typed) {
        await listener(event);
      }
    }
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  subscribeType<T extends CanonicalEventType>(
    type: T,
    listener: (
      event: Extract<CanonicalEvent, { type: T }>,
    ) => void | Promise<void>,
  ): () => void {
    const set =
      this.typedListeners.get(type) ??
      new Set<(event: CanonicalEvent) => void | Promise<void>>();
    const wrapped = listener as (event: CanonicalEvent) => void | Promise<void>;
    set.add(wrapped);
    this.typedListeners.set(type, set);
    return () => set.delete(wrapped);
  }
}

class FakeToolRegistry implements ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  register<TInput>(tool: ToolDefinition<TInput>): void {
    this.tools.set(tool.name, tool as unknown as ToolDefinition);
  }

  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  list(filter?: {
    source?: ToolDefinition["source"];
    riskLevel?: ToolDefinition["riskLevel"];
  }): ToolDefinition[] {
    return [...this.tools.values()].filter((tool) => {
      if (filter?.source !== undefined && tool.source !== filter.source) {
        return false;
      }
      if (
        filter?.riskLevel !== undefined &&
        tool.riskLevel !== filter.riskLevel
      ) {
        return false;
      }
      return true;
    });
  }

  toModelToolSpecs(): ModelToolSpec[] {
    return [...this.tools.values()].map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputJsonSchema: tool.inputJsonSchema ?? { type: "object" },
      ...(tool.cacheHint !== undefined ? { cacheHint: tool.cacheHint } : {}),
    }));
  }
}

class FakePermissionPolicy implements PermissionPolicy {
  private readonly staticRules: PermissionRule[];
  readonly sessionRules: PermissionRule[] = [];

  constructor(rules: readonly PermissionRule[] = []) {
    this.staticRules = [...rules];
  }

  async evaluate(request: PermissionRequest): Promise<PermissionResolution> {
    const allRules = [...this.sessionRules].reverse().concat(this.staticRules);
    for (const rule of allRules) {
      if (rule.toolPattern === request.toolName || rule.toolPattern === "*") {
        if (
          rule.riskLevels !== undefined &&
          !rule.riskLevels.includes(request.riskLevel)
        ) {
          continue;
        }
        if (
          rule.commandPatterns !== undefined &&
          request.command !== undefined &&
          !rule.commandPatterns.includes(request.command)
        ) {
          continue;
        }
        return {
          decision: rule.action,
          ...(rule.action === "allow"
            ? { approved: true }
            : rule.action === "deny"
              ? { approved: false }
              : {}),
          ruleId: rule.id,
          ...(rule.reason !== undefined ? { reason: rule.reason } : {}),
        };
      }
    }

    if (request.riskLevel === "read") {
      return { decision: "allow", approved: true };
    }
    return {
      decision: "ask",
      reason: `Approval needed for ${request.toolName}`,
    };
  }

  addSessionRule(rule: PermissionRule): void {
    this.sessionRules.push(rule);
  }

  resolvePath(targetPath: string, workspaceRoot: string): string {
    return path.resolve(workspaceRoot, targetPath);
  }
}

class FakeSandbox implements ExecutionSandbox {
  readonly mode = "local" as const;
  readonly files = new Map<string, string>();
  readonly execCalls: Array<{ command: string; options?: SandboxExecOptions }> =
    [];

  async exec(
    command: string,
    options?: SandboxExecOptions,
  ): Promise<SandboxExecResult> {
    this.execCalls.push({ command, options });
    return {
      exitCode: 0,
      stdout: `executed: ${command}`,
      stderr: "",
      durationMs: 5,
    };
  }

  async readFile(targetPath: string): Promise<string> {
    const content = this.files.get(targetPath);
    if (content === undefined) {
      throw new Error(`File not found: ${targetPath}`);
    }
    return content;
  }

  async writeFile(targetPath: string, content: string): Promise<void> {
    this.files.set(targetPath, content);
  }

  async exists(targetPath: string): Promise<boolean> {
    return this.files.has(targetPath);
  }
}

class FakeContextManager implements ContextManager {
  readonly name = "fake-context";
  lastBuildInput?: ContextBuildInput;
  compactTriggerCount = 3;

  async buildContext(input: ContextBuildInput): Promise<ContextBuildOutput> {
    this.lastBuildInput = input;
    const messages = this.reconstructMessages(input.events);

    const strategyHint = input.cacheStrategy?.planHints({
      system: input.systemPrompt,
      messages,
      toolCount: input.toolCount ?? 0,
    });

    const compactThreshold = input.budget.maxContextTokens <= 500 ? 2 : 9999;
    const compacted = messages.length > compactThreshold;
    const selected = compacted ? messages.slice(-compactThreshold) : messages;

    return {
      system: input.systemPrompt,
      ...(strategyHint?.attachSystemHint !== undefined
        ? { systemCacheHint: strategyHint.attachSystemHint }
        : {}),
      messages: selected,
      estimatedInputTokens: selected.length * 100,
      compacted,
      droppedEventCount: compacted ? messages.length - selected.length : 0,
    };
  }

  async compact(
    events: readonly CanonicalEvent[],
  ): Promise<{
    summaryMessage: CanonicalMessage;
    keptFromSeq: number;
    beforeTokens: number;
    afterTokens: number;
  }> {
    const sorted = [...events].sort((a, b) => a.seq - b.seq);
    const keepSlice = sorted.slice(-1);
    const keptFromSeq = keepSlice[0]?.seq ?? 0;
    const droppedCount = sorted.filter(
      (e) =>
        e.seq < keptFromSeq &&
        (e.type === "user.message" ||
          e.type === "llm.completed" ||
          e.type === "tool.completed"),
    ).length;

    return {
      summaryMessage: {
        id: createId("msg"),
        role: "user",
        createdAt: new Date().toISOString(),
        parts: [{ type: "text", text: "Compacted summary" }],
        metadata: {
          compactedSummary: true,
          droppedMessageCount: droppedCount,
        },
      },
      keptFromSeq,
      beforeTokens: sorted.length * 100,
      afterTokens: 150,
    };
  }

  private reconstructMessages(
    events: readonly CanonicalEvent[],
  ): CanonicalMessage[] {
    const sorted = [...events].sort((a, b) => a.seq - b.seq);
    const messages: CanonicalMessage[] = [];

    for (const event of sorted) {
      if (event.type === "user.message" || event.type === "llm.completed") {
        messages.push(event.message);
      } else if (event.type === "tool.completed") {
        messages.push({
          id: `msg_${event.eventId}`,
          role: "tool",
          createdAt: event.timestamp,
          parts: [
            {
              type: "tool_result",
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              content: event.content,
              isError: !event.ok,
            },
          ],
        });
      } else if (event.type === "context.compacted") {
        const kept =
          event.keptFromSeq !== undefined
            ? messages.filter((_, idx) => idx >= messages.length - 1)
            : [];
        messages.length = 0;
        if (event.summaryMessage) {
          messages.push(event.summaryMessage);
        }
        messages.push(...kept);
      }
    }
    return messages;
  }
}

type ScriptedStep =
  | { kind: "stream"; chunks: StreamChunk[]; onRequest?: (req: ModelRequest) => void }
  | { kind: "generate"; response: ModelResponse; onRequest?: (req: ModelRequest) => void }
  | { kind: "throw"; error: unknown };

class FakeModelAdapter implements ModelAdapter {
  readonly id: string;
  readonly provider = "openai" as const;
  readonly model: string;
  readonly capabilities: ModelCapabilities;
  readonly requests: ModelRequest[] = [];
  private readonly steps: ScriptedStep[];
  private cursor = 0;

  constructor(
    id: string,
    steps: ScriptedStep[],
    options?: { streaming?: boolean; model?: string },
  ) {
    this.id = id;
    this.model = options?.model ?? "fake-gpt";
    this.steps = steps;
    this.capabilities = {
      streaming: options?.streaming ?? true,
      tools: true,
      reasoning: true,
      promptCaching: true,
      maxContextTokens: 128_000,
    };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    const step = this.steps[this.cursor++];
    if (!step) {
      throw new Error("No more scripted steps");
    }
    if (step.kind === "throw") {
      throw step.error;
    }
    step.onRequest?.(request);
    if (step.kind === "generate") {
      return step.response;
    }
    return {
      message: {
        id: createId("msg"),
        role: "assistant",
        createdAt: new Date().toISOString(),
        parts: [{ type: "text", text: "fallback generated" }],
      },
      finishReason: "stop",
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    };
  }

  async *stream(request: ModelRequest): AsyncIterable<StreamChunk> {
    this.requests.push(request);
    const step = this.steps[this.cursor++];
    if (!step) {
      throw new Error("No more scripted steps");
    }
    if (step.kind === "throw") {
      throw step.error;
    }
    step.onRequest?.(request);
    if (step.kind !== "stream") {
      yield { type: "text_delta", delta: "streamed" };
      yield {
        type: "finish",
        finishReason: step.response.finishReason,
        usage: step.response.usage,
      };
      return;
    }
    for (const chunk of step.chunks) {
      if (request.signal?.aborted) {
        const abortErr = new Error("Aborted");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      yield chunk;
    }
  }
}

class FakeProviderRegistry implements ProviderRegistry {
  private readonly adapters = new Map<string, ModelAdapter>();
  private readonly roleMap = new Map<AgentRole, string>();
  private readonly defaultId: string;

  constructor(
    defaultId: string,
    adapters: ModelAdapter[],
    roleMap?: Partial<Record<AgentRole, string>>,
  ) {
    this.defaultId = defaultId;
    for (const adapter of adapters) {
      this.adapters.set(adapter.id, adapter);
    }
    if (roleMap) {
      for (const [role, id] of Object.entries(roleMap)) {
        if (id) {
          this.roleMap.set(role as AgentRole, id);
        }
      }
    }
  }

  async getAdapter(profileId: string): Promise<ModelAdapter> {
    const adapter = this.adapters.get(profileId);
    if (!adapter) {
      throw new Error(`Unknown model profile: ${profileId}`);
    }
    return adapter;
  }

  async getAdapterForRole(role: AgentRole): Promise<ModelAdapter> {
    const id = this.roleMap.get(role) ?? this.defaultId;
    return this.getAdapter(id);
  }

  listProfiles(): ModelConfig[] {
    return [...this.adapters.values()].map((a) => ({
      id: a.id,
      provider: a.provider,
      model: a.model,
    }));
  }

  resolveModelConfig(role: AgentRole): ModelConfig {
    const id = this.roleMap.get(role) ?? this.defaultId;
    const adapter = this.adapters.get(id)!;
    return {
      id: adapter.id,
      provider: adapter.provider,
      model: adapter.model,
    };
  }
}

function assertToolCallPairingInvariant(events: readonly CanonicalEvent[]): void {
  const toolCallIds = new Set<string>();
  const completedIds = new Set<string>();

  for (const event of events) {
    if (event.type === "llm.completed") {
      for (const part of event.message.parts) {
        if (part.type === "tool_call") {
          toolCallIds.add(part.toolCallId);
        }
      }
    } else if (event.type === "tool.completed") {
      completedIds.add(event.toolCallId);
    }
  }

  for (const id of toolCallIds) {
    expect(completedIds.has(id)).toBe(true);
  }
}

function createEchoReadTool(): ToolDefinition<{ path: string }> {
  return {
    name: "read_file",
    description: "Reads a file from the sandbox",
    source: "builtin",
    riskLevel: "read",
    inputSchema: z.object({ path: z.string().min(1) }),
    inputJsonSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
    async execute(input, ctx) {
      const content = await ctx.sandbox.readFile(input.path);
      return { content };
    },
  };
}

function createWriteTool(): ToolDefinition<{ path: string; content: string }> {
  return {
    name: "write_file",
    description: "Writes a file in the sandbox",
    source: "builtin",
    riskLevel: "write",
    inputSchema: z.object({
      path: z.string().min(1),
      content: z.string(),
    }),
    async execute(input, ctx) {
      await ctx.sandbox.writeFile(input.path, input.content);
      return { content: `wrote ${input.path}` };
    },
  };
}

function createRunCommandTool(): ToolDefinition<{ command: string }> {
  return {
    name: "run_command",
    description: "Runs a shell command",
    source: "builtin",
    riskLevel: "execute",
    inputSchema: z.object({ command: z.string().min(1) }),
    async execute(input, ctx) {
      const res = await ctx.sandbox.exec(input.command, {
        cwd: ctx.workspaceRoot,
        signal: ctx.signal,
      });
      return { content: res.stdout, isError: res.exitCode !== 0 };
    },
  };
}

describe("@harness/core", () => {
  it("SessionEventEmitter assigns monotonic seq, persists non-ephemeral events, and skips EventStore for ephemeral events", async () => {
    const eventStore = new InMemoryEventStore();
    const eventBus = new InMemoryEventBus();
    const recorded: CanonicalEvent[] = [];
    const traced: CanonicalEvent[] = [];

    const metricsCollector: MetricsCollector = {
      record: (e) => recorded.push(e),
      getSummary: (sessionId): MetricsSummary => ({
        sessionId,
        totalLlmCalls: 0,
        totalToolCalls: 0,
        failedToolCalls: 0,
        verifyRuns: 0,
        compactionCount: 0,
        totalDurationMs: 0,
        tokens: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 0,
          estimatedCostUsd: 0,
        },
        byRole: {},
      }),
      reset: () => undefined,
    };

    const traceSink: TraceSink = {
      write: async (e) => {
        traced.push(e);
      },
    };

    const sessionId = createSessionId();
    // Seed an existing event at seq 4 so lazy init starts at 5.
    await eventStore.append({
      eventId: createEventId(),
      seq: 4,
      sessionId,
      timestamp: new Date().toISOString(),
      type: "session.created",
      workspaceRoot: "/repo",
    });

    const emitter = new SessionEventEmitter({
      eventStore,
      eventBus,
      metricsCollector,
      traceSink,
    });

    await Promise.all([
      emitter.emit({
        type: "llm.delta",
        sessionId,
        ephemeral: true,
        chunk: { type: "text_delta", delta: "hi" },
      }),
      emitter.emit({
        type: "user.message",
        sessionId,
        message: {
          id: createId("msg"),
          role: "user",
          createdAt: new Date().toISOString(),
          parts: [{ type: "text", text: "hello" }],
        },
      }),
      emitter.emit({
        type: "turn.started",
        sessionId,
        role: "coder",
      }),
    ]);

    const stored = await eventStore.readSession(sessionId);
    expect(stored.map((e) => [e.type, e.seq])).toEqual([
      ["session.created", 4],
      ["user.message", 6],
      ["turn.started", 7],
    ]);

    // Bus received ephemeral + persisted events in monotonic seq order.
    expect(eventBus.emitted.map((e) => [e.type, e.seq])).toEqual([
      ["llm.delta", 5],
      ["user.message", 6],
      ["turn.started", 7],
    ]);
    expect(recorded.map((e) => e.type)).toEqual(["user.message", "turn.started"]);
    expect(traced.map((e) => e.type)).toEqual(["user.message", "turn.started"]);
  });

  it("AgentLoop runs a streaming multi-step tool loop with reasoning, text, cacheStrategy, and paired tool events", async () => {
    const eventStore = new InMemoryEventStore();
    const eventBus = new InMemoryEventBus();
    const emitter = new SessionEventEmitter({ eventStore, eventBus });
    const toolRegistry = new FakeToolRegistry();
    toolRegistry.register(createEchoReadTool());

    const sandbox = new FakeSandbox();
    await sandbox.writeFile("README.md", "Harness Core");

    const callId = createToolCallId();
    const adapter = new FakeModelAdapter("coder-default", [
      {
        kind: "stream",
        chunks: [
          { type: "reasoning_delta", delta: "I should read " },
          { type: "reasoning_delta", delta: "README.md." },
          { type: "tool_call_start", toolCallId: callId, toolName: "read_file" },
          { type: "tool_call_delta", toolCallId: callId, delta: '{"path":"README' },
          { type: "tool_call_delta", toolCallId: callId, delta: '.md"}' },
          {
            type: "tool_call_complete",
            toolCallId: callId,
            toolName: "read_file",
            input: { path: "README.md" },
          },
          {
            type: "finish",
            finishReason: "tool_calls",
            usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
          },
        ],
      },
      {
        kind: "stream",
        chunks: [
          { type: "text_delta", delta: "The file says " },
          { type: "text_delta", delta: "Harness Core." },
          {
            type: "finish",
            finishReason: "stop",
            usage: { inputTokens: 150, outputTokens: 15, totalTokens: 165 },
          },
        ],
      },
    ]);

    const providerRegistry = new FakeProviderRegistry("coder-default", [adapter]);
    const permissionPolicy = new FakePermissionPolicy();
    const toolDispatcher = new ToolDispatcher({
      toolRegistry,
      permissionPolicy,
    });
    const contextManager = new FakeContextManager();
    const cacheStrategy: CacheStrategy = {
      name: "test-cache",
      planHints: () => ({
        attachSystemHint: { scope: "system", ttl: "5m" },
      }),
    };

    const agentLoop = new AgentLoop({
      providerRegistry,
      toolRegistry,
      toolDispatcher,
      contextManager,
      eventStore,
      emitter,
      defaultCacheStrategy: cacheStrategy,
    });

    const sessionId = createSessionId();
    const result = await agentLoop.runTurn({
      sessionId,
      workspaceRoot: "/workspace",
      sandbox,
      content: "Read README.md",
    });

    expect(result.steps).toBe(2);
    expect(result.finishReason).toBe("stop");
    expect(result.usage).toEqual({
      inputTokens: 250,
      outputTokens: 35,
      totalTokens: 285,
    });
    expect(result.finalMessage?.parts).toEqual([
      { type: "text", text: "The file says Harness Core." },
    ]);

    // Step 2 received the tool result in reconstructed context + cache hint.
    expect(adapter.requests).toHaveLength(2);
    expect(adapter.requests[0]?.systemCacheHint).toEqual({
      scope: "system",
      ttl: "5m",
    });
    expect(
      adapter.requests[1]?.messages.some(
        (m) =>
          m.role === "tool" &&
          m.parts.some(
            (p) => p.type === "tool_result" && p.content === "Harness Core",
          ),
      ),
    ).toBe(true);

    // Ephemeral llm.delta chunks were emitted on bus, not persisted in EventStore.
    const deltaEvents = eventBus.emitted.filter((e) => e.type === "llm.delta");
    expect(deltaEvents.length).toBeGreaterThanOrEqual(8);

    const stored = await eventStore.readSession(sessionId);
    expect(stored.some((e) => e.type === "llm.delta")).toBe(false);
    assertToolCallPairingInvariant(stored);
  });

  it("AgentLoop supports modelProfileId override and non-streaming generate() fallback", async () => {
    const eventStore = new InMemoryEventStore();
    const eventBus = new InMemoryEventBus();
    const emitter = new SessionEventEmitter({ eventStore, eventBus });
    const toolRegistry = new FakeToolRegistry();
    const sandbox = new FakeSandbox();

    const defaultAdapter = new FakeModelAdapter("default", []);
    const overrideAdapter = new FakeModelAdapter(
      "custom-non-stream",
      [
        {
          kind: "generate",
          response: {
            message: {
              id: createId("msg"),
              role: "assistant",
              createdAt: new Date().toISOString(),
              parts: [{ type: "text", text: "generated response" }],
            },
            finishReason: "stop",
            usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 },
          },
        },
      ],
      { streaming: false },
    );

    const providerRegistry = new FakeProviderRegistry("default", [
      defaultAdapter,
      overrideAdapter,
    ]);
    const agentLoop = new AgentLoop({
      providerRegistry,
      toolRegistry,
      toolDispatcher: new ToolDispatcher({
        toolRegistry,
        permissionPolicy: new FakePermissionPolicy(),
      }),
      contextManager: new FakeContextManager(),
      eventStore,
      emitter,
    });

    const result = await agentLoop.runTurn({
      sessionId: createSessionId(),
      workspaceRoot: "/workspace",
      sandbox,
      modelProfileId: "custom-non-stream",
      content: "Hello",
    });

    expect(result.finishReason).toBe("stop");
    expect(overrideAdapter.requests).toHaveLength(1);
    expect(defaultAdapter.requests).toHaveLength(0);
    expect(result.finalMessage?.parts).toEqual([
      { type: "text", text: "generated response" },
    ]);
  });

  it("ToolDispatcher enforces allow, ask (approve + rememberForSession + deny), and deny policies while preserving paired tool.completed", async () => {
    const eventStore = new InMemoryEventStore();
    const eventBus = new InMemoryEventBus();
    const emitter = new SessionEventEmitter({ eventStore, eventBus });
    const toolRegistry = new FakeToolRegistry();
    toolRegistry.register(createEchoReadTool());
    toolRegistry.register(createWriteTool());
    toolRegistry.register(createRunCommandTool());

    const sandbox = new FakeSandbox();
    await sandbox.writeFile("a.txt", "alpha");

    const policy = new FakePermissionPolicy([
      {
        id: "deny-rm",
        toolPattern: "run_command",
        action: "deny",
        commandPatterns: ["rm -rf /"],
        reason: "Destructive command blocked",
      },
    ]);

    const promptMock = vi
      .fn<
        (req: PermissionRequest) => Promise<{
          approved: boolean;
          rememberForSession?: boolean;
          reason?: string;
        }>
      >()
      // 1st ask: write_file approved + remembered
      .mockResolvedValueOnce({
        approved: true,
        rememberForSession: true,
      })
      // 2nd ask: run_command denied by user
      .mockResolvedValueOnce({
        approved: false,
        reason: "User declined command",
      });

    const dispatcher = new ToolDispatcher({
      toolRegistry,
      permissionPolicy: policy,
      promptHandler: promptMock,
    });

    const sessionId = createSessionId();
    const ctx = {
      sessionId,
      workspaceRoot: "/workspace",
      sandbox,
      emitter,
    };

    // 1. "allow" (read)
    const r1 = await dispatcher.dispatch(
      {
        type: "tool_call",
        toolCallId: createToolCallId(),
        toolName: "read_file",
        input: { path: "a.txt" },
      },
      ctx,
    );
    expect(r1.isError).toBe(false);
    expect(r1.content).toBe("alpha");

    // 2. "ask" -> approve + rememberForSession
    const r2 = await dispatcher.dispatch(
      {
        type: "tool_call",
        toolCallId: createToolCallId(),
        toolName: "write_file",
        input: { path: "b.txt", content: "beta" },
      },
      ctx,
    );
    expect(r2.isError).toBe(false);
    expect(await sandbox.readFile("b.txt")).toBe("beta");
    expect(promptMock).toHaveBeenCalledTimes(1);

    // 3. Subsequent write_file should now auto-allow via session rule without prompting again
    const r3 = await dispatcher.dispatch(
      {
        type: "tool_call",
        toolCallId: createToolCallId(),
        toolName: "write_file",
        input: { path: "c.txt", content: "gamma" },
      },
      ctx,
    );
    expect(r3.isError).toBe(false);
    expect(promptMock).toHaveBeenCalledTimes(1);

    // 4. "ask" -> denied by user
    const r4 = await dispatcher.dispatch(
      {
        type: "tool_call",
        toolCallId: createToolCallId(),
        toolName: "run_command",
        input: { command: "npm publish" },
      },
      ctx,
    );
    expect(r4.isError).toBe(true);
    expect(r4.content).toContain("User declined command");
    expect(promptMock).toHaveBeenCalledTimes(2);
    expect(promptMock.mock.calls[1]?.[0].command).toBe("npm publish");

    // 5. "deny" by static policy rule
    const r5 = await dispatcher.dispatch(
      {
        type: "tool_call",
        toolCallId: createToolCallId(),
        toolName: "run_command",
        input: { command: "rm -rf /" },
      },
      ctx,
    );
    expect(r5.isError).toBe(true);
    expect(r5.content).toContain("Destructive command blocked");
    expect(promptMock).toHaveBeenCalledTimes(2);

    const events = await eventStore.readSession(sessionId);
    const completed = events.filter((e) => e.type === "tool.completed");
    expect(completed).toHaveLength(5);
  });

  it("recovers from invalid tool input, unknown tools, and throwing tools without leaving unpaired tool_calls", async () => {
    const eventStore = new InMemoryEventStore();
    const eventBus = new InMemoryEventBus();
    const emitter = new SessionEventEmitter({ eventStore, eventBus });
    const toolRegistry = new FakeToolRegistry();
    toolRegistry.register(createEchoReadTool());
    toolRegistry.register({
      name: "boom",
      description: "Throws an error",
      source: "builtin",
      riskLevel: "read",
      inputSchema: z.object({}),
      async execute() {
        throw new Error("unexpected kaboom");
      },
    });

    const c1 = createToolCallId();
    const c2 = createToolCallId();
    const c3 = createToolCallId();

    const adapter = new FakeModelAdapter("coder", [
      {
        kind: "stream",
        chunks: [
          {
            type: "tool_call_complete",
            toolCallId: c1,
            toolName: "read_file",
            input: { wrongField: 123 },
          },
          {
            type: "tool_call_complete",
            toolCallId: c2,
            toolName: "missing_tool",
            input: {},
          },
          {
            type: "tool_call_complete",
            toolCallId: c3,
            toolName: "boom",
            input: {},
          },
          {
            type: "finish",
            finishReason: "tool_calls",
            usage: { inputTokens: 50, outputTokens: 20, totalTokens: 70 },
          },
        ],
      },
      {
        kind: "stream",
        chunks: [
          { type: "text_delta", delta: "Recovered after errors." },
          {
            type: "finish",
            finishReason: "stop",
            usage: { inputTokens: 80, outputTokens: 10, totalTokens: 90 },
          },
        ],
      },
    ]);

    const loop = new AgentLoop({
      providerRegistry: new FakeProviderRegistry("coder", [adapter]),
      toolRegistry,
      toolDispatcher: new ToolDispatcher({
        toolRegistry,
        permissionPolicy: new FakePermissionPolicy(),
      }),
      contextManager: new FakeContextManager(),
      eventStore,
      emitter,
    });

    const sessionId = createSessionId();
    const result = await loop.runTurn({
      sessionId,
      workspaceRoot: "/workspace",
      sandbox: new FakeSandbox(),
      content: "Try bad tools",
    });

    expect(result.finishReason).toBe("stop");
    expect(result.steps).toBe(2);

    const events = await eventStore.readSession(sessionId);
    assertToolCallPairingInvariant(events);

    const completed = events.filter((e) => e.type === "tool.completed");
    expect(completed).toHaveLength(3);
    expect(completed.every((e) => e.type === "tool.completed" && !e.ok)).toBe(
      true,
    );
  });

  it("handles AbortSignal during turn execution and emits error on unrecovered provider failure", async () => {
    const eventStore = new InMemoryEventStore();
    const eventBus = new InMemoryEventBus();
    const emitter = new SessionEventEmitter({ eventStore, eventBus });
    const toolRegistry = new FakeToolRegistry();
    const abortController = new AbortController();

    toolRegistry.register({
      name: "abort_trigger",
      description: "Aborts the active signal",
      source: "builtin",
      riskLevel: "read",
      inputSchema: z.object({}),
      async execute() {
        abortController.abort("user cancelled");
        return { content: "done before abort" };
      },
    });

    const callId = createToolCallId();
    const adapter = new FakeModelAdapter("coder", [
      {
        kind: "stream",
        chunks: [
          {
            type: "tool_call_complete",
            toolCallId: callId,
            toolName: "abort_trigger",
            input: {},
          },
          {
            type: "finish",
            finishReason: "tool_calls",
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          },
        ],
      },
      {
        kind: "stream",
        chunks: [{ type: "text_delta", delta: "should never reach step 2" }],
      },
    ]);

    const loop = new AgentLoop({
      providerRegistry: new FakeProviderRegistry("coder", [adapter]),
      toolRegistry,
      toolDispatcher: new ToolDispatcher({
        toolRegistry,
        permissionPolicy: new FakePermissionPolicy(),
      }),
      contextManager: new FakeContextManager(),
      eventStore,
      emitter,
    });

    const sessionId = createSessionId();
    const abortedResult = await loop.runTurn({
      sessionId,
      workspaceRoot: "/workspace",
      sandbox: new FakeSandbox(),
      content: "Run and abort",
      signal: abortController.signal,
    });

    expect(abortedResult.finishReason).toBe("aborted");
    expect(abortedResult.steps).toBe(1);
    const events = await eventStore.readSession(sessionId);
    assertToolCallPairingInvariant(events);

    // Unrecovered failure emits `error` event and rethrows
    const failingAdapter = new FakeModelAdapter("failing", [
      { kind: "throw", error: new ProviderError("Upstream 500") },
    ]);
    const failingLoop = new AgentLoop({
      providerRegistry: new FakeProviderRegistry("failing", [failingAdapter]),
      toolRegistry,
      toolDispatcher: new ToolDispatcher({
        toolRegistry,
        permissionPolicy: new FakePermissionPolicy(),
      }),
      contextManager: new FakeContextManager(),
      eventStore,
      emitter,
    });

    const errSessionId = createSessionId();
    await expect(
      failingLoop.runTurn({
        sessionId: errSessionId,
        workspaceRoot: "/workspace",
        sandbox: new FakeSandbox(),
        content: "Trigger failure",
      }),
    ).rejects.toThrow("Upstream 500");

    const errEvents = await eventStore.readSession(errSessionId);
    expect(errEvents.some((e) => e.type === "error" && e.fatal === true)).toBe(
      true,
    );
  });

  it("SessionManager manages lifecycle, compaction trigger, abortRun, and Verifier delegation", async () => {
    const eventStore = new InMemoryEventStore();
    const eventBus = new InMemoryEventBus();
    const emitter = new SessionEventEmitter({ eventStore, eventBus });
    const toolRegistry = new FakeToolRegistry();
    const sandbox = new FakeSandbox();
    const contextManager = new FakeContextManager();

    let releaseSlowTurn!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlowTurn = resolve;
    });

    const adapter = new FakeModelAdapter("coder", [
      {
        kind: "stream",
        chunks: [
          { type: "text_delta", delta: "First reply" },
          {
            type: "finish",
            finishReason: "stop",
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          },
        ],
      },
      {
        kind: "stream",
        chunks: [
          { type: "text_delta", delta: "Second reply" },
          {
            type: "finish",
            finishReason: "stop",
            usage: { inputTokens: 15, outputTokens: 5, totalTokens: 20 },
          },
        ],
      },
    ]);

    const slowTool: ToolDefinition<Record<string, unknown>> = {
      name: "wait_gate",
      description: "Waits on promise",
      source: "builtin",
      riskLevel: "read",
      inputSchema: z.object({}),
      async execute() {
        await slowGate;
        return { content: "released" };
      },
    };
    toolRegistry.register(slowTool);

    const verifierVerifyMock = vi.fn(
      async (
        opts: Parameters<Verifier["verify"]>[0],
      ): Promise<VerifyRunResult> => ({
        passed: true,
        mode: opts.config?.mode ?? "standard",
        iterations: 1,
        maxIterations: 3,
        phase: "passed",
        gateResults: [] as VerifyGateResult[],
        issues: [],
        durationMs: 25,
      }),
    );
    const verifier: Verifier = {
      detectGates: async (): Promise<VerifyGateConfig[]> => [],
      runGates: async () => [],
      verify: verifierVerifyMock,
    };

    const agentLoop = new AgentLoop({
      providerRegistry: new FakeProviderRegistry("coder", [adapter]),
      toolRegistry,
      toolDispatcher: new ToolDispatcher({
        toolRegistry,
        permissionPolicy: new FakePermissionPolicy(),
      }),
      contextManager,
      eventStore,
      emitter,
    });

    const manager = new SessionManager({
      eventStore,
      emitter,
      agentLoop,
      contextManager,
      defaultSandbox: sandbox,
      verifier,
      defaultBudget: {
        maxContextTokens: 400,
        reservedOutputTokens: 100,
        compactionTriggerRatio: 0.8,
      },
    });

    const summary = await manager.createSession({
      workspaceRoot: "/project",
      title: "Feature X",
    });
    expect(summary.workspaceRoot).toBe("/project");
    expect(summary.title).toBe("Feature X");

    await manager.sendTurn({
      sessionId: summary.sessionId,
      content: "Implement Feature X",
    });
    await manager.sendTurn({
      sessionId: summary.sessionId,
      content: "Add edge cases",
    });

    // ContextManager should have detected compaction threshold under tight budget.
    expect(contextManager.lastBuildInput?.budget.maxContextTokens).toBe(400);
    expect((await contextManager.buildContext(contextManager.lastBuildInput!)).compacted).toBe(
      true,
    );

    // Explicit compaction persists context.compacted event.
    const compactedEvent = await manager.compactSession(summary.sessionId);
    expect(compactedEvent.type).toBe("context.compacted");
    expect(compactedEvent.summaryMessage?.metadata?.compactedSummary).toBe(
      true,
    );

    // Listing and history inspection.
    const sessions = await manager.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.sessionId).toBe(summary.sessionId);

    const history = await manager.getHistory(summary.sessionId);
    expect(history.some((e) => e.type === "context.compacted")).toBe(true);

    // Verifier delegation derives latest user goal if omitted.
    const verifyResult = await manager.runVerify({
      sessionId: summary.sessionId,
      mode: "deep",
    });
    expect(verifyResult.passed).toBe(true);
    expect(verifierVerifyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: summary.sessionId,
        workspaceRoot: "/project",
        goal: "Add edge cases",
        config: { mode: "deep" },
      }),
    );

    // Test active run abortRun(sessionId)
    const slowCallId = createToolCallId();
    const slowAdapter = new FakeModelAdapter("coder", [
      {
        kind: "stream",
        chunks: [
          {
            type: "tool_call_complete",
            toolCallId: slowCallId,
            toolName: "wait_gate",
            input: {},
          },
          {
            type: "finish",
            finishReason: "tool_calls",
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          },
        ],
      },
    ]);

    const slowManager = new SessionManager({
      eventStore,
      emitter,
      agentLoop: new AgentLoop({
        providerRegistry: new FakeProviderRegistry("coder", [slowAdapter]),
        toolRegistry,
        toolDispatcher: new ToolDispatcher({
          toolRegistry,
          permissionPolicy: new FakePermissionPolicy(),
        }),
        contextManager,
        eventStore,
        emitter,
      }),
      contextManager,
      defaultSandbox: sandbox,
    });

    const slowSession = await slowManager.createSession({
      workspaceRoot: "/project",
    });
    const inFlight = slowManager.sendTurn({
      sessionId: slowSession.sessionId,
      content: "Wait",
    });

    // Wait a tick until the active run controller is registered
    await new Promise((r) => setTimeout(r, 15));
    expect(slowManager.isRunActive(slowSession.sessionId)).toBe(true);
    expect(slowManager.abortRun(slowSession.sessionId, "stop now")).toBe(true);
    releaseSlowTurn();

    const slowRes = await inFlight;
    expect(slowRes.finishReason).toBe("aborted");
    expect(slowManager.isRunActive(slowSession.sessionId)).toBe(false);
    expect(slowManager.abortRun(slowSession.sessionId)).toBe(false);
  });

  it("SubagentRunner executes direct and git-worktree isolated child turns, computes diff, cleans up in finally, and powers createSpawnSubagentTool", async () => {
    const eventStore = new InMemoryEventStore();
    const eventBus = new InMemoryEventBus();
    const emitter = new SessionEventEmitter({ eventStore, eventBus });
    const toolRegistry = new FakeToolRegistry();
    const contextManager = new FakeContextManager();
    const defaultSandbox = new FakeSandbox();

    const cleanupCalls: string[] = [];
    const diffCalls: string[] = [];
    const acquireCalls: WorkspaceAcquireOptions[] = [];

    const workspaceProvider: WorkspaceProvider = {
      async acquire(opts: WorkspaceAcquireOptions): Promise<WorkspaceHandle> {
        acquireCalls.push(opts);
        const mode = opts.mode ?? "direct";
        const id = createWorkspaceId();
        const rootDir =
          mode === "git-worktree"
            ? path.join(opts.baseRootDir, ".worktrees", id)
            : opts.baseRootDir;
        return {
          id,
          mode,
          rootDir,
          baseRootDir: opts.baseRootDir,
          ...(mode === "git-worktree"
            ? { branchName: opts.branchName ?? `sub/${id}` }
            : {}),
          async cleanup() {
            cleanupCalls.push(id);
          },
        };
      },
      async diff(handle: WorkspaceHandle): Promise<string> {
        diffCalls.push(handle.id);
        return `diff --git a/file.ts b/file.ts\n+console.log("hi");`;
      },
      async cleanupAll() {},
    };

    const adapter = new FakeModelAdapter("coder", [
      {
        kind: "stream",
        chunks: [
          { type: "text_delta", delta: "Direct subagent done." },
          {
            type: "finish",
            finishReason: "stop",
            usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
          },
        ],
      },
      {
        kind: "stream",
        chunks: [
          { type: "text_delta", delta: "Worktree subagent done." },
          {
            type: "finish",
            finishReason: "stop",
            usage: { inputTokens: 30, outputTokens: 8, totalTokens: 38 },
          },
        ],
      },
      {
        kind: "stream",
        chunks: [
          { type: "text_delta", delta: "Kept worktree done." },
          {
            type: "finish",
            finishReason: "stop",
            usage: { inputTokens: 15, outputTokens: 4, totalTokens: 19 },
          },
        ],
      },
    ]);

    const agentLoop = new AgentLoop({
      providerRegistry: new FakeProviderRegistry("coder", [adapter]),
      toolRegistry,
      toolDispatcher: new ToolDispatcher({
        toolRegistry,
        permissionPolicy: new FakePermissionPolicy(),
      }),
      contextManager,
      eventStore,
      emitter,
    });

    const sandboxRootsSeen: string[] = [];
    const runner = new SubagentRunner({
      agentLoop,
      emitter,
      defaultSandbox,
      workspaceProvider,
      sandboxFactory: (root) => {
        sandboxRootsSeen.push(root);
        return new FakeSandbox();
      },
    });

    const parentSessionId = createSessionId();

    // 1. Direct mode
    const directRes = await runner.run({
      parentSessionId,
      task: "Inspect codebase",
      role: "explorer",
      baseWorkspaceRoot: "/repo",
      workspaceMode: "direct",
    });

    expect(directRes.ok).toBe(true);
    expect(directRes.summary).toBe("Direct subagent done.");
    expect(directRes.diff).toBeUndefined();
    expect(directRes.workspaceRoot).toBe("/repo");
    expect(diffCalls).toHaveLength(0);
    expect(cleanupCalls).toHaveLength(1);

    // 2. Git-worktree mode via spawn_subagent tool
    const spawnTool = createSpawnSubagentTool(runner);
    const toolOut = await spawnTool.execute(
      {
        task: "Edit safely in worktree",
        role: "coder",
        workspaceMode: "git-worktree",
      },
      {
        sessionId: parentSessionId,
        workspaceRoot: "/repo",
        sandbox: defaultSandbox,
      },
    );

    expect(toolOut.isError).toBe(false);
    expect(toolOut.content).toContain("Worktree subagent done.");
    expect(toolOut.content).toContain("--- Worktree Diff ---");
    expect(diffCalls).toHaveLength(1);
    expect(cleanupCalls).toHaveLength(2);
    expect(sandboxRootsSeen[1]).toContain(".worktrees");

    // 3. keepWorkspace: true skips cleanup()
    const keptRes = await runner.run({
      parentSessionId,
      task: "Keep worktree for inspection",
      baseWorkspaceRoot: "/repo",
      workspaceMode: "git-worktree",
      keepWorkspace: true,
    });
    expect(keptRes.ok).toBe(true);
    expect(cleanupCalls).toHaveLength(2);

    // Verify parent events recorded subagent.spawned and subagent.completed
    const parentEvents = await eventStore.readSession(parentSessionId);
    const spawned = parentEvents.filter((e) => e.type === "subagent.spawned");
    const completed = parentEvents.filter(
      (e) => e.type === "subagent.completed",
    );
    expect(spawned).toHaveLength(3);
    expect(completed).toHaveLength(3);
    expect(spawned[0]?.isolatedWorktree).toBe(false);
    expect(spawned[1]?.isolatedWorktree).toBe(true);
  });
});
