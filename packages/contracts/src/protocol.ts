import { z } from "zod";
import { SerializedErrorSchema } from "./errors.js";
import { CanonicalEventSchema } from "./events.js";
import {
  RunIdSchema,
  SessionIdSchema,
  ToolCallIdSchema,
} from "./ids.js";
import { AgentRoleSchema } from "./messages.js";
import { ToolRiskLevelSchema } from "./sandbox.js";
import { VerifyConfigSchema, VerifyModeSchema } from "./verifier.js";

/** Zod schema for lightweight session metadata returned in session listings. */
export const SessionSummarySchema = z.object({
  sessionId: SessionIdSchema,
  workspaceRoot: z.string().min(1),
  title: z.string().optional(),
  createdAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }),
  eventCount: z.number().int().nonnegative(),
});

/** Lightweight summary describing a persisted or active harness session. */
export type SessionSummary = z.infer<typeof SessionSummarySchema>;

/** Zod schema for interactive tool permission prompt payloads sent to clients. */
export const PermissionPromptRequestSchema = z.object({
  requestId: z.string().min(1),
  sessionId: SessionIdSchema,
  toolCallId: ToolCallIdSchema,
  toolName: z.string().min(1),
  riskLevel: ToolRiskLevelSchema,
  input: z.record(z.string(), z.unknown()),
  reason: z.string().optional(),
});

/** Interactive permission approval prompt issued when policy returns `"ask"`. */
export type PermissionPromptRequest = z.infer<
  typeof PermissionPromptRequestSchema
>;

/** Zod schema for client responses answering a {@link PermissionPromptRequest}. */
export const PermissionPromptResponseSchema = z.object({
  requestId: z.string().min(1),
  approved: z.boolean(),
  rememberForSession: z.boolean().optional(),
  rememberScope: z.enum(["session", "workspace"]).optional(),
  commandPrefix: z.string().min(1).optional(),
  reason: z.string().optional(),
});

/** User decision returned to resolve a pending permission prompt. */
export type PermissionPromptResponse = z.infer<
  typeof PermissionPromptResponseSchema
>;

/** Zod schema for client commands creating a new session. */
export const SessionCreateCommandSchema = z.object({
  type: z.literal("session.create"),
  requestId: z.string().min(1).optional(),
  workspaceRoot: z.string().min(1),
  title: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

/** Command requesting creation of a new harness session. */
export type SessionCreateCommand = z.infer<typeof SessionCreateCommandSchema>;

/** Zod schema for client commands listing available sessions. */
export const SessionListCommandSchema = z.object({
  type: z.literal("session.list"),
  requestId: z.string().min(1).optional(),
});

/** Command requesting summaries of all stored sessions. */
export type SessionListCommand = z.infer<typeof SessionListCommandSchema>;

/** Zod schema for client commands reading canonical event history for a session. */
export const SessionHistoryCommandSchema = z.object({
  type: z.literal("session.history"),
  requestId: z.string().min(1).optional(),
  sessionId: SessionIdSchema,
  fromSeq: z.number().int().nonnegative().optional(),
  includeEphemeral: z.boolean().optional(),
});

/** Command requesting persisted canonical events for a session. */
export type SessionHistoryCommand = z.infer<typeof SessionHistoryCommandSchema>;

/** Zod schema for client commands submitting a user message to run an agent turn. */
export const TurnSendCommandSchema = z.object({
  type: z.literal("turn.send"),
  requestId: z.string().min(1).optional(),
  sessionId: SessionIdSchema,
  content: z.string().min(1),
  role: AgentRoleSchema.optional(),
  modelProfileId: z.string().min(1).optional(),
});

/** Command dispatching a user prompt to initiate an agent turn. */
export type TurnSendCommand = z.infer<typeof TurnSendCommandSchema>;

/** Zod schema for client commands triggering an explicit `/verify` loop. */
export const VerifyRunCommandSchema = z.object({
  type: z.literal("verify.run"),
  requestId: z.string().min(1).optional(),
  sessionId: SessionIdSchema,
  goal: z.string().min(1).optional(),
  mode: VerifyModeSchema.optional(),
  config: VerifyConfigSchema.partial().optional(),
});

/** Command starting an explicit verification run on a session workspace. */
export type VerifyRunCommand = z.infer<typeof VerifyRunCommandSchema>;

/** Zod schema for client commands resolving an interactive permission prompt. */
export const PermissionRespondCommandSchema = z.object({
  type: z.literal("permission.respond"),
  requestId: z.string().min(1).optional(),
  sessionId: SessionIdSchema,
  response: PermissionPromptResponseSchema,
});

/** Command submitting a user's approval or denial for a pending tool call. */
export type PermissionRespondCommand = z.infer<
  typeof PermissionRespondCommandSchema
>;

/** Zod schema for client commands aborting an in-flight turn or verification run. */
export const TurnAbortCommandSchema = z.object({
  type: z.literal("turn.abort"),
  requestId: z.string().min(1).optional(),
  sessionId: SessionIdSchema,
  runId: RunIdSchema.optional(),
  reason: z.string().optional(),
});

/** Command requesting cancellation of an active execution run. */
export type TurnAbortCommand = z.infer<typeof TurnAbortCommandSchema>;

/** Zod schema for client commands triggering manual context compaction. */
export const ContextCompactCommandSchema = z.object({
  type: z.literal("context.compact"),
  requestId: z.string().min(1).optional(),
  sessionId: SessionIdSchema,
});

/** Command requesting explicit compaction of a session's conversation history. */
export type ContextCompactCommand = z.infer<typeof ContextCompactCommandSchema>;

/** Zod schema enumerating all client-to-server protocol command discriminants. */
export const ClientCommandTypeSchema = z.enum([
  "session.create",
  "session.list",
  "session.history",
  "turn.send",
  "verify.run",
  "permission.respond",
  "turn.abort",
  "context.compact",
]);

/** Union of all client command `type` literals. */
export type ClientCommandType = z.infer<typeof ClientCommandTypeSchema>;

/** Discriminated union Zod schema for all commands sent from clients to the server. */
export const ClientCommandSchema = z.discriminatedUnion("type", [
  SessionCreateCommandSchema,
  SessionListCommandSchema,
  SessionHistoryCommandSchema,
  TurnSendCommandSchema,
  VerifyRunCommandSchema,
  PermissionRespondCommandSchema,
  TurnAbortCommandSchema,
  ContextCompactCommandSchema,
]);

/** Union of all commands accepted by the harness server protocol. */
export type ClientCommand = z.infer<typeof ClientCommandSchema>;

/** Zod schema for server events forwarding a canonical harness event. */
export const CanonicalServerEventSchema = z.object({
  type: z.literal("canonical.event"),
  event: CanonicalEventSchema,
});

/** Server envelope forwarding a {@link CanonicalEvent} to connected clients. */
export type CanonicalServerEvent = z.infer<typeof CanonicalServerEventSchema>;

/** Zod schema for server events prompting the client for tool permission. */
export const PermissionPromptServerEventSchema = z.object({
  type: z.literal("permission.prompt"),
  request: PermissionPromptRequestSchema,
});

/** Server notification requesting interactive approval for a pending tool call. */
export type PermissionPromptServerEvent = z.infer<
  typeof PermissionPromptServerEventSchema
>;

/** Zod schema for server events returning session summaries. */
export const SessionListResultServerEventSchema = z.object({
  type: z.literal("session.list.result"),
  requestId: z.string().min(1).optional(),
  sessions: z.array(SessionSummarySchema),
});

/** Server response carrying the list of available sessions. */
export type SessionListResultServerEvent = z.infer<
  typeof SessionListResultServerEventSchema
>;

/** Zod schema for server events returning persisted session event history. */
export const SessionHistoryResultServerEventSchema = z.object({
  type: z.literal("session.history.result"),
  requestId: z.string().min(1).optional(),
  sessionId: SessionIdSchema,
  events: z.array(CanonicalEventSchema),
});

/** Server response carrying canonical event history for a requested session. */
export type SessionHistoryResultServerEvent = z.infer<
  typeof SessionHistoryResultServerEventSchema
>;

/** Zod schema for server acknowledgment events confirming command receipt. */
export const AckServerEventSchema = z.object({
  type: z.literal("ack"),
  requestId: z.string().min(1).optional(),
  commandType: ClientCommandTypeSchema.optional(),
  sessionId: SessionIdSchema.optional(),
  message: z.string().optional(),
});

/** Server acknowledgment confirming processing or acceptance of a client command. */
export type AckServerEvent = z.infer<typeof AckServerEventSchema>;

/** Zod schema for protocol-level error events emitted by the server. */
export const ErrorServerEventSchema = z.object({
  type: z.literal("server.error"),
  requestId: z.string().min(1).optional(),
  sessionId: SessionIdSchema.optional(),
  error: SerializedErrorSchema,
});

/** Server error envelope carrying a {@link SerializedError}. */
export type ErrorServerEvent = z.infer<typeof ErrorServerEventSchema>;

/** Zod schema enumerating all server-to-client protocol event discriminants. */
export const ServerEventTypeSchema = z.enum([
  "canonical.event",
  "permission.prompt",
  "session.list.result",
  "session.history.result",
  "ack",
  "server.error",
]);

/** Union of all server protocol event `type` literals. */
export type ServerEventType = z.infer<typeof ServerEventTypeSchema>;

/** Discriminated union Zod schema for all events sent from the server to clients. */
export const ServerEventSchema = z.discriminatedUnion("type", [
  CanonicalServerEventSchema,
  PermissionPromptServerEventSchema,
  SessionListResultServerEventSchema,
  SessionHistoryResultServerEventSchema,
  AckServerEventSchema,
  ErrorServerEventSchema,
]);

/** Union of all protocol events emitted by the harness server. */
export type ServerEvent = z.infer<typeof ServerEventSchema>;
