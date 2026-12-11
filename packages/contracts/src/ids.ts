import { z } from "zod";

/**
 * Generates a unique prefixed identifier backed by Web Crypto `globalThis.crypto.randomUUID()`.
 *
 * @param prefix - Logical entity prefix (for example `"sess"` or `"run"`).
 * @returns A unique non-empty identifier string.
 */
export function createId(prefix: string): string {
  const normalized = prefix.trim();
  const uuid = globalThis.crypto.randomUUID();
  return normalized.length > 0 ? `${normalized}_${uuid}` : uuid;
}

/** Branded Zod schema for session identifiers. */
export const SessionIdSchema = z.string().min(1).brand<"SessionId">();
/** Branded identifier for an interactive or headless agent session. */
export type SessionId = z.infer<typeof SessionIdSchema>;

/** Branded Zod schema for run identifiers. */
export const RunIdSchema = z.string().min(1).brand<"RunId">();
/** Branded identifier for a top-level execution run within a session. */
export type RunId = z.infer<typeof RunIdSchema>;

/** Branded Zod schema for turn identifiers. */
export const TurnIdSchema = z.string().min(1).brand<"TurnId">();
/** Branded identifier for an individual agent turn. */
export type TurnId = z.infer<typeof TurnIdSchema>;

/** Branded Zod schema for tool call identifiers. */
export const ToolCallIdSchema = z.string().min(1).brand<"ToolCallId">();
/** Branded identifier correlating a model tool call with its result and events. */
export type ToolCallId = z.infer<typeof ToolCallIdSchema>;

/** Branded Zod schema for subagent identifiers. */
export const SubagentIdSchema = z.string().min(1).brand<"SubagentId">();
/** Branded identifier for a spawned child subagent execution. */
export type SubagentId = z.infer<typeof SubagentIdSchema>;

/** Branded Zod schema for canonical event identifiers. */
export const EventIdSchema = z.string().min(1).brand<"EventId">();
/** Branded identifier for a canonical event record. */
export type EventId = z.infer<typeof EventIdSchema>;

/** Branded Zod schema for workspace identifiers. */
export const WorkspaceIdSchema = z.string().min(1).brand<"WorkspaceId">();
/** Branded identifier for a direct or git-worktree workspace handle. */
export type WorkspaceId = z.infer<typeof WorkspaceIdSchema>;

/** Branded Zod schema for verification gate identifiers. */
export const GateIdSchema = z.string().min(1).brand<"GateId">();
/** Branded identifier for a deterministic Tier 1 verification gate run. */
export type GateId = z.infer<typeof GateIdSchema>;

/** Creates a new unique branded {@link SessionId}. */
export function createSessionId(): SessionId {
  return SessionIdSchema.parse(createId("sess"));
}

/** Parses and validates an unknown value as a branded {@link SessionId}. */
export function parseSessionId(value: unknown): SessionId {
  return SessionIdSchema.parse(value);
}

/** Creates a new unique branded {@link RunId}. */
export function createRunId(): RunId {
  return RunIdSchema.parse(createId("run"));
}

/** Parses and validates an unknown value as a branded {@link RunId}. */
export function parseRunId(value: unknown): RunId {
  return RunIdSchema.parse(value);
}

/** Creates a new unique branded {@link TurnId}. */
export function createTurnId(): TurnId {
  return TurnIdSchema.parse(createId("turn"));
}

/** Parses and validates an unknown value as a branded {@link TurnId}. */
export function parseTurnId(value: unknown): TurnId {
  return TurnIdSchema.parse(value);
}

/** Creates a new unique branded {@link ToolCallId}. */
export function createToolCallId(): ToolCallId {
  return ToolCallIdSchema.parse(createId("call"));
}

/** Parses and validates an unknown value as a branded {@link ToolCallId}. */
export function parseToolCallId(value: unknown): ToolCallId {
  return ToolCallIdSchema.parse(value);
}

/** Creates a new unique branded {@link SubagentId}. */
export function createSubagentId(): SubagentId {
  return SubagentIdSchema.parse(createId("sub"));
}

/** Parses and validates an unknown value as a branded {@link SubagentId}. */
export function parseSubagentId(value: unknown): SubagentId {
  return SubagentIdSchema.parse(value);
}

/** Creates a new unique branded {@link EventId}. */
export function createEventId(): EventId {
  return EventIdSchema.parse(createId("evt"));
}

/** Parses and validates an unknown value as a branded {@link EventId}. */
export function parseEventId(value: unknown): EventId {
  return EventIdSchema.parse(value);
}

/** Creates a new unique branded {@link WorkspaceId}. */
export function createWorkspaceId(): WorkspaceId {
  return WorkspaceIdSchema.parse(createId("ws"));
}

/** Parses and validates an unknown value as a branded {@link WorkspaceId}. */
export function parseWorkspaceId(value: unknown): WorkspaceId {
  return WorkspaceIdSchema.parse(value);
}

/** Creates a new unique branded {@link GateId}. */
export function createGateId(): GateId {
  return GateIdSchema.parse(createId("gate"));
}

/** Parses and validates an unknown value as a branded {@link GateId}. */
export function parseGateId(value: unknown): GateId {
  return GateIdSchema.parse(value);
}
