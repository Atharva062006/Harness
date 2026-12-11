import { describe, expect, it } from "vitest";
import {
  ConfigError,
  ContextOverflowError,
  HarnessError,
  HarnessErrorCodeSchema,
  McpError,
  PermissionDeniedError,
  ProviderError,
  SandboxError,
  SerializedErrorSchema,
  ToolExecutionError,
  ValidationError,
  VerificationFailedError,
  isHarnessError,
  serializeError,
  type HarnessErrorCode,
  type SerializedError,
} from "../src/errors.js";
import {
  BaseCanonicalEventSchema,
  CanonicalEventSchema,
  CanonicalEventTypeSchema,
  type CanonicalEvent,
} from "../src/events.js";
import {
  createEventId,
  createGateId,
  createId,
  createRunId,
  createSessionId,
  createSubagentId,
  createToolCallId,
  createTurnId,
  createWorkspaceId,
  parseEventId,
  parseGateId,
  parseRunId,
  parseSessionId,
  parseSubagentId,
  parseToolCallId,
  parseTurnId,
  parseWorkspaceId,
  type EventId,
  type GateId,
  type RunId,
  type SessionId,
  type SubagentId,
  type ToolCallId,
  type TurnId,
  type WorkspaceId,
} from "../src/ids.js";
import {
  AgentRoleSchema,
  CacheHintSchema,
  CanonicalMessageSchema,
  FinishReasonSchema,
  MessagePartSchema,
  MessageRoleSchema,
  StreamChunkSchema,
  TokenUsageSchema,
  type CanonicalMessage,
  type StreamChunk,
} from "../src/messages.js";

const NOW_ISO = "2026-12-10T12:00:00.000Z";

describe("ids", () => {
  it("generates unique prefixed identifiers via createId", () => {
    const generated = new Set<string>();
    for (let i = 0; i < 50; i += 1) {
      const id = createId("custom");
      expect(id.startsWith("custom_")).toBe(true);
      expect(id.length).toBeGreaterThan("custom_".length);
      generated.add(id);
    }
    expect(generated.size).toBe(50);

    const bare = createId("   ");
    expect(bare.length).toBeGreaterThan(0);
    expect(bare.startsWith("_")).toBe(false);
  });

  it("creates and parses all typed branded IDs", () => {
    const sessionId: SessionId = createSessionId();
    const runId: RunId = createRunId();
    const turnId: TurnId = createTurnId();
    const toolCallId: ToolCallId = createToolCallId();
    const subagentId: SubagentId = createSubagentId();
    const eventId: EventId = createEventId();
    const workspaceId: WorkspaceId = createWorkspaceId();
    const gateId: GateId = createGateId();

    expect(sessionId.startsWith("sess_")).toBe(true);
    expect(runId.startsWith("run_")).toBe(true);
    expect(turnId.startsWith("turn_")).toBe(true);
    expect(toolCallId.startsWith("call_")).toBe(true);
    expect(subagentId.startsWith("sub_")).toBe(true);
    expect(eventId.startsWith("evt_")).toBe(true);
    expect(workspaceId.startsWith("ws_")).toBe(true);
    expect(gateId.startsWith("gate_")).toBe(true);

    expect(parseSessionId(sessionId)).toBe(sessionId);
    expect(parseRunId(runId)).toBe(runId);
    expect(parseTurnId(turnId)).toBe(turnId);
    expect(parseToolCallId(toolCallId)).toBe(toolCallId);
    expect(parseSubagentId(subagentId)).toBe(subagentId);
    expect(parseEventId(eventId)).toBe(eventId);
    expect(parseWorkspaceId(workspaceId)).toBe(workspaceId);
    expect(parseGateId(gateId)).toBe(gateId);
  });

  it("rejects empty or non-string IDs in parse helpers", () => {
    const parsers = [
      parseSessionId,
      parseRunId,
      parseTurnId,
      parseToolCallId,
      parseSubagentId,
      parseEventId,
      parseWorkspaceId,
      parseGateId,
    ];

    for (const parse of parsers) {
      expect(() => parse("")).toThrow();
      expect(() => parse(123)).toThrow();
      expect(() => parse(null)).toThrow();
      expect(() => parse(undefined)).toThrow();
    }
  });
});

describe("errors", () => {
  it("validates all canonical HarnessErrorCode values", () => {
    const expectedCodes: HarnessErrorCode[] = [
      "CONFIG_ERROR",
      "PROVIDER_ERROR",
      "RATE_LIMIT_ERROR",
      "AUTH_ERROR",
      "CONTEXT_OVERFLOW",
      "PERMISSION_DENIED",
      "SANDBOX_ERROR",
      "TOOL_EXECUTION_ERROR",
      "MCP_ERROR",
      "VERIFICATION_FAILED",
      "ABORTED",
      "NOT_FOUND",
      "VALIDATION_ERROR",
      "INTERNAL_ERROR",
    ];

    for (const code of expectedCodes) {
      expect(HarnessErrorCodeSchema.parse(code)).toBe(code);
    }
    expect(HarnessErrorCodeSchema.safeParse("UNKNOWN_CODE").success).toBe(false);
  });

  it("assigns expected codes, retryability, and serialization for all subclasses", () => {
    const cases: Array<{
      error: HarnessError;
      code: HarnessErrorCode;
      retryable: boolean;
      name: string;
    }> = [
      {
        error: new ConfigError("bad config"),
        code: "CONFIG_ERROR",
        retryable: false,
        name: "ConfigError",
      },
      {
        error: new ProviderError("upstream 500"),
        code: "PROVIDER_ERROR",
        retryable: false,
        name: "ProviderError",
      },
      {
        error: new ProviderError("rate limited", { code: "RATE_LIMIT_ERROR" }),
        code: "RATE_LIMIT_ERROR",
        retryable: true,
        name: "ProviderError",
      },
      {
        error: new ProviderError("invalid api key", { code: "AUTH_ERROR" }),
        code: "AUTH_ERROR",
        retryable: false,
        name: "ProviderError",
      },
      {
        error: new PermissionDeniedError("blocked path"),
        code: "PERMISSION_DENIED",
        retryable: false,
        name: "PermissionDeniedError",
      },
      {
        error: new SandboxError("container failed"),
        code: "SANDBOX_ERROR",
        retryable: false,
        name: "SandboxError",
      },
      {
        error: new ToolExecutionError("exit code 1", { retryable: true }),
        code: "TOOL_EXECUTION_ERROR",
        retryable: true,
        name: "ToolExecutionError",
      },
      {
        error: new McpError("stdio closed"),
        code: "MCP_ERROR",
        retryable: false,
        name: "McpError",
      },
      {
        error: new VerificationFailedError("tests failed"),
        code: "VERIFICATION_FAILED",
        retryable: false,
        name: "VerificationFailedError",
      },
      {
        error: new ContextOverflowError("token budget exceeded"),
        code: "CONTEXT_OVERFLOW",
        retryable: false,
        name: "ContextOverflowError",
      },
      {
        error: new ValidationError("invalid payload"),
        code: "VALIDATION_ERROR",
        retryable: false,
        name: "ValidationError",
      },
    ];

    for (const item of cases) {
      expect(item.error).toBeInstanceOf(Error);
      expect(item.error).toBeInstanceOf(HarnessError);
      expect(isHarnessError(item.error)).toBe(true);
      expect(item.error.code).toBe(item.code);
      expect(item.error.retryable).toBe(item.retryable);
      expect(item.error.name).toBe(item.name);

      const serialized: SerializedError = item.error.toJSON();
      expect(SerializedErrorSchema.parse(serialized)).toEqual(serialized);
      expect(serialized.code).toBe(item.code);
      expect(serialized.retryable).toBe(item.retryable);
    }
  });

  it("serializes HarnessError cause and details, plus unknown/native errors safely", () => {
    const rootCause = new Error("ENOENT");
    const cfgErr = new ConfigError("Missing config file", {
      details: { file: ".harness/config.json" },
      cause: rootCause,
    });

    expect(serializeError(cfgErr)).toEqual({
      code: "CONFIG_ERROR",
      message: "Missing config file",
      retryable: false,
      causeMessage: "ENOENT",
      details: { file: ".harness/config.json" },
    });

    expect(isHarnessError(new Error("plain"))).toBe(false);
    expect(isHarnessError({ code: "CONFIG_ERROR" })).toBe(false);
    expect(isHarnessError(null)).toBe(false);

    expect(serializeError(new Error("boom"))).toEqual({
      code: "INTERNAL_ERROR",
      message: "boom",
      retryable: false,
    });

    const abortErr = new DOMException("user cancelled", "AbortError");
    expect(serializeError(abortErr)).toEqual({
      code: "ABORTED",
      message: "user cancelled",
      retryable: false,
    });

    expect(serializeError("unexpected string failure")).toEqual({
      code: "INTERNAL_ERROR",
      message: "unexpected string failure",
      retryable: false,
    });

    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    const circularSerialized = serializeError(circular);
    expect(circularSerialized.code).toBe("INTERNAL_ERROR");
    expect(circularSerialized.retryable).toBe(false);
    expect(typeof circularSerialized.message).toBe("string");

    expect(
      SerializedErrorSchema.safeParse({
        code: "NOT_FOUND",
        message: "missing",
        retryable: "yes",
      }).success,
    ).toBe(false);
  });
});

describe("messages", () => {
  it("validates roles, cache hints, and finish reasons", () => {
    expect(MessageRoleSchema.parse("assistant")).toBe("assistant");
    expect(MessageRoleSchema.safeParse("developer").success).toBe(false);

    expect(AgentRoleSchema.parse("reviewer")).toBe("reviewer");
    expect(AgentRoleSchema.safeParse("manager").success).toBe(false);

    expect(FinishReasonSchema.parse("tool_calls")).toBe("tool_calls");
    expect(FinishReasonSchema.safeParse("timeout").success).toBe(false);

    const hint = CacheHintSchema.parse({
      scope: "system",
      ttl: "5m",
      key: "sys-v1",
      priority: 10,
    });
    expect(hint.scope).toBe("system");
    expect(CacheHintSchema.safeParse({ scope: "invalid" }).success).toBe(false);
    expect(CacheHintSchema.safeParse({ scope: "tools", ttl: "10m" }).success).toBe(
      false,
    );
  });

  it("validates MessagePart discriminated union and CanonicalMessage", () => {
    const toolCallId = createToolCallId();

    const parts = [
      {
        type: "text" as const,
        text: "Let me check that file.",
        cacheHint: { scope: "history" as const, ttl: "ephemeral" as const },
      },
      {
        type: "reasoning" as const,
        text: "Need to inspect package.json first.",
        signature: "sig_abc",
      },
      {
        type: "tool_call" as const,
        toolCallId,
        toolName: "read_file",
        input: { path: "package.json" },
      },
      {
        type: "tool_result" as const,
        toolCallId,
        toolName: "read_file",
        content: '{"name":"agent-harness"}',
        isError: false,
      },
    ];

    for (const part of parts) {
      expect(MessagePartSchema.parse(part)).toEqual(part);
    }

    expect(
      MessagePartSchema.safeParse({ type: "image", url: "http://x" }).success,
    ).toBe(false);
    expect(
      MessagePartSchema.safeParse({
        type: "tool_call",
        toolCallId,
        toolName: "",
        input: {},
      }).success,
    ).toBe(false);
    expect(
      MessagePartSchema.safeParse({
        type: "tool_call",
        toolCallId,
        toolName: "read_file",
        input: "not-an-object",
      }).success,
    ).toBe(false);

    const message: CanonicalMessage = CanonicalMessageSchema.parse({
      id: "msg_1",
      role: "assistant",
      parts,
      createdAt: NOW_ISO,
      metadata: { provider: "anthropic" },
    });
    expect(message.parts).toHaveLength(4);

    expect(
      CanonicalMessageSchema.safeParse({
        id: "msg_2",
        role: "user",
        parts: [],
        createdAt: "not-a-timestamp",
      }).success,
    ).toBe(false);
  });

  it("validates TokenUsage and all StreamChunk variants", () => {
    const usage = TokenUsageSchema.parse({
      inputTokens: 1200,
      outputTokens: 350,
      cacheReadTokens: 800,
      cacheWriteTokens: 200,
      reasoningTokens: 150,
      totalTokens: 1550,
      estimatedCostUsd: 0.0042,
    });
    expect(usage.totalTokens).toBe(1550);

    expect(
      TokenUsageSchema.safeParse({
        inputTokens: -1,
        outputTokens: 0,
        totalTokens: 0,
      }).success,
    ).toBe(false);
    expect(
      TokenUsageSchema.safeParse({
        inputTokens: 10.5,
        outputTokens: 0,
        totalTokens: 10,
      }).success,
    ).toBe(false);

    const toolCallId = createToolCallId();
    const chunks: StreamChunk[] = [
      { type: "text_delta", delta: "Hello" },
      { type: "reasoning_delta", delta: "Thinking..." },
      { type: "tool_call_start", toolCallId, toolName: "read_file" },
      { type: "tool_call_delta", toolCallId, delta: '{"path":' },
      {
        type: "tool_call_complete",
        toolCallId,
        toolName: "read_file",
        input: { path: "README.md" },
      },
      { type: "usage", usage },
      { type: "finish", finishReason: "tool_calls", usage },
    ];

    for (const chunk of chunks) {
      expect(StreamChunkSchema.parse(chunk)).toEqual(chunk);
    }

    expect(
      StreamChunkSchema.safeParse({ type: "unknown_delta", delta: "x" }).success,
    ).toBe(false);
    expect(
      StreamChunkSchema.safeParse({ type: "finish", finishReason: "done" })
        .success,
    ).toBe(false);
  });
});

describe("events", () => {
  it("validates BaseCanonicalEventSchema and rejects invalid base fields", () => {
    const base = BaseCanonicalEventSchema.parse({
      eventId: createEventId(),
      seq: 0,
      sessionId: createSessionId(),
      runId: createRunId(),
      turnId: createTurnId(),
      subagentId: createSubagentId(),
      timestamp: NOW_ISO,
      ephemeral: false,
    });
    expect(base.seq).toBe(0);

    expect(
      BaseCanonicalEventSchema.safeParse({
        ...base,
        seq: -1,
      }).success,
    ).toBe(false);
    expect(
      BaseCanonicalEventSchema.safeParse({
        ...base,
        timestamp: "2026/12/10",
      }).success,
    ).toBe(false);
  });

  it("parses all 19 CanonicalEvent discriminated union variants", () => {
    const sessionId = createSessionId();
    const runId = createRunId();
    const turnId = createTurnId();
    const toolCallId = createToolCallId();
    const childSubagentId = createSubagentId();
    const workspaceId = createWorkspaceId();
    const gateId = createGateId();

    const makeBase = (seq: number) => ({
      eventId: createEventId(),
      seq,
      sessionId,
      runId,
      turnId,
      timestamp: NOW_ISO,
    });

    const userMsg: CanonicalMessage = {
      id: "msg_user_1",
      role: "user",
      parts: [{ type: "text", text: "Fix tests" }],
      createdAt: NOW_ISO,
    };

    const assistantMsg: CanonicalMessage = {
      id: "msg_asst_1",
      role: "assistant",
      parts: [{ type: "text", text: "Running tests now." }],
      createdAt: NOW_ISO,
    };

    const usage = {
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
    };

    const events: CanonicalEvent[] = [
      {
        ...makeBase(0),
        type: "session.created",
        workspaceRoot: "d:/Atharva/Projects/HarnessProject",
        workspaceId,
        title: "Wave 0 contracts",
      },
      {
        ...makeBase(1),
        type: "user.message",
        message: userMsg,
      },
      {
        ...makeBase(2),
        type: "turn.started",
        role: "coder",
        modelId: "claude-sonnet-4-5",
      },
      {
        ...makeBase(3),
        type: "llm.request",
        role: "coder",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        messageCount: 2,
        toolCount: 5,
      },
      {
        ...makeBase(4),
        ephemeral: true,
        type: "llm.delta",
        chunk: { type: "text_delta", delta: "Running" },
      },
      {
        ...makeBase(5),
        type: "llm.completed",
        role: "coder",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        message: assistantMsg,
        finishReason: "tool_calls",
        usage,
        durationMs: 420,
      },
      {
        ...makeBase(6),
        type: "tool.requested",
        toolCallId,
        toolName: "run_command",
        input: { command: "pnpm test" },
        source: "builtin",
      },
      {
        ...makeBase(7),
        type: "tool.decision",
        toolCallId,
        toolName: "run_command",
        decision: "ask",
        approved: true,
        reason: "User approved test execution",
      },
      {
        ...makeBase(8),
        type: "tool.started",
        toolCallId,
        toolName: "run_command",
        sandboxMode: "local",
      },
      {
        ...makeBase(9),
        type: "tool.completed",
        toolCallId,
        toolName: "run_command",
        ok: true,
        content: "10 passed",
        durationMs: 1250,
      },
      {
        ...makeBase(10),
        type: "context.compacted",
        strategy: "sliding-compaction",
        beforeTokens: 90000,
        afterTokens: 25000,
        droppedMessageCount: 18,
      },
      {
        ...makeBase(11),
        type: "verify.started",
        goal: "Ensure contracts typecheck and pass tests",
        maxIterations: 3,
        workspaceId,
      },
      {
        ...makeBase(12),
        type: "verify.gate_completed",
        gateId,
        gateName: "vitest",
        kind: "test",
        passed: true,
        exitCode: 0,
        durationMs: 980,
      },
      {
        ...makeBase(13),
        type: "verify.review_completed",
        passed: true,
        reviewerSubagentId: childSubagentId,
        summary: "No regressions found",
        issuesCount: 0,
        findings: [],
      },
      {
        ...makeBase(14),
        type: "verify.loop_iteration",
        iteration: 1,
        maxIterations: 3,
        phase: "passed",
        passed: true,
      },
      {
        ...makeBase(15),
        type: "subagent.spawned",
        childSubagentId,
        role: "reviewer",
        task: "Review diff against task goal",
        workspaceId,
        isolatedWorktree: true,
      },
      {
        ...makeBase(16),
        type: "subagent.completed",
        childSubagentId,
        role: "reviewer",
        ok: true,
        summary: "LGTM",
        durationMs: 1500,
        usage,
      },
      {
        ...makeBase(17),
        type: "turn.completed",
        role: "coder",
        finishReason: "stop",
        finalMessage: assistantMsg,
        totalUsage: usage,
        durationMs: 3200,
      },
      {
        ...makeBase(18),
        type: "error",
        error: serializeError(new SandboxError("Docker daemon unavailable")),
        fatal: false,
      },
    ];

    expect(events).toHaveLength(CanonicalEventTypeSchema.options.length);

    const seenTypes = new Set<string>();
    for (const event of events) {
      const parsed = CanonicalEventSchema.parse(event);
      expect(parsed.type).toBe(event.type);
      seenTypes.add(parsed.type);
    }
    expect(seenTypes.size).toBe(19);
  });

  it("rejects malformed CanonicalEvent payloads", () => {
    const validBase = {
      eventId: createEventId(),
      seq: 1,
      sessionId: createSessionId(),
      timestamp: NOW_ISO,
    };

    expect(
      CanonicalEventSchema.safeParse({
        ...validBase,
        type: "unknown.event",
      }).success,
    ).toBe(false);

    expect(
      CanonicalEventSchema.safeParse({
        ...validBase,
        type: "session.created",
      }).success,
    ).toBe(false);

    expect(
      CanonicalEventSchema.safeParse({
        ...validBase,
        type: "verify.loop_iteration",
        iteration: 0,
        maxIterations: 3,
        phase: "verify_gates",
        passed: false,
      }).success,
    ).toBe(false);

    expect(
      CanonicalEventSchema.safeParse({
        ...validBase,
        seq: -2,
        type: "error",
        error: { code: "INTERNAL_ERROR", message: "boom", retryable: false },
      }).success,
    ).toBe(false);
  });
});
