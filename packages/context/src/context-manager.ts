import {
  createId,
  type CacheHint,
  type CacheStrategy,
  type CanonicalEvent,
  type CanonicalMessage,
  type ContextBuildInput,
  type ContextBuildOutput,
  type ContextBudget,
  type ContextManager,
  type MessagePart,
} from "@harness/contracts";
import { DefaultPrefixCacheStrategy } from "./cache-strategy.js";
import {
  estimateMessageTokens,
  estimateTextTokens,
  truncateText,
} from "./token-estimator.js";

/** Async callback generating a summary string for compacted messages. */
export type ContextSummarizer = (input: {
  messages: readonly CanonicalMessage[];
  budget: ContextBudget;
}) => Promise<string>;

/** Configuration options for {@link SlidingCompactionContextManager}. */
export interface SlidingCompactionOptions {
  readonly cacheStrategy?: CacheStrategy;
  readonly summarizer?: ContextSummarizer;
}

interface MessageRecord {
  readonly message: CanonicalMessage;
  readonly seq: number;
  readonly eventCount: number;
}

function buildSystemPrompt(
  systemPrompt: string,
  workspaceSummary?: string,
): string {
  if (workspaceSummary && workspaceSummary.trim().length > 0) {
    return `${systemPrompt}\n\n## Workspace Summary\n${workspaceSummary}`;
  }
  return systemPrompt;
}

function extractToolCompletedContent(
  event: Extract<CanonicalEvent, { type: "tool.completed" }>,
): string {
  if (event.ok || !event.error) {
    return event.content;
  }
  const errorLine = `[${event.error.code}] ${event.error.message}`;
  return event.content.length > 0
    ? `${event.content}\n${errorLine}`
    : errorLine;
}

function eventsToRecords(events: readonly CanonicalEvent[]): MessageRecord[] {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const records: MessageRecord[] = [];
  const seenMessageIds = new Set<string>();

  for (const event of sorted) {
    switch (event.type) {
      case "user.message":
      case "llm.completed": {
        seenMessageIds.add(event.message.id);
        records.push({
          message: event.message,
          seq: event.seq,
          eventCount: 1,
        });
        break;
      }
      case "tool.completed": {
        const toolMessage: CanonicalMessage = {
          id: `msg_${event.eventId}`,
          role: "tool",
          createdAt: event.timestamp,
          parts: [
            {
              type: "tool_result",
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              content: extractToolCompletedContent(event),
              isError: !event.ok,
            },
          ],
        };
        records.push({
          message: toolMessage,
          seq: event.seq,
          eventCount: 1,
        });
        break;
      }
      case "turn.completed": {
        if (event.finalMessage && !seenMessageIds.has(event.finalMessage.id)) {
          seenMessageIds.add(event.finalMessage.id);
          records.push({
            message: event.finalMessage,
            seq: event.seq,
            eventCount: 1,
          });
        }
        break;
      }
      case "context.compacted": {
        const retained =
          event.keptFromSeq !== undefined
            ? records.filter((r) => r.seq >= event.keptFromSeq!)
            : [];
        records.length = 0;
        if (event.summaryMessage) {
          seenMessageIds.add(event.summaryMessage.id);
          records.push({
            message: event.summaryMessage,
            seq: event.seq,
            eventCount: 1,
          });
        }
        records.push(...retained);
        break;
      }
      default:
        break;
    }
  }

  return records;
}

function truncateToolOutputs(
  records: readonly MessageRecord[],
  maxToolOutputChars?: number,
): { records: MessageRecord[]; truncatedCount: number } {
  if (maxToolOutputChars === undefined) {
    return { records: [...records], truncatedCount: 0 };
  }

  let truncatedCount = 0;
  const next: MessageRecord[] = records.map((record) => {
    let changed = false;
    const parts: MessagePart[] = record.message.parts.map((part) => {
      if (
        part.type === "tool_result" &&
        part.content.length > maxToolOutputChars
      ) {
        changed = true;
        truncatedCount += 1;
        return {
          ...part,
          content: truncateText(part.content, maxToolOutputChars),
        };
      }
      return part;
    });

    if (!changed) {
      return record;
    }

    return {
      ...record,
      message: {
        ...record.message,
        parts,
      },
    };
  });

  return { records: next, truncatedCount };
}

function groupIntoTurns(records: readonly MessageRecord[]): MessageRecord[][] {
  const turns: MessageRecord[][] = [];
  for (const record of records) {
    if (
      turns.length === 0 ||
      (record.message.role === "user" &&
        !(record.message.metadata?.compactedSummary === true))
    ) {
      turns.push([record]);
    } else {
      turns[turns.length - 1]?.push(record);
    }
  }
  return turns;
}

function groupIntoAtomicUnits(
  records: readonly MessageRecord[],
): MessageRecord[][] {
  const units: MessageRecord[][] = [];
  for (const record of records) {
    if (record.message.role === "tool" && units.length > 0) {
      const prevUnit = units[units.length - 1];
      const prevLast = prevUnit?.[prevUnit.length - 1];
      if (
        prevLast &&
        (prevLast.message.role === "assistant" ||
          prevLast.message.role === "tool")
      ) {
        prevUnit?.push(record);
        continue;
      }
    }
    units.push([record]);
  }
  return units;
}

function sumTokens(records: readonly MessageRecord[]): number {
  let total = 0;
  for (const r of records) {
    total += estimateMessageTokens(r.message);
  }
  return total;
}

function extractMessageSnippet(message: CanonicalMessage): string {
  const chunks: string[] = [];
  for (const part of message.parts) {
    if (part.type === "text" && part.text.trim().length > 0) {
      chunks.push(part.text.trim());
    } else if (part.type === "tool_call") {
      chunks.push(`call:${part.toolName}`);
    } else if (part.type === "tool_result") {
      const status = part.isError ? "error" : "ok";
      chunks.push(`result:${part.toolName}(${status})`);
    }
  }
  return truncateText(chunks.join(" | "), 160, "...");
}

function buildDeterministicSummaryText(
  messages: readonly CanonicalMessage[],
): string {
  let userCount = 0;
  let assistantCount = 0;
  let toolCount = 0;
  const userHighlights: string[] = [];
  const toolSummaries: string[] = [];
  let lastAssistantSnippet = "";

  for (const msg of messages) {
    if (msg.role === "user") {
      userCount += 1;
      const snippet = extractMessageSnippet(msg);
      if (snippet.length > 0) {
        userHighlights.push(`- ${snippet}`);
      }
    } else if (msg.role === "assistant") {
      assistantCount += 1;
      const snippet = extractMessageSnippet(msg);
      if (snippet.length > 0) {
        lastAssistantSnippet = snippet;
      }
    } else if (msg.role === "tool") {
      toolCount += 1;
      for (const part of msg.parts) {
        if (part.type === "tool_result") {
          toolSummaries.push(
            `${part.toolName}:${part.isError ? "error" : "ok"}`,
          );
        }
      }
    }
  }

  const lines = [
    `[Compacted History: ${messages.length} messages (${userCount} user, ${assistantCount} assistant, ${toolCount} tool)]`,
  ];

  const recentUsers = userHighlights.slice(-4);
  if (recentUsers.length > 0) {
    lines.push("Earlier user requests:", ...recentUsers);
  }

  if (toolSummaries.length > 0) {
    const uniqueTools = [...new Set(toolSummaries)].slice(0, 12);
    lines.push(`Tools executed: ${uniqueTools.join(", ")}`);
  }

  if (lastAssistantSnippet.length > 0) {
    lines.push(`Last compacted assistant note: ${lastAssistantSnippet}`);
  }

  return lines.join("\n");
}

function selectSplit(
  records: readonly MessageRecord[],
  targetMessageTokens: number,
  summaryReserveTokens: number,
  forceSplit: boolean,
): { dropped: MessageRecord[]; kept: MessageRecord[] } {
  const turns = groupIntoTurns(records);
  const groups = turns.length >= 2 ? turns : groupIntoAtomicUnits(records);

  if (groups.length <= 1) {
    if (forceSplit && records.length > 1) {
      const splitIdx = Math.floor(records.length / 2);
      return {
        dropped: records.slice(0, splitIdx),
        kept: records.slice(splitIdx),
      };
    }
    if (forceSplit) {
      return { dropped: [...records], kept: [] };
    }
    return { dropped: [...records], kept: [] };
  }

  for (let keepCount = groups.length - 1; keepCount >= 1; keepCount--) {
    const splitAt = groups.length - keepCount;
    const kept = groups.slice(splitAt).flat();
    if (sumTokens(kept) + summaryReserveTokens <= targetMessageTokens) {
      return {
        dropped: groups.slice(0, splitAt).flat(),
        kept,
      };
    }
  }

  if (turns.length >= 2) {
    const atomicUnits = groupIntoAtomicUnits(records);
    if (atomicUnits.length > 1) {
      for (
        let keepCount = atomicUnits.length - 1;
        keepCount >= 1;
        keepCount--
      ) {
        const splitAt = atomicUnits.length - keepCount;
        const kept = atomicUnits.slice(splitAt).flat();
        if (sumTokens(kept) + summaryReserveTokens <= targetMessageTokens) {
          return {
            dropped: atomicUnits.slice(0, splitAt).flat(),
            kept,
          };
        }
      }
    }
  }

  const lastGroup = groups[groups.length - 1] ?? [];
  if (!forceSplit && sumTokens(lastGroup) <= targetMessageTokens) {
    return {
      dropped: groups.slice(0, -1).flat(),
      kept: [...lastGroup],
    };
  }

  return {
    dropped: [...records],
    kept: [],
  };
}

function applyCacheHintToMessage(
  message: CanonicalMessage,
  hint: CacheHint,
): CanonicalMessage {
  const parts = [...message.parts];
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (part && (part.type === "text" || part.type === "tool_result")) {
      parts[i] = { ...part, cacheHint: hint };
      return { ...message, parts };
    }
  }
  return message;
}

function fitSummaryToBudget(
  summaryMessage: CanonicalMessage,
  availableTokens: number,
): CanonicalMessage | undefined {
  if (availableTokens < 12) {
    return undefined;
  }
  if (estimateMessageTokens(summaryMessage) <= availableTokens) {
    return summaryMessage;
  }
  const maxChars = Math.max(16, (availableTokens - 8) * 4);
  const parts: MessagePart[] = summaryMessage.parts.map((part) =>
    part.type === "text"
      ? { ...part, text: truncateText(part.text, maxChars) }
      : part,
  );
  return { ...summaryMessage, parts };
}

/** Sliding-window context manager with tool truncation, compaction, and cache hinting. */
export class SlidingCompactionContextManager implements ContextManager {
  readonly name = "sliding-compaction";
  private readonly defaultCacheStrategy: CacheStrategy;
  private readonly summarizer?: ContextSummarizer;

  /** Creates a sliding compaction context manager. */
  constructor(options: SlidingCompactionOptions = {}) {
    this.defaultCacheStrategy =
      options.cacheStrategy ?? new DefaultPrefixCacheStrategy();
    this.summarizer = options.summarizer;
  }

  /** Builds bounded model context from canonical events and applies cache hints. */
  async buildContext(input: ContextBuildInput): Promise<ContextBuildOutput> {
    const system = buildSystemPrompt(input.systemPrompt, input.workspaceSummary);
    const systemTokens = estimateTextTokens(system);

    const rawRecords = eventsToRecords(input.events);
    const { records, truncatedCount } = truncateToolOutputs(
      rawRecords,
      input.budget.maxToolOutputChars,
    );

    const maxInputTokens = Math.max(
      0,
      input.budget.maxContextTokens - input.budget.reservedOutputTokens,
    );
    const triggerTokens =
      input.budget.compactionTriggerRatio !== undefined
        ? Math.floor(maxInputTokens * input.budget.compactionTriggerRatio)
        : maxInputTokens;

    const currentTotalTokens = systemTokens + sumTokens(records);

    let finalMessages: CanonicalMessage[];
    let compacted = false;
    let droppedEventCount = 0;

    if (currentTotalTokens <= triggerTokens && currentTotalTokens <= maxInputTokens) {
      finalMessages = records.map((r) => r.message);
    } else {
      compacted = true;
      const targetMessageTokens = Math.max(0, triggerTokens - systemTokens);
      const summaryAllowance = Math.min(
        160,
        Math.floor(targetMessageTokens * 0.25),
      );

      const { dropped, kept } = selectSplit(
        records,
        targetMessageTokens,
        summaryAllowance,
        false,
      );

      const keptRecords = [...kept];
      const droppedRecords = [...dropped];

      const maxMessageTokens = Math.max(0, maxInputTokens - systemTokens);
      while (
        keptRecords.length > 0 &&
        sumTokens(keptRecords) > maxMessageTokens
      ) {
        const removed = keptRecords.shift();
        if (removed) {
          droppedRecords.push(removed);
        }
      }

      if (droppedRecords.length > 0) {
        const summaryMessage = await this.createSummaryMessage(
          droppedRecords.map((r) => r.message),
          input.budget,
        );
        const remainingForSummary = Math.max(
          0,
          maxMessageTokens - sumTokens(keptRecords),
        );
        const fittedSummary = fitSummaryToBudget(
          summaryMessage,
          remainingForSummary,
        );

        finalMessages = fittedSummary
          ? [fittedSummary, ...keptRecords.map((r) => r.message)]
          : keptRecords.map((r) => r.message);
      } else {
        finalMessages = keptRecords.map((r) => r.message);
      }

      droppedEventCount = droppedRecords.reduce(
        (sum, r) => sum + r.eventCount,
        0,
      );
    }

    const strategy = input.cacheStrategy ?? this.defaultCacheStrategy;
    const decision = strategy.planHints({
      system,
      messages: finalMessages,
      toolCount: input.toolCount ?? 0,
    });

    const hintedMessages = [...finalMessages];
    for (const entry of decision.messageHintIndices ?? []) {
      const target = hintedMessages[entry.index];
      if (target) {
        hintedMessages[entry.index] = applyCacheHintToMessage(
          target,
          entry.hint,
        );
      }
    }

    const estimatedInputTokens =
      systemTokens +
      hintedMessages.reduce((sum, msg) => sum + estimateMessageTokens(msg), 0);

    return {
      system,
      ...(decision.attachSystemHint !== undefined
        ? { systemCacheHint: decision.attachSystemHint }
        : {}),
      messages: hintedMessages,
      estimatedInputTokens,
      compacted,
      droppedEventCount,
      metadata: {
        strategy: this.name,
        cacheStrategy: strategy.name,
        ...(decision.attachToolHint !== undefined
          ? { toolCacheHint: decision.attachToolHint }
          : {}),
        ...(truncatedCount > 0 ? { truncatedToolOutputs: truncatedCount } : {}),
      },
    };
  }

  /** Explicitly compacts older session events into a summary message and sequence boundary. */
  async compact(
    events: readonly CanonicalEvent[],
    budget: ContextBudget,
  ): Promise<{
    summaryMessage: CanonicalMessage;
    keptFromSeq: number;
    beforeTokens: number;
    afterTokens: number;
  }> {
    const rawRecords = eventsToRecords(events);
    const { records } = truncateToolOutputs(
      rawRecords,
      budget.maxToolOutputChars,
    );
    const beforeTokens = sumTokens(records);

    const maxSeq = events.reduce((max, e) => (e.seq > max ? e.seq : max), -1);
    if (records.length === 0) {
      const emptySummary = await this.createSummaryMessage([], budget);
      return {
        summaryMessage: emptySummary,
        keptFromSeq: maxSeq + 1,
        beforeTokens: 0,
        afterTokens: estimateMessageTokens(emptySummary),
      };
    }

    const maxInputTokens = Math.max(
      0,
      budget.maxContextTokens - budget.reservedOutputTokens,
    );
    const targetTokens =
      budget.compactionTriggerRatio !== undefined
        ? Math.floor(maxInputTokens * budget.compactionTriggerRatio)
        : maxInputTokens;

    const { dropped, kept } = selectSplit(
      records,
      targetTokens,
      Math.min(160, Math.floor(targetTokens * 0.25)),
      true,
    );

    const summaryMessage = await this.createSummaryMessage(
      dropped.map((r) => r.message),
      budget,
    );
    const keptFromSeq = kept[0]?.seq ?? maxSeq + 1;
    const afterTokens =
      estimateMessageTokens(summaryMessage) + sumTokens(kept);

    return {
      summaryMessage,
      keptFromSeq,
      beforeTokens,
      afterTokens,
    };
  }

  private async createSummaryMessage(
    droppedMessages: readonly CanonicalMessage[],
    budget: ContextBudget,
  ): Promise<CanonicalMessage> {
    const summaryText = this.summarizer
      ? await this.summarizer({ messages: droppedMessages, budget })
      : buildDeterministicSummaryText(droppedMessages);

    const createdAt =
      droppedMessages[droppedMessages.length - 1]?.createdAt ??
      new Date().toISOString();

    return {
      id: createId("msg"),
      role: "user",
      createdAt,
      parts: [{ type: "text", text: summaryText }],
      metadata: {
        compactedSummary: true,
        droppedMessageCount: droppedMessages.length,
      },
    };
  }
}
