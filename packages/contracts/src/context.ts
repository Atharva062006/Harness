import { z } from "zod";
import type { CanonicalEvent } from "./events.js";
import type { SessionId } from "./ids.js";
import type {
  AgentRole,
  CacheHint,
  CanonicalMessage,
} from "./messages.js";

/** Zod schema validating context window budget and compaction parameters. */
export const ContextBudgetSchema = z.object({
  maxContextTokens: z.number().int().positive(),
  reservedOutputTokens: z.number().int().nonnegative(),
  compactionTriggerRatio: z.number().gt(0).lte(1).optional(),
  maxToolOutputChars: z.number().int().positive().optional(),
});

/** Token and character limits governing context construction and compaction. */
export type ContextBudget = z.infer<typeof ContextBudgetSchema>;

/** Placement plan describing where prompt cache hints should be attached. */
export interface CachePolicyDecision {
  /** Cache hint attached to the system prompt segment, if enabled. */
  readonly attachSystemHint?: CacheHint;
  /** Cache hint attached to tool declarations, if enabled. */
  readonly attachToolHint?: CacheHint;
  /** Message indices and associated cache hints to attach to conversation history. */
  readonly messageHintIndices?: ReadonlyArray<{
    readonly index: number;
    readonly hint: CacheHint;
  }>;
}

/** Pluggable strategy determining prompt caching breakpoints for an LLM call. */
export interface CacheStrategy {
  /** Stable identifier for the cache policy implementation. */
  readonly name: string;

  /**
   * Computes cache hint placement decisions for a prepared prompt payload.
   *
   * @param input - System prompt, canonical message sequence, and active tool count.
   * @returns Cache hint placement plan.
   */
  planHints(input: {
    system: string;
    messages: readonly CanonicalMessage[];
    toolCount: number;
  }): CachePolicyDecision;
}

/** Input payload passed to {@link ContextManager.buildContext}. */
export interface ContextBuildInput {
  /** Session identifier owning the event stream. */
  readonly sessionId: SessionId;
  /** Logical role executing the upcoming model turn. */
  readonly role: AgentRole;
  /** Base system instructions prior to workspace or summary augmentation. */
  readonly systemPrompt: string;
  /** Ordered canonical events persisted for the session. */
  readonly events: readonly CanonicalEvent[];
  /** Context window and truncation budget constraints. */
  readonly budget: ContextBudget;
  /** Optional workspace summary injected into the constructed system prompt. */
  readonly workspaceSummary?: string;
  /** Optional count of active tools exposed in the upcoming model call. */
  readonly toolCount?: number;
  /** Optional cache hint strategy overriding the manager default. */
  readonly cacheStrategy?: CacheStrategy;
}

/** Constructed prompt context returned by {@link ContextManager.buildContext}. */
export interface ContextBuildOutput {
  /** Final system prompt string ready for provider adaptation. */
  system: string;
  /** Optional prompt cache hint for the system prompt segment. */
  systemCacheHint?: CacheHint;
  /** Ordered canonical messages selected to fit within the token budget. */
  messages: CanonicalMessage[];
  /** Estimated input token count for the constructed prompt payload. */
  estimatedInputTokens: number;
  /** Whether compaction or history truncation occurred while building context. */
  compacted: boolean;
  /** Number of session events dropped or summarized out of active context. */
  droppedEventCount: number;
  /** Optional strategy-specific diagnostics and telemetry metadata. */
  metadata?: Record<string, unknown>;
}

/**
 * Pluggable context assembly and compaction engine transforming canonical
 * session events into bounded model-ready message histories.
 */
export interface ContextManager {
  /** Stable identifier for the context management strategy. */
  readonly name: string;

  /**
   * Builds bounded model context from canonical session history.
   *
   * @param input - Session events, role, system prompt, and budget constraints.
   * @returns Bounded system prompt, message sequence, and compaction stats.
   */
  buildContext(input: ContextBuildInput): Promise<ContextBuildOutput>;

  /**
   * Optional explicit compaction pass summarizing older session history.
   *
   * @param events - Canonical event stream to compact.
   * @param budget - Target budget constraints guiding compaction thresholds.
   * @returns Generated summary message, sequence boundary kept, and token deltas.
   */
  compact?(
    events: readonly CanonicalEvent[],
    budget: ContextBudget,
  ): Promise<{
    summaryMessage: CanonicalMessage;
    keptFromSeq: number;
    beforeTokens: number;
    afterTokens: number;
  }>;
}

/**
 * Append-only persistence port for canonical session event logs.
 */
export interface EventStore {
  /**
   * Appends a single canonical event to durable session history.
   *
   * @param event - Canonical event to persist.
   */
  append(event: CanonicalEvent): Promise<void>;

  /**
   * Reads persisted events for a session in sequence order.
   *
   * @param sessionId - Target session identifier.
   * @param options - Optional lower sequence bound and ephemeral inclusion flag.
   * @returns Ordered array of matching canonical events.
   */
  readSession(
    sessionId: SessionId,
    options?: {
      fromSeq?: number;
      includeEphemeral?: boolean;
    },
  ): Promise<CanonicalEvent[]>;

  /**
   * Lists all known session identifiers stored by this event store.
   *
   * @returns Array of persisted session identifiers.
   */
  listSessions(): Promise<SessionId[]>;

  /**
   * Returns the highest sequence number persisted for a session, or `-1` if empty.
   *
   * @param sessionId - Target session identifier.
   * @returns Highest persisted sequence number.
   */
  getLastSeq(sessionId: SessionId): Promise<number>;
}
