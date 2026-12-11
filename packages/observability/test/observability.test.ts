import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MetricsSummarySchema,
  TraceRecordSchema,
  createEventId,
  createSessionId,
  createToolCallId,
  type CanonicalEvent,
  type CanonicalMessage,
  type SessionId,
} from "@harness/contracts";
import {
  InMemoryEventBus,
  InMemoryMetricsCollector,
  JsonlTraceSink,
  resolveTraceFilePath,
} from "../src/index.js";

const NOW_ISO = "2026-12-10T12:00:00.000Z";

function makeAssistantMessage(text: string): CanonicalMessage {
  return {
    id: "msg_1",
    role: "assistant",
    parts: [{ type: "text", text }],
    createdAt: NOW_ISO,
  };
}

function makeSessionCreatedEvent(
  sessionId: SessionId,
  seq = 0,
): CanonicalEvent {
  return {
    eventId: createEventId(),
    seq,
    sessionId,
    timestamp: NOW_ISO,
    type: "session.created",
    workspaceRoot: "/workspace",
  };
}

describe("InMemoryEventBus", () => {
  it("delivers events to global and typed subscribers and respects unsubscribe", async () => {
    const bus = new InMemoryEventBus();
    const sessionId = createSessionId();

    const receivedGlobal: string[] = [];
    const receivedLlmModels: string[] = [];

    const unsubGlobal = bus.subscribe((event) => {
      receivedGlobal.push(event.type);
    });

    const unsubTyped = bus.subscribeType("llm.completed", async (event) => {
      await Promise.resolve();
      receivedLlmModels.push(event.model);
    });

    await bus.emit(makeSessionCreatedEvent(sessionId, 0));
    await bus.emit({
      eventId: createEventId(),
      seq: 1,
      sessionId,
      timestamp: NOW_ISO,
      type: "llm.completed",
      role: "coder",
      provider: "openai",
      model: "gpt-4.1",
      message: makeAssistantMessage("done"),
      finishReason: "stop",
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      durationMs: 120,
    });

    expect(receivedGlobal).toEqual(["session.created", "llm.completed"]);
    expect(receivedLlmModels).toEqual(["gpt-4.1"]);

    unsubGlobal();
    unsubTyped();
    unsubTyped();

    await bus.emit({
      eventId: createEventId(),
      seq: 2,
      sessionId,
      timestamp: NOW_ISO,
      type: "llm.completed",
      role: "coder",
      provider: "openai",
      model: "gpt-4.1-mini",
      message: makeAssistantMessage("ignored"),
      finishReason: "stop",
      usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
      durationMs: 20,
    });

    expect(receivedGlobal).toEqual(["session.created", "llm.completed"]);
    expect(receivedLlmModels).toEqual(["gpt-4.1"]);
  });

  it("awaits async listeners in registration order and handles mid-emit unsubscribe", async () => {
    const bus = new InMemoryEventBus();
    const sessionId = createSessionId();
    const order: string[] = [];
    const unsubFirst = bus.subscribe(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      order.push("first");
      unsubFirst();
    });
    bus.subscribe(() => {
      order.push("second");
    });

    await bus.emit(makeSessionCreatedEvent(sessionId, 0));
    await bus.emit(makeSessionCreatedEvent(sessionId, 1));

    expect(order).toEqual(["first", "second", "second"]);
  });
});

describe("JsonlTraceSink", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  it("serializes concurrent writes into valid TraceRecord JSONL without interleaving", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "harness-obs-"));
    tempDirs.push(rootDir);
    const traceDir = path.join(rootDir, "nested", "traces");
    const sessionId = createSessionId();
    const sink = new JsonlTraceSink(traceDir);

    const events: CanonicalEvent[] = Array.from({ length: 25 }, (_, seq) =>
      makeSessionCreatedEvent(sessionId, seq),
    );

    const pendingWrites = events.map((event) => sink.write(event));
    await Promise.all(pendingWrites);
    await sink.flush();

    const filePath = resolveTraceFilePath(traceDir, sessionId);
    const raw = await readFile(filePath, "utf8");
    const lines = raw.trimEnd().split("\n");

    expect(lines).toHaveLength(25);
    const parsedSeqs = lines.map((line) => {
      const record = TraceRecordSchema.parse(JSON.parse(line));
      return record.event.seq;
    });
    expect(parsedSeqs).toEqual(events.map((event) => event.seq));

    await sink.close();
    await expect(
      sink.write(makeSessionCreatedEvent(sessionId, 26)),
    ).rejects.toThrow("JsonlTraceSink is closed");
  });

  it("supports custom file path resolution and flushes pending writes on close", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "harness-obs-custom-"));
    tempDirs.push(rootDir);
    const sessionId = createSessionId();
    const sink = new JsonlTraceSink({
      traceDir: rootDir,
      resolveFilePath: (dir, id) => path.join(dir, `custom-${id}.log`),
    });

    const writePromise = sink.write(makeSessionCreatedEvent(sessionId, 0));
    await sink.close();
    await writePromise;

    const raw = await readFile(
      path.join(rootDir, `custom-${sessionId}.log`),
      "utf8",
    );
    const record = TraceRecordSchema.parse(JSON.parse(raw.trim()));
    expect(record.event.sessionId).toBe(sessionId);
  });
});

describe("InMemoryMetricsCollector", () => {
  it("returns zeroed summary for unknown sessions and validates against schema", () => {
    const collector = new InMemoryMetricsCollector();
    const sessionId = createSessionId();

    const summary = collector.getSummary(sessionId);
    expect(MetricsSummarySchema.parse(summary)).toEqual({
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
    });
  });

  it("aggregates LLM, tool, verify, compaction, duration, and role breakdowns", () => {
    const collector = new InMemoryMetricsCollector();
    const sessionA = createSessionId();
    const sessionB = createSessionId();

    collector.record({
      eventId: createEventId(),
      seq: 0,
      sessionId: sessionA,
      timestamp: NOW_ISO,
      type: "llm.completed",
      role: "coder",
      provider: "anthropic",
      model: "claude-sonnet-4",
      message: makeAssistantMessage("step 1"),
      finishReason: "tool_calls",
      usage: {
        inputTokens: 100,
        outputTokens: 40,
        cacheReadTokens: 20,
        cacheWriteTokens: 10,
        totalTokens: 170,
        estimatedCostUsd: 0.0025,
      },
      durationMs: 350,
    });

    collector.record({
      eventId: createEventId(),
      seq: 1,
      sessionId: sessionA,
      timestamp: NOW_ISO,
      type: "tool.completed",
      toolCallId: createToolCallId(),
      toolName: "read_file",
      ok: true,
      content: "ok",
      durationMs: 25,
    });

    collector.record({
      eventId: createEventId(),
      seq: 2,
      sessionId: sessionA,
      timestamp: NOW_ISO,
      type: "tool.completed",
      toolCallId: createToolCallId(),
      toolName: "run_command",
      ok: false,
      content: "failed",
      durationMs: 80,
    });

    collector.record({
      eventId: createEventId(),
      seq: 3,
      sessionId: sessionA,
      timestamp: NOW_ISO,
      type: "context.compacted",
      strategy: "sliding",
      beforeTokens: 5000,
      afterTokens: 1200,
      droppedMessageCount: 8,
    });

    collector.record({
      eventId: createEventId(),
      seq: 4,
      sessionId: sessionA,
      timestamp: NOW_ISO,
      type: "verify.started",
      goal: "Verify all tests pass",
      maxIterations: 3,
    });

    collector.record({
      eventId: createEventId(),
      seq: 5,
      sessionId: sessionA,
      timestamp: NOW_ISO,
      type: "llm.completed",
      role: "reviewer",
      provider: "openai",
      model: "gpt-4.1",
      message: makeAssistantMessage("looks good"),
      finishReason: "stop",
      usage: {
        inputTokens: 200,
        outputTokens: 50,
        totalTokens: 250,
        estimatedCostUsd: 0.004,
      },
      durationMs: 200,
    });

    const summaryWithoutTurn = collector.getSummary(sessionA);
    expect(summaryWithoutTurn.totalDurationMs).toBe(655);

    collector.record({
      eventId: createEventId(),
      seq: 6,
      sessionId: sessionA,
      timestamp: NOW_ISO,
      type: "turn.completed",
      role: "coder",
      finishReason: "stop",
      durationMs: 900,
    });

    collector.record({
      eventId: createEventId(),
      seq: 0,
      sessionId: sessionB,
      timestamp: NOW_ISO,
      type: "llm.completed",
      role: "explorer",
      provider: "google",
      model: "gemini-2.5-flash",
      message: makeAssistantMessage("found"),
      finishReason: "stop",
      usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
      durationMs: 110,
    });

    const summaryA = MetricsSummarySchema.parse(collector.getSummary(sessionA));
    expect(summaryA.totalLlmCalls).toBe(2);
    expect(summaryA.totalToolCalls).toBe(2);
    expect(summaryA.failedToolCalls).toBe(1);
    expect(summaryA.verifyRuns).toBe(1);
    expect(summaryA.compactionCount).toBe(1);
    expect(summaryA.totalDurationMs).toBe(900);
    expect(summaryA.tokens.inputTokens).toBe(300);
    expect(summaryA.tokens.outputTokens).toBe(90);
    expect(summaryA.tokens.cacheReadTokens).toBe(20);
    expect(summaryA.tokens.cacheWriteTokens).toBe(10);
    expect(summaryA.tokens.totalTokens).toBe(420);
    expect(summaryA.tokens.estimatedCostUsd).toBeCloseTo(0.0065, 8);
    expect(summaryA.byRole["coder"]).toEqual({
      llmCalls: 1,
      tokens: {
        inputTokens: 100,
        outputTokens: 40,
        cacheReadTokens: 20,
        cacheWriteTokens: 10,
        totalTokens: 170,
        estimatedCostUsd: 0.0025,
      },
    });
    expect(summaryA.byRole["reviewer"]).toEqual({
      llmCalls: 1,
      tokens: {
        inputTokens: 200,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 250,
        estimatedCostUsd: 0.004,
      },
    });

    summaryA.tokens.totalTokens = 99999;
    expect(collector.getSummary(sessionA).tokens.totalTokens).toBe(420);

    collector.reset(sessionA);
    expect(collector.getSummary(sessionA).totalLlmCalls).toBe(0);
    expect(collector.getSummary(sessionB).totalLlmCalls).toBe(1);

    collector.reset();
    expect(collector.getSummary(sessionB).totalLlmCalls).toBe(0);
  });
});
