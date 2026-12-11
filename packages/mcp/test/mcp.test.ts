import {
  McpError,
  createSessionId,
  type ExecutionSandbox,
  type ToolContext,
  type ToolDefinition,
  type ToolRegistry,
} from "@harness/contracts";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { type Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { describe, expect, it, vi } from "vitest";
import {
  HttpMcpServerConfigSchema,
  McpClientManager,
  McpServerConfigSchema,
  StdioMcpServerConfigSchema,
  parseMcpServerConfig,
  type McpCallToolResponse,
  type McpClient,
  type McpListToolsResponse,
  type McpServerConfig,
} from "../src/index.js";

function createMockTransport(): Transport & {
  start: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
} {
  return {
    start: vi.fn(async () => {}),
    send: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  };
}

function createMockClient(
  overrides: Partial<{
    connect: (transport: Transport) => Promise<void>;
    close: () => Promise<void>;
    listTools: (params?: { cursor?: string }) => Promise<McpListToolsResponse>;
    callTool: (
      params: { name: string; arguments?: Record<string, unknown> },
      resultSchema?: unknown,
      options?: { signal?: AbortSignal; timeout?: number },
    ) => Promise<McpCallToolResponse>;
  }> = {},
): McpClient & {
  connect: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  listTools: ReturnType<typeof vi.fn>;
  callTool: ReturnType<typeof vi.fn>;
} {
  return {
    connect: vi.fn(overrides.connect ?? (async () => {})),
    close: vi.fn(overrides.close ?? (async () => {})),
    listTools: vi.fn(
      overrides.listTools ?? (async () => ({ tools: [] })),
    ),
    callTool: vi.fn(
      overrides.callTool ??
        (async () => ({ content: [{ type: "text", text: "ok" }] })),
    ),
  };
}

function createToolContext(signal?: AbortSignal): ToolContext {
  const sandbox: ExecutionSandbox = {
    mode: "local",
    async exec() {
      return { exitCode: 0, stdout: "", stderr: "", durationMs: 0 };
    },
    async readFile() {
      return "";
    },
    async writeFile() {},
    async exists() {
      return false;
    },
  };
  return {
    sessionId: createSessionId(),
    workspaceRoot: "/workspace",
    sandbox,
    ...(signal !== undefined ? { signal } : {}),
  };
}

function createMemoryRegistry(): ToolRegistry {
  const tools = new Map<string, ToolDefinition>();
  return {
    register<TInput>(tool: ToolDefinition<TInput>) {
      tools.set(tool.name, tool as unknown as ToolDefinition);
    },
    unregister(name) {
      return tools.delete(name);
    },
    get(name) {
      return tools.get(name);
    },
    list(filter) {
      return Array.from(tools.values()).filter((tool) => {
        if (filter?.source !== undefined && tool.source !== filter.source) {
          return false;
        }
        if (
          filter?.riskLevel !== undefined &&
          tool.riskLevel !== filter.riskLevel
        ) {
          return false;
        }
        return true;
      });
    },
    toModelToolSpecs() {
      return Array.from(tools.values()).map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputJsonSchema: tool.inputJsonSchema ?? { type: "object" },
      }));
    },
  };
}

describe("McpServerConfig schemas", () => {
  it("validates stdio configs and applies defaultRiskLevel = 'network'", () => {
    const parsed = StdioMcpServerConfigSchema.parse({
      name: "filesystem",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
      env: { LOG_LEVEL: "info" },
      cwd: "/tmp",
      enabled: true,
      toolPrefix: "fs",
      timeoutMs: 5000,
    });

    expect(parsed.defaultRiskLevel).toBe("network");
    expect(parsed.toolPrefix).toBe("fs");
    expect(parsed.command).toBe("npx");
  });

  it("validates http and streamable-http configs", () => {
    const httpCfg = HttpMcpServerConfigSchema.parse({
      name: "docs",
      transport: "http",
      url: "https://mcp.example.com/sse",
      headers: { Authorization: "Bearer token" },
      defaultRiskLevel: "read",
    });
    expect(httpCfg.transport).toBe("http");
    expect(httpCfg.defaultRiskLevel).toBe("read");

    const streamableCfg = McpServerConfigSchema.parse({
      name: "api",
      transport: "streamable-http",
      url: "http://localhost:3000/mcp",
      sessionId: "sess-1",
      enabled: false,
    });
    expect(streamableCfg.transport).toBe("streamable-http");
    expect(streamableCfg.defaultRiskLevel).toBe("network");
    expect(streamableCfg.enabled).toBe(false);
  });

  it("rejects invalid configurations via parseMcpServerConfig", () => {
    const invalidInputs: unknown[] = [
      { name: "", transport: "stdio", command: "node" },
      { name: "srv", transport: "stdio", command: "" },
      { name: "srv", transport: "http", url: "not-a-url" },
      { name: "srv", transport: "websocket", url: "wss://example.com" },
      {
        name: "srv",
        transport: "stdio",
        command: "node",
        timeoutMs: 0,
      },
      {
        name: "srv",
        transport: "stdio",
        command: "node",
        defaultRiskLevel: "admin",
      },
    ];

    for (const input of invalidInputs) {
      expect(() => parseMcpServerConfig(input)).toThrow();
    }
  });
});

describe("McpClientManager connections and discovery", () => {
  it("connects stdio and http/streamable-http servers via injected factories", async () => {
    const clients = new Map<string, ReturnType<typeof createMockClient>>();
    const transports = new Map<string, ReturnType<typeof createMockTransport>>();

    const manager = new McpClientManager({
      clientFactory: (cfg) => {
        const c = createMockClient();
        clients.set(cfg.name, c);
        return c;
      },
      transportFactory: (cfg) => {
        const t = createMockTransport();
        transports.set(cfg.name, t);
        return t;
      },
    });

    await manager.connectAll([
      {
        name: "local-fs",
        transport: "stdio",
        command: "node",
        args: ["server.js"],
      },
      {
        name: "remote-http",
        transport: "http",
        url: "https://example.com/mcp",
      },
      {
        name: "remote-streamable",
        transport: "streamable-http",
        url: "https://example.com/stream",
      },
      {
        name: "disabled-srv",
        transport: "stdio",
        command: "node",
        enabled: false,
      },
    ]);

    expect(manager.getConnectedServers()).toEqual([
      "local-fs",
      "remote-http",
      "remote-streamable",
    ]);
    expect(clients.has("disabled-srv")).toBe(false);
    expect(clients.get("local-fs")?.connect).toHaveBeenCalledWith(
      transports.get("local-fs"),
    );
    expect(clients.get("remote-http")?.connect).toHaveBeenCalledWith(
      transports.get("remote-http"),
    );
    expect(clients.get("remote-streamable")?.connect).toHaveBeenCalledWith(
      transports.get("remote-streamable"),
    );
  });

  it("constructs SDK StdioClientTransport and StreamableHTTPClientTransport by default", async () => {
    const seenTransports: Transport[] = [];
    const manager = new McpClientManager({
      clientFactory: () =>
        createMockClient({
          connect: async (transport) => {
            seenTransports.push(transport);
          },
        }),
    });

    await manager.connect({
      name: "stdio-default",
      transport: "stdio",
      command: "node",
      args: ["-v"],
      env: { CUSTOM_ENV: "1" },
    });
    await manager.connect({
      name: "http-default",
      transport: "streamable-http",
      url: "https://mcp.example.com/mcp",
      headers: { "X-Api-Key": "secret" },
    });

    expect(seenTransports[0]).toBeInstanceOf(StdioClientTransport);
    expect(seenTransports[1]).toBeInstanceOf(StreamableHTTPClientTransport);
    await manager.dispose();
  });

  it("rejects invalid configs, duplicate names, and rolls back connectAll on failure", async () => {
    const clients: ReturnType<typeof createMockClient>[] = [];
    const transports: ReturnType<typeof createMockTransport>[] = [];

    const manager = new McpClientManager({
      clientFactory: (cfg: McpServerConfig) => {
        const client = createMockClient({
          connect: async () => {
            if (cfg.name === "broken") {
              throw new Error("connection refused");
            }
          },
        });
        clients.push(client);
        return client;
      },
      transportFactory: () => {
        const transport = createMockTransport();
        transports.push(transport);
        return transport;
      },
    });

    await expect(
      manager.connect({
        name: "",
        transport: "stdio",
        command: "node",
      }),
    ).rejects.toBeInstanceOf(McpError);

    await expect(
      manager.connectAll([
        { name: "first", transport: "stdio", command: "node" },
        { name: "broken", transport: "http", url: "https://example.com/mcp" },
      ]),
    ).rejects.toBeInstanceOf(McpError);

    expect(manager.getConnectedServers()).toEqual([]);
    expect(clients[0]?.close).toHaveBeenCalledTimes(1);
    expect(transports[0]?.close).toHaveBeenCalledTimes(1);
    expect(clients[1]?.close).toHaveBeenCalledTimes(1);
    expect(transports[1]?.close).toHaveBeenCalledTimes(1);

    await manager.connect({
      name: "first",
      transport: "stdio",
      command: "node",
    });
    await expect(
      manager.connect({
        name: "first",
        transport: "stdio",
        command: "node",
      }),
    ).rejects.toBeInstanceOf(McpError);
  });

  it("handles paginated listTools and caches tools for toToolDefinitions", async () => {
    const client = createMockClient({
      listTools: async (params) => {
        if (params?.cursor === "page-2") {
          return {
            tools: [
              {
                name: "search",
                inputSchema: {
                  type: "object",
                  properties: { q: { type: "string" } },
                },
              },
            ],
          };
        }
        return {
          tools: [
            {
              name: "ping",
              description: "Ping remote server",
              inputSchema: {
                type: "object",
                properties: { host: { type: "string" } },
                required: ["host"],
              },
            },
          ],
          nextCursor: "page-2",
        };
      },
    });

    const manager = new McpClientManager({
      clientFactory: () => client,
      transportFactory: () => createMockTransport(),
    });

    await manager.connect({
      name: "github",
      transport: "http",
      url: "https://example.com/mcp",
      toolPrefix: "gh",
      defaultRiskLevel: "read",
    });

    const discovered = await manager.listTools();
    expect(discovered).toHaveLength(2);
    expect(discovered[0]).toMatchObject({
      serverName: "github",
      toolPrefix: "gh",
      remoteName: "ping",
      name: "gh__ping",
      description: "Ping remote server",
      riskLevel: "read",
    });
    expect(discovered[1]?.description).toContain("search");
    expect(client.listTools).toHaveBeenCalledTimes(2);

    const defs = await manager.toToolDefinitions();
    expect(client.listTools).toHaveBeenCalledTimes(2);
    expect(defs).toHaveLength(2);
    expect(defs[0]?.source).toBe("mcp");
    expect(defs[0]?.name).toBe("gh__ping");
    expect(defs[0]?.inputJsonSchema).toEqual({
      type: "object",
      properties: { host: { type: "string" } },
      required: ["host"],
    });
    expect(defs[0]?.inputSchema.safeParse({ host: "localhost" }).success).toBe(
      true,
    );
    expect(defs[0]?.inputSchema.safeParse("not-an-object").success).toBe(false);

    await manager.toToolDefinitions({ refresh: true });
    expect(client.listTools).toHaveBeenCalledTimes(4);

    await expect(manager.listTools("missing")).rejects.toBeInstanceOf(McpError);
  });
});

describe("McpClientManager execution, registry, and disposal", () => {
  it("executes tools, formats MCP content blocks, and normalizes errors", async () => {
    const client = createMockClient({
      listTools: async () => ({
        tools: [
          {
            name: "fetch_data",
            description: "Fetch remote data",
            inputSchema: {
              type: "object",
              properties: { id: { type: "string" } },
            },
          },
          {
            name: "fail_soft",
            description: "Returns MCP isError result",
            inputSchema: { type: "object" },
          },
          {
            name: "fail_hard",
            description: "Throws transport error",
            inputSchema: { type: "object" },
          },
        ],
      }),
      callTool: async (params) => {
        if (params.name === "fetch_data") {
          return {
            content: [
              { type: "text", text: "line 1" },
              { type: "image", data: "abc", mimeType: "image/png" },
              {
                type: "resource",
                resource: { uri: "file:///a.txt", text: "hello" },
              },
              {
                type: "resource_link",
                uri: "https://example.com/doc",
                name: "Doc",
              },
            ],
            structuredContent: { ok: true },
          };
        }
        if (params.name === "fail_soft") {
          return {
            isError: true,
            content: [{ type: "text", text: "record not found" }],
          };
        }
        throw new Error("socket hang up");
      },
    });

    const manager = new McpClientManager({
      clientFactory: () => client,
      transportFactory: () => createMockTransport(),
    });

    await manager.connect({
      name: "svc",
      transport: "stdio",
      command: "node",
      timeoutMs: 2500,
    });

    const registry = createMemoryRegistry();
    const registered = await manager.registerInto(registry);
    expect(registered).toHaveLength(3);
    expect(registry.list({ source: "mcp" })).toHaveLength(3);
    expect(registry.toModelToolSpecs()[0]).toEqual({
      name: "svc__fetch_data",
      description: "Fetch remote data",
      inputJsonSchema: {
        type: "object",
        properties: { id: { type: "string" } },
      },
    });

    const ctx = createToolContext();
    const fetchTool = registry.get("svc__fetch_data");
    expect(fetchTool).toBeDefined();
    if (fetchTool !== undefined) {
      const output = await fetchTool.execute({ id: "42" }, ctx);
      expect(output.isError).toBeUndefined();
      expect(output.content).toContain("line 1");
      expect(output.content).toContain("[image: image/png]");
      expect(output.content).toContain("[resource: file:///a.txt]\nhello");
      expect(output.content).toContain(
        "[resource_link: Doc (https://example.com/doc)]",
      );
      expect(output.data).toEqual({ ok: true });
      expect(output.metadata).toEqual({
        serverName: "svc",
        remoteToolName: "fetch_data",
      });
      expect(client.callTool).toHaveBeenCalledWith(
        { name: "fetch_data", arguments: { id: "42" } },
        undefined,
        { timeout: 2500 },
      );
    }

    const softTool = registry.get("svc__fail_soft");
    expect(softTool).toBeDefined();
    if (softTool !== undefined) {
      const output = await softTool.execute({}, ctx);
      expect(output.isError).toBe(true);
      expect(output.content).toBe("record not found");
    }

    const hardTool = registry.get("svc__fail_hard");
    expect(hardTool).toBeDefined();
    if (hardTool !== undefined) {
      await expect(hardTool.execute({}, ctx)).rejects.toBeInstanceOf(McpError);
    }

    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    if (fetchTool !== undefined) {
      await expect(
        fetchTool.execute({}, createToolContext(controller.signal)),
      ).rejects.toBeInstanceOf(McpError);
    }

    await manager.dispose();
    if (fetchTool !== undefined) {
      await expect(fetchTool.execute({}, ctx)).rejects.toBeInstanceOf(McpError);
    }
  });

  it("disconnects individual servers and disposes all clients and transports cleanly", async () => {
    const clientA = createMockClient({
      close: async () => {
        throw new Error("already closed");
      },
    });
    const transportA = createMockTransport();
    const clientB = createMockClient();
    const transportB = createMockTransport();

    const manager = new McpClientManager({
      clientFactory: (cfg) => (cfg.name === "a" ? clientA : clientB),
      transportFactory: (cfg) => (cfg.name === "a" ? transportA : transportB),
    });

    await manager.connectAll([
      { name: "a", transport: "stdio", command: "node" },
      { name: "b", transport: "http", url: "https://example.com/mcp" },
    ]);

    expect(await manager.disconnect("unknown")).toBe(false);
    expect(await manager.disconnect("b")).toBe(true);
    expect(clientB.close).toHaveBeenCalledTimes(1);
    expect(transportB.close).toHaveBeenCalledTimes(1);
    expect(manager.getConnectedServers()).toEqual(["a"]);

    await expect(manager.dispose()).resolves.toBeUndefined();
    expect(clientA.close).toHaveBeenCalledTimes(1);
    expect(transportA.close).toHaveBeenCalledTimes(1);
    expect(manager.getConnectedServers()).toEqual([]);
  });

  it("rejects concurrent connect() calls for the same server name", async () => {
    let releaseConnect!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    const manager = new McpClientManager({
      clientFactory: () =>
        createMockClient({
          connect: async () => gate,
        }),
      transportFactory: () => createMockTransport(),
    });

    const first = manager.connect({
      name: "shared",
      transport: "stdio",
      command: "node",
    });
    const second = manager.connect({
      name: "shared",
      transport: "stdio",
      command: "node",
    });

    await expect(second).rejects.toBeInstanceOf(McpError);
    releaseConnect();
    await expect(first).resolves.toBeUndefined();
    expect(manager.getConnectedServers()).toEqual(["shared"]);
  });
});
