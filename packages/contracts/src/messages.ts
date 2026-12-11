import { z } from "zod";
import { ToolCallIdSchema } from "./ids.js";

/** Zod schema for canonical conversation message roles. */
export const MessageRoleSchema = z.enum(["system", "user", "assistant", "tool"]);
/** Canonical message role in a conversation transcript. */
export type MessageRole = z.infer<typeof MessageRoleSchema>;

/** Zod schema for logical agent execution roles used for model routing and subagents. */
export const AgentRoleSchema = z.enum([
  "coder",
  "reviewer",
  "compactor",
  "explorer",
  "planner",
]);
/** Logical role assigned to an agent or subagent run. */
export type AgentRole = z.infer<typeof AgentRoleSchema>;

/** Zod schema for prompt cache placement scopes. */
export const CacheScopeSchema = z.enum(["system", "tools", "history", "prefix"]);
/** Target prompt segment where a cache breakpoint hint applies. */
export type CacheScope = z.infer<typeof CacheScopeSchema>;

/** Zod schema for provider prompt cache retention hints. */
export const CacheTtlSchema = z.enum(["ephemeral", "5m", "1h"]);
/** Requested prompt cache lifetime hint. */
export type CacheTtl = z.infer<typeof CacheTtlSchema>;

/** Zod schema for provider-agnostic prompt caching hints attached by context/cache policies. */
export const CacheHintSchema = z.object({
  scope: CacheScopeSchema,
  ttl: CacheTtlSchema.optional(),
  key: z.string().min(1).optional(),
  priority: z.number().optional(),
});
/** Provider-agnostic cache hint metadata. */
export type CacheHint = z.infer<typeof CacheHintSchema>;

/** Zod schema for plain text content parts within a canonical message. */
export const TextPartSchema = z.object({
  type: z.literal("text"),
  text: z.string(),
  cacheHint: CacheHintSchema.optional(),
});
/** Plain text content part in a canonical message. */
export type TextPart = z.infer<typeof TextPartSchema>;

/** Zod schema for model reasoning/thinking parts within a canonical message. */
export const ReasoningPartSchema = z.object({
  type: z.literal("reasoning"),
  text: z.string(),
  signature: z.string().optional(),
  redacted: z.boolean().optional(),
});
/** Model reasoning or extended-thinking part in a canonical message. */
export type ReasoningPart = z.infer<typeof ReasoningPartSchema>;

/** Zod schema for assistant-initiated tool call parts. */
export const ToolCallPartSchema = z.object({
  type: z.literal("tool_call"),
  toolCallId: ToolCallIdSchema,
  toolName: z.string().min(1),
  input: z.record(z.string(), z.unknown()),
  rawArguments: z.string().optional(),
});
/** Structured tool invocation requested by an assistant message. */
export type ToolCallPart = z.infer<typeof ToolCallPartSchema>;

/** Zod schema for tool execution result parts returned back to the model. */
export const ToolResultPartSchema = z.object({
  type: z.literal("tool_result"),
  toolCallId: ToolCallIdSchema,
  toolName: z.string().min(1),
  content: z.string(),
  isError: z.boolean().optional(),
  cacheHint: CacheHintSchema.optional(),
});
/** Tool execution output part correlated to a {@link ToolCallPart}. */
export type ToolResultPart = z.infer<typeof ToolResultPartSchema>;

/** Discriminated union Zod schema for all canonical message content parts. */
export const MessagePartSchema = z.discriminatedUnion("type", [
  TextPartSchema,
  ReasoningPartSchema,
  ToolCallPartSchema,
  ToolResultPartSchema,
]);
/** Union of all structured content parts supported inside a {@link CanonicalMessage}. */
export type MessagePart = z.infer<typeof MessagePartSchema>;

/** Zod schema for provider-independent canonical messages stored in event history. */
export const CanonicalMessageSchema = z.object({
  id: z.string().min(1),
  role: MessageRoleSchema,
  parts: z.array(MessagePartSchema),
  createdAt: z.string().datetime({ offset: true }),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
/** Provider-independent conversation message representation. */
export type CanonicalMessage = z.infer<typeof CanonicalMessageSchema>;

/** Zod schema for token accounting and cost metrics reported by model adapters. */
export const TokenUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  reasoningTokens: z.number().int().nonnegative().optional(),
  totalTokens: z.number().int().nonnegative(),
  estimatedCostUsd: z.number().nonnegative().optional(),
});
/** Token usage and optional cost breakdown for an LLM completion or run. */
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

/** Zod schema for normalized completion stop reasons across LLM providers. */
export const FinishReasonSchema = z.enum([
  "stop",
  "tool_calls",
  "length",
  "content_filter",
  "error",
  "aborted",
]);
/** Normalized reason why an LLM generation ended. */
export type FinishReason = z.infer<typeof FinishReasonSchema>;

/** Zod schema for incremental assistant text delta chunks. */
export const TextDeltaChunkSchema = z.object({
  type: z.literal("text_delta"),
  delta: z.string(),
});
/** Incremental text token stream chunk. */
export type TextDeltaChunk = z.infer<typeof TextDeltaChunkSchema>;

/** Zod schema for incremental model reasoning delta chunks. */
export const ReasoningDeltaChunkSchema = z.object({
  type: z.literal("reasoning_delta"),
  delta: z.string(),
});
/** Incremental reasoning token stream chunk. */
export type ReasoningDeltaChunk = z.infer<typeof ReasoningDeltaChunkSchema>;

/** Zod schema emitted when the model begins streaming a tool call. */
export const ToolCallStartChunkSchema = z.object({
  type: z.literal("tool_call_start"),
  toolCallId: ToolCallIdSchema,
  toolName: z.string().min(1),
});
/** Stream chunk marking the start of a tool call. */
export type ToolCallStartChunk = z.infer<typeof ToolCallStartChunkSchema>;

/** Zod schema for incremental JSON argument fragments of a streaming tool call. */
export const ToolCallDeltaChunkSchema = z.object({
  type: z.literal("tool_call_delta"),
  toolCallId: ToolCallIdSchema,
  delta: z.string(),
});
/** Incremental argument fragment chunk for an in-flight tool call. */
export type ToolCallDeltaChunk = z.infer<typeof ToolCallDeltaChunkSchema>;

/** Zod schema emitted when a streaming tool call finishes parsing its arguments. */
export const ToolCallCompleteChunkSchema = z.object({
  type: z.literal("tool_call_complete"),
  toolCallId: ToolCallIdSchema,
  toolName: z.string().min(1),
  input: z.record(z.string(), z.unknown()),
});
/** Completed tool call stream chunk with parsed object arguments. */
export type ToolCallCompleteChunk = z.infer<typeof ToolCallCompleteChunkSchema>;

/** Zod schema for token usage updates emitted during or at the end of a stream. */
export const UsageChunkSchema = z.object({
  type: z.literal("usage"),
  usage: TokenUsageSchema,
});
/** Token usage stream chunk. */
export type UsageChunk = z.infer<typeof UsageChunkSchema>;

/** Zod schema marking completion of a streamed LLM response. */
export const FinishChunkSchema = z.object({
  type: z.literal("finish"),
  finishReason: FinishReasonSchema,
  usage: TokenUsageSchema.optional(),
});
/** Stream termination chunk containing the normalized finish reason. */
export type FinishChunk = z.infer<typeof FinishChunkSchema>;

/** Discriminated union Zod schema for all normalized provider stream chunks. */
export const StreamChunkSchema = z.discriminatedUnion("type", [
  TextDeltaChunkSchema,
  ReasoningDeltaChunkSchema,
  ToolCallStartChunkSchema,
  ToolCallDeltaChunkSchema,
  ToolCallCompleteChunkSchema,
  UsageChunkSchema,
  FinishChunkSchema,
]);
/** Union of all normalized streaming chunks emitted by model adapters. */
export type StreamChunk = z.infer<typeof StreamChunkSchema>;
