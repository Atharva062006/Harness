import { describe, expect, it } from "vitest";
import {
  ContextBudgetSchema,
  type CachePolicyDecision,
  type CacheStrategy,
  type ContextBudget,
  type ContextBuildInput,
  type ContextBuildOutput,
  type ContextManager,
  type EventStore,
} from "../src/context.js";
import { serializeError, ValidationError } from "../src/errors.js";
import { type CanonicalEvent } from "../src/events.js";
import {
  createEventId,
  createGateId,
  createRunId,
  createSessionId,
  createSubagentId,
  createToolCallId,
} from "../src/ids.js";
import { type CanonicalMessage } from "../src/messages.js";
import {
  MetricsSummarySchema,
  TokenMetricsSchema,
  TraceRecordSchema,
  type EventBus,
  type EventListener,
  type MetricsCollector,
  type MetricsSummary,
  type TokenMetrics,
  type TraceSink,
} from "../src/observability.js";
import {
  ClientCommandSchema,
  ClientCommandTypeSchema,
  PermissionPromptRequestSchema,
  PermissionPromptResponseSchema,
  ServerEventSchema,
  ServerEventTypeSchema,
  SessionSummarySchema,
  type ClientCommand,
  type ServerEvent,
} from "../src/protocol.js";
import {
  ReviewReportSchema,
  VerificationIssueSchema,
  VerifyConfigSchema,
  VerifyGateConfigSchema,
  VerifyGateResultSchema,
  VerifyModeSchema,
  VerifyRunResultSchema,
  type Verifier,
  type VerifyConfig,
  type VerifyRunResult,
} from "../src/verifier.js";

const NOW_ISO = "2026-12-10T12:00:00.000Z";

function makeCanonicalEvent(): CanonicalEvent {
  return {
    eventId: createEventId(),
    seq: 0,
    sessionId: createSessionId(),
    runId: createRunId(),
    timestamp: NOW_ISO,
    type: "session.created",
    workspaceRoot: "d:/Atharva/Projects/HarnessProject",
    title: "Test session",
  };
}

describe("context contracts", () => {
  it("validates ContextBudgetSchema valid payloads and rejects invalid values", () => {
    const minimal: ContextBudget = ContextBudgetSchema.parse({
      maxContextTokens: 128_000,
      reservedOutputTokens: 4_096,
    });
    expect(minimal.maxContextTokens).toBe(128_000);
    expect(minimal.reservedOutputTokens).toBe(4_096);

    const full = ContextBudgetSchema.parse({
      maxContextTokens: 200_000,
      reservedOutputTokens: 0,
      compactionTriggerRatio: 0.85,
      maxToolOutputChars: 16_000,
    });
    expect(full.compactionTriggerRatio).toBe(0.85);
    expect(full.maxToolOutputChars).toBe(16_000);

    expect(
      ContextBudgetSchema.safeParse({
        maxContextTokens: 0,
        reservedOutputTokens: 1000,
      }).success,
    ).toBe(false);

    expect(
      ContextBudgetSchema.safeParse({
        maxContextTokens: 1000.5,
        reservedOutputTokens: 100,
      }).success,
    ).toBe(false);

    expect(
      ContextBudgetSchema.safeParse({
        maxContextTokens: 8000,
        reservedOutputTokens: -1,
      }).success,
    ).toBe(false);

    expect(
      ContextBudgetSchema.safeParse({
        maxContextTokens: 8000,
        reservedOutputTokens: 500,
        compactionTriggerRatio: 0,
      }).success,
    ).toBe(false);

    expect(
      ContextBudgetSchema.safeParse({
        maxContextTokens: 8000,
        reservedOutputTokens: 500,
        compactionTriggerRatio: 1.05,
      }).success,
    ).toBe(false);

    expect(
      ContextBudgetSchema.safeParse({
        maxContextTokens: 8000,
        reservedOutputTokens: 500,
        maxToolOutputChars: 0,
      }).success,
    ).toBe(false);
  });

  it("supports typed ContextManager, CacheStrategy, and EventStore implementations", async () => {
    const sessionId = createSessionId();
    const message: CanonicalMessage = {
      id: "msg_1",
      role: "user",
      parts: [{ type: "text", text: "Inspect repo" }],
      createdAt: NOW_ISO,
    };

    const cacheStrategy: CacheStrategy = {
      name: "default-prefix",
      planHints(input): CachePolicyDecision {
        return {
          attachSystemHint: { scope: "system", ttl: "5m" },
          attachToolHint: input.toolCount > 0 ? { scope: "tools" } : undefined,
          messageHintIndices:
            input.messages.length > 0
              ? [{ index: input.messages.length - 1, hint: { scope: "history" } }]
              : [],
        };
      },
    };

    const stored: CanonicalEvent[] = [];
    const eventStore: EventStore = {
      async append(event) {
        stored.push(event);
      },
      async readSession(targetSessionId, options) {
        return stored.filter(
          (evt) =>
            evt.sessionId === targetSessionId &&
            (options?.fromSeq === undefined || evt.seq >= options.fromSeq) &&
            (options?.includeEphemeral === true || evt.ephemeral !== true),
        );
      },
      async listSessions() {
        return [sessionId];
      },
      async getLastSeq() {
        return stored.length - 1;
      },
    };

    const contextManager: ContextManager = {
      name: "sliding-compaction",
      async buildContext(input: ContextBuildInput): Promise<ContextBuildOutput> {
        const decision = input.cacheStrategy?.planHints({
          system: input.systemPrompt,
          messages: [message],
          toolCount: 2,
        });
        return {
          system: input.systemPrompt,
          systemCacheHint: decision?.attachSystemHint,
          messages: [message],
          estimatedInputTokens: 256,
          compacted: false,
          droppedEventCount: 0,
        };
      },
    };

    const evt = { ...makeCanonicalEvent(), sessionId };
    await eventStore.append(evt);
    expect(await eventStore.readSession(sessionId)).toHaveLength(1);
    expect(await eventStore.listSessions()).toEqual([sessionId]);
    expect(await eventStore.getLastSeq(sessionId)).toBe(0);

    const built = await contextManager.buildContext({
      sessionId,
      role: "coder",
      systemPrompt: "You are a coding agent.",
      events: stored,
      budget: { maxContextTokens: 64_000, reservedOutputTokens: 4_096 },
      cacheStrategy,
    });
    expect(built.systemCacheHint?.scope).toBe("system");
    expect(built.messages).toHaveLength(1);
  });
});

describe("verifier contracts", () => {
  it("validates VerifyConfigSchema valid and invalid configurations", () => {
    const gateId = createGateId();
    const validConfig: VerifyConfig = VerifyConfigSchema.parse({
      mode: "standard",
      maxIterations: 3,
      gates: [
        {
          id: gateId,
          name: "typecheck",
          kind: "typecheck",
          command: "pnpm typecheck",
          cwd: "packages/contracts",
          timeoutMs: 30_000,
          required: true,
          enabled: true,
        },
      ],
      runIndependentReview: true,
      reviewModelProfileId: "reviewer-default",
      autoDetectGates: true,
    });
    expect(validConfig.mode).toBe("standard");
    expect(validConfig.gates).toHaveLength(1);

    expect(VerifyModeSchema.parse("quick")).toBe("quick");
    expect(VerifyModeSchema.parse("deep")).toBe("deep");
    expect(VerifyModeSchema.safeParse("exhaustive").success).toBe(false);

    expect(
      VerifyConfigSchema.safeParse({
        maxIterations: 0,
        gates: [],
        runIndependentReview: false,
      }).success,
    ).toBe(false);

    expect(
      VerifyConfigSchema.safeParse({
        mode: "invalid",
        maxIterations: 2,
        gates: [],
        runIndependentReview: true,
      }).success,
    ).toBe(false);

    expect(
      VerifyGateConfigSchema.safeParse({
        id: gateId,
        name: "",
        kind: "lint",
        command: "pnpm lint",
      }).success,
    ).toBe(false);

    expect(
      VerifyGateConfigSchema.safeParse({
        id: gateId,
        name: "lint",
        kind: "lint",
        command: "pnpm lint",
        timeoutMs: -50,
      }).success,
    ).toBe(false);

    expect(
      VerifyConfigSchema.safeParse({
        maxIterations: 2,
        gates: [],
        runIndependentReview: "yes",
      }).success,
    ).toBe(false);
  });

  it("validates VerifyRunResultSchema and supporting schemas", () => {
    const gateId = createGateId();
    const reviewerSubagentId = createSubagentId();

    const gateIssue = VerificationIssueSchema.parse({
      id: "issue_1",
      source: "gate",
      severity: "error",
      title: "Type error in protocol.ts",
      detail: "Property 'foo' is missing",
      file: "packages/contracts/src/protocol.ts",
      line: 42,
      gateId,
      suggestion: "Add missing property",
    });

    const gateResult = VerifyGateResultSchema.parse({
      gateId,
      gateName: "typecheck",
      kind: "typecheck",
      passed: false,
      exitCode: 2,
      durationMs: 1_450.5,
      output: "error TS2741",
      issues: [gateIssue],
    });

    const reviewReport = ReviewReportSchema.parse({
      passed: false,
      summary: "Missing edge-case validation",
      findings: [
        {
          severity: "warning",
          message: "Check empty session lists",
          file: "packages/contracts/src/protocol.ts",
          line: 120,
        },
      ],
      reviewerSubagentId,
      durationMs: 920,
    });

    const runResult: VerifyRunResult = VerifyRunResultSchema.parse({
      passed: false,
      mode: "deep",
      iterations: 2,
      maxIterations: 3,
      phase: "failed",
      gateResults: [gateResult],
      reviewReport,
      issues: [gateIssue],
      durationMs: 5_200,
    });
    expect(runResult.passed).toBe(false);
    expect(runResult.gateResults).toHaveLength(1);
    expect(runResult.reviewReport?.reviewerSubagentId).toBe(reviewerSubagentId);

    const minimalRunResult = VerifyRunResultSchema.parse({
      passed: true,
      mode: "quick",
      iterations: 0,
      maxIterations: 1,
      phase: "passed",
      gateResults: [],
      issues: [],
      durationMs: 0,
    });
    expect(minimalRunResult.passed).toBe(true);

    expect(
      VerifyRunResultSchema.safeParse({
        ...runResult,
        iterations: -1,
      }).success,
    ).toBe(false);

    expect(
      VerifyRunResultSchema.safeParse({
        ...runResult,
        maxIterations: 0,
      }).success,
    ).toBe(false);

    expect(
      VerifyRunResultSchema.safeParse({
        ...runResult,
        phase: "unknown_phase",
      }).success,
    ).toBe(false);

    expect(
      VerifyRunResultSchema.safeParse({
        ...runResult,
        durationMs: -10,
      }).success,
    ).toBe(false);

    expect(
      VerificationIssueSchema.safeParse({
        ...gateIssue,
        source: "human",
      }).success,
    ).toBe(false);

    expect(
      VerificationIssueSchema.safeParse({
        ...gateIssue,
        line: 0,
      }).success,
    ).toBe(false);

    const verifierStub: Verifier = {
      async detectGates() {
        return [];
      },
      async runGates() {
        return [gateResult];
      },
      async verify() {
        return runResult;
      },
    };
    expect(typeof verifierStub.verify).toBe("function");
  });
});

describe("observability contracts", () => {
  it("validates TokenMetricsSchema, MetricsSummarySchema, and TraceRecordSchema", () => {
    const sessionId = createSessionId();
    const tokens: TokenMetrics = TokenMetricsSchema.parse({
      inputTokens: 5_000,
      outputTokens: 1_200,
      cacheReadTokens: 3_000,
      cacheWriteTokens: 500,
      totalTokens: 6_200,
      estimatedCostUsd: 0.0185,
    });

    const summary: MetricsSummary = MetricsSummarySchema.parse({
      sessionId,
      totalLlmCalls: 4,
      totalToolCalls: 9,
      failedToolCalls: 1,
      verifyRuns: 1,
      compactionCount: 0,
      totalDurationMs: 12_345.6,
      tokens,
      byRole: {
        coder: {
          llmCalls: 3,
          tokens,
        },
        reviewer: {
          llmCalls: 1,
          tokens: {
            inputTokens: 1_000,
            outputTokens: 200,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 1_200,
            estimatedCostUsd: 0.003,
          },
        },
      },
    });
    expect(summary.totalLlmCalls).toBe(4);
    expect(summary.byRole["coder"]?.llmCalls).toBe(3);

    expect(
      MetricsSummarySchema.safeParse({
        ...summary,
        failedToolCalls: -1,
      }).success,
    ).toBe(false);

    expect(
      MetricsSummarySchema.safeParse({
        ...summary,
        totalDurationMs: -5,
      }).success,
    ).toBe(false);

    expect(
      MetricsSummarySchema.safeParse({
        ...summary,
        tokens: {
          ...tokens,
          inputTokens: -10,
        },
      }).success,
    ).toBe(false);

    expect(
      MetricsSummarySchema.safeParse({
        ...summary,
        byRole: {
          coder: {
            llmCalls: 1.5,
            tokens,
          },
        },
      }).success,
    ).toBe(false);

    const trace = TraceRecordSchema.parse({
      recordedAt: NOW_ISO,
      event: makeCanonicalEvent(),
    });
    expect(trace.recordedAt).toBe(NOW_ISO);

    expect(
      TraceRecordSchema.safeParse({
        recordedAt: "not-iso",
        event: makeCanonicalEvent(),
      }).success,
    ).toBe(false);
  });

  it("supports typed EventBus, TraceSink, and MetricsCollector implementations", async () => {
    const listeners = new Set<EventListener>();
    const bus: EventBus = {
      async emit(event) {
        for (const listener of listeners) {
          await listener(event);
        }
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      subscribeType(type, listener) {
        const wrapped: EventListener = async (event) => {
          if (event.type === type) {
            await listener(
              event as Extract<CanonicalEvent, { type: typeof type }>,
            );
          }
        };
        listeners.add(wrapped);
        return () => {
          listeners.delete(wrapped);
        };
      },
    };

    const seenTitles: Array<string | undefined> = [];
    const unsubscribe = bus.subscribeType("session.created", (event) => {
      seenTitles.push(event.title);
    });

    const sinkWritten: CanonicalEvent[] = [];
    const sink: TraceSink = {
      async write(event) {
        sinkWritten.push(event);
      },
      async flush() {},
      async close() {},
    };

    const evt = makeCanonicalEvent();
    await bus.emit(evt);
    await sink.write(evt);
    unsubscribe();

    expect(seenTitles).toEqual(["Test session"]);
    expect(sinkWritten).toHaveLength(1);

    const collector: MetricsCollector = {
      record() {},
      getSummary(sessionId) {
        return {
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
        };
      },
      reset() {},
    };
    expect(collector.getSummary(evt.sessionId).totalLlmCalls).toBe(0);
  });
});

describe("protocol contracts", () => {
  it("validates SessionSummary, PermissionPromptRequest, and PermissionPromptResponse", () => {
    const sessionId = createSessionId();
    const toolCallId = createToolCallId();

    const summary = SessionSummarySchema.parse({
      sessionId,
      workspaceRoot: "d:/Atharva/Projects/HarnessProject",
      title: "Fix contracts",
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
      eventCount: 12,
    });
    expect(summary.eventCount).toBe(12);

    const promptReq = PermissionPromptRequestSchema.parse({
      requestId: "perm_1",
      sessionId,
      toolCallId,
      toolName: "run_command",
      riskLevel: "execute",
      input: { command: "pnpm test" },
      reason: "Command executes workspace scripts",
    });
    expect(promptReq.riskLevel).toBe("execute");

    expect(
      PermissionPromptRequestSchema.safeParse({
        ...promptReq,
        riskLevel: "admin",
      }).success,
    ).toBe(false);

    const promptResp = PermissionPromptResponseSchema.parse({
      requestId: "perm_1",
      approved: true,
      rememberForSession: true,
      reason: "Approved by user",
    });
    expect(promptResp.approved).toBe(true);
  });

  it("parses all 8 ClientCommandSchema variants and rejects malformed commands", () => {
    const sessionId = createSessionId();
    const runId = createRunId();

    const commands: ClientCommand[] = [
      {
        type: "session.create",
        requestId: "req_1",
        workspaceRoot: "d:/Atharva/Projects/HarnessProject",
        title: "New session",
        metadata: { source: "cli" },
      },
      {
        type: "session.list",
        requestId: "req_2",
      },
      {
        type: "session.history",
        requestId: "req_3",
        sessionId,
        fromSeq: 0,
        includeEphemeral: false,
      },
      {
        type: "turn.send",
        requestId: "req_4",
        sessionId,
        content: "Implement verifier contracts",
        role: "coder",
        modelProfileId: "anthropic-sonnet",
      },
      {
        type: "verify.run",
        requestId: "req_5",
        sessionId,
        goal: "Verify all Wave 0 contracts",
        mode: "standard",
        config: {
          maxIterations: 2,
          runIndependentReview: true,
        },
      },
      {
        type: "permission.respond",
        requestId: "req_6",
        sessionId,
        response: {
          requestId: "perm_1",
          approved: false,
          reason: "Do not run destructive command",
        },
      },
      {
        type: "turn.abort",
        requestId: "req_7",
        sessionId,
        runId,
        reason: "User pressed Ctrl+C",
      },
      {
        type: "context.compact",
        requestId: "req_8",
        sessionId,
      },
    ];

    expect(commands).toHaveLength(ClientCommandTypeSchema.options.length);

    const seen = new Set<string>();
    for (const cmd of commands) {
      const parsed = ClientCommandSchema.parse(cmd);
      expect(parsed.type).toBe(cmd.type);
      seen.add(parsed.type);
    }
    expect(seen.size).toBe(8);

    expect(
      ClientCommandSchema.safeParse({
        type: "session.unknown",
      }).success,
    ).toBe(false);

    expect(
      ClientCommandSchema.safeParse({
        type: "session.create",
        workspaceRoot: "",
      }).success,
    ).toBe(false);

    expect(
      ClientCommandSchema.safeParse({
        type: "turn.send",
        sessionId,
        content: "",
      }).success,
    ).toBe(false);

    expect(
      ClientCommandSchema.safeParse({
        type: "session.history",
        sessionId,
        fromSeq: -1,
      }).success,
    ).toBe(false);

    expect(
      ClientCommandSchema.safeParse({
        type: "permission.respond",
        sessionId,
        response: {
          requestId: "perm_1",
          approved: "true",
        },
      }).success,
    ).toBe(false);
  });

  it("parses all 6 ServerEventSchema variants and rejects malformed server events", () => {
    const sessionId = createSessionId();
    const toolCallId = createToolCallId();
    const canonicalEvt = { ...makeCanonicalEvent(), sessionId };

    const serverEvents: ServerEvent[] = [
      {
        type: "canonical.event",
        event: canonicalEvt,
      },
      {
        type: "permission.prompt",
        request: {
          requestId: "perm_2",
          sessionId,
          toolCallId,
          toolName: "write_file",
          riskLevel: "write",
          input: { path: "README.md" },
        },
      },
      {
        type: "session.list.result",
        requestId: "req_2",
        sessions: [
          {
            sessionId,
            workspaceRoot: "d:/Atharva/Projects/HarnessProject",
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
            eventCount: 1,
          },
        ],
      },
      {
        type: "session.history.result",
        requestId: "req_3",
        sessionId,
        events: [canonicalEvt],
      },
      {
        type: "ack",
        requestId: "req_4",
        commandType: "turn.send",
        sessionId,
        message: "Accepted",
      },
      {
        type: "server.error",
        requestId: "req_5",
        sessionId,
        error: serializeError(new ValidationError("Invalid command")),
      },
    ];

    expect(serverEvents).toHaveLength(ServerEventTypeSchema.options.length);

    const seen = new Set<string>();
    for (const evt of serverEvents) {
      const parsed = ServerEventSchema.parse(evt);
      expect(parsed.type).toBe(evt.type);
      seen.add(parsed.type);
    }
    expect(seen.size).toBe(6);

    expect(
      ServerEventSchema.safeParse({
        type: "server.unknown",
      }).success,
    ).toBe(false);

    expect(
      ServerEventSchema.safeParse({
        type: "canonical.event",
        event: { type: "session.created" },
      }).success,
    ).toBe(false);

    expect(
      ServerEventSchema.safeParse({
        type: "session.list.result",
        sessions: [
          {
            sessionId,
            workspaceRoot: "d:/Atharva/Projects/HarnessProject",
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
            eventCount: -3,
          },
        ],
      }).success,
    ).toBe(false);

    expect(
      ServerEventSchema.safeParse({
        type: "ack",
        commandType: "unknown.cmd",
      }).success,
    ).toBe(false);

    expect(
      ServerEventSchema.safeParse({
        type: "server.error",
        error: { code: "NOT_A_CODE", message: "fail", retryable: false },
      }).success,
    ).toBe(false);
  });
});
