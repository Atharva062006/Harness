import type {
  CanonicalEvent,
  VerifyGateCompletedEvent,
  VerifyLoopPhase,
  VerifyReviewCompletedEvent,
} from "@harness/contracts";

export interface ToolCallUiItem {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: Record<string, unknown>;
  readonly decision?: "allow" | "ask" | "deny";
  readonly approved?: boolean;
  readonly status: "pending" | "running" | "ok" | "error" | "denied";
  readonly content?: string;
  readonly durationMs?: number;
}

export type ChatTimelineItem =
  | {
      readonly id: string;
      readonly kind: "user";
      readonly text: string;
      readonly timestamp: string;
    }
  | {
      readonly id: string;
      readonly kind: "assistant";
      readonly text: string;
      readonly reasoning: string;
      readonly streaming: boolean;
      readonly toolCalls: ToolCallUiItem[];
      readonly finishReason?: string;
      readonly totalTokens?: number;
      readonly durationMs?: number;
      readonly timestamp: string;
    }
  | {
      readonly id: string;
      readonly kind: "system_notice";
      readonly badge: string;
      readonly message: string;
      readonly tone: "info" | "warning" | "error";
      readonly timestamp: string;
    };

export interface VerifyUiState {
  readonly active: boolean;
  readonly goal?: string;
  readonly iteration: number;
  readonly maxIterations: number;
  readonly phase?: VerifyLoopPhase;
  readonly passed?: boolean;
  readonly gates: VerifyGateCompletedEvent[];
  readonly review?: VerifyReviewCompletedEvent;
}

export interface SessionViewState {
  readonly timeline: ChatTimelineItem[];
  readonly verify: VerifyUiState;
  readonly traces: CanonicalEvent[];
  readonly turnActive: boolean;
}

export function createEmptySessionViewState(): SessionViewState {
  return {
    timeline: [],
    verify: {
      active: false,
      iteration: 0,
      maxIterations: 0,
      gates: [],
    },
    traces: [],
    turnActive: false,
  };
}

function updateLastAssistant(
  timeline: ChatTimelineItem[],
  updater: (
    item: Extract<ChatTimelineItem, { kind: "assistant" }>,
  ) => Extract<ChatTimelineItem, { kind: "assistant" }>,
  fallbackTimestamp: string,
): ChatTimelineItem[] {
  const next = [...timeline];
  for (let i = next.length - 1; i >= 0; i -= 1) {
    const current = next[i];
    if (current?.kind === "assistant" && current.streaming) {
      next[i] = updater(current);
      return next;
    }
  }
  const created: Extract<ChatTimelineItem, { kind: "assistant" }> = {
    id: `asst_${fallbackTimestamp}_${next.length}`,
    kind: "assistant",
    text: "",
    reasoning: "",
    streaming: true,
    toolCalls: [],
    timestamp: fallbackTimestamp,
  };
  next.push(updater(created));
  return next;
}

function updateToolCall(
  timeline: ChatTimelineItem[],
  toolCallId: string,
  updater: (tool: ToolCallUiItem) => ToolCallUiItem,
  fallbackTimestamp: string,
  fallbackToolName: string,
  fallbackInput: Record<string, unknown> = {},
): ChatTimelineItem[] {
  const next = [...timeline];
  for (let i = next.length - 1; i >= 0; i -= 1) {
    const item = next[i];
    if (item?.kind !== "assistant") {
      continue;
    }
    const idx = item.toolCalls.findIndex((t) => t.toolCallId === toolCallId);
    if (idx !== -1) {
      const updatedTools = [...item.toolCalls];
      updatedTools[idx] = updater(updatedTools[idx]!);
      next[i] = { ...item, toolCalls: updatedTools };
      return next;
    }
  }
  return updateLastAssistant(
    next,
    (item) => ({
      ...item,
      toolCalls: [
        ...item.toolCalls,
        updater({
          toolCallId,
          toolName: fallbackToolName,
          input: fallbackInput,
          status: "pending",
        }),
      ],
    }),
    fallbackTimestamp,
  );
}

/** Applies a single {@link CanonicalEvent} into an immutable {@link SessionViewState}. */
export function reduceSessionEvent(
  state: SessionViewState,
  event: CanonicalEvent,
): SessionViewState {
  const traces =
    event.ephemeral === true ? state.traces : [...state.traces, event];

  switch (event.type) {
    case "user.message": {
      const text = event.message.parts
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("\n");
      return {
        ...state,
        traces,
        timeline: [
          ...state.timeline,
          {
            id: event.eventId,
            kind: "user",
            text,
            timestamp: event.timestamp,
          },
        ],
      };
    }

    case "turn.started":
      return {
        ...state,
        traces,
        turnActive: true,
        timeline: [
          ...state.timeline,
          {
            id: event.eventId,
            kind: "assistant",
            text: "",
            reasoning: "",
            streaming: true,
            toolCalls: [],
            timestamp: event.timestamp,
          },
        ],
      };

    case "llm.delta": {
      const chunk = event.chunk;
      if (chunk.type === "text_delta") {
        return {
          ...state,
          traces,
          timeline: updateLastAssistant(
            state.timeline,
            (item) => ({ ...item, text: `${item.text}${chunk.delta}` }),
            event.timestamp,
          ),
        };
      }
      if (chunk.type === "reasoning_delta") {
        return {
          ...state,
          traces,
          timeline: updateLastAssistant(
            state.timeline,
            (item) => ({
              ...item,
              reasoning: `${item.reasoning}${chunk.delta}`,
            }),
            event.timestamp,
          ),
        };
      }
      return { ...state, traces };
    }

    case "llm.completed": {
      const textParts = event.message.parts
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("");
      const reasoningParts = event.message.parts
        .filter((p) => p.type === "reasoning")
        .map((p) => p.text)
        .join("");
      return {
        ...state,
        traces,
        timeline: updateLastAssistant(
          state.timeline,
          (item) => ({
            ...item,
            text: item.text.length > 0 ? item.text : textParts,
            reasoning:
              item.reasoning.length > 0 ? item.reasoning : reasoningParts,
          }),
          event.timestamp,
        ),
      };
    }

    case "tool.requested":
      return {
        ...state,
        traces,
        timeline: updateToolCall(
          state.timeline,
          event.toolCallId,
          (tool) => ({
            ...tool,
            toolName: event.toolName,
            input: event.input,
            status: "pending",
          }),
          event.timestamp,
          event.toolName,
          event.input,
        ),
      };

    case "tool.decision":
      return {
        ...state,
        traces,
        timeline: updateToolCall(
          state.timeline,
          event.toolCallId,
          (tool) => ({
            ...tool,
            decision: event.decision,
            ...(event.approved !== undefined ? { approved: event.approved } : {}),
            status:
              event.decision === "deny" || event.approved === false
                ? "denied"
                : tool.status,
          }),
          event.timestamp,
          event.toolName,
        ),
      };

    case "tool.started":
      return {
        ...state,
        traces,
        timeline: updateToolCall(
          state.timeline,
          event.toolCallId,
          (tool) => ({ ...tool, status: "running" }),
          event.timestamp,
          event.toolName,
        ),
      };

    case "tool.completed":
      return {
        ...state,
        traces,
        timeline: updateToolCall(
          state.timeline,
          event.toolCallId,
          (tool) => ({
            ...tool,
            status: event.ok ? "ok" : "error",
            content: event.content,
            durationMs: event.durationMs,
          }),
          event.timestamp,
          event.toolName,
        ),
      };

    case "turn.completed":
      return {
        ...state,
        traces,
        turnActive: false,
        timeline: updateLastAssistant(
          state.timeline,
          (item) => ({
            ...item,
            streaming: false,
            finishReason: event.finishReason,
            durationMs: event.durationMs,
            ...(event.totalUsage !== undefined
              ? { totalTokens: event.totalUsage.totalTokens }
              : {}),
          }),
          event.timestamp,
        ),
      };

    case "context.compacted":
      return {
        ...state,
        traces,
        timeline: [
          ...state.timeline,
          {
            id: event.eventId,
            kind: "system_notice",
            badge: "context",
            message: `Compacted (${event.strategy}): ${event.beforeTokens} → ${event.afterTokens} tokens (${event.droppedMessageCount} dropped)`,
            tone: "info",
            timestamp: event.timestamp,
          },
        ],
      };

    case "subagent.spawned":
      return {
        ...state,
        traces,
        timeline: [
          ...state.timeline,
          {
            id: event.eventId,
            kind: "system_notice",
            badge: `subagent:${event.role}`,
            message: `${event.isolatedWorktree ? "[worktree] " : ""}${event.task}`,
            tone: "info",
            timestamp: event.timestamp,
          },
        ],
      };

    case "subagent.completed":
      return {
        ...state,
        traces,
        timeline: [
          ...state.timeline,
          {
            id: event.eventId,
            kind: "system_notice",
            badge: `subagent:${event.role}`,
            message: `${event.ok ? "Completed" : "Failed"} (${event.durationMs}ms): ${event.summary}`,
            tone: event.ok ? "info" : "error",
            timestamp: event.timestamp,
          },
        ],
      };

    case "verify.started":
      return {
        ...state,
        traces,
        verify: {
          active: true,
          goal: event.goal,
          iteration: 1,
          maxIterations: event.maxIterations,
          gates: [],
        },
      };

    case "verify.gate_completed": {
      const existingIdx = state.verify.gates.findIndex(
        (g) => g.gateId === event.gateId,
      );
      const nextGates =
        existingIdx !== -1
          ? state.verify.gates.map((g, idx) => (idx === existingIdx ? event : g))
          : [...state.verify.gates, event];
      return {
        ...state,
        traces,
        verify: {
          ...state.verify,
          gates: nextGates,
        },
      };
    }

    case "verify.review_completed":
      return {
        ...state,
        traces,
        verify: {
          ...state.verify,
          review: event,
        },
      };

    case "verify.loop_iteration": {
      const done = event.phase === "passed" || event.phase === "failed";
      return {
        ...state,
        traces,
        verify: {
          ...state.verify,
          active: !done,
          iteration: event.iteration,
          maxIterations: event.maxIterations,
          phase: event.phase,
          passed: event.passed,
        },
      };
    }

    case "error":
      return {
        ...state,
        traces,
        turnActive: false,
        timeline: [
          ...state.timeline,
          {
            id: event.eventId,
            kind: "system_notice",
            badge: `error:${event.error.code}`,
            message: event.error.message,
            tone: "error",
            timestamp: event.timestamp,
          },
        ],
      };

    default:
      return { ...state, traces };
  }
}

/** Rebuilds a {@link SessionViewState} from historical canonical events. */
export function buildSessionViewState(
  events: readonly CanonicalEvent[],
): SessionViewState {
  let state = createEmptySessionViewState();
  for (const event of events) {
    state = reduceSessionEvent(state, event);
  }
  return state;
}
