import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  serializeError,
  SessionIdSchema,
  UpdatePermissionModeRequestSchema,
  UpdateProviderRoutingRequestSchema,
  UpdateSandboxModeRequestSchema,
  UpdateSessionRequestSchema,
  UpsertProviderProfileRequestSchema,
  ValidationError,
  type ErrorServerEvent,
  type HarnessErrorCode,
  type ServerEvent,
  type SessionId,
} from "@harness/contracts";
import { WebSocket, WebSocketServer } from "ws";
import {
  createHarnessRuntime,
  type HarnessRuntime,
  type HarnessRuntimeOptions,
} from "./composition.js";
import { HarnessCommandRouter } from "./protocol-router.js";
import {
  buildProvidersConfigResponse,
  deleteProviderProfile,
  getSessionTraceRecords,
  getSessionWorkspaceDiff,
  listDirectories,
  listSessionWorkspaceFiles,
  updateProviderRouting,
  upsertProviderProfile,
} from "./web-helpers.js";

/** Configuration options for {@link HarnessServer} and {@link createHarnessServer}. */
export interface HarnessServerOptions extends HarnessRuntimeOptions {
  readonly host?: string;
  readonly port?: number;
  readonly corsOrigins?: readonly string[];
  readonly runtime?: HarnessRuntime;
  readonly disposeRuntimeOnStop?: boolean;
}

/** Network addresses returned by {@link HarnessServer.start}. */
export interface HarnessServerAddress {
  readonly port: number;
  readonly host: string;
  readonly url: string;
  readonly wsUrl: string;
}

const DEFAULT_HOST = "127.0.0.1";
const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
const LOCALHOST_ORIGIN_RE =
  /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;

function isOriginAllowed(
  origin: string,
  configuredOrigins?: readonly string[],
): boolean {
  if (configuredOrigins === undefined) {
    return LOCALHOST_ORIGIN_RE.test(origin);
  }
  return configuredOrigins.includes("*") || configuredOrigins.includes(origin);
}

function errorCodeToHttpStatus(code: HarnessErrorCode): number {
  switch (code) {
    case "VALIDATION_ERROR":
      return 400;
    case "AUTH_ERROR":
      return 401;
    case "PERMISSION_DENIED":
      return 403;
    case "NOT_FOUND":
      return 404;
    default:
      return 500;
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const contentType = req.headers["content-type"] ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    throw new ValidationError("Content-Type must be application/json");
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.byteLength;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      throw new ValidationError("Request body exceeds maximum allowed size");
    }
    chunks.push(buffer);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (raw.length === 0) {
    throw new ValidationError("Request body must not be empty");
  }

  try {
    return JSON.parse(raw) as unknown;
  } catch (err) {
    throw new ValidationError("Invalid JSON request body", { cause: err });
  }
}

function parseSessionIdParam(rawId: string): SessionId {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawId);
  } catch (err) {
    throw new ValidationError(`Invalid session ID encoding: ${rawId}`, {
      cause: err,
    });
  }
  const parsed = SessionIdSchema.safeParse(decoded);
  if (!parsed.success) {
    throw new ValidationError(`Invalid session ID: ${decoded}`);
  }
  return parsed.data;
}

function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/** Local HTTP, SSE, and WebSocket daemon exposing the harness protocol. */
export class HarnessServer {
  readonly runtime: HarnessRuntime;
  private readonly host: string;
  private readonly port: number;
  private readonly corsOrigins?: readonly string[];
  private readonly disposeRuntimeOnStop: boolean;
  private readonly router: HarnessCommandRouter;
  private readonly httpServer: http.Server;
  private readonly wss: WebSocketServer;
  private readonly sseClients = new Set<http.ServerResponse>();
  private started = false;
  private stopPromise?: Promise<void>;

  /** Creates a harness server wrapping a {@link HarnessRuntime}. */
  constructor(
    options: Omit<HarnessServerOptions, "runtime"> & {
      runtime: HarnessRuntime;
    },
  ) {
    this.runtime = options.runtime;
    this.host = options.host ?? DEFAULT_HOST;
    this.port = options.port ?? 0;
    this.corsOrigins = options.corsOrigins;
    this.disposeRuntimeOnStop = options.disposeRuntimeOnStop ?? false;
    this.router = new HarnessCommandRouter(this.runtime);

    this.httpServer = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          this.sendJsonError(req, res, err);
        } else {
          res.end();
        }
      });
    });

    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on("connection", (ws, req) => {
      this.handleWsConnection(ws, req);
    });

    this.httpServer.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname !== "/ws") {
        socket.destroy();
        return;
      }

      const origin = req.headers.origin;
      if (
        origin !== undefined &&
        !isOriginAllowed(origin, this.corsOrigins)
      ) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }

      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.wss.emit("connection", ws, req);
      });
    });
  }

  /** Starts listening for HTTP, SSE, and WebSocket connections. */
  async start(): Promise<HarnessServerAddress> {
    if (this.started) {
      return this.getAddress();
    }

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        this.httpServer.off("listening", onListening);
        reject(err);
      };
      const onListening = (): void => {
        this.httpServer.off("error", onError);
        this.started = true;
        resolve();
      };
      this.httpServer.once("error", onError);
      this.httpServer.once("listening", onListening);
      this.httpServer.listen(this.port, this.host);
    });

    return this.getAddress();
  }

  /** Gracefully closes active SSE/WebSocket streams, the HTTP server, and owned runtime resources. */
  async stop(): Promise<void> {
    if (this.stopPromise !== undefined) {
      return this.stopPromise;
    }
    this.stopPromise = this.performStop();
    return this.stopPromise;
  }

  private async performStop(): Promise<void> {
    for (const sseRes of [...this.sseClients]) {
      sseRes.end();
    }
    this.sseClients.clear();

    for (const client of this.wss.clients) {
      client.close(1001, "Server shutting down");
    }

    await new Promise<void>((resolve) => {
      this.wss.close(() => {
        resolve();
      });
    });

    if (this.started) {
      this.httpServer.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => {
        this.httpServer.close((err) => {
          if (err !== undefined) {
            reject(err);
            return;
          }
          resolve();
        });
      });
      this.started = false;
    }

    if (this.disposeRuntimeOnStop) {
      await this.runtime.dispose();
    }
  }

  private getAddress(): HarnessServerAddress {
    const addr = this.httpServer.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("Server is not listening on a TCP port");
    }
    const info = addr as AddressInfo;
    const hostForUrl = formatHostForUrl(this.host);
    return {
      port: info.port,
      host: this.host,
      url: `http://${hostForUrl}:${info.port}`,
      wsUrl: `ws://${hostForUrl}:${info.port}/ws`,
    };
  }

  private applyCorsHeaders(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void {
    const origin = req.headers.origin;
    if (origin !== undefined && isOriginAllowed(origin, this.corsOrigins)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
    } else if (origin === undefined && this.corsOrigins?.includes("*")) {
      res.setHeader("Access-Control-Allow-Origin", "*");
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  }

  private sendJson(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    statusCode: number,
    payload: unknown,
  ): void {
    this.applyCorsHeaders(req, res);
    res.writeHead(statusCode, { "Content-Type": "application/json" });
    res.end(JSON.stringify(payload));
  }

  private sendJsonError(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    err: unknown,
  ): void {
    const serialized = serializeError(err);
    const errorEvent: ErrorServerEvent = {
      type: "server.error",
      error: serialized,
    };
    this.sendJson(req, res, errorCodeToHttpStatus(serialized.code), errorEvent);
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathname = url.pathname;

    if (method === "OPTIONS") {
      this.applyCorsHeaders(req, res);
      res.writeHead(204);
      res.end();
      return;
    }

    const origin = req.headers.origin;
    if (origin !== undefined && !isOriginAllowed(origin, this.corsOrigins)) {
      this.sendJson(req, res, 403, {
        error: {
          code: "PERMISSION_DENIED",
          message: "Origin not allowed",
          retryable: false,
        },
      });
      return;
    }

    if (method === "GET" && pathname === "/health") {
      this.sendJson(req, res, 200, {
        ok: true,
        sandboxMode: this.runtime.getSandboxMode(),
        permissionMode: this.runtime.getPermissionMode(),
      });
      return;
    }

    if (method === "GET" && pathname === "/fs/dirs") {
      const target = url.searchParams.get("path") ?? undefined;
      const listing = await listDirectories(target);
      this.sendJson(req, res, 200, listing);
      return;
    }

    if (method === "GET" && pathname === "/sessions") {
      const sessions = await this.runtime.sessionManager.listSessions();
      this.sendJson(req, res, 200, { sessions });
      return;
    }

    const sessionMatch = /^\/sessions\/([^/]+)$/.exec(pathname);
    if (sessionMatch?.[1] !== undefined) {
      const sessionId = SessionIdSchema.parse(sessionMatch[1]);
      if (method === "PATCH") {
        const rawBody = await readJsonBody(req);
        const parsed = UpdateSessionRequestSchema.safeParse(rawBody);
        if (!parsed.success) {
          throw new ValidationError("Invalid session update payload", {
            details: { issues: parsed.error.issues },
          });
        }
        await this.runtime.sessionManager.renameSession(
          sessionId,
          parsed.data.title.trim(),
        );
        const sessions = await this.runtime.sessionManager.listSessions();
        this.sendJson(req, res, 200, { sessions });
        return;
      }
      if (method === "DELETE") {
        await this.runtime.sessionManager.deleteSession(sessionId);
        const sessions = await this.runtime.sessionManager.listSessions();
        this.sendJson(req, res, 200, { sessions });
        return;
      }
    }

    const filesMatch = /^\/sessions\/([^/]+)\/files$/.exec(pathname);
    if (method === "GET" && filesMatch?.[1] !== undefined) {
      const sessionId = SessionIdSchema.parse(filesMatch[1]);
      const query = url.searchParams.get("q") ?? "";
      const files = await listSessionWorkspaceFiles(
        this.runtime,
        sessionId,
        query,
      );
      this.sendJson(req, res, 200, files);
      return;
    }

    const eventsMatch = /^\/sessions\/([^/]+)\/events$/.exec(pathname);
    if (method === "GET" && eventsMatch?.[1] !== undefined) {
      const sessionId = parseSessionIdParam(eventsMatch[1]);
      const fromSeqRaw = url.searchParams.get("fromSeq");
      let fromSeq: number | undefined;
      if (fromSeqRaw !== null) {
        const parsed = Number(fromSeqRaw);
        if (!Number.isInteger(parsed) || parsed < 0) {
          throw new ValidationError("fromSeq must be a non-negative integer");
        }
        fromSeq = parsed;
      }
      const includeEphemeralRaw = url.searchParams.get("includeEphemeral");
      const includeEphemeral =
        includeEphemeralRaw === "true"
          ? true
          : includeEphemeralRaw === "false"
            ? false
            : undefined;
      const events = await this.runtime.sessionManager.getHistory(sessionId, {
        ...(fromSeq !== undefined ? { fromSeq } : {}),
        ...(includeEphemeral !== undefined ? { includeEphemeral } : {}),
      });
      this.sendJson(req, res, 200, { sessionId, events });
      return;
    }

    const metricsMatch = /^\/sessions\/([^/]+)\/metrics$/.exec(pathname);
    if (method === "GET" && metricsMatch?.[1] !== undefined) {
      const sessionId = parseSessionIdParam(metricsMatch[1]);
      const summary = await this.runtime.getHydratedMetricsSummary(sessionId);
      this.sendJson(req, res, 200, summary);
      return;
    }

    const diffMatch = /^\/sessions\/([^/]+)\/diff$/.exec(pathname);
    if (method === "GET" && diffMatch?.[1] !== undefined) {
      const sessionId = parseSessionIdParam(diffMatch[1]);
      const diffPayload = await getSessionWorkspaceDiff(this.runtime, sessionId);
      this.sendJson(req, res, 200, diffPayload);
      return;
    }

    const tracesMatch = /^\/sessions\/([^/]+)\/traces$/.exec(pathname);
    if (method === "GET" && tracesMatch?.[1] !== undefined) {
      const sessionId = parseSessionIdParam(tracesMatch[1]);
      const offsetRaw = url.searchParams.get("offset");
      const limitRaw = url.searchParams.get("limit");
      const offset = offsetRaw !== null ? Number(offsetRaw) : 0;
      const limit = limitRaw !== null ? Number(limitRaw) : 200;
      if (!Number.isInteger(offset) || offset < 0) {
        throw new ValidationError("offset must be a non-negative integer");
      }
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
        throw new ValidationError("limit must be an integer between 1 and 1000");
      }
      const tracesPayload = await getSessionTraceRecords(
        this.runtime,
        sessionId,
        offset,
        limit,
      );
      this.sendJson(req, res, 200, tracesPayload);
      return;
    }

    const pendingPermMatch = /^\/sessions\/([^/]+)\/permissions\/pending$/.exec(
      pathname,
    );
    if (method === "GET" && pendingPermMatch?.[1] !== undefined) {
      const sessionId = parseSessionIdParam(pendingPermMatch[1]);
      const pending = this.runtime.permissionBroker.getPendingRequests(sessionId);
      this.sendJson(req, res, 200, { sessionId, pending });
      return;
    }

    if (method === "GET" && pathname === "/providers/config") {
      const config = await buildProvidersConfigResponse(this.runtime);
      this.sendJson(req, res, 200, config);
      return;
    }

    if (method === "PUT" && pathname === "/providers/profiles") {
      const rawBody = await readJsonBody(req);
      const parsed = UpsertProviderProfileRequestSchema.safeParse(rawBody);
      if (!parsed.success) {
        throw new ValidationError("Invalid provider profile payload", {
          details: { issues: parsed.error.issues },
        });
      }
      const config = await upsertProviderProfile(this.runtime, parsed.data);
      this.sendJson(req, res, 200, config);
      return;
    }

    const deleteProfileMatch = /^\/providers\/profiles\/([^/]+)$/.exec(pathname);
    if (method === "DELETE" && deleteProfileMatch?.[1] !== undefined) {
      let profileId: string;
      try {
        profileId = decodeURIComponent(deleteProfileMatch[1]);
      } catch (err) {
        throw new ValidationError("Invalid profile ID encoding", { cause: err });
      }
      const config = await deleteProviderProfile(this.runtime, profileId);
      this.sendJson(req, res, 200, config);
      return;
    }

    if (method === "PUT" && pathname === "/providers/routing") {
      const rawBody = await readJsonBody(req);
      const parsed = UpdateProviderRoutingRequestSchema.safeParse(rawBody);
      if (!parsed.success) {
        throw new ValidationError("Invalid provider routing payload", {
          details: { issues: parsed.error.issues },
        });
      }
      const config = await updateProviderRouting(this.runtime, parsed.data);
      this.sendJson(req, res, 200, config);
      return;
    }

    if (method === "PUT" && pathname === "/runtime/sandbox") {
      const rawBody = await readJsonBody(req);
      const parsed = UpdateSandboxModeRequestSchema.safeParse(rawBody);
      if (!parsed.success) {
        throw new ValidationError("Invalid sandbox mode payload", {
          details: { issues: parsed.error.issues },
        });
      }
      this.runtime.setSandboxMode(parsed.data.mode);
      this.sendJson(req, res, 200, {
        ok: true,
        sandboxMode: this.runtime.getSandboxMode(),
      });
      return;
    }

    if (method === "PUT" && pathname === "/runtime/permission-mode") {
      const rawBody = await readJsonBody(req);
      const parsed = UpdatePermissionModeRequestSchema.safeParse(rawBody);
      if (!parsed.success) {
        throw new ValidationError("Invalid permission mode payload", {
          details: { issues: parsed.error.issues },
        });
      }
      this.runtime.setPermissionMode(parsed.data.mode);
      this.sendJson(req, res, 200, {
        ok: true,
        permissionMode: this.runtime.getPermissionMode(),
      });
      return;
    }

    if (method === "POST" && pathname === "/commands") {
      const body = await readJsonBody(req);
      const response = await this.router.handle(body);
      const status =
        response.type === "server.error"
          ? errorCodeToHttpStatus(response.error.code)
          : 200;
      this.sendJson(req, res, status, response);
      return;
    }

    if (method === "POST" && pathname === "/providers/reload") {
      const contentType = req.headers["content-type"] ?? "";
      if (!contentType.toLowerCase().includes("application/json")) {
        throw new ValidationError("Content-Type must be application/json");
      }
      await this.runtime.reloadProviders();
      this.sendJson(req, res, 200, { ok: true });
      return;
    }

    if (method === "GET" && pathname === "/events") {
      this.handleSseConnection(req, res, url);
      return;
    }

    this.sendJson(req, res, 404, {
      error: {
        code: "NOT_FOUND",
        message: `Route not found: ${method} ${pathname}`,
        retryable: false,
      },
    });
  }

  private handleSseConnection(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): void {
    const rawSessionId = url.searchParams.get("sessionId");
    const filterSessionId =
      rawSessionId !== null ? parseSessionIdParam(rawSessionId) : undefined;

    this.applyCorsHeaders(req, res);
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });
    res.flushHeaders();
    res.write(": connected\n\n");

    this.sseClients.add(res);

    const writeServerEvent = (serverEvent: ServerEvent): void => {
      if (res.writableEnded || res.destroyed) {
        return;
      }
      res.write(`data: ${JSON.stringify(serverEvent)}\n\n`);
    };

    const unsubEvents = this.runtime.eventBus.subscribe((event) => {
      if (filterSessionId === undefined || event.sessionId === filterSessionId) {
        writeServerEvent({ type: "canonical.event", event });
      }
    });

    const unsubPrompts = this.runtime.permissionBroker.onPrompt((request) => {
      if (
        filterSessionId === undefined ||
        request.sessionId === filterSessionId
      ) {
        writeServerEvent({ type: "permission.prompt", request });
      }
    });

    const cleanup = (): void => {
      unsubEvents();
      unsubPrompts();
      this.sseClients.delete(res);
    };

    req.once("close", cleanup);
    res.once("close", cleanup);
    res.once("error", cleanup);
  }

  private handleWsConnection(ws: WebSocket, req: http.IncomingMessage): void {
    const url = new URL(req.url ?? "/ws", "http://localhost");
    const rawSessionId = url.searchParams.get("sessionId");
    let filterSessionId: SessionId | undefined;
    if (rawSessionId !== null) {
      try {
        filterSessionId = parseSessionIdParam(rawSessionId);
      } catch (err) {
        this.sendWsEvent(ws, {
          type: "server.error",
          error: serializeError(err),
        });
        ws.close(1008, "Invalid sessionId query parameter");
        return;
      }
    }

    const unsubEvents = this.runtime.eventBus.subscribe((event) => {
      if (filterSessionId === undefined || event.sessionId === filterSessionId) {
        this.sendWsEvent(ws, { type: "canonical.event", event });
      }
    });

    const unsubPrompts = this.runtime.permissionBroker.onPrompt((request) => {
      if (
        filterSessionId === undefined ||
        request.sessionId === filterSessionId
      ) {
        this.sendWsEvent(ws, { type: "permission.prompt", request });
      }
    });

    for (const pendingRequest of this.runtime.permissionBroker.getPendingRequests(
      filterSessionId,
    )) {
      this.sendWsEvent(ws, {
        type: "permission.prompt",
        request: pendingRequest,
      });
    }

    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        this.sendWsEvent(ws, {
          type: "server.error",
          error: serializeError(
            new ValidationError("Binary WebSocket messages are not supported"),
          ),
        });
        return;
      }

      const rawText =
        typeof data === "string"
          ? data
          : Buffer.isBuffer(data)
            ? data.toString("utf8")
            : Array.isArray(data)
              ? Buffer.concat(data).toString("utf8")
              : Buffer.from(new Uint8Array(data)).toString("utf8");

      let decoded: unknown;
      try {
        decoded = JSON.parse(rawText) as unknown;
      } catch (err) {
        this.sendWsEvent(ws, {
          type: "server.error",
          error: serializeError(
            new ValidationError("Invalid JSON WebSocket message", {
              cause: err,
            }),
          ),
        });
        return;
      }

      void this.router
        .handle(decoded)
        .then((response) => {
          this.sendWsEvent(ws, response);
        })
        .catch((err) => {
          this.sendWsEvent(ws, {
            type: "server.error",
            error: serializeError(err),
          });
        });
    });

    const cleanup = (): void => {
      unsubEvents();
      unsubPrompts();
    };

    ws.once("close", cleanup);
    ws.once("error", cleanup);
  }

  private sendWsEvent(ws: WebSocket, event: ServerEvent): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(event));
    }
  }
}

/** Creates a {@link HarnessServer} with an existing or newly composed {@link HarnessRuntime}. */
export async function createHarnessServer(
  options: HarnessServerOptions = {},
): Promise<HarnessServer> {
  const ownsRuntime = options.runtime === undefined;
  const runtime = options.runtime ?? (await createHarnessRuntime(options));
  return new HarnessServer({
    ...options,
    runtime,
    disposeRuntimeOnStop: options.disposeRuntimeOnStop ?? ownsRuntime,
  });
}
