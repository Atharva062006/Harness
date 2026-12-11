import {
  AgentRoleSchema,
  ConfigError,
  createSessionId,
  createSubagentId,
  serializeError,
  WorkspaceModeSchema,
  type AgentRole,
  type CanonicalMessage,
  type ContextBudget,
  type ExecutionSandbox,
  type PermissionPromptHandler,
  type RunId,
  type SerializedError,
  type SessionId,
  type SubagentId,
  type TokenUsage,
  type ToolDefinition,
  type TurnId,
  type WorkspaceHandle,
  type WorkspaceId,
  type WorkspaceMode,
  type WorkspaceProvider,
} from "@harness/contracts";
import { z } from "zod";
import type { AgentLoop } from "./agent-loop.js";
import type { SessionEventEmitter } from "./event-emitter.js";

/** Factory creating a sandbox confined to an acquired workspace directory. */
export type SandboxFactory = (
  workspaceRoot: string,
) => ExecutionSandbox | Promise<ExecutionSandbox>;

/** Dependencies injected into {@link SubagentRunner}. */
export interface SubagentRunnerOptions {
  readonly agentLoop: AgentLoop;
  readonly emitter: SessionEventEmitter;
  readonly defaultSandbox: ExecutionSandbox;
  readonly workspaceProvider?: WorkspaceProvider;
  readonly sandboxFactory?: SandboxFactory;
  readonly defaultRole?: AgentRole;
}

/** Input options for executing an isolated child subagent run. */
export interface SubagentRunInput {
  readonly parentSessionId: SessionId;
  readonly parentRunId?: RunId;
  readonly parentTurnId?: TurnId;
  readonly task: string;
  readonly role?: AgentRole;
  readonly modelProfileId?: string;
  readonly systemPrompt?: string;
  readonly baseWorkspaceRoot: string;
  readonly workspaceMode?: WorkspaceMode;
  readonly keepWorkspace?: boolean;
  readonly branchName?: string;
  readonly baseRef?: string;
  readonly maxToolSteps?: number;
  readonly budget?: ContextBudget;
  readonly signal?: AbortSignal;
  readonly promptHandler?: PermissionPromptHandler;
}

/** Outcome returned by {@link SubagentRunner.run}. */
export interface SubagentRunResult {
  readonly subagentId: SubagentId;
  readonly childSessionId: SessionId;
  readonly role: AgentRole;
  readonly ok: boolean;
  readonly summary: string;
  readonly finalMessage?: CanonicalMessage;
  readonly usage?: TokenUsage;
  readonly steps: number;
  readonly durationMs: number;
  readonly workspaceId?: WorkspaceId;
  readonly workspaceRoot: string;
  readonly diff?: string;
  readonly error?: SerializedError;
}

/** Zod schema for inputs accepted by the built-in `spawn_subagent` tool. */
export const SpawnSubagentInputSchema = z.object({
  task: z.string().min(1),
  role: AgentRoleSchema.optional(),
  workspaceMode: WorkspaceModeSchema.optional(),
  modelProfileId: z.string().min(1).optional(),
  maxToolSteps: z.number().int().positive().optional(),
  keepWorkspace: z.boolean().optional(),
});

/** Input type for the `spawn_subagent` tool. */
export type SpawnSubagentInput = z.infer<typeof SpawnSubagentInputSchema>;

function extractSummaryText(message?: CanonicalMessage): string {
  if (!message) {
    return "";
  }
  const texts = message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text.trim())
    .filter((text) => text.length > 0);
  return texts.join("\n");
}

/** Executes isolated child agent runs with optional git-worktree workspace isolation. */
export class SubagentRunner {
  private readonly agentLoop: AgentLoop;
  private readonly emitter: SessionEventEmitter;
  private readonly defaultSandbox: ExecutionSandbox;
  private readonly workspaceProvider?: WorkspaceProvider;
  private readonly sandboxFactory?: SandboxFactory;
  private readonly defaultRole: AgentRole;

  /** Creates a subagent runner backed by an {@link AgentLoop} and parent event emitter. */
  constructor(options: SubagentRunnerOptions) {
    this.agentLoop = options.agentLoop;
    this.emitter = options.emitter;
    this.defaultSandbox = options.defaultSandbox;
    this.workspaceProvider = options.workspaceProvider;
    this.sandboxFactory = options.sandboxFactory;
    this.defaultRole = options.defaultRole ?? "coder";
  }

  /** Spawns an isolated child session, optionally acquires a workspace, and reports completion. */
  async run(input: SubagentRunInput): Promise<SubagentRunResult> {
    const startMs = Date.now();
    const childSubagentId = createSubagentId();
    const childSessionId = createSessionId();
    const role = input.role ?? this.defaultRole;

    const parentScope = {
      sessionId: input.parentSessionId,
      ...(input.parentRunId !== undefined ? { runId: input.parentRunId } : {}),
      ...(input.parentTurnId !== undefined
        ? { turnId: input.parentTurnId }
        : {}),
    };

    let handle: WorkspaceHandle | undefined;

    try {
      if (
        input.workspaceMode === "git-worktree" &&
        this.workspaceProvider === undefined
      ) {
        throw new ConfigError(
          "WorkspaceProvider is required when workspaceMode is 'git-worktree'",
        );
      }

      if (this.workspaceProvider !== undefined) {
        handle = await this.workspaceProvider.acquire({
          baseRootDir: input.baseWorkspaceRoot,
          ...(input.workspaceMode !== undefined
            ? { mode: input.workspaceMode }
            : {}),
          ...(input.branchName !== undefined
            ? { branchName: input.branchName }
            : {}),
          ...(input.baseRef !== undefined ? { baseRef: input.baseRef } : {}),
        });
      }

      const workspaceRoot = handle?.rootDir ?? input.baseWorkspaceRoot;
      const workspaceId = handle?.id;
      const isolatedWorktree = handle?.mode === "git-worktree";

      await this.emitter.emit({
        ...parentScope,
        type: "subagent.spawned",
        childSubagentId,
        role,
        task: input.task,
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        isolatedWorktree,
      });

      try {
        await this.emitter.emit({
          type: "session.created",
          sessionId: childSessionId,
          workspaceRoot,
          ...(workspaceId !== undefined ? { workspaceId } : {}),
          title: `Subagent (${role}): ${input.task.slice(0, 80)}`,
          metadata: {
            parentSessionId: input.parentSessionId,
            subagentId: childSubagentId,
            role,
          },
        });

        const sandbox =
          this.sandboxFactory !== undefined
            ? await this.sandboxFactory(workspaceRoot)
            : this.defaultSandbox;

        const turnResult = await this.agentLoop.runTurn({
          sessionId: childSessionId,
          subagentId: childSubagentId,
          workspaceRoot,
          ...(workspaceId !== undefined ? { workspaceId } : {}),
          sandbox,
          role,
          ...(input.modelProfileId !== undefined
            ? { modelProfileId: input.modelProfileId }
            : {}),
          ...(input.systemPrompt !== undefined
            ? { systemPrompt: input.systemPrompt }
            : {}),
          content: input.task,
          ...(input.maxToolSteps !== undefined
            ? { maxToolSteps: input.maxToolSteps }
            : {}),
          ...(input.budget !== undefined ? { budget: input.budget } : {}),
          ...(input.signal !== undefined ? { signal: input.signal } : {}),
          ...(input.promptHandler !== undefined
            ? { promptHandler: input.promptHandler }
            : {}),
        });

        let diff: string | undefined;
        if (
          handle !== undefined &&
          handle.mode === "git-worktree" &&
          this.workspaceProvider !== undefined
        ) {
          diff = await this.workspaceProvider.diff(handle);
        }

        const ok =
          turnResult.finishReason !== "error" &&
          turnResult.finishReason !== "aborted";
        const summaryText = extractSummaryText(turnResult.finalMessage);
        const summary =
          summaryText.length > 0
            ? summaryText
            : `Subagent finished with reason: ${turnResult.finishReason}`;
        const durationMs = Date.now() - startMs;

        await this.emitter.emit({
          ...parentScope,
          type: "subagent.completed",
          childSubagentId,
          role,
          ok,
          summary,
          durationMs,
          usage: turnResult.usage,
        });

        return {
          subagentId: childSubagentId,
          childSessionId,
          role,
          ok,
          summary,
          ...(turnResult.finalMessage !== undefined
            ? { finalMessage: turnResult.finalMessage }
            : {}),
          usage: turnResult.usage,
          steps: turnResult.steps,
          durationMs,
          ...(workspaceId !== undefined ? { workspaceId } : {}),
          workspaceRoot,
          ...(diff !== undefined ? { diff } : {}),
        };
      } catch (err) {
        const serialized = serializeError(err);
        const durationMs = Date.now() - startMs;

        await this.emitter.emit({
          ...parentScope,
          type: "subagent.completed",
          childSubagentId,
          role,
          ok: false,
          summary: serialized.message,
          durationMs,
          error: serialized,
        });

        return {
          subagentId: childSubagentId,
          childSessionId,
          role,
          ok: false,
          summary: serialized.message,
          steps: 0,
          durationMs,
          ...(workspaceId !== undefined ? { workspaceId } : {}),
          workspaceRoot,
          error: serialized,
        };
      }
    } finally {
      if (handle !== undefined && !input.keepWorkspace) {
        await handle.cleanup();
      }
    }
  }
}

/** Creates a `spawn_subagent` {@link ToolDefinition} delegating to {@link SubagentRunner}. */
export function createSpawnSubagentTool(
  runner: SubagentRunner,
): ToolDefinition<SpawnSubagentInput> {
  return {
    name: "spawn_subagent",
    description:
      "Spawns an isolated child subagent to execute a focused subtask, optionally in an isolated git worktree.",
    source: "builtin",
    riskLevel: "execute",
    inputSchema: SpawnSubagentInputSchema,
    inputJsonSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "Focused task instructions." },
        role: {
          type: "string",
          enum: ["coder", "reviewer", "compactor", "explorer", "planner"],
          description: "Agent role used for model routing.",
        },
        workspaceMode: {
          type: "string",
          enum: ["direct", "git-worktree"],
          description: "Workspace isolation mode.",
        },
        modelProfileId: {
          type: "string",
          description: "Optional model profile override.",
        },
        maxToolSteps: {
          type: "integer",
          minimum: 1,
          description: "Maximum tool execution steps for the child turn.",
        },
        keepWorkspace: {
          type: "boolean",
          description: "If true, skips automatic worktree cleanup.",
        },
      },
      required: ["task"],
      additionalProperties: false,
    },
    async execute(input, ctx) {
      const result = await runner.run({
        parentSessionId: ctx.sessionId,
        ...(ctx.turnId !== undefined ? { parentTurnId: ctx.turnId } : {}),
        task: input.task,
        ...(input.role !== undefined ? { role: input.role } : {}),
        ...(input.workspaceMode !== undefined
          ? { workspaceMode: input.workspaceMode }
          : {}),
        ...(input.modelProfileId !== undefined
          ? { modelProfileId: input.modelProfileId }
          : {}),
        ...(input.maxToolSteps !== undefined
          ? { maxToolSteps: input.maxToolSteps }
          : {}),
        ...(input.keepWorkspace !== undefined
          ? { keepWorkspace: input.keepWorkspace }
          : {}),
        baseWorkspaceRoot: ctx.workspaceRoot,
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      });

      const content =
        result.diff !== undefined && result.diff.trim().length > 0
          ? `${result.summary}\n\n--- Worktree Diff ---\n${result.diff}`
          : result.summary;

      return {
        content,
        isError: !result.ok,
        data: result,
        metadata: {
          subagentId: result.subagentId,
          childSessionId: result.childSessionId,
          role: result.role,
          steps: result.steps,
          ...(result.workspaceId !== undefined
            ? { workspaceId: result.workspaceId }
            : {}),
        },
      };
    },
  };
}
