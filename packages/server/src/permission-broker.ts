import {
  createId,
  ValidationError,
  type PermissionPromptHandler,
  type PermissionPromptRequest,
  type PermissionPromptResponse,
  type PermissionRequest,
  type SessionId,
} from "@harness/contracts";

/** Listener invoked when a permission prompt request is emitted. */
export type PermissionPromptListener = (
  request: PermissionPromptRequest,
) => void | Promise<void>;

/** Resolution value returned to {@link PermissionPromptHandler} callers. */
export interface PermissionPromptOutcome {
  approved: boolean;
  rememberForSession?: boolean;
  rememberScope?: "session" | "workspace";
  commandPrefix?: string;
  reason?: string;
}

/** Configuration options for {@link PermissionPromptBroker}. */
export interface PermissionPromptBrokerOptions {
  readonly promptTimeoutMs?: number;
}

interface PendingPrompt {
  readonly request: PermissionPromptRequest;
  readonly resolve: (outcome: PermissionPromptOutcome) => void;
  readonly timer?: ReturnType<typeof setTimeout>;
  readonly cleanupAbort?: () => void;
}

const DEFAULT_PROMPT_TIMEOUT_MS = 120_000;

/** Coordinates interactive tool permission prompts between runtime and connected clients. */
export class PermissionPromptBroker {
  private readonly promptTimeoutMs: number;
  private readonly listeners = new Set<PermissionPromptListener>();
  private readonly pending = new Map<string, PendingPrompt>();
  private disposed = false;

  /** Creates a permission prompt broker with an optional prompt timeout. */
  constructor(options: PermissionPromptBrokerOptions = {}) {
    this.promptTimeoutMs = options.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS;
  }

  /** Subscribes a listener to outgoing {@link PermissionPromptRequest} notifications. */
  onPrompt(listener: PermissionPromptListener): () => void {
    if (this.disposed) {
      return () => undefined;
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Returns whether at least one interactive prompt listener is registered. */
  hasListeners(): boolean {
    return this.listeners.size > 0;
  }

  /** Returns currently pending permission prompt requests, optionally filtered by session. */
  getPendingRequests(sessionId?: SessionId): PermissionPromptRequest[] {
    const requests: PermissionPromptRequest[] = [];
    for (const entry of this.pending.values()) {
      if (sessionId === undefined || entry.request.sessionId === sessionId) {
        requests.push(entry.request);
      }
    }
    return requests;
  }

  /** Creates a {@link PermissionPromptHandler} bound to this broker. */
  createPromptHandler(options?: {
    signal?: AbortSignal;
  }): PermissionPromptHandler {
    return (request) => this.prompt(request, options?.signal);
  }

  /** Emits a permission prompt to listeners and awaits client resolution, abort, or timeout. */
  prompt(
    request: PermissionRequest,
    signal?: AbortSignal,
  ): Promise<PermissionPromptOutcome> {
    if (this.disposed) {
      return Promise.resolve({
        approved: false,
        reason: "Permission broker disposed",
      });
    }
    if (signal?.aborted) {
      return Promise.resolve({
        approved: false,
        reason: "Permission prompt aborted",
      });
    }
    if (this.listeners.size === 0) {
      return Promise.resolve({
        approved: false,
        reason: "No interactive client connected for permission approval",
      });
    }

    const requestId = createId("perm");
    const promptRequest: PermissionPromptRequest = {
      requestId,
      sessionId: request.sessionId,
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      riskLevel: request.riskLevel,
      input: request.input,
      reason: `Approval required for ${request.riskLevel} tool "${request.toolName}"`,
    };

    return new Promise<PermissionPromptOutcome>((resolve) => {
      let settled = false;
      const finish = (outcome: PermissionPromptOutcome): void => {
        if (settled) {
          return;
        }
        settled = true;
        const entry = this.pending.get(requestId);
        if (entry !== undefined) {
          this.pending.delete(requestId);
          if (entry.timer !== undefined) {
            clearTimeout(entry.timer);
          }
          entry.cleanupAbort?.();
        }
        resolve(outcome);
      };

      const timer =
        this.promptTimeoutMs > 0
          ? setTimeout(() => {
              finish({
                approved: false,
                reason: `Permission prompt timed out after ${this.promptTimeoutMs}ms`,
              });
            }, this.promptTimeoutMs)
          : undefined;

      let cleanupAbort: (() => void) | undefined;
      if (signal !== undefined) {
        const onAbort = (): void => {
          finish({
            approved: false,
            reason: "Permission prompt aborted",
          });
        };
        signal.addEventListener("abort", onAbort, { once: true });
        cleanupAbort = () => {
          signal.removeEventListener("abort", onAbort);
        };
      }

      this.pending.set(requestId, {
        request: promptRequest,
        resolve: finish,
        ...(timer !== undefined ? { timer } : {}),
        ...(cleanupAbort !== undefined ? { cleanupAbort } : {}),
      });

      for (const listener of [...this.listeners]) {
        try {
          const result = listener(promptRequest);
          if (result instanceof Promise) {
            result.catch(() => undefined);
          }
        } catch {
          // Ignore individual listener delivery failures.
        }
      }
    });
  }

  /** Resolves a pending permission prompt using a client {@link PermissionPromptResponse}. */
  resolve(
    response: PermissionPromptResponse,
    sessionId?: SessionId,
  ): boolean {
    const entry = this.pending.get(response.requestId);
    if (entry === undefined) {
      return false;
    }
    if (sessionId !== undefined && entry.request.sessionId !== sessionId) {
      throw new ValidationError(
        `Permission prompt "${response.requestId}" does not belong to session "${sessionId}"`,
      );
    }
    entry.resolve({
      approved: response.approved,
      ...(response.rememberForSession !== undefined
        ? { rememberForSession: response.rememberForSession }
        : {}),
      ...(response.rememberScope !== undefined
        ? { rememberScope: response.rememberScope }
        : {}),
      ...(response.commandPrefix !== undefined
        ? { commandPrefix: response.commandPrefix }
        : {}),
      ...(response.reason !== undefined ? { reason: response.reason } : {}),
    });
    return true;
  }

  /** Cancels and denies all pending prompts belonging to a session. */
  cancelSession(sessionId: SessionId, reason = "Session run aborted"): number {
    let cancelled = 0;
    for (const entry of [...this.pending.values()]) {
      if (entry.request.sessionId === sessionId) {
        entry.resolve({ approved: false, reason });
        cancelled += 1;
      }
    }
    return cancelled;
  }

  /** Denies all pending prompts and clears registered listeners. */
  dispose(): void {
    this.disposed = true;
    for (const entry of [...this.pending.values()]) {
      entry.resolve({
        approved: false,
        reason: "Permission broker disposed",
      });
    }
    this.pending.clear();
    this.listeners.clear();
  }
}
