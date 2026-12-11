/**
 * `@harness/context` — Append-only JSONL event store, prompt cache strategies,
 * deterministic token estimation, and sliding compaction context manager.
 */

export { JsonlEventStore } from "./event-store.js";
export {
  NoopCacheStrategy,
  DefaultPrefixCacheStrategy,
  type DefaultPrefixCacheStrategyOptions,
} from "./cache-strategy.js";
export {
  estimateTextTokens,
  estimateMessageTokens,
  truncateText,
} from "./token-estimator.js";
export {
  SlidingCompactionContextManager,
  type ContextSummarizer,
  type SlidingCompactionOptions,
} from "./context-manager.js";
