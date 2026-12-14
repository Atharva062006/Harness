import {
  createId,
  HarnessError,
  isHarnessError,
  PermissionDeniedError,
  serializeError,
  ToolExecutionError,
  ValidationError,
  type ExecutionSandbox,
  type PermissionPolicy,
  type PermissionPromptHandler,
  type PermissionRequest,
  type RunId,
  type SessionId,
  type SubagentId,
  type ToolCallId,
  type ToolCallPart,
  type ToolContext,
  type ToolRegistry,
  type TurnId,
  type WorkspaceId,
} from "@harness/contracts";
import type { SessionEventEmitter } from "./event-emitter.js";

/** Dependencies injected into {@link ToolDispatcher}. */
export interface ToolDispatcherOptions {
  readonly toolRegistry: ToolRegistry;
  readonly permissionPolicy: PermissionPolicy;
  readonly promptHandler?: PermissionPromptHandler;
}

/** Per-call execution context passed to {@link ToolDispatcher.dispatch}. */
export interface ToolDispatchContext {
  readonly sessionId: SessionId;
  readonly runId?: RunId;
  readonly turnId?: TurnId;
  readonly subagentId?: SubagentId;
  readonly workspaceId?: WorkspaceId;
  readonly workspaceRoot: string;
  readonly sandbox: ExecutionSandbox;
  readonly emitter: SessionEventEmitter;
  readonly signal?: AbortSignal;
  readonly promptHandler?: PermissionPromptHandler;
}

/** Normalized result returned after dispatching a single tool call. */
export interface ToolDispatchResult {
  readonly toolCallId: ToolCallId;
  readonly toolName: string;
  readonly content: string;
  readonly isError: boolean;
}

const SINGLE_PATH_KEYS = [
  "path",
  "filePath",
  "file_path",
  "targetPath",
  "dirPath",
  "cwd",
] as const;

const MULTI_PATH_KEYS = ["paths", "files", "targetPaths"] as const;

function escapeGlobLiteral(value: string): string {
  return value.replace(/[[*?]/g, (ch) => `[${ch}]`);
}

function extractTargetPaths(
  input: Record<string, unknown>,
): string[] | undefined {
  const collected: string[] = [];

  for (const key of SINGLE_PATH_KEYS) {
    const value = input[key];
    if (typeof value === "string" && value.trim().length > 0) {
      collected.push(value);
    }
  }

  for (const key of MULTI_PATH_KEYS) {
    const value = input[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string" && item.trim().length > 0) {
          collected.push(item);
        }
      }
    }
  }

  if (collected.length === 0) {
    return undefined;
  }
  return [...new Set(collected)];
}

function extractCommand(input: Record<string, unknown>): string | undefined {
  for (const key of ["command", "cmd"] as const) {
    const value = input[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value;
    }
  }
  return undefined;
}

function toRecordInput(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return { value };
}

function serializeToolThrownError(err: unknown): ReturnType<typeof serializeError> {
  if (isHarnessError(err)) {
    return err.toJSON();
  }
  if (err instanceof Error && err.name === "AbortError") {
    return serializeError(err);
  }
  const message = err instanceof Error ? err.message : String(err);
  return serializeError(new ToolExecutionError(message, { cause: err }));
}

/** Validates, authorizes, and executes tool calls inside an {@link ExecutionSandbox}. */
export class ToolDispatcher {
  private readonly toolRegistry: ToolRegistry;
  private readonly permissionPolicy: PermissionPolicy;
  private readonly defaultPromptHandler?: PermissionPromptHandler;

  /** Creates a tool dispatcher wired to a tool registry and permission policy. */
  constructor(options: ToolDispatcherOptions) {
    this.toolRegistry = options.toolRegistry;
    this.permissionPolicy = options.permissionPolicy;
    this.defaultPromptHandler = options.promptHandler;
  }

  /** Executes a single {@link ToolCallPart}, always emitting a paired `tool.completed` event. */
  async dispatch(
    toolCall: ToolCallPart,
    ctx: ToolDispatchContext,
  ): Promise<ToolDispatchResult> {
    const startMs = Date.now();
    const baseScope = {
      sessionId: ctx.sessionId,
      ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
      ...(ctx.turnId !== undefined ? { turnId: ctx.turnId } : {}),
      ...(ctx.subagentId !== undefined ? { subagentId: ctx.subagentId } : {}),
    };

    const tool = this.toolRegistry.get(toolCall.toolName);

    await ctx.emitter.emit({
      ...baseScope,
      type: "tool.requested",
      toolCallId: toolCall.toolCallId,
      toolName: toolCall.toolName,
      input: toolCall.input,
      ...(tool !== undefined ? { source: tool.source } : {}),
    });

    if (ctx.signal?.aborted) {
      const message = "Tool execution aborted";
      await ctx.emitter.emit({
        ...baseScope,
        type: "tool.completed",
        toolCallId: toolCall.toolCallId,
        toolName: toolCall.toolName,
        ok: false,
        content: message,
        durationMs: Date.now() - startMs,
        error: {
          code: "ABORTED",
          message,
          retryable: false,
        },
      });
      return {
        toolCallId: toolCall.toolCallId,
        toolName: toolCall.toolName,
        content: message,
        isError: true,
      };
    }

    if (tool === undefined) {
      const message = `Unknown tool: ${toolCall.toolName}`;
      await ctx.emitter.emit({
        ...baseScope,
        type: "tool.completed",
        toolCallId: toolCall.toolCallId,
        toolName: toolCall.toolName,
        ok: false,
        content: message,
        durationMs: Date.now() - startMs,
        error: serializeError(new HarnessError(message, { code: "NOT_FOUND" })),
      });
      return {
        toolCallId: toolCall.toolCallId,
        toolName: toolCall.toolName,
        content: message,
        isError: true,
      };
    }

    const parsed = tool.inputSchema.safeParse(toolCall.input);
    if (!parsed.success) {
      const issueSummary = parsed.error.issues
        .map((issue) => {
          const path = issue.path.join(".");
          return path.length > 0 ? `${path}: ${issue.message}` : issue.message;
        })
        .join("; ");
      const message = `Invalid input for tool "${tool.name}": ${issueSummary}`;
      await ctx.emitter.emit({
        ...baseScope,
        type: "tool.completed",
        toolCallId: toolCall.toolCallId,
        toolName: tool.name,
        ok: false,
        content: message,
        durationMs: Date.now() - startMs,
        error: serializeError(
          new ValidationError(message, {
            details: { issues: parsed.error.issues },
          }),
        ),
      });
      return {
        toolCallId: toolCall.toolCallId,
        toolName: tool.name,
        content: message,
        isError: true,
      };
    }

    const validatedRecord = toRecordInput(parsed.data);
    const targetPaths = extractTargetPaths(validatedRecord);
    const command = extractCommand(validatedRecord);
    const permissionRequest: PermissionRequest = {
      sessionId: ctx.sessionId,
      toolCallId: toolCall.toolCallId,
      toolName: tool.name,
      riskLevel: tool.riskLevel,
      source: tool.source,
      input: validatedRecord,
      ...(targetPaths !== undefined ? { targetPaths } : {}),
      ...(command !== undefined ? { command } : {}),
      workspaceRoot: ctx.workspaceRoot,
    };

    const promptHandler = ctx.promptHandler ?? this.defaultPromptHandler;
    let decision: "allow" | "ask" | "deny";
    let approved: boolean;
    let reason: string | undefined;
    let ruleId: string | undefined;

    try {
      const resolution =
        await this.permissionPolicy.evaluate(permissionRequest);
      decision = resolution.decision;
      reason = resolution.reason;
      ruleId = resolution.ruleId;

      if (decision === "allow") {
        approved = true;
      } else if (decision === "deny") {
        approved = false;
      } else if (resolution.approved !== undefined) {
        approved = resolution.approved;
      } else if (promptHandler !== undefined) {
        const promptResult = await promptHandler(permissionRequest);
        approved = promptResult.approved;
        reason = promptResult.reason ?? reason;
        if (promptResult.rememberForSession || promptResult.rememberScope === "workspace") {
          const commandPattern =
            promptResult.commandPrefix !== undefined
              ? promptResult.commandPrefix
              : command !== undefined
                ? escapeGlobLiteral(command)
                : undefined;
          const rule = {
            id: createId("rule"),
            toolPattern: escapeGlobLiteral(tool.name),
            action: approved ? ("allow" as const) : ("deny" as const),
            riskLevels: [tool.riskLevel],
            ...(commandPattern !== undefined
              ? { commandPatterns: [commandPattern] }
              : {}),
            reason:
              reason ??
              (approved
                ? "Remembered approval"
                : "Remembered denial"),
          };
          this.permissionPolicy.addSessionRule(rule);
          if (
            promptResult.rememberScope === "workspace" &&
            "persistWorkspaceRule" in this.permissionPolicy &&
            typeof this.permissionPolicy.persistWorkspaceRule === "function"
          ) {
            (
              this.permissionPolicy.persistWorkspaceRule as (
                root: string,
                r: typeof rule,
              ) => void
            )(ctx.workspaceRoot, rule);
          }
        }
      } else {
        approved = false;
        reason =
          reason ??
          `Approval required for "${tool.name}" but no permission prompt handler is configured`;
      }
    } catch (err) {
      const serialized = serializeError(err);
      await ctx.emitter.emit({
        ...baseScope,
        type: "tool.decision",
        toolCallId: toolCall.toolCallId,
        toolName: tool.name,
        decision: "deny",
        approved: false,
        reason: serialized.message,
      });
      await ctx.emitter.emit({
        ...baseScope,
        type: "tool.completed",
        toolCallId: toolCall.toolCallId,
        toolName: tool.name,
        ok: false,
        content: serialized.message,
        durationMs: Date.now() - startMs,
        error: serialized,
      });
      return {
        toolCallId: toolCall.toolCallId,
        toolName: tool.name,
        content: serialized.message,
        isError: true,
      };
    }

    await ctx.emitter.emit({
      ...baseScope,
      type: "tool.decision",
      toolCallId: toolCall.toolCallId,
      toolName: tool.name,
      decision,
      approved,
      ...(reason !== undefined ? { reason } : {}),
      ...(ruleId !== undefined ? { ruleId } : {}),
    });

    if (!approved) {
      const denialMessage =
        reason ?? `Tool "${tool.name}" denied by permission policy`;
      await ctx.emitter.emit({
        ...baseScope,
        type: "tool.completed",
        toolCallId: toolCall.toolCallId,
        toolName: tool.name,
        ok: false,
        content: denialMessage,
        durationMs: Date.now() - startMs,
        error: serializeError(
          new PermissionDeniedError(denialMessage, {
            details: { toolName: tool.name, decision },
          }),
        ),
      });
      return {
        toolCallId: toolCall.toolCallId,
        toolName: tool.name,
        content: denialMessage,
        isError: true,
      };
    }

    await ctx.emitter.emit({
      ...baseScope,
      type: "tool.started",
      toolCallId: toolCall.toolCallId,
      toolName: tool.name,
      sandboxMode: ctx.sandbox.mode,
    });

    const toolContext: ToolContext = {
      sessionId: ctx.sessionId,
      ...(ctx.turnId !== undefined ? { turnId: ctx.turnId } : {}),
      ...(ctx.subagentId !== undefined ? { subagentId: ctx.subagentId } : {}),
      ...(ctx.workspaceId !== undefined
        ? { workspaceId: ctx.workspaceId }
        : {}),
      workspaceRoot: ctx.workspaceRoot,
      sandbox: ctx.sandbox,
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    };

    try {
      const output = await tool.execute(parsed.data, toolContext);
      const isError = output.isError ?? false;
      await ctx.emitter.emit({
        ...baseScope,
        type: "tool.completed",
        toolCallId: toolCall.toolCallId,
        toolName: tool.name,
        ok: !isError,
        content: output.content,
        durationMs: Date.now() - startMs,
        ...(output.truncated !== undefined
          ? { truncated: output.truncated }
          : {}),
      });
      return {
        toolCallId: toolCall.toolCallId,
        toolName: tool.name,
        content: output.content,
        isError,
      };
    } catch (err) {
      const serialized = serializeToolThrownError(err);
      await ctx.emitter.emit({
        ...baseScope,
        type: "tool.completed",
        toolCallId: toolCall.toolCallId,
        toolName: tool.name,
        ok: false,
        content: serialized.message,
        durationMs: Date.now() - startMs,
        error: serialized,
      });
      return {
        toolCallId: toolCall.toolCallId,
        toolName: tool.name,
        content: serialized.message,
        isError: true,
      };
    }
  }
}
