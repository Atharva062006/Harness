import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ValidationError,
  createEventId,
  createSessionId,
  createToolCallId,
  type CanonicalEvent,
  type CanonicalMessage,
  type SessionId,
} from "@harness/contracts";
import {
  DefaultPrefixCacheStrategy,
  JsonlEventStore,
  NoopCacheStrategy,
  SlidingCompactionContextManager,
  estimateMessageTokens,
  estimateTextTokens,
  truncateText,
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "harness-context-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

const TS = "2026-12-10T12:00:00.000Z";

function makeUserEvent(
  sessionId: SessionId,
  seq: number,
  text: string,
  id = `user_${seq}`,
): CanonicalEvent {
  return {
    eventId: createEventId(),
    seq,
    sessionId,
    timestamp: TS,
    type: "user.message",
    message: {
      id,
      role: "user",
      createdAt: TS,
      parts: [{ type: "text", text }],
    },
  };
}

function makeAssistantEvent(
  sessionId: SessionId,
  seq: number,
  message: CanonicalMessage,
): CanonicalEvent {
  return {
    eventId: createEventId(),
    seq,
    sessionId,
    timestamp: TS,
    type: "llm.completed",
    role: "coder",
    provider: "openai",
    model: "gpt-4o",
    message,
    finishReason: "stop",
    usage: {
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    },
    durationMs: 12,
  };
}

describe("JsonlEventStore", () => {
  it("handles missing directories and empty sessions gracefully", async () => {
    const baseDir = path.join(await makeTempDir(), "nested-store");
    const store = new JsonlEventStore(baseDir);
    const sessionId = createSessionId();

    expect(await store.listSessions()).toEqual([]);
    expect(await store.readSession(sessionId)).toEqual([]);
    expect(await store.getLastSeq(sessionId)).toBe(-1);
  });

  it("persists non-ephemeral events, skips ephemeral events, and supports fromSeq", async () => {
    const baseDir = await makeTempDir();
    const store = new JsonlEventStore(baseDir);
    const sessionId = createSessionId();

    const created: CanonicalEvent = {
      eventId: createEventId(),
      seq: 0,
      sessionId,
      timestamp: TS,
      type: "session.created",
      workspaceRoot: "/repo",
    };
    const delta: CanonicalEvent = {
      eventId: createEventId(),
      seq: 1,
      sessionId,
      timestamp: TS,
      ephemeral: true,
      type: "llm.delta",
      chunk: { type: "text_delta", delta: "hel" },
    };
    const userMsg = makeUserEvent(sessionId, 2, "hello");

    await store.append(created);
    await store.append(delta);
    await store.append(userMsg);

    expect(await store.listSessions()).toEqual([sessionId]);
    expect(await store.getLastSeq(sessionId)).toBe(2);

    const all = await store.readSession(sessionId);
    expect(all).toHaveLength(2);
    expect(all.map((e) => e.seq)).toEqual([0, 2]);

    const tail = await store.readSession(sessionId, { fromSeq: 2 });
    expect(tail).toHaveLength(1);
    expect(tail[0]?.type).toBe("user.message");
  });

  it("serializes concurrent writes for the same session and orders reads by seq", async () => {
    const baseDir = await makeTempDir();
    const store = new JsonlEventStore(baseDir);
    const sessionId = createSessionId();

    const seqs = [4, 0, 3, 1, 2];
    await Promise.all(
      seqs.map((seq) => store.append(makeUserEvent(sessionId, seq, `msg-${seq}`))),
    );

    const events = await store.readSession(sessionId);
    expect(events.map((e) => e.seq)).toEqual([0, 1, 2, 3, 4]);
    expect(await store.getLastSeq(sessionId)).toBe(4);
  });

  it("validates JSONL lines on read and rejects corrupt or invalid entries", async () => {
    const baseDir = await makeTempDir();
    const store = new JsonlEventStore(baseDir);
    const sessionId = createSessionId();
    const filePath = path.join(baseDir, `${sessionId}.jsonl`);

    await writeFile(filePath, "{bad json\n", "utf8");
    await expect(store.readSession(sessionId)).rejects.toBeInstanceOf(
      ValidationError,
    );

    await writeFile(filePath, '{"type":"unknown.event"}\n', "utf8");
    await expect(store.readSession(sessionId)).rejects.toBeInstanceOf(
      ValidationError,
    );

    await writeFile(filePath, `${JSON.stringify(makeUserEvent(sessionId, 0, "ok"))}\n`, "utf8");
    await appendFile(filePath, "\n", "utf8");
    const valid = await store.readSession(sessionId);
    expect(valid).toHaveLength(1);
  });
});

describe("CacheStrategy implementations", () => {
  const sampleMsg: CanonicalMessage = {
    id: "m1",
    role: "user",
    createdAt: TS,
    parts: [{ type: "text", text: "Hello" }],
  };

  it("NoopCacheStrategy emits no hints", () => {
    const strategy = new NoopCacheStrategy();
    expect(strategy.name).toBe("noop");
    expect(
      strategy.planHints({
        system: "You are helpful.",
        messages: [sampleMsg],
        toolCount: 3,
      }),
    ).toEqual({});
  });

  it("DefaultPrefixCacheStrategy attaches system, tool, and trailing history hints", () => {
    const strategy = new DefaultPrefixCacheStrategy({ ttl: "5m" });
    expect(strategy.name).toBe("default-prefix");

    const decision = strategy.planHints({
      system: "System prompt",
      messages: [
        sampleMsg,
        {
          id: "m2",
          role: "assistant",
          createdAt: TS,
          parts: [{ type: "text", text: "Hi there" }],
        },
      ],
      toolCount: 4,
    });

    expect(decision.attachSystemHint).toEqual({
      scope: "system",
      ttl: "5m",
      priority: 100,
    });
    expect(decision.attachToolHint).toEqual({
      scope: "tools",
      ttl: "5m",
      priority: 90,
    });
    expect(decision.messageHintIndices).toEqual([
      {
        index: 1,
        hint: {
          scope: "history",
          ttl: "5m",
          priority: 80,
        },
      },
    ]);
  });

  it("DefaultPrefixCacheStrategy omits tool and history hints when absent", () => {
    const strategy = new DefaultPrefixCacheStrategy();
    const decision = strategy.planHints({
      system: "   ",
      messages: [],
      toolCount: 0,
    });

    expect(decision.attachSystemHint).toBeUndefined();
    expect(decision.attachToolHint).toBeUndefined();
    expect(decision.messageHintIndices).toBeUndefined();
  });
});

describe("token-estimator helpers", () => {
  it("deterministically estimates text and message tokens", () => {
    expect(estimateTextTokens("")).toBe(0);
    expect(estimateTextTokens("abcd")).toBe(1);
    expect(estimateTextTokens("abcde")).toBe(2);

    const msg: CanonicalMessage = {
      id: "m1",
      role: "assistant",
      createdAt: TS,
      parts: [
        { type: "text", text: "12345678" },
        {
          type: "tool_call",
          toolCallId: createToolCallId(),
          toolName: "read_file",
          input: { path: "a.ts" },
        },
      ],
    };
    expect(estimateMessageTokens(msg)).toBe(estimateMessageTokens(msg));
    expect(estimateMessageTokens(msg)).toBeGreaterThan(6);
  });

  it("truncates text cleanly within maxChars", () => {
    expect(truncateText("short", 10)).toBe("short");
    expect(truncateText("abcdef", 0)).toBe("");
    expect(truncateText("abcdef", 4)).toBe("abcd");

    const longText = "A".repeat(100) + "Z".repeat(100);
    const truncated = truncateText(longText, 60);
    expect(truncated.length).toBeLessThanOrEqual(60);
    expect(truncated).toContain("...[truncated]...");
    expect(truncated.startsWith("A")).toBe(true);
    expect(truncated.endsWith("Z")).toBe(true);
  });
});

describe("SlidingCompactionContextManager", () => {
  it("converts events, merges context.compacted boundaries, truncates tool output, and applies cache hints", async () => {
    const sessionId = createSessionId();
    const callId = createToolCallId();
    const manager = new SlidingCompactionContextManager();
    expect(manager.name).toBe("sliding-compaction");

    const summaryMsg: CanonicalMessage = {
      id: "summary_1",
      role: "user",
      createdAt: TS,
      parts: [{ type: "text", text: "[Earlier summary]" }],
    };

    const bigToolOutput = "X".repeat(200);
    const assistantMsg: CanonicalMessage = {
      id: "asst_4",
      role: "assistant",
      createdAt: TS,
      parts: [
        {
          type: "tool_call",
          toolCallId: callId,
          toolName: "read_file",
          input: { path: "README.md" },
        },
      ],
    };

    const events: CanonicalEvent[] = [
      makeUserEvent(sessionId, 0, "old message 1"),
      makeAssistantEvent(sessionId, 1, {
        id: "old_asst",
        role: "assistant",
        createdAt: TS,
        parts: [{ type: "text", text: "old reply" }],
      }),
      {
        eventId: createEventId(),
        seq: 2,
        sessionId,
        timestamp: TS,
        type: "context.compacted",
        strategy: "sliding-compaction",
        beforeTokens: 100,
        afterTokens: 20,
        droppedMessageCount: 2,
        summaryMessage: summaryMsg,
      },
      makeUserEvent(sessionId, 3, "Inspect README"),
      makeAssistantEvent(sessionId, 4, assistantMsg),
      {
        eventId: createEventId(),
        seq: 5,
        sessionId,
        timestamp: TS,
        type: "tool.completed",
        toolCallId: callId,
        toolName: "read_file",
        ok: true,
        content: bigToolOutput,
        durationMs: 5,
      },
      {
        eventId: createEventId(),
        seq: 6,
        sessionId,
        timestamp: TS,
        type: "turn.completed",
        role: "coder",
        finishReason: "stop",
        finalMessage: assistantMsg,
        durationMs: 20,
      },
    ];

    const result = await manager.buildContext({
      sessionId,
      role: "coder",
      systemPrompt: "Base instructions.",
      workspaceSummary: "Node 22 TS repo",
      events,
      budget: {
        maxContextTokens: 4000,
        reservedOutputTokens: 500,
        maxToolOutputChars: 60,
      },
    });

    expect(result.system).toContain("Base instructions.");
    expect(result.system).toContain("Node 22 TS repo");
    expect(result.systemCacheHint).toEqual({
      scope: "system",
      ttl: "ephemeral",
      priority: 100,
    });
    expect(result.compacted).toBe(false);
    expect(result.droppedEventCount).toBe(0);
    expect(result.messages.map((m) => m.id)).toEqual([
      "summary_1",
      "user_3",
      "asst_4",
      result.messages[3]?.id,
    ]);

    const toolMsg = result.messages[3];
    expect(toolMsg?.role).toBe("tool");
    const toolPart = toolMsg?.parts[0];
    expect(toolPart?.type).toBe("tool_result");
    if (toolPart?.type === "tool_result") {
      expect(toolPart.content.length).toBeLessThanOrEqual(60);
      expect(toolPart.cacheHint).toEqual({
        scope: "history",
        ttl: "ephemeral",
        priority: 80,
      });
    }
  });

  it("compacts oldest turns when exceeding available token budget", async () => {
    const sessionId = createSessionId();
    const manager = new SlidingCompactionContextManager();

    const events: CanonicalEvent[] = [
      makeUserEvent(sessionId, 0, "Turn one ".repeat(30)),
      makeAssistantEvent(sessionId, 1, {
        id: "asst_1",
        role: "assistant",
        createdAt: TS,
        parts: [{ type: "text", text: "Answer one ".repeat(30) }],
      }),
      makeUserEvent(sessionId, 2, "Turn two ".repeat(30)),
      makeAssistantEvent(sessionId, 3, {
        id: "asst_3",
        role: "assistant",
        createdAt: TS,
        parts: [{ type: "text", text: "Answer two ".repeat(30) }],
      }),
      makeUserEvent(sessionId, 4, "Latest question"),
    ];

    const result = await manager.buildContext({
      sessionId,
      role: "coder",
      systemPrompt: "Sys",
      events,
      budget: {
        maxContextTokens: 280,
        reservedOutputTokens: 80,
      },
      cacheStrategy: new NoopCacheStrategy(),
    });

    expect(result.compacted).toBe(true);
    expect(result.droppedEventCount).toBeGreaterThanOrEqual(2);
    expect(result.estimatedInputTokens).toBeLessThanOrEqual(200);
    expect(result.systemCacheHint).toBeUndefined();
    expect(result.messages[0]?.metadata?.compactedSummary).toBe(true);
    expect(result.messages[result.messages.length - 1]?.id).toBe("user_4");
  });

  it("uses injected summarizer callback and supports explicit compact()", async () => {
    const sessionId = createSessionId();
    const summarizer = vi.fn(
      async ({ messages }: { messages: readonly CanonicalMessage[] }) => {
        return `Custom summary for ${messages.length} msgs`;
      },
    );
    const manager = new SlidingCompactionContextManager({ summarizer });

    const events: CanonicalEvent[] = [
      makeUserEvent(sessionId, 0, "First prompt ".repeat(20)),
      makeAssistantEvent(sessionId, 1, {
        id: "a1",
        role: "assistant",
        createdAt: TS,
        parts: [{ type: "text", text: "First reply ".repeat(20) }],
      }),
      makeUserEvent(sessionId, 2, "Second prompt"),
    ];

    const built = await manager.buildContext({
      sessionId,
      role: "coder",
      systemPrompt: "Sys",
      events,
      budget: {
        maxContextTokens: 160,
        reservedOutputTokens: 40,
      },
    });

    expect(summarizer).toHaveBeenCalledTimes(1);
    expect(built.compacted).toBe(true);
    const firstPart = built.messages[0]?.parts[0];
    expect(firstPart?.type === "text" ? firstPart.text : "").toContain(
      "Custom summary for 2 msgs",
    );

    const compacted = await manager.compact(events, {
      maxContextTokens: 160,
      reservedOutputTokens: 40,
    });
    expect(compacted.keptFromSeq).toBe(2);
    expect(compacted.beforeTokens).toBeGreaterThan(compacted.afterTokens);
  });

  it("propagates toolCount cache hints and preserves keptFromSeq after context.compacted", async () => {
    const sessionId = createSessionId();
    const manager = new SlidingCompactionContextManager();
    const events: CanonicalEvent[] = [
      makeUserEvent(sessionId, 0, "Old question"),
      makeUserEvent(sessionId, 1, "Kept follow-up"),
      {
        eventId: createEventId(),
        seq: 2,
        sessionId,
        timestamp: TS,
        type: "context.compacted",
        strategy: "sliding-compaction",
        beforeTokens: 200,
        afterTokens: 80,
        droppedMessageCount: 1,
        keptFromSeq: 1,
        summaryMessage: {
          id: "sum_after",
          role: "system",
          createdAt: TS,
          parts: [{ type: "text", text: "Compacted summary" }],
        },
      },
    ];

    const built = await manager.buildContext({
      sessionId,
      role: "coder",
      systemPrompt: "Sys",
      events,
      toolCount: 4,
      budget: {
        maxContextTokens: 4000,
        reservedOutputTokens: 400,
      },
    });

    expect(built.messages.map((m) => m.id)).toEqual(["sum_after", "user_1"]);
    expect(built.metadata?.toolCacheHint).toEqual({
      scope: "tools",
      ttl: "ephemeral",
      priority: 90,
    });
  });
});
