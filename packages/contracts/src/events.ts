import { z } from "zod";
import { SerializedErrorSchema } from "./errors.js";
import {
  EventIdSchema,
  GateIdSchema,
  RunIdSchema,
  SessionIdSchema,
  SubagentIdSchema,
  ToolCallIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from "./ids.js";
import {
  AgentRoleSchema,
  CanonicalMessageSchema,
  FinishReasonSchema,
  StreamChunkSchema,
  TokenUsageSchema,
} from "./messages.js";

/** Zod schema for fields shared by every canonical harness event. */
export const BaseCanonicalEventSchema = z.object({
  eventId: EventIdSchema,
  seq: z.number().int().nonnegative(),
  sessionId: SessionIdSchema,
  runId: RunIdSchema.optional(),
  turnId: TurnIdSchema.optional(),
  subagentId: SubagentIdSchema.optional(),
  timestamp: z.string().datetime({ offset: true }),
  ephemeral: z.boolean().optional(),
});
/** Common metadata envelope shared by all canonical harness events. */
export type BaseCanonicalEvent = z.infer<typeof BaseCanonicalEventSchema>;

/** Zod schema identifying whether a tool comes from built-in tools or an MCP server. */
export const ToolSourceSchema = z.enum(["builtin", "mcp"]);
/** Origin of a tool definition. */
export type ToolSource = z.infer<typeof ToolSourceSchema>;

/** Zod schema for permission policy decisions on tool invocations. */
export const ToolDecisionKindSchema = z.enum(["allow", "ask", "deny"]);
/** Permission policy verdict for a requested tool call. */
export type ToolDecisionKind = z.infer<typeof ToolDecisionKindSchema>;

/** Zod schema for sandbox execution backends. */
export const SandboxModeSchema = z.enum(["local", "docker"]);
/** Execution sandbox backend used to run a tool. */
export type SandboxMode = z.infer<typeof SandboxModeSchema>;

/** Zod schema for Tier 1 deterministic verification gate categories. */
export const VerifyGateKindSchema = z.enum([
  "lint",
  "typecheck",
  "build",
  "test",
  "coverage",
  "custom",
]);
/** Category of a deterministic verification gate. */
export type VerifyGateKind = z.infer<typeof VerifyGateKindSchema>;

/** Zod schema for severity levels reported by the independent reviewer subagent. */
export const ReviewSeveritySchema = z.enum(["error", "warning", "info"]);
/** Severity level of a Tier 2 code review finding. */
export type ReviewSeverity = z.infer<typeof ReviewSeveritySchema>;

/** Zod schema for an individual finding produced by Tier 2 independent review. */
export const ReviewFindingSchema = z.object({
  severity: ReviewSeveritySchema,
  message: z.string(),
  file: z.string().optional(),
  line: z.number().int().positive().optional(),
});
/** Structured issue or observation from an independent review pass. */
export type ReviewFinding = z.infer<typeof ReviewFindingSchema>;

/** Zod schema for phases within the explicit `/verify` Write -> Verify -> Fix loop. */
export const VerifyLoopPhaseSchema = z.enum([
  "verify_gates",
  "review",
  "fix",
  "passed",
  "failed",
]);
/** Phase of a verification loop iteration. */
export type VerifyLoopPhase = z.infer<typeof VerifyLoopPhaseSchema>;

/** Zod schema for `session.created` events. */
export const SessionCreatedEventSchema = BaseCanonicalEventSchema.extend({
  type: z.literal("session.created"),
  workspaceRoot: z.string().min(1),
  workspaceId: WorkspaceIdSchema.optional(),
  title: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
/** Event emitted when a new agent session is initialized. */
export type SessionCreatedEvent = z.infer<typeof SessionCreatedEventSchema>;

/** Zod schema for `user.message` events. */
export const UserMessageEventSchema = BaseCanonicalEventSchema.extend({
  type: z.literal("user.message"),
  message: CanonicalMessageSchema,
});
/** Event emitted when a user message enters the canonical session log. */
export type UserMessageEvent = z.infer<typeof UserMessageEventSchema>;

/** Zod schema for `turn.started` events. */
export const TurnStartedEventSchema = BaseCanonicalEventSchema.extend({
  type: z.literal("turn.started"),
  role: AgentRoleSchema,
  modelId: z.string().min(1).optional(),
  inputMessageId: z.string().min(1).optional(),
});
/** Event emitted when an agent turn begins execution. */
export type TurnStartedEvent = z.infer<typeof TurnStartedEventSchema>;

/** Zod schema for `llm.request` events. */
export const LlmRequestEventSchema = BaseCanonicalEventSchema.extend({
  type: z.literal("llm.request"),
  role: AgentRoleSchema,
  provider: z.string().min(1),
  model: z.string().min(1),
  messageCount: z.number().int().nonnegative(),
  toolCount: z.number().int().nonnegative().optional(),
  estimatedInputTokens: z.number().int().nonnegative().optional(),
});
/** Event emitted immediately before sending a completion request to a model adapter. */
export type LlmRequestEvent = z.infer<typeof LlmRequestEventSchema>;

/** Zod schema for `llm.delta` streaming events. */
export const LlmDeltaEventSchema = BaseCanonicalEventSchema.extend({
  type: z.literal("llm.delta"),
  chunk: StreamChunkSchema,
});
/** Streaming event carrying an incremental {@link StreamChunk}. */
export type LlmDeltaEvent = z.infer<typeof LlmDeltaEventSchema>;

/** Zod schema for `llm.completed` events. */
export const LlmCompletedEventSchema = BaseCanonicalEventSchema.extend({
  type: z.literal("llm.completed"),
  role: AgentRoleSchema,
  provider: z.string().min(1),
  model: z.string().min(1),
  message: CanonicalMessageSchema,
  finishReason: FinishReasonSchema,
  usage: TokenUsageSchema,
  durationMs: z.number().nonnegative(),
});
/** Event emitted when an LLM call finishes with a canonical assistant message and usage. */
export type LlmCompletedEvent = z.infer<typeof LlmCompletedEventSchema>;

/** Zod schema for `tool.requested` events. */
export const ToolRequestedEventSchema = BaseCanonicalEventSchema.extend({
  type: z.literal("tool.requested"),
  toolCallId: ToolCallIdSchema,
  toolName: z.string().min(1),
  input: z.record(z.string(), z.unknown()),
  source: ToolSourceSchema.optional(),
});
/** Event emitted when a model turn requests execution of a tool. */
export type ToolRequestedEvent = z.infer<typeof ToolRequestedEventSchema>;

/** Zod schema for `tool.decision` events. */
export const ToolDecisionEventSchema = BaseCanonicalEventSchema.extend({
  type: z.literal("tool.decision"),
  toolCallId: ToolCallIdSchema,
  toolName: z.string().min(1),
  decision: ToolDecisionKindSchema,
  approved: z.boolean().optional(),
  reason: z.string().optional(),
  ruleId: z.string().optional(),
});
/** Event emitted once permission policy (and optional user approval) decides a tool call. */
export type ToolDecisionEvent = z.infer<typeof ToolDecisionEventSchema>;

/** Zod schema for `tool.started` events. */
export const ToolStartedEventSchema = BaseCanonicalEventSchema.extend({
  type: z.literal("tool.started"),
  toolCallId: ToolCallIdSchema,
  toolName: z.string().min(1),
  sandboxMode: SandboxModeSchema.optional(),
});
/** Event emitted when an approved tool begins executing inside its sandbox. */
export type ToolStartedEvent = z.infer<typeof ToolStartedEventSchema>;

/** Zod schema for `tool.completed` events. */
export const ToolCompletedEventSchema = BaseCanonicalEventSchema.extend({
  type: z.literal("tool.completed"),
  toolCallId: ToolCallIdSchema,
  toolName: z.string().min(1),
  ok: z.boolean(),
  content: z.string(),
  durationMs: z.number().nonnegative(),
  truncated: z.boolean().optional(),
  error: SerializedErrorSchema.optional(),
});
/** Event emitted when a tool execution completes with output or serialized error. */
export type ToolCompletedEvent = z.infer<typeof ToolCompletedEventSchema>;

/** Zod schema for `context.compacted` events. */
export const ContextCompactedEventSchema = BaseCanonicalEventSchema.extend({
  type: z.literal("context.compacted"),
  strategy: z.string().min(1),
  beforeTokens: z.number().int().nonnegative(),
  afterTokens: z.number().int().nonnegative(),
  droppedMessageCount: z.number().int().nonnegative(),
  keptFromSeq: z.number().int().nonnegative().optional(),
  summaryMessage: CanonicalMessageSchema.optional(),
});
/** Event emitted when a context manager compacts or truncates conversation history. */
export type ContextCompactedEvent = z.infer<typeof ContextCompactedEventSchema>;

/** Zod schema for `verify.started` events. */
export const VerifyStartedEventSchema = BaseCanonicalEventSchema.extend({
  type: z.literal("verify.started"),
  goal: z.string(),
  maxIterations: z.number().int().positive(),
  workspaceId: WorkspaceIdSchema.optional(),
});
/** Event emitted when an explicit verification loop begins. */
export type VerifyStartedEvent = z.infer<typeof VerifyStartedEventSchema>;

/** Zod schema for `verify.gate_completed` events. */
export const VerifyGateCompletedEventSchema = BaseCanonicalEventSchema.extend({
  type: z.literal("verify.gate_completed"),
  gateId: GateIdSchema,
  gateName: z.string().min(1),
  kind: VerifyGateKindSchema.optional(),
  passed: z.boolean(),
  exitCode: z.number().int().optional(),
  durationMs: z.number().nonnegative(),
  summary: z.string().optional(),
  output: z.string().optional(),
});
/** Event emitted when a Tier 1 deterministic verification gate completes. */
export type VerifyGateCompletedEvent = z.infer<typeof VerifyGateCompletedEventSchema>;

/** Zod schema for `verify.review_completed` events. */
export const VerifyReviewCompletedEventSchema = BaseCanonicalEventSchema.extend({
  type: z.literal("verify.review_completed"),
  passed: z.boolean(),
  reviewerSubagentId: SubagentIdSchema.optional(),
  summary: z.string(),
  issuesCount: z.number().int().nonnegative(),
  findings: z.array(ReviewFindingSchema).optional(),
});
/** Event emitted when the Tier 2 independent reviewer subagent completes its audit. */
export type VerifyReviewCompletedEvent = z.infer<
  typeof VerifyReviewCompletedEventSchema
>;

/** Zod schema for `verify.loop_iteration` events. */
export const VerifyLoopIterationEventSchema = BaseCanonicalEventSchema.extend({
  type: z.literal("verify.loop_iteration"),
  iteration: z.number().int().positive(),
  maxIterations: z.number().int().positive(),
  phase: VerifyLoopPhaseSchema,
  passed: z.boolean(),
  summary: z.string().optional(),
});
/** Event emitted to record progress of a verification loop iteration. */
export type VerifyLoopIterationEvent = z.infer<typeof VerifyLoopIterationEventSchema>;

/** Zod schema for `subagent.spawned` events. */
export const SubagentSpawnedEventSchema = BaseCanonicalEventSchema.extend({
  type: z.literal("subagent.spawned"),
  childSubagentId: SubagentIdSchema,
  role: AgentRoleSchema,
  task: z.string().min(1),
  workspaceId: WorkspaceIdSchema.optional(),
  isolatedWorktree: z.boolean().optional(),
});
/** Event emitted when a parent agent spawns an isolated child subagent. */
export type SubagentSpawnedEvent = z.infer<typeof SubagentSpawnedEventSchema>;

/** Zod schema for `subagent.completed` events. */
export const SubagentCompletedEventSchema = BaseCanonicalEventSchema.extend({
  type: z.literal("subagent.completed"),
  childSubagentId: SubagentIdSchema,
  role: AgentRoleSchema,
  ok: z.boolean(),
  summary: z.string(),
  durationMs: z.number().nonnegative(),
  usage: TokenUsageSchema.optional(),
  error: SerializedErrorSchema.optional(),
});
/** Event emitted when a child subagent completes or fails. */
export type SubagentCompletedEvent = z.infer<typeof SubagentCompletedEventSchema>;

/** Zod schema for `turn.completed` events. */
export const TurnCompletedEventSchema = BaseCanonicalEventSchema.extend({
  type: z.literal("turn.completed"),
  role: AgentRoleSchema,
  finishReason: FinishReasonSchema,
  finalMessage: CanonicalMessageSchema.optional(),
  totalUsage: TokenUsageSchema.optional(),
  durationMs: z.number().nonnegative(),
});
/** Event emitted when an agent turn finishes execution. */
export type TurnCompletedEvent = z.infer<typeof TurnCompletedEventSchema>;

/** Zod schema for canonical `error` events. */
export const ErrorEventSchema = BaseCanonicalEventSchema.extend({
  type: z.literal("error"),
  error: SerializedErrorSchema,
  fatal: z.boolean().optional(),
});
/** Event emitted when an unrecovered or notable error occurs in a session or turn. */
export type ErrorEvent = z.infer<typeof ErrorEventSchema>;

/** Zod schema enumerating all canonical event discriminant literals. */
export const CanonicalEventTypeSchema = z.enum([
  "session.created",
  "user.message",
  "turn.started",
  "llm.request",
  "llm.delta",
  "llm.completed",
  "tool.requested",
  "tool.decision",
  "tool.started",
  "tool.completed",
  "context.compacted",
  "verify.started",
  "verify.gate_completed",
  "verify.review_completed",
  "verify.loop_iteration",
  "subagent.spawned",
  "subagent.completed",
  "turn.completed",
  "error",
]);
/** Union of all canonical event `type` discriminator values. */
export type CanonicalEventType = z.infer<typeof CanonicalEventTypeSchema>;

/** Discriminated union Zod schema covering every canonical harness event. */
export const CanonicalEventSchema = z.discriminatedUnion("type", [
  SessionCreatedEventSchema,
  UserMessageEventSchema,
  TurnStartedEventSchema,
  LlmRequestEventSchema,
  LlmDeltaEventSchema,
  LlmCompletedEventSchema,
  ToolRequestedEventSchema,
  ToolDecisionEventSchema,
  ToolStartedEventSchema,
  ToolCompletedEventSchema,
  ContextCompactedEventSchema,
  VerifyStartedEventSchema,
  VerifyGateCompletedEventSchema,
  VerifyReviewCompletedEventSchema,
  VerifyLoopIterationEventSchema,
  SubagentSpawnedEventSchema,
  SubagentCompletedEventSchema,
  TurnCompletedEventSchema,
  ErrorEventSchema,
]);
/** Discriminated union of all canonical events emitted and persisted by the harness. */
export type CanonicalEvent = z.infer<typeof CanonicalEventSchema>;
