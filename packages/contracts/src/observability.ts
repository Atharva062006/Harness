import { z } from "zod";
import {
  CanonicalEventSchema,
  type CanonicalEvent,
  type CanonicalEventType,
} from "./events.js";
import { SessionIdSchema, type SessionId } from "./ids.js";

/** Zod schema for aggregated token accounting and estimated USD spend. */
export const TokenMetricsSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  estimatedCostUsd: z.number().nonnegative(),
});

/** Aggregated token usage and cost totals for a session or role. */
export type TokenMetrics = z.infer<typeof TokenMetricsSchema>;

/** Zod schema for per-session operational and token telemetry summaries. */
export const MetricsSummarySchema = z.object({
  sessionId: SessionIdSchema,
  totalLlmCalls: z.number().int().nonnegative(),
  totalToolCalls: z.number().int().nonnegative(),
  failedToolCalls: z.number().int().nonnegative(),
  verifyRuns: z.number().int().nonnegative(),
  compactionCount: z.number().int().nonnegative(),
  totalDurationMs: z.number().nonnegative(),
  tokens: TokenMetricsSchema,
  byRole: z.record(
    z.string(),
    z.object({
      llmCalls: z.number().int().nonnegative(),
      tokens: TokenMetricsSchema,
    }),
  ),
});

/** Aggregated execution, error, and token telemetry for a single session. */
export type MetricsSummary = z.infer<typeof MetricsSummarySchema>;

/** Zod schema for serialized JSONL trace log entries. */
export const TraceRecordSchema = z.object({
  recordedAt: z.string().datetime({ offset: true }),
  event: CanonicalEventSchema,
});

/** Timestamped envelope wrapping a {@link CanonicalEvent} in trace exports. */
export type TraceRecord = z.infer<typeof TraceRecordSchema>;

/** Callback invoked when a canonical event is published on an {@link EventBus}. */
export type EventListener = (event: CanonicalEvent) => void | Promise<void>;

/**
 * In-process publish/subscribe event bus for streaming canonical harness events.
 */
export interface EventBus {
  /**
   * Publishes a canonical event to all matching subscribers.
   *
   * @param event - Canonical event to broadcast.
   */
  emit(event: CanonicalEvent): Promise<void>;

  /**
   * Registers a listener receiving every canonical event emitted on the bus.
   *
   * @param listener - Callback invoked for each emitted event.
   * @returns Unsubscribe function removing the listener.
   */
  subscribe(listener: EventListener): () => void;

  /**
   * Registers a strongly typed listener filtered to a single canonical event type.
   *
   * @param type - Discriminant event type literal to listen for.
   * @param listener - Typed callback receiving narrowed events of type `T`.
   * @returns Unsubscribe function removing the listener.
   */
  subscribeType<T extends CanonicalEventType>(
    type: T,
    listener: (
      event: Extract<CanonicalEvent, { type: T }>,
    ) => void | Promise<void>,
  ): () => void;
}

/**
 * Sink responsible for persisting or forwarding canonical trace events.
 */
export interface TraceSink {
  /**
   * Writes a single canonical event to the trace destination.
   *
   * @param event - Canonical event to record.
   */
  write(event: CanonicalEvent): Promise<void>;

  /** Flushes any buffered trace records to the underlying destination. */
  flush?(): Promise<void>;

  /** Flushes pending records and releases underlying sink resources. */
  close?(): Promise<void>;
}

/**
 * Incremental telemetry aggregator computing {@link MetricsSummary} snapshots
 * from observed canonical events.
 */
export interface MetricsCollector {
  /**
   * Ingests a canonical event and updates session/role counters.
   *
   * @param event - Canonical event to account for.
   */
  record(event: CanonicalEvent): void;

  /**
   * Returns the current metrics snapshot for a given session.
   *
   * @param sessionId - Session identifier to summarize.
   * @returns Aggregated metrics summary for the session.
   */
  getSummary(sessionId: SessionId): MetricsSummary;

  /**
   * Clears accumulated telemetry for a single session, or all sessions if omitted.
   *
   * @param sessionId - Optional session identifier to reset.
   */
  reset(sessionId?: SessionId): void;
}
