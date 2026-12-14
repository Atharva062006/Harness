import {
  createId,
  DirectoryListResponseSchema,
  HarnessError,
  MetricsSummarySchema,
  PendingPermissionsResponseSchema,
  PermissionModeSchema,
  ProvidersConfigResponseSchema,
  SandboxModeSchema,
  ServerEventSchema,
  SessionSummarySchema,
  SessionTracesResponseSchema,
  WorkspaceDiffResponseSchema,
  WorkspaceFilesResponseSchema,
  type ClientCommand,
  type DirectoryListResponse,
  type MetricsSummary,
  type ModelConfig,
  type PermissionMode,
  type PermissionPromptRequest,
  type PermissionPromptResponse,
  type ProvidersConfigResponse,
  type RoleModelRouting,
  type SandboxMode,
  type ServerEvent,
  type SessionId,
  type SessionSummary,
  type SessionTracesResponse,
  type WorkspaceDiffResponse,
  type WorkspaceFilesResponse,
} from "@harness/contracts";

export type ConnectionState = "disconnected" | "connecting" | "connected" | "error";

export interface HealthResponse {
  readonly ok: boolean;
  readonly sandboxMode: SandboxMode;
  readonly permissionMode: PermissionMode;
}

interface PendingCommand {
  readonly resolve: (event: ServerEvent) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/** Derives the WebSocket `/ws` endpoint URL from an HTTP server base URL. */
export function deriveWsUrl(httpUrl: string): string {
  const url = new URL(httpUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/ws`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

function toHarnessError(
  event: Extract<ServerEvent, { type: "server.error" }>,
): HarnessError {
  return new HarnessError(event.error.message, {
    code: event.error.code,
    retryable: event.error.retryable,
    ...(event.error.details !== undefined ? { details: event.error.details } : {}),
  });
}

/** Browser-standard `WebSocket` + `fetch` client for `@harness/server`. */
export class HarnessBrowserClient {
  private httpUrl: string;
  private ws?: WebSocket;
  private connectionState: ConnectionState = "disconnected";
  private readonly pending = new Map<string, PendingCommand>();
  private readonly eventListeners = new Set<(event: ServerEvent) => void>();
  private readonly stateListeners = new Set<(state: ConnectionState) => void>();

  constructor(baseHttpUrl = "http://127.0.0.1:3100") {
    this.httpUrl = baseHttpUrl.replace(/\/+$/, "");
  }

  getBaseUrl(): string {
    return this.httpUrl;
  }

  getConnectionState(): ConnectionState {
    return this.connectionState;
  }

  setBaseUrl(baseHttpUrl: string): void {
    const normalized = baseHttpUrl.trim().replace(/\/+$/, "");
    if (normalized !== this.httpUrl) {
      this.disconnect();
      this.httpUrl = normalized;
    }
  }

  onServerEvent(listener: (event: ServerEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  onConnectionState(listener: (state: ConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  async connect(): Promise<void> {
    if (this.ws?.readyState === WebSocket.OPEN) {
      return;
    }
    this.disconnect();
    this.setState("connecting");

    const wsUrl = deriveWsUrl(this.httpUrl);
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;
      let settled = false;

      const onOpen = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        this.setState("connected");
        resolve();
      };

      const onError = (): void => {
        if (!settled) {
          settled = true;
          this.setState("error");
          reject(new Error(`Failed to connect WebSocket to ${wsUrl}`));
        } else {
          this.setState("error");
        }
      };

      const onClose = (): void => {
        if (!settled) {
          settled = true;
          this.setState("disconnected");
          reject(new Error(`WebSocket closed before opening (${wsUrl})`));
          return;
        }
        this.rejectAllPending(new Error("WebSocket disconnected"));
        if (this.ws === ws) {
          this.ws = undefined;
          this.setState("disconnected");
        }
      };

      ws.addEventListener("open", onOpen);
      ws.addEventListener("error", onError);
      ws.addEventListener("close", onClose);
      ws.addEventListener("message", (msg) => {
        this.handleMessage(String(msg.data));
      });
    });
  }

  disconnect(): void {
    this.rejectAllPending(new Error("WebSocket client disconnected"));
    if (this.ws !== undefined) {
      const ws = this.ws;
      this.ws = undefined;
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1000, "Client disconnecting");
      }
    }
    this.setState("disconnected");
  }

  async sendCommand(command: ClientCommand, timeoutMs = 300_000): Promise<ServerEvent> {
    const ws = this.ws;
    if (ws === undefined || ws.readyState !== WebSocket.OPEN) {
      return this.postJson<ServerEvent>("/commands", command);
    }

    const requestId = command.requestId ?? createId("req");
    const payload: ClientCommand = { ...command, requestId };

    return new Promise<ServerEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`Command "${command.type}" timed out`));
      }, timeoutMs);

      this.pending.set(requestId, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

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

  async getHealth(): Promise<HealthResponse> {
    const data = await this.getJson<{
      ok: boolean;
      sandboxMode: string;
      permissionMode?: string;
    }>("/health");
    return {
      ok: Boolean(data.ok),
      sandboxMode: SandboxModeSchema.parse(data.sandboxMode),
      permissionMode:
        data.permissionMode !== undefined
          ? PermissionModeSchema.parse(data.permissionMode)
          : "accept-edits",
    };
  }

  async setSandboxMode(mode: SandboxMode): Promise<SandboxMode> {
    const data = await this.requestJson<{ ok: boolean; sandboxMode: string }>(
      "PUT",
      "/runtime/sandbox",
      { mode },
    );
    return SandboxModeSchema.parse(data.sandboxMode);
  }

  async setPermissionMode(mode: PermissionMode): Promise<PermissionMode> {
    const data = await this.requestJson<{ ok: boolean; permissionMode: string }>(
      "PUT",
      "/runtime/permission-mode",
      { mode },
    );
    return PermissionModeSchema.parse(data.permissionMode);
  }

  async renameSession(
    sessionId: SessionId,
    title: string,
  ): Promise<SessionSummary[]> {
    const data = await this.requestJson<{ sessions: unknown[] }>(
      "PATCH",
      `/sessions/${encodeURIComponent(sessionId)}`,
      { title },
    );
    return data.sessions.map((s) => SessionSummarySchema.parse(s));
  }

  async deleteSession(sessionId: SessionId): Promise<SessionSummary[]> {
    const data = await this.requestJson<{ sessions: unknown[] }>(
      "DELETE",
      `/sessions/${encodeURIComponent(sessionId)}`,
    );
    return data.sessions.map((s) => SessionSummarySchema.parse(s));
  }

  async listDirectories(dirPath?: string): Promise<DirectoryListResponse> {
    const query =
      dirPath !== undefined && dirPath.length > 0
        ? `?path=${encodeURIComponent(dirPath)}`
        : "";
    const data = await this.getJson<unknown>(`/fs/dirs${query}`);
    return DirectoryListResponseSchema.parse(data);
  }

  async listSessionFiles(
    sessionId: SessionId,
    query = "",
  ): Promise<WorkspaceFilesResponse> {
    const qs = query.length > 0 ? `?q=${encodeURIComponent(query)}` : "";
    const data = await this.getJson<unknown>(
      `/sessions/${encodeURIComponent(sessionId)}/files${qs}`,
    );
    return WorkspaceFilesResponseSchema.parse(data);
  }

  async getSessionMetrics(sessionId: SessionId): Promise<MetricsSummary> {
    const data = await this.getJson<unknown>(
      `/sessions/${encodeURIComponent(sessionId)}/metrics`,
    );
    return MetricsSummarySchema.parse(data);
  }

  async getSessionDiff(sessionId: SessionId): Promise<WorkspaceDiffResponse> {
    const data = await this.getJson<unknown>(
      `/sessions/${encodeURIComponent(sessionId)}/diff`,
    );
    return WorkspaceDiffResponseSchema.parse(data);
  }

  async getSessionTraces(
    sessionId: SessionId,
    offset = 0,
    limit = 200,
  ): Promise<SessionTracesResponse> {
    const data = await this.getJson<unknown>(
      `/sessions/${encodeURIComponent(sessionId)}/traces?offset=${offset}&limit=${limit}`,
    );
    return SessionTracesResponseSchema.parse(data);
  }

  async getPendingPermissions(
    sessionId: SessionId,
  ): Promise<PermissionPromptRequest[]> {
    const data = await this.getJson<unknown>(
      `/sessions/${encodeURIComponent(sessionId)}/permissions/pending`,
    );
    return PendingPermissionsResponseSchema.parse(data).pending;
  }

  async getProvidersConfig(): Promise<ProvidersConfigResponse> {
    const data = await this.getJson<unknown>("/providers/config");
    return ProvidersConfigResponseSchema.parse(data);
  }

  async upsertProviderProfile(
    profile: ModelConfig,
  ): Promise<ProvidersConfigResponse> {
    const data = await this.requestJson<unknown>(
      "PUT",
      "/providers/profiles",
      profile,
    );
    return ProvidersConfigResponseSchema.parse(data);
  }

  async deleteProviderProfile(
    profileId: string,
  ): Promise<ProvidersConfigResponse> {
    const data = await this.requestJson<unknown>(
      "DELETE",
      `/providers/profiles/${encodeURIComponent(profileId)}`,
    );
    return ProvidersConfigResponseSchema.parse(data);
  }

  async updateProviderRouting(
    routing: RoleModelRouting,
  ): Promise<ProvidersConfigResponse> {
    const data = await this.requestJson<unknown>(
      "PUT",
      "/providers/routing",
      routing,
    );
    return ProvidersConfigResponseSchema.parse(data);
  }

  private setState(state: ConnectionState): void {
    this.connectionState = state;
    for (const listener of [...this.stateListeners]) {
      listener(state);
    }
  }

  private handleMessage(raw: string): void {
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw) as unknown;
    } catch {
      return;
    }
    const parsed = ServerEventSchema.safeParse(decoded);
    if (!parsed.success) {
      return;
    }
    const event = parsed.data;

    for (const listener of [...this.eventListeners]) {
      listener(event);
    }

    const requestId = "requestId" in event ? event.requestId : undefined;
    if (requestId === undefined) {
      return;
    }
    const pending = this.pending.get(requestId);
    if (pending === undefined) {
      return;
    }
    this.pending.delete(requestId);
    clearTimeout(pending.timer);
    if (event.type === "server.error") {
      pending.reject(toHarnessError(event));
      return;
    }
    pending.resolve(event);
  }

  private rejectAllPending(err: Error): void {
    for (const [id, pending] of this.pending.entries()) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(err);
    }
  }

  private async getJson<T>(pathname: string): Promise<T> {
    return this.requestJson<T>("GET", pathname);
  }

  private async postJson<T>(pathname: string, body: unknown): Promise<T> {
    return this.requestJson<T>("POST", pathname, body);
  }

  private async requestJson<T>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    pathname: string,
    body?: unknown,
  ): Promise<T> {
    const response = await fetch(`${this.httpUrl}${pathname}`, {
      method,
      headers: body !== undefined ? { "Content-Type": "application/json" } : {},
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text.length > 0 ? (JSON.parse(text) as unknown) : undefined;
    } catch {
      parsed = undefined;
    }

    if (!response.ok) {
      const serverErr = ServerEventSchema.safeParse(parsed);
      if (serverErr.success && serverErr.data.type === "server.error") {
        throw toHarnessError(serverErr.data);
      }
      throw new Error(`HTTP ${response.status} ${response.statusText} (${pathname})`);
    }
    return parsed as T;
  }
}
