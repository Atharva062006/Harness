import {
  createId,
  createRunId,
  createTurnId,
  isHarnessError,
  serializeError,
  type AgentRole,
  type CacheStrategy,
  type CanonicalMessage,
  type ContextBudget,
  type ContextManager,
  type EventStore,
  type ExecutionSandbox,
  type FinishReason,
  type MessagePart,
  type ModelAdapter,
  type ModelRequest,
  type ModelToolSpec,
  type PermissionPromptHandler,
  type ProviderRegistry,
  type RunId,
  type SessionId,
  type SubagentId,
  type TokenUsage,
  type ToolCallId,
  type ToolCallPart,
  type ToolRegistry,
  type TurnId,
  type WorkspaceId,
} from "@harness/contracts";
import type { SessionEventEmitter } from "./event-emitter.js";
import type { ToolDispatcher } from "./tool-dispatcher.js";

const DEFAULT_SYSTEM_PROMPT =
  "You are a helpful, accurate software engineering assistant.";

const DEFAULT_CONTEXT_BUDGET: ContextBudget = {
  maxContextTokens: 128_000,
  reservedOutputTokens: 4096,
  compactionTriggerRatio: 0.85,
};

const DEFAULT_MAX_TOOL_STEPS = 25;

/** Dependencies injected into {@link AgentLoop}. */
export interface AgentLoopOptions {
  readonly providerRegistry: ProviderRegistry;
  readonly toolRegistry: ToolRegistry;
  readonly toolDispatcher: ToolDispatcher;
  readonly contextManager: ContextManager;
  readonly eventStore: EventStore;
  readonly emitter: SessionEventEmitter;
  readonly defaultCacheStrategy?: CacheStrategy;
  readonly defaultBudget?: ContextBudget;
  readonly defaultSystemPrompt?: string;
  readonly defaultMaxToolSteps?: number;
  readonly preferStreaming?: boolean;
}

/** Input options for executing a single agent turn via {@link AgentLoop.runTurn}. */
export interface AgentTurnInput {
  readonly sessionId: SessionId;
  readonly workspaceRoot: string;
  readonly sandbox: ExecutionSandbox;
  readonly runId?: RunId;
  readonly turnId?: TurnId;
  readonly subagentId?: SubagentId;
  readonly workspaceId?: WorkspaceId;
  readonly role?: AgentRole;
  readonly modelProfileId?: string;
  readonly content?: string;
  readonly inputMessageId?: string;
  readonly systemPrompt?: string;
  readonly workspaceSummary?: string;
  readonly budget?: ContextBudget;
  readonly cacheStrategy?: CacheStrategy;
  readonly maxToolSteps?: number;
  readonly signal?: AbortSignal;
  readonly promptHandler?: PermissionPromptHandler;
  readonly stream?: boolean;
}

/** Outcome returned by {@link AgentLoop.runTurn}. */
export interface AgentTurnResult {
  readonly turnId: TurnId;
  readonly runId: RunId;
  readonly finalMessage?: CanonicalMessage;
  readonly finishReason: FinishReason;
  readonly usage: TokenUsage;
  readonly steps: number;
  readonly durationMs: number;
}

interface PendingStreamToolCall {
  readonly toolCallId: ToolCallId;
  toolName: string;
  rawArgs: string;
  input?: Record<string, unknown>;
}

function emptyUsage(): TokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  };
}

function accumulateUsage(acc: TokenUsage, step: TokenUsage): TokenUsage {
  const cacheRead = (acc.cacheReadTokens ?? 0) + (step.cacheReadTokens ?? 0);
  const cacheWrite =
    (acc.cacheWriteTokens ?? 0) + (step.cacheWriteTokens ?? 0);
  const reasoning = (acc.reasoningTokens ?? 0) + (step.reasoningTokens ?? 0);
  const cost = (acc.estimatedCostUsd ?? 0) + (step.estimatedCostUsd ?? 0);

  return {
    inputTokens: acc.inputTokens + step.inputTokens,
    outputTokens: acc.outputTokens + step.outputTokens,
    totalTokens: acc.totalTokens + step.totalTokens,
    ...(acc.cacheReadTokens !== undefined || step.cacheReadTokens !== undefined
      ? { cacheReadTokens: cacheRead }
      : {}),
    ...(acc.cacheWriteTokens !== undefined ||
    step.cacheWriteTokens !== undefined
      ? { cacheWriteTokens: cacheWrite }
      : {}),
    ...(acc.reasoningTokens !== undefined || step.reasoningTokens !== undefined
      ? { reasoningTokens: reasoning }
      : {}),
    ...(acc.estimatedCostUsd !== undefined ||
    step.estimatedCostUsd !== undefined
      ? { estimatedCostUsd: cost }
      : {}),
  };
}

function isAbortFailure(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  if (isHarnessError(err) && err.code === "ABORTED") {
    return true;
  }
  return err instanceof Error && err.name === "AbortError";
}

function tryParseJsonObject(
  raw: string,
): Record<string, unknown> | undefined {
  if (raw.trim().length === 0) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Orchestrates multi-step LLM generation and sandboxed tool execution for an agent turn. */
export class AgentLoop {
  private readonly providerRegistry: ProviderRegistry;
  private readonly toolRegistry: ToolRegistry;
  private readonly toolDispatcher: ToolDispatcher;
  private readonly contextManager: ContextManager;
  private readonly eventStore: EventStore;
  private readonly emitter: SessionEventEmitter;
  private readonly defaultCacheStrategy?: CacheStrategy;
  private readonly defaultBudget: ContextBudget;
  private readonly defaultSystemPrompt: string;
  private readonly defaultMaxToolSteps: number;
  private readonly preferStreaming: boolean;

  /** Creates an agent loop wired to provider, tool, context, and event subsystems. */
  constructor(options: AgentLoopOptions) {
    this.providerRegistry = options.providerRegistry;
    this.toolRegistry = options.toolRegistry;
    this.toolDispatcher = options.toolDispatcher;
    this.contextManager = options.contextManager;
    this.eventStore = options.eventStore;
    this.emitter = options.emitter;
    this.defaultCacheStrategy = options.defaultCacheStrategy;
    this.defaultBudget = options.defaultBudget ?? DEFAULT_CONTEXT_BUDGET;
    this.defaultSystemPrompt =
      options.defaultSystemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    this.defaultMaxToolSteps =
      options.defaultMaxToolSteps ?? DEFAULT_MAX_TOOL_STEPS;
    this.preferStreaming = options.preferStreaming ?? true;
  }

  /** Runs a full multi-step agent turn until completion, tool step limit, abort, or error. */
  async runTurn(input: AgentTurnInput): Promise<AgentTurnResult> {
    const turnStartMs = Date.now();
    const runId = input.runId ?? createRunId();
    const turnId = input.turnId ?? createTurnId();
    const role = input.role ?? "coder";
    const maxToolSteps = input.maxToolSteps ?? this.defaultMaxToolSteps;
    const budget = input.budget ?? this.defaultBudget;
    const cacheStrategy = input.cacheStrategy ?? this.defaultCacheStrategy;

    const baseScope = {
      sessionId: input.sessionId,
      runId,
      turnId,
      ...(input.subagentId !== undefined
        ? { subagentId: input.subagentId }
        : {}),
    };

    let inputMessageId = input.inputMessageId;
    if (input.content !== undefined) {
      const userMessage: CanonicalMessage = {
        id: createId("msg"),
        role: "user",
        createdAt: new Date().toISOString(),
        parts: [{ type: "text", text: input.content }],
      };
      await this.emitter.emit({
        ...baseScope,
        type: "user.message",
        message: userMessage,
      });
      inputMessageId = userMessage.id;
    }

    await this.emitter.emit({
      ...baseScope,
      type: "turn.started",
      role,
      ...(input.modelProfileId !== undefined
        ? { modelId: input.modelProfileId }
        : {}),
      ...(inputMessageId !== undefined ? { inputMessageId } : {}),
    });

    let totalUsage = emptyUsage();
    let steps = 0;
    let lastMessage: CanonicalMessage | undefined;
    let lastFinishReason: FinishReason = "stop";

    try {
      for (let step = 1; step <= maxToolSteps; step += 1) {
        if (input.signal?.aborted) {
          lastFinishReason = "aborted";
          break;
        }

        const events = await this.eventStore.readSession(input.sessionId);
        const modelTools = this.toolRegistry.toModelToolSpecs();
        const context = await this.contextManager.buildContext({
          sessionId: input.sessionId,
          role,
          systemPrompt: input.systemPrompt ?? this.defaultSystemPrompt,
          events,
          budget,
          ...(input.workspaceSummary !== undefined
            ? { workspaceSummary: input.workspaceSummary }
            : {}),
          toolCount: modelTools.length,
          ...(cacheStrategy !== undefined ? { cacheStrategy } : {}),
        });

        const adapter = await this.resolveAdapter(role, input.modelProfileId);
        const activeTools = this.selectModelTools(adapter, modelTools);

        await this.emitter.emit({
          ...baseScope,
          type: "llm.request",
          role,
          provider: adapter.provider,
          model: adapter.model,
          messageCount: context.messages.length,
          toolCount: activeTools?.length ?? 0,
          estimatedInputTokens: context.estimatedInputTokens,
        });

        const request: ModelRequest = {
          role,
          system: context.system,
          ...(context.systemCacheHint !== undefined
            ? { systemCacheHint: context.systemCacheHint }
            : {}),
          messages: context.messages,
          ...(activeTools !== undefined && activeTools.length > 0
            ? { tools: activeTools }
            : {}),
          ...(input.signal !== undefined ? { signal: input.signal } : {}),
        };

        const stepStartMs = Date.now();
        const useStreaming =
          (input.stream ?? this.preferStreaming) &&
          adapter.capabilities.streaming;

        const completion = useStreaming
          ? await this.runStreamingStep(adapter, request, baseScope)
          : await this.runNonStreamingStep(adapter, request);

        steps += 1;
        lastMessage = completion.message;
        lastFinishReason = completion.finishReason;
        totalUsage = accumulateUsage(totalUsage, completion.usage);

        await this.emitter.emit({
          ...baseScope,
          type: "llm.completed",
          role,
          provider: adapter.provider,
          model: adapter.model,
          message: completion.message,
          finishReason: completion.finishReason,
          usage: completion.usage,
          durationMs: Date.now() - stepStartMs,
        });

        const toolCalls = completion.message.parts.filter(
          (part): part is ToolCallPart => part.type === "tool_call",
        );

        if (toolCalls.length === 0) {
          break;
        }

        // Dispatch every emitted tool_call even if aborted so EventStore has zero unpaired calls.
        for (const call of toolCalls) {
          await this.toolDispatcher.dispatch(call, {
            sessionId: input.sessionId,
            runId,
            turnId,
            ...(input.subagentId !== undefined
              ? { subagentId: input.subagentId }
              : {}),
            ...(input.workspaceId !== undefined
              ? { workspaceId: input.workspaceId }
              : {}),
            workspaceRoot: input.workspaceRoot,
            sandbox: input.sandbox,
            emitter: this.emitter,
            ...(input.signal !== undefined ? { signal: input.signal } : {}),
            ...(input.promptHandler !== undefined
              ? { promptHandler: input.promptHandler }
              : {}),
          });
        }

        if (input.signal?.aborted) {
          lastFinishReason = "aborted";
          break;
        }
      }

      const durationMs = Date.now() - turnStartMs;
      await this.emitter.emit({
        ...baseScope,
        type: "turn.completed",
        role,
        finishReason: lastFinishReason,
        ...(lastMessage !== undefined ? { finalMessage: lastMessage } : {}),
        totalUsage,
        durationMs,
      });

      return {
        turnId,
        runId,
        ...(lastMessage !== undefined ? { finalMessage: lastMessage } : {}),
        finishReason: lastFinishReason,
        usage: totalUsage,
        steps,
        durationMs,
      };
    } catch (err) {
      if (isAbortFailure(err, input.signal)) {
        const durationMs = Date.now() - turnStartMs;
        await this.emitter.emit({
          ...baseScope,
          type: "turn.completed",
          role,
          finishReason: "aborted",
          ...(lastMessage !== undefined ? { finalMessage: lastMessage } : {}),
          totalUsage,
          durationMs,
        });
        return {
          turnId,
          runId,
          ...(lastMessage !== undefined ? { finalMessage: lastMessage } : {}),
          finishReason: "aborted",
          usage: totalUsage,
          steps,
          durationMs,
        };
      }

      await this.emitter.emit({
        ...baseScope,
        type: "error",
        error: serializeError(err),
        fatal: true,
      });
      throw err;
    }
  }

  private async resolveAdapter(
    role: AgentRole,
    modelProfileId?: string,
  ): Promise<ModelAdapter> {
    if (modelProfileId !== undefined) {
      return this.providerRegistry.getAdapter(modelProfileId);
    }
    return this.providerRegistry.getAdapterForRole(role);
  }

  private selectModelTools(
    adapter: ModelAdapter,
    tools: ModelToolSpec[],
  ): ModelToolSpec[] | undefined {
    if (!adapter.capabilities.tools || tools.length === 0) {
      return undefined;
    }
    return tools;
  }

  private async runNonStreamingStep(
    adapter: ModelAdapter,
    request: ModelRequest,
  ): Promise<{
    message: CanonicalMessage;
    finishReason: FinishReason;
    usage: TokenUsage;
  }> {
    const response = await adapter.generate(request);
    return {
      message: response.message,
      finishReason: response.finishReason,
      usage: response.usage,
    };
  }

  private async runStreamingStep(
    adapter: ModelAdapter,
    request: ModelRequest,
    baseScope: {
      sessionId: SessionId;
      runId: RunId;
      turnId: TurnId;
      subagentId?: SubagentId;
    },
  ): Promise<{
    message: CanonicalMessage;
    finishReason: FinishReason;
    usage: TokenUsage;
  }> {
    let reasoningText = "";
    let text = "";
    const toolOrder: ToolCallId[] = [];
    const pendingTools = new Map<ToolCallId, PendingStreamToolCall>();
    let usage = emptyUsage();
    let finishReason: FinishReason | undefined;

    for await (const chunk of adapter.stream(request)) {
      await this.emitter.emit({
        ...baseScope,
        type: "llm.delta",
        ephemeral: true,
        chunk,
      });

      switch (chunk.type) {
        case "reasoning_delta":
          reasoningText += chunk.delta;
          break;
        case "text_delta":
          text += chunk.delta;
          break;
        case "tool_call_start": {
          if (!pendingTools.has(chunk.toolCallId)) {
            toolOrder.push(chunk.toolCallId);
          }
          pendingTools.set(chunk.toolCallId, {
            toolCallId: chunk.toolCallId,
            toolName: chunk.toolName,
            rawArgs: "",
          });
          break;
        }
        case "tool_call_delta": {
          const entry = pendingTools.get(chunk.toolCallId);
          if (entry) {
            entry.rawArgs += chunk.delta;
          }
          break;
        }
        case "tool_call_complete": {
          const existing = pendingTools.get(chunk.toolCallId);
          if (existing) {
            existing.toolName = chunk.toolName;
            existing.input = chunk.input;
          } else {
            toolOrder.push(chunk.toolCallId);
            pendingTools.set(chunk.toolCallId, {
              toolCallId: chunk.toolCallId,
              toolName: chunk.toolName,
              rawArgs: "",
              input: chunk.input,
            });
          }
          break;
        }
        case "usage":
          usage = chunk.usage;
          break;
        case "finish":
          finishReason = chunk.finishReason;
          if (chunk.usage !== undefined) {
            usage = chunk.usage;
          }
          break;
      }

      if (request.signal?.aborted) {
        finishReason = "aborted";
        break;
      }
    }

    const parts: MessagePart[] = [];
    if (reasoningText.length > 0) {
      parts.push({ type: "reasoning", text: reasoningText });
    }
    if (text.length > 0) {
      parts.push({ type: "text", text });
    }

    let hasToolCalls = false;
    for (const id of toolOrder) {
      const entry = pendingTools.get(id);
      if (!entry) {
        continue;
      }
      const parsedInput = entry.input ?? tryParseJsonObject(entry.rawArgs);
      if (parsedInput === undefined) {
        continue;
      }
      hasToolCalls = true;
      parts.push({
        type: "tool_call",
        toolCallId: entry.toolCallId,
        toolName: entry.toolName,
        input: parsedInput,
        ...(entry.rawArgs.length > 0 ? { rawArguments: entry.rawArgs } : {}),
      });
    }

    const message: CanonicalMessage = {
      id: createId("msg"),
      role: "assistant",
      createdAt: new Date().toISOString(),
      parts,
    };

    const resolvedFinishReason: FinishReason =
      finishReason ?? (hasToolCalls ? "tool_calls" : "stop");

    return {
      message,
      finishReason: resolvedFinishReason,
      usage,
    };
  }
}
