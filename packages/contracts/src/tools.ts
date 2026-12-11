import type { z } from "zod";
import type { ToolSource } from "./events.js";
import type {
  SessionId,
  SubagentId,
  TurnId,
  WorkspaceId,
} from "./ids.js";
import type { CacheHint } from "./messages.js";
import type { ModelToolSpec } from "./providers.js";
import type { ExecutionSandbox, ToolRiskLevel } from "./sandbox.js";

/** Runtime execution context passed to every {@link ToolDefinition.execute} call. */
export interface ToolContext {
  /** Active session identifier. */
  sessionId: SessionId;
  /** Current turn identifier, when executing inside a turn. */
  turnId?: TurnId;
  /** Child subagent identifier, when executing inside a subagent run. */
  subagentId?: SubagentId;
  /** Acquired workspace identifier, when running inside a managed workspace. */
  workspaceId?: WorkspaceId;
  /** Root directory of the confined workspace. */
  workspaceRoot: string;
  /** Execution sandbox used for filesystem and command operations. */
  sandbox: ExecutionSandbox;
  /** Optional abort signal propagated from the active turn or run. */
  signal?: AbortSignal;
}

/** Normalized result returned by a tool execution. */
export interface ToolExecutionOutput {
  /** Textual output serialized back to the model as a tool result. */
  content: string;
  /** Whether the tool execution represents an error returned to the model. */
  isError?: boolean;
  /** Optional structured payload for programmatic consumers and tests. */
  data?: unknown;
  /** Whether output content was truncated to stay within size bounds. */
  truncated?: boolean;
  /** Optional structured metadata attached to observability/tool events. */
  metadata?: Record<string, unknown>;
}

/** Declarative definition and execution handler for a built-in or MCP tool. */
export interface ToolDefinition<TInput = Record<string, unknown>> {
  /** Unique tool name invoked by models and permission rules. */
  name: string;
  /** Concise description guiding model tool selection and arguments. */
  description: string;
  /** Origin of the tool (`"builtin"` or `"mcp"`). */
  source: ToolSource;
  /** Declared side-effect risk classification for permission checks. */
  riskLevel: ToolRiskLevel;
  /** Zod schema validating and typing tool input payloads at runtime. */
  inputSchema: z.ZodType<TInput>;
  /** Optional precomputed JSON Schema representation sent to LLM providers. */
  inputJsonSchema?: Record<string, unknown>;
  /** Optional prompt-caching hint when exporting to {@link ModelToolSpec}. */
  cacheHint?: CacheHint;
  /** Executes the tool with validated input and sandboxed context. */
  execute(input: TInput, ctx: ToolContext): Promise<ToolExecutionOutput>;
}

/** Registry managing active built-in and MCP {@link ToolDefinition}s. */
export interface ToolRegistry {
  /** Registers or replaces a tool definition by name. */
  register<TInput>(tool: ToolDefinition<TInput>): void;
  /** Removes a registered tool by name, returning `true` if one existed. */
  unregister(name: string): boolean;
  /** Looks up a registered tool by name. */
  get(name: string): ToolDefinition | undefined;
  /** Lists registered tools, optionally filtered by source and/or risk level. */
  list(filter?: {
    source?: ToolSource;
    riskLevel?: ToolRiskLevel;
  }): ToolDefinition[];
  /** Converts all registered tools into provider-facing {@link ModelToolSpec}s. */
  toModelToolSpecs(): ModelToolSpec[];
}
