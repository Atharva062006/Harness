import { z } from "zod";
import {
  ToolDecisionKindSchema,
  type SandboxMode,
  type ToolDecisionKind,
  type ToolSource,
} from "./events.js";
import {
  type SessionId,
  type ToolCallId,
  type WorkspaceId,
} from "./ids.js";

/** Zod schema classifying the side-effect risk category of a tool invocation. */
export const ToolRiskLevelSchema = z.enum([
  "read",
  "write",
  "execute",
  "network",
]);
/** Side-effect risk classification of a tool. */
export type ToolRiskLevel = z.infer<typeof ToolRiskLevelSchema>;

/** Zod schema for interactive permission automation modes. */
export const PermissionModeSchema = z.enum([
  "ask",
  "accept-edits",
  "plan",
  "bypass",
]);
/** Permission automation mode controlling default tool approval behavior. */
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

/** Zod schema for static or session-scoped tool permission policy rules. */
export const PermissionRuleSchema = z.object({
  id: z.string().min(1),
  toolPattern: z.string().min(1),
  action: ToolDecisionKindSchema,
  riskLevels: z.array(ToolRiskLevelSchema).optional(),
  pathPatterns: z.array(z.string().min(1)).optional(),
  commandPatterns: z.array(z.string().min(1)).optional(),
  reason: z.string().optional(),
});
/** Rule matching tool calls by name, risk level, target paths, or commands. */
export type PermissionRule = z.infer<typeof PermissionRuleSchema>;

/** Context payload evaluated by {@link PermissionPolicy} before executing a tool call. */
export interface PermissionRequest {
  /** Session identifier owning the tool call. */
  sessionId: SessionId;
  /** Unique identifier of the pending tool call. */
  toolCallId: ToolCallId;
  /** Registered name of the tool being invoked. */
  toolName: string;
  /** Risk level declared by the tool definition. */
  riskLevel: ToolRiskLevel;
  /** Origin of the tool (`"builtin"` or `"mcp"`). */
  source: ToolSource;
  /** Parsed tool input object. */
  input: Record<string, unknown>;
  /** Optional filesystem paths targeted by the tool call. */
  targetPaths?: string[];
  /** Optional shell/process command string for execution tools. */
  command?: string;
  /** Confined workspace root directory for the active run. */
  workspaceRoot: string;
}

/** Policy evaluation outcome determining whether a tool call may run. */
export interface PermissionResolution {
  /** Base policy verdict (`"allow"`, `"ask"`, or `"deny"`). */
  decision: ToolDecisionKind;
  /** Final approval state when interactive prompting has resolved an `"ask"` decision. */
  approved?: boolean;
  /** Identifier of the matching {@link PermissionRule}, if one applied. */
  ruleId?: string;
  /** Human-readable rationale for the decision. */
  reason?: string;
  /** Whether the user opted to remember an interactive approval for the rest of the session. */
  rememberForSession?: boolean;
}

/** Interactive approval callback invoked when policy yields an `"ask"` decision. */
export type PermissionPromptHandler = (
  request: PermissionRequest,
) => Promise<{
  approved: boolean;
  rememberForSession?: boolean;
  rememberScope?: "session" | "workspace";
  commandPrefix?: string;
  reason?: string;
}>;

/** Enforces workspace path confinement, sensitive-file guardrails, and permission rules. */
export interface PermissionPolicy {
  /** Evaluates a pending tool invocation against configured and session rules. */
  evaluate(request: PermissionRequest): Promise<PermissionResolution>;
  /** Adds an ephemeral permission rule scoped to the current session. */
  addSessionRule(rule: PermissionRule): void;
  /** Resolves a target path and enforces confinement within `workspaceRoot`. */
  resolvePath(targetPath: string, workspaceRoot: string): string;
  /** Returns the active permission mode when supported by the policy. */
  getPermissionMode?(): PermissionMode;
  /** Updates the active permission mode when supported by the policy. */
  setPermissionMode?(mode: PermissionMode): void;
}

/** Execution options passed to {@link ExecutionSandbox.exec}. */
export interface SandboxExecOptions {
  /** Working directory for the command, confined to the sandbox workspace. */
  cwd?: string;
  /** Additional environment variables merged into the command environment. */
  env?: Record<string, string>;
  /** Timeout in milliseconds before terminating the process. */
  timeoutMs?: number;
  /** Optional abort signal to cancel the running command. */
  signal?: AbortSignal;
  /** Optional UTF-8 data written to the command's standard input. */
  stdin?: string;
  /** Maximum combined output bytes captured before truncation. */
  maxOutputBytes?: number;
}

/** Result returned from executing a command inside an {@link ExecutionSandbox}. */
export interface SandboxExecResult {
  /** Process exit status code (non-zero on failure or signal termination). */
  exitCode: number;
  /** Captured standard output text. */
  stdout: string;
  /** Captured standard error text. */
  stderr: string;
  /** Wall-clock execution duration in milliseconds. */
  durationMs: number;
  /** Whether the command was terminated due to exceeding `timeoutMs`. */
  timedOut?: boolean;
  /** Whether the command was cancelled via `signal`. */
  aborted?: boolean;
  /** Whether captured output was truncated due to size limits. */
  truncated?: boolean;
}

/** Isolated execution boundary for filesystem access and command execution by tools. */
export interface ExecutionSandbox {
  /** Active sandbox implementation mode (`"local"` or `"docker"`). */
  readonly mode: SandboxMode;
  /** Executes a command within the sandbox environment. */
  exec(
    command: string,
    options?: SandboxExecOptions,
  ): Promise<SandboxExecResult>;
  /** Reads a UTF-8 file from within the sandbox workspace. */
  readFile(targetPath: string): Promise<string>;
  /** Writes a UTF-8 file within the sandbox workspace, creating parent directories if needed. */
  writeFile(targetPath: string, content: string): Promise<void>;
  /** Checks whether a file or directory exists within the sandbox workspace. */
  exists(targetPath: string): Promise<boolean>;
}

/** Zod schema for workspace isolation modes. */
export const WorkspaceModeSchema = z.enum(["direct", "git-worktree"]);
/** Workspace isolation strategy (`"direct"` in-place or isolated `"git-worktree"`). */
export type WorkspaceMode = z.infer<typeof WorkspaceModeSchema>;

/** Options accepted by {@link WorkspaceProvider.acquire}. */
export interface WorkspaceAcquireOptions {
  /** Base repository or project root directory. */
  baseRootDir: string;
  /** Desired workspace mode; defaults to the provider's mode. */
  mode?: WorkspaceMode;
  /** Optional git branch name when acquiring a `"git-worktree"` workspace. */
  branchName?: string;
  /** Optional base git ref/commit from which a worktree branch is created. */
  baseRef?: string;
  /** Optional explicit directory path for the acquired worktree. */
  worktreeDir?: string;
}

/** Handle to an acquired direct or isolated git-worktree workspace. */
export interface WorkspaceHandle {
  /** Unique identifier of the acquired workspace handle. */
  id: WorkspaceId;
  /** Isolation mode backing this workspace. */
  mode: WorkspaceMode;
  /** Active working directory root exposed to tools and sandboxes. */
  rootDir: string;
  /** Original base workspace root directory. */
  baseRootDir: string;
  /** Optional git branch created or checked out for `"git-worktree"` workspaces. */
  branchName?: string;
  /** Releases and cleans up any temporary worktree or branch resources. */
  cleanup(): Promise<void>;
}

/** Manages acquisition, diff inspection, and cleanup of direct or worktree workspaces. */
export interface WorkspaceProvider {
  /** Acquires a workspace handle for a session, subagent, or verification run. */
  acquire(options: WorkspaceAcquireOptions): Promise<WorkspaceHandle>;
  /** Produces a unified diff representing changes made inside the workspace. */
  diff(handle: WorkspaceHandle): Promise<string>;
  /** Cleans up all active workspaces managed by this provider. */
  cleanupAll(): Promise<void>;
}
