import {
  createId,
  HarnessError,
  MetricsSummarySchema,
  SandboxModeSchema,
  ServerEventSchema,
  type CanonicalEvent,
  type ClientCommand,
  type MetricsSummary,
  type PermissionPromptRequest,
  type PermissionPromptResponse,
  type SandboxMode,
  type ServerEvent,
  type SessionId,
} from "@harness/contracts";
import { WebSocket, type RawData } from "ws";
import { z } from "zod";

const HealthResponseSchema = z.object({
  ok: z.boolean(),
  sandboxMode: SandboxModeSchema,
});

/** Health payload returned by the server `/health` endpoint. */
export interface HealthStatus {
  readonly ok: boolean;
  readonly sandboxMode: SandboxMode;
}

/** Configuration options for {@link WsHarnessClient}. */
export interface WsHarnessClientOptions {
  readonly wsUrl: string;
  readonly httpUrl?: string;
  readonly commandTimeoutMs?: number;
  readonly connectTimeoutMs?: number;
}

interface PendingCommand {
  readonly resolve: (event: ServerEvent) => void;
  readonly reject: (err: Error) => void;
  readonly timer?: ReturnType<typeof setTimeout>;
}

const DEFAULT_COMMAND_TIMEOUT_MS = 300_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

/** Derives an HTTP base URL from a WebSocket endpoint URL. */
export function deriveHttpUrl(wsUrl: string): string {
  const url = new URL(wsUrl);
  if (url.protocol === "ws:") {
    url.protocol = "http:";
  } else if (url.protocol === "wss:") {
    url.protocol = "https:";
  }
  url.search = "";
  url.hash = "";
  if (url.pathname.endsWith("/ws")) {
    url.pathname = url.pathname.slice(0, -3) || "/";
  }
  return url.toString().replace(/\/+$/, "");
}

function rawDataToString(data: RawData): string {
  if (typeof data === "string") {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  return Buffer.from(new Uint8Array(data)).toString("utf8");
}

function errorFromServerEvent(event: Extract<ServerEvent, { type: "server.error" }>): HarnessError {
  return new HarnessError(event.error.message, {
    code: event.error.code,
    retryable: event.error.retryable,
    ...(event.error.details !== undefined ? { details: event.error.details } : {}),
  });
}

/** WebSocket and HTTP client communicating with a local or remote harness server. */
export class WsHarnessClient {
  readonly wsUrl: string;
  readonly httpUrl: string;
  private readonly commandTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly canonicalListeners = new Set<(event: CanonicalEvent) => void>();
  private readonly permissionListeners = new Set<
    (request: PermissionPromptRequest) => void
  >();
  private readonly pending = new Map<string, PendingCommand>();
  private ws?: WebSocket;
  private connectPromise?: Promise<void>;
  private closed = false;

  /** Creates a harness protocol client targeting `wsUrl` and derived or explicit `httpUrl`. */
  constructor(options: WsHarnessClientOptions) {
    this.wsUrl = options.wsUrl;
    this.httpUrl = (options.httpUrl ?? deriveHttpUrl(options.wsUrl)).replace(/\/+$/, "");
    this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  }

  /** Opens the WebSocket connection to the harness server. */
  async connect(): Promise<void> {
    if (this.ws?.readyState === WebSocket.OPEN) {
      return;
    }
    if (this.connectPromise !== undefined) {
      return this.connectPromise;
    }

    this.closed = false;
    this.connectPromise = new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      let settled = false;

      const timer =
        this.connectTimeoutMs > 0
          ? setTimeout(() => {
              if (settled) {
                return;
              }
              settled = true;
              cleanup();
              ws.once("error", () => {});
              ws.terminate();
              reject(new Error(`WebSocket connection timed out after ${this.connectTimeoutMs}ms`));
            }, this.connectTimeoutMs)
          : undefined;

      const onOpen = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        this.attachListeners(ws);
        resolve();
      };

      const onError = (err: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(err);
      };

      const onClose = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(new Error("WebSocket closed before connection completed"));
      };

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        ws.off("open", onOpen);
        ws.off("error", onError);
        ws.off("close", onClose);
        this.connectPromise = undefined;
      };

      ws.once("open", onOpen);
      ws.once("error", onError);
      ws.once("close", onClose);
    });

    return this.connectPromise;
  }

  /** Sends a {@link ClientCommand} and resolves with its correlated {@link ServerEvent}. */
  async sendCommand(command: ClientCommand, timeoutMs?: number): Promise<ServerEvent> {
    const ws = this.ws;
    if (ws === undefined || ws.readyState !== WebSocket.OPEN) {
      throw new Error("WebSocket client is not connected");
    }

    const requestId = command.requestId ?? createId("req");
    const payload: ClientCommand = { ...command, requestId };
    const effectiveTimeout = timeoutMs ?? this.commandTimeoutMs;

    return new Promise<ServerEvent>((resolve, reject) => {
      const timer =
        effectiveTimeout > 0
          ? setTimeout(() => {
              this.pending.delete(requestId);
              reject(new Error(`Command "${command.type}" timed out after ${effectiveTimeout}ms`));
            }, effectiveTimeout)
          : undefined;

      this.pending.set(requestId, {
        resolve,
        reject,
        ...(timer !== undefined ? { timer } : {}),
      });

      ws.send(JSON.stringify(payload), (err) => {
        if (err !== undefined && err !== null) {
          const entry = this.pending.get(requestId);
          if (entry !== undefined) {
            this.pending.delete(requestId);
            if (entry.timer !== undefined) {
              clearTimeout(entry.timer);
            }
          }
          reject(err);
        }
      });
    });
  }

  /** Submits a user response to an interactive tool permission prompt. */
  async respondPermission(
    sessionId: SessionId,
    response: PermissionPromptResponse,
  ): Promise<ServerEvent> {
    return this.sendCommand({
      type: "permission.respond",
      sessionId,
      response,
    });
  }

  /** Fetches aggregated {@link MetricsSummary} telemetry for a session over HTTP. */
  async getMetrics(sessionId: SessionId): Promise<MetricsSummary> {
    const data = await this.fetchJson(
      `/sessions/${encodeURIComponent(sessionId)}/metrics`,
    );
    return MetricsSummarySchema.parse(data);
  }

  /** Queries the server `/health` endpoint for liveness and active sandbox mode. */
  async getHealth(): Promise<HealthStatus> {
    const data = await this.fetchJson("/health");
    return HealthResponseSchema.parse(data);
  }

  /** Requests the server to reload provider profiles and routing from disk. */
  async reloadProviders(): Promise<void> {
    const response = await fetch(`${this.httpUrl}/providers/reload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText} for /providers/reload`);
    }
  }

  /** Subscribes to incoming {@link CanonicalEvent} broadcasts from the server. */
  onCanonicalEvent(listener: (event: CanonicalEvent) => void): () => void {
    this.canonicalListeners.add(listener);
    return () => {
      this.canonicalListeners.delete(listener);
    };
  }

  /** Subscribes to incoming interactive {@link PermissionPromptRequest} notifications. */
  onPermissionPrompt(
    listener: (request: PermissionPromptRequest) => void,
  ): () => void {
    this.permissionListeners.add(listener);
    return () => {
      this.permissionListeners.delete(listener);
    };
  }

  /** Closes the WebSocket connection and rejects any pending in-flight commands. */
  async close(): Promise<void> {
    this.closed = true;
    this.rejectAllPending(new Error("WebSocket client closed"));

    const ws = this.ws;
    if (ws === undefined || ws.readyState === WebSocket.CLOSED) {
      this.ws = undefined;
      return;
    }

    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(fallbackTimer);
        this.ws = undefined;
        resolve();
      };
      const fallbackTimer = setTimeout(() => {
        ws.off("close", done);
        ws.terminate();
        this.ws = undefined;
        resolve();
      }, 1000);
      ws.once("close", done);
      if (ws.readyState === WebSocket.CONNECTING) {
        ws.once("error", () => {});
        ws.terminate();
        return;
      }
      try {
        ws.close(1000, "Client closing");
      } catch {
        ws.off("close", done);
        clearTimeout(fallbackTimer);
        ws.terminate();
        this.ws = undefined;
        resolve();
      }
    });
  }

  private async fetchJson(pathname: string): Promise<unknown> {
    const response = await fetch(`${this.httpUrl}${pathname}`);
    const bodyText = await response.text();
    let parsed: unknown;
    try {
      parsed = bodyText.length > 0 ? (JSON.parse(bodyText) as unknown) : undefined;
    } catch {
      parsed = undefined;
    }

    if (!response.ok) {
      const maybeError = ServerEventSchema.safeParse(parsed);
      if (maybeError.success && maybeError.data.type === "server.error") {
        throw errorFromServerEvent(maybeError.data);
      }
      throw new Error(`HTTP ${response.status} ${response.statusText} for ${pathname}`);
    }

    return parsed;
  }

  private attachListeners(ws: WebSocket): void {
    ws.on("message", (data) => {
      this.handleMessage(data);
    });
    ws.once("close", () => {
      if (!this.closed) {
        this.rejectAllPending(new Error("WebSocket disconnected"));
      }
    });
    ws.on("error", (err) => {
      if (!this.closed) {
        this.rejectAllPending(err);
      }
    });
  }

  private handleMessage(data: RawData): void {
    let decoded: unknown;
    try {
      decoded = JSON.parse(rawDataToString(data)) as unknown;
    } catch {
      return;
    }

    const parsed = ServerEventSchema.safeParse(decoded);
    if (!parsed.success) {
      return;
    }

    const event = parsed.data;
    if (event.type === "canonical.event") {
      for (const listener of [...this.canonicalListeners]) {
        listener(event.event);
      }
      return;
    }

    if (event.type === "permission.prompt") {
      for (const listener of [...this.permissionListeners]) {
        listener(event.request);
      }
      return;
    }

    const requestId = "requestId" in event ? event.requestId : undefined;
    if (requestId === undefined) {
      return;
    }

    const entry = this.pending.get(requestId);
    if (entry === undefined) {
      return;
    }
    this.pending.delete(requestId);
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
    }

    if (event.type === "server.error") {
      entry.reject(errorFromServerEvent(event));
      return;
    }

    entry.resolve(event);
  }

  private rejectAllPending(err: Error): void {
    for (const [requestId, entry] of this.pending.entries()) {
      this.pending.delete(requestId);
      if (entry.timer !== undefined) {
        clearTimeout(entry.timer);
      }
      entry.reject(err);
    }
  }
}
