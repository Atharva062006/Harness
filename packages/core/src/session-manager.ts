import {
  ConfigError,
  createSessionId,
  HarnessError,
  ValidationError,
  type AgentRole,
  type CanonicalEvent,
  type ContextBudget,
  type ContextCompactedEvent,
  type ContextManager,
  type EventStore,
  type ExecutionSandbox,
  type PermissionPromptHandler,
  type SessionCreatedEvent,
  type SessionId,
  type SessionSummary,
  type Verifier,
  type VerifyConfig,
  type VerifyMode,
  type VerifyRunResult,
  type WorkspaceId,
} from "@harness/contracts";
import type { AgentLoop, AgentTurnResult } from "./agent-loop.js";
import type { SessionEventEmitter } from "./event-emitter.js";
import type { SandboxFactory } from "./subagent-runner.js";

const DEFAULT_COMPACTION_BUDGET: ContextBudget = {
  maxContextTokens: 128_000,
  reservedOutputTokens: 4096,
  compactionTriggerRatio: 0.85,
};

/** Dependencies injected into {@link SessionManager}. */
export interface SessionManagerOptions {
  readonly eventStore: EventStore;
  readonly emitter: SessionEventEmitter;
  readonly agentLoop: AgentLoop;
  readonly contextManager: ContextManager;
  readonly defaultSandbox: ExecutionSandbox;
  readonly sandboxFactory?: SandboxFactory;
  readonly verifier?: Verifier;
  readonly defaultBudget?: ContextBudget;
  readonly defaultRole?: AgentRole;
  readonly promptHandler?: PermissionPromptHandler;
}

/** Input payload for creating a new session via {@link SessionManager.createSession}. */
export interface CreateSessionInput {
  readonly workspaceRoot: string;
  readonly title?: string;
  readonly metadata?: Record<string, unknown>;
  readonly workspaceId?: WorkspaceId;
}

/** Input payload for executing a user turn via {@link SessionManager.sendTurn}. */
export interface SendTurnInput {
  readonly sessionId: SessionId;
  readonly content: string;
  readonly role?: AgentRole;
  readonly modelProfileId?: string;
  readonly systemPrompt?: string;
  readonly workspaceSummary?: string;
  readonly maxToolSteps?: number;
  readonly budget?: ContextBudget;
  readonly promptHandler?: PermissionPromptHandler;
}

/** Input payload for executing an explicit verification run via {@link SessionManager.runVerify}. */
export interface RunVerifyInput {
  readonly sessionId: SessionId;
  readonly goal?: string;
  readonly mode?: VerifyMode;
  readonly config?: Partial<VerifyConfig>;
}

function findSessionCreatedEvent(
  events: readonly CanonicalEvent[],
): SessionCreatedEvent | undefined {
  for (const event of events) {
    if (event.type === "session.created") {
      return event;
    }
  }
  return undefined;
}

function extractLatestUserGoal(events: readonly CanonicalEvent[]): string {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event?.type === "user.message") {
      const text = event.message.parts
        .filter((part) => part.type === "text")
        .map((part) => part.text.trim())
        .filter((chunk) => chunk.length > 0)
        .join("\n");
      if (text.length > 0) {
        return text;
      }
    }
  }
  return "Verify workspace changes";
}

function countDroppedMessages(
  events: readonly CanonicalEvent[],
  keptFromSeq: number,
  summaryMetadata?: Record<string, unknown>,
): number {
  const metaCount = summaryMetadata?.droppedMessageCount;
  if (typeof metaCount === "number" && Number.isInteger(metaCount) && metaCount >= 0) {
    return metaCount;
  }
  let count = 0;
  for (const event of events) {
    if (
      event.seq < keptFromSeq &&
      (event.type === "user.message" ||
        event.type === "llm.completed" ||
        event.type === "tool.completed")
    ) {
      count += 1;
    }
  }
  return count;
}

/** Manages session lifecycle, active run cancellation, compaction, and verification delegation. */
export class SessionManager {
  private readonly eventStore: EventStore;
  private readonly emitter: SessionEventEmitter;
  private readonly agentLoop: AgentLoop;
  private readonly contextManager: ContextManager;
  private readonly defaultSandbox: ExecutionSandbox;
  private readonly sandboxFactory?: SandboxFactory;
  private readonly verifier?: Verifier;
  private readonly defaultBudget: ContextBudget;
  private readonly defaultRole: AgentRole;
  private readonly promptHandler?: PermissionPromptHandler;
  private readonly activeRuns = new Map<SessionId, AbortController>();

  /** Creates a session manager coordinating sessions, turns, compaction, and verification. */
  constructor(options: SessionManagerOptions) {
    this.eventStore = options.eventStore;
    this.emitter = options.emitter;
    this.agentLoop = options.agentLoop;
    this.contextManager = options.contextManager;
    this.defaultSandbox = options.defaultSandbox;
    this.sandboxFactory = options.sandboxFactory;
    this.verifier = options.verifier;
    this.defaultBudget = options.defaultBudget ?? DEFAULT_COMPACTION_BUDGET;
    this.defaultRole = options.defaultRole ?? "coder";
    this.promptHandler = options.promptHandler;
  }

  /** Creates and persists a new session, returning its summary metadata. */
  async createSession(input: CreateSessionInput): Promise<SessionSummary> {
    const sessionId = createSessionId();
    const createdEvent = await this.emitter.emit({
      type: "session.created",
      sessionId,
      workspaceRoot: input.workspaceRoot,
      ...(input.workspaceId !== undefined
        ? { workspaceId: input.workspaceId }
        : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    });

    return {
      sessionId,
      workspaceRoot: input.workspaceRoot,
      ...(input.title !== undefined ? { title: input.title } : {}),
      createdAt: createdEvent.timestamp,
      updatedAt: createdEvent.timestamp,
      eventCount: 1,
    };
  }

  /** Lists persisted sessions sorted by most recently updated first. */
  async listSessions(): Promise<SessionSummary[]> {
    const sessionIds = await this.eventStore.listSessions();
    const summaries: SessionSummary[] = [];

    for (const sessionId of sessionIds) {
      const events = await this.eventStore.readSession(sessionId);
      if (events.length === 0) {
        continue;
      }
      const created = findSessionCreatedEvent(events);
      if (created === undefined) {
        continue;
      }
      const lastEvent = events[events.length - 1] ?? created;
      summaries.push({
        sessionId,
        workspaceRoot: created.workspaceRoot,
        ...(created.title !== undefined ? { title: created.title } : {}),
        createdAt: created.timestamp,
        updatedAt: lastEvent.timestamp,
        eventCount: events.length,
      });
    }

    summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return summaries;
  }

  /** Renames a persisted session's title when supported by the event store. */
  async renameSession(sessionId: SessionId, title: string): Promise<void> {
    await this.requireSessionCreated(sessionId);
    if (
      "updateSessionTitle" in this.eventStore &&
      typeof this.eventStore.updateSessionTitle === "function"
    ) {
      await (
        this.eventStore.updateSessionTitle as (
          id: SessionId,
          nextTitle: string,
        ) => Promise<void>
      )(sessionId, title);
    }
  }

  /** Aborts any active run and deletes the persisted session log when supported. */
  async deleteSession(sessionId: SessionId): Promise<void> {
    this.abortRun(sessionId);
    if (
      "deleteSession" in this.eventStore &&
      typeof this.eventStore.deleteSession === "function"
    ) {
      await (
        this.eventStore.deleteSession as (id: SessionId) => Promise<void>
      )(sessionId);
    }
  }

  /** Reads canonical event history for a session from the {@link EventStore}. */
  async getHistory(
    sessionId: SessionId,
    options?: {
      fromSeq?: number;
      includeEphemeral?: boolean;
    },
  ): Promise<CanonicalEvent[]> {
    return this.eventStore.readSession(sessionId, options);
  }

  /** Submits a user message and executes an agent turn with per-session abort tracking. */
  async sendTurn(input: SendTurnInput): Promise<AgentTurnResult> {
    const created = await this.requireSessionCreated(input.sessionId);
    const controller = this.acquireRunController(input.sessionId);

    try {
      const sandbox =
        this.sandboxFactory !== undefined
          ? await this.sandboxFactory(created.workspaceRoot)
          : this.defaultSandbox;

      return await this.agentLoop.runTurn({
        sessionId: input.sessionId,
        workspaceRoot: created.workspaceRoot,
        ...(created.workspaceId !== undefined
          ? { workspaceId: created.workspaceId }
          : {}),
        sandbox,
        role: input.role ?? this.defaultRole,
        ...(input.modelProfileId !== undefined
          ? { modelProfileId: input.modelProfileId }
          : {}),
        content: input.content,
        ...(input.systemPrompt !== undefined
          ? { systemPrompt: input.systemPrompt }
          : {}),
        ...(input.workspaceSummary !== undefined
          ? { workspaceSummary: input.workspaceSummary }
          : {}),
        ...(input.maxToolSteps !== undefined
          ? { maxToolSteps: input.maxToolSteps }
          : {}),
        budget: input.budget ?? this.defaultBudget,
        signal: controller.signal,
        ...((input.promptHandler ?? this.promptHandler) !== undefined
          ? { promptHandler: input.promptHandler ?? this.promptHandler }
          : {}),
      });
    } finally {
      this.releaseRunController(input.sessionId, controller);
    }
  }

  /** Explicitly compacts a session's event history and emits a `context.compacted` event. */
  async compactSession(
    sessionId: SessionId,
    budget?: ContextBudget,
  ): Promise<ContextCompactedEvent> {
    const events = await this.eventStore.readSession(sessionId);
    if (events.length === 0) {
      throw new HarnessError(`Session not found: ${sessionId}`, {
        code: "NOT_FOUND",
      });
    }

    if (this.contextManager.compact === undefined) {
      throw new ConfigError(
        `ContextManager "${this.contextManager.name}" does not support explicit compaction`,
      );
    }

    const result = await this.contextManager.compact(
      events,
      budget ?? this.defaultBudget,
    );

    const droppedMessageCount = countDroppedMessages(
      events,
      result.keptFromSeq,
      result.summaryMessage.metadata,
    );

    return this.emitter.emit({
      type: "context.compacted",
      sessionId,
      strategy: this.contextManager.name,
      beforeTokens: result.beforeTokens,
      afterTokens: result.afterTokens,
      droppedMessageCount,
      keptFromSeq: result.keptFromSeq,
      summaryMessage: result.summaryMessage,
    });
  }

  /** Delegates an explicit `/verify` run for a session to the injected {@link Verifier}. */
  async runVerify(input: RunVerifyInput): Promise<VerifyRunResult> {
    if (this.verifier === undefined) {
      throw new ConfigError("No Verifier configured on SessionManager");
    }

    const events = await this.eventStore.readSession(input.sessionId);
    const created = findSessionCreatedEvent(events);
    if (created === undefined) {
      throw new HarnessError(`Session not found: ${input.sessionId}`, {
        code: "NOT_FOUND",
      });
    }

    const goal = input.goal ?? extractLatestUserGoal(events);
    const config: Partial<VerifyConfig> | undefined =
      input.mode !== undefined || input.config !== undefined
        ? {
            ...input.config,
            ...(input.mode !== undefined ? { mode: input.mode } : {}),
          }
        : undefined;

    const controller = this.acquireRunController(input.sessionId);
    try {
      return await this.verifier.verify({
        sessionId: input.sessionId,
        workspaceRoot: created.workspaceRoot,
        goal,
        ...(config !== undefined ? { config } : {}),
        signal: controller.signal,
      });
    } finally {
      this.releaseRunController(input.sessionId, controller);
    }
  }

  /** Aborts the currently active turn or verification run for a session, if any. */
  abortRun(sessionId: SessionId, reason?: string): boolean {
    const controller = this.activeRuns.get(sessionId);
    if (controller === undefined) {
      return false;
    }
    controller.abort(reason);
    return true;
  }

  /** Returns whether a turn or verification run is currently active for the session. */
  isRunActive(sessionId: SessionId): boolean {
    return this.activeRuns.has(sessionId);
  }

  private async requireSessionCreated(
    sessionId: SessionId,
  ): Promise<SessionCreatedEvent> {
    const events = await this.eventStore.readSession(sessionId);
    const created = findSessionCreatedEvent(events);
    if (created === undefined) {
      throw new HarnessError(`Session not found: ${sessionId}`, {
        code: "NOT_FOUND",
      });
    }
    return created;
  }

  private acquireRunController(sessionId: SessionId): AbortController {
    if (this.activeRuns.has(sessionId)) {
      throw new ValidationError(
        `Session ${sessionId} already has an active run`,
      );
    }
    const controller = new AbortController();
    this.activeRuns.set(sessionId, controller);
    return controller;
  }

  private releaseRunController(
    sessionId: SessionId,
    controller: AbortController,
  ): void {
    if (this.activeRuns.get(sessionId) === controller) {
      this.activeRuns.delete(sessionId);
    }
  }
}
