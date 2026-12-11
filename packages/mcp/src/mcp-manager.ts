import {
  McpError,
  type ToolContext,
  type ToolDefinition,
  type ToolExecutionOutput,
  type ToolRegistry,
  type ToolRiskLevel,
} from "@harness/contracts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { type RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { type Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  type CallToolResultSchema,
  type CompatibilityCallToolResultSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  McpServerConfigSchema,
  type McpServerConfig,
  type McpServerConfigInput,
} from "./config.js";

/** Minimal MCP tool schema returned by an MCP server. */
export interface McpRemoteTool {
  name: string;
  description?: string | undefined;
  inputSchema: Record<string, unknown>;
}

/** Response shape returned by {@link McpClient.listTools}. */
export interface McpListToolsResponse {
  tools: McpRemoteTool[];
  nextCursor?: string | undefined;
}

/** Response shape returned by {@link McpClient.callTool}. */
export interface McpCallToolResponse {
  content?: ReadonlyArray<Record<string, unknown>> | undefined;
  structuredContent?: Record<string, unknown> | undefined;
  toolResult?: unknown;
  isError?: boolean | undefined;
}

/** Minimal MCP client contract compatible with the MCP SDK {@link Client}. */
export interface McpClient {
  connect(transport: Transport): Promise<void>;
  close(): Promise<void>;
  listTools(params?: { cursor?: string }): Promise<McpListToolsResponse>;
  callTool(
    params: { name: string; arguments?: Record<string, unknown> },
    resultSchema?:
      | typeof CallToolResultSchema
      | typeof CompatibilityCallToolResultSchema,
    options?: RequestOptions,
  ): Promise<McpCallToolResponse>;
}

/** Discovered MCP tool paired with server metadata and harness naming. */
export interface McpDiscoveredTool {
  serverName: string;
  toolPrefix: string;
  remoteName: string;
  name: string;
  description: string;
  inputJsonSchema: Record<string, unknown>;
  riskLevel: ToolRiskLevel;
}

/** Options configuring {@link McpClientManager} and injectable factories. */
export interface McpClientManagerOptions {
  clientInfo?: { name: string; version: string };
  clientFactory?: (config: McpServerConfig) => McpClient;
  transportFactory?: (config: McpServerConfig) => Transport;
}

/** Options controlling tool discovery and adaptation. */
export interface McpToolQueryOptions {
  serverName?: string;
  refresh?: boolean;
}

interface ServerConnection {
  config: McpServerConfig;
  client: McpClient;
  transport: Transport;
  tools: McpDiscoveredTool[] | undefined;
}

const DEFAULT_CLIENT_INFO = {
  name: "harness-mcp",
  version: "0.1.0",
};

const MCP_INPUT_SCHEMA = z.record(z.string(), z.unknown());

function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message.length > 0 ? err.message : err.name;
  }
  if (typeof err === "string") {
    return err;
  }
  return String(err);
}

function toMcpError(
  err: unknown,
  message: string,
  details?: Record<string, unknown>,
): McpError {
  if (err instanceof McpError) {
    return err;
  }
  return new McpError(`${message}: ${extractErrorMessage(err)}`, {
    cause: err,
    ...(details !== undefined ? { details } : {}),
  });
}

function createDefaultTransport(config: McpServerConfig): Transport {
  if (config.transport === "stdio") {
    return new StdioClientTransport({
      command: config.command,
      ...(config.args !== undefined ? { args: config.args } : {}),
      ...(config.env !== undefined
        ? { env: { ...getDefaultEnvironment(), ...config.env } }
        : {}),
      ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
    });
  }
  return new StreamableHTTPClientTransport(new URL(config.url), {
    ...(config.headers !== undefined
      ? { requestInit: { headers: config.headers } }
      : {}),
    ...(config.sessionId !== undefined ? { sessionId: config.sessionId } : {}),
  });
}

async function closeConnection(conn: {
  client: McpClient;
  transport: Transport;
}): Promise<void> {
  await Promise.allSettled([conn.client.close(), conn.transport.close()]);
}

function formatContentBlock(block: Record<string, unknown>): string {
  const type = block["type"];
  if (type === "text" && typeof block["text"] === "string") {
    return block["text"];
  }
  if (type === "image" && typeof block["mimeType"] === "string") {
    return `[image: ${block["mimeType"]}]`;
  }
  if (type === "audio" && typeof block["mimeType"] === "string") {
    return `[audio: ${block["mimeType"]}]`;
  }
  if (
    type === "resource" &&
    typeof block["resource"] === "object" &&
    block["resource"] !== null
  ) {
    const resource = block["resource"] as Record<string, unknown>;
    const uri =
      typeof resource["uri"] === "string" ? resource["uri"] : "unknown";
    if (typeof resource["text"] === "string") {
      return `[resource: ${uri}]\n${resource["text"]}`;
    }
    const mimeType =
      typeof resource["mimeType"] === "string"
        ? resource["mimeType"]
        : "binary";
    return `[resource: ${uri} (${mimeType})]`;
  }
  if (type === "resource_link" && typeof block["uri"] === "string") {
    const label =
      typeof block["name"] === "string" ? block["name"] : block["uri"];
    return `[resource_link: ${label} (${block["uri"]})]`;
  }
  return JSON.stringify(block);
}

function normalizeCallToolResult(
  result: McpCallToolResponse,
  serverName: string,
  remoteToolName: string,
): ToolExecutionOutput {
  let content: string;
  if (Array.isArray(result.content) && result.content.length > 0) {
    content = result.content.map(formatContentBlock).join("\n");
  } else if (result.structuredContent !== undefined) {
    content = JSON.stringify(result.structuredContent);
  } else if (result.toolResult !== undefined) {
    content =
      typeof result.toolResult === "string"
        ? result.toolResult
        : JSON.stringify(result.toolResult);
  } else if (result.isError === true) {
    content = `MCP tool "${remoteToolName}" on server "${serverName}" returned an error.`;
  } else {
    content = "";
  }

  const data =
    result.structuredContent ?? result.toolResult ?? result.content;

  return {
    content,
    ...(result.isError === true ? { isError: true } : {}),
    ...(data !== undefined ? { data } : {}),
    metadata: {
      serverName,
      remoteToolName,
    },
  };
}

/** Manages MCP server connections and adapts discovered MCP tools to harness {@link ToolDefinition}s. */
export class McpClientManager {
  private readonly connections = new Map<string, ServerConnection>();
  private readonly connecting = new Set<string>();
  private readonly clientFactory: (config: McpServerConfig) => McpClient;
  private readonly transportFactory: (config: McpServerConfig) => Transport;

  constructor(options: McpClientManagerOptions = {}) {
    const clientInfo = options.clientInfo ?? DEFAULT_CLIENT_INFO;
    this.clientFactory =
      options.clientFactory ?? (() => new Client(clientInfo));
    this.transportFactory =
      options.transportFactory ?? createDefaultTransport;
  }

  /** Connects to a single validated MCP server unless `enabled` is `false`. */
  async connect(config: McpServerConfigInput): Promise<void> {
    const parsed = McpServerConfigSchema.safeParse(config);
    if (!parsed.success) {
      throw new McpError("Invalid MCP server configuration", {
        cause: parsed.error,
        details: { issues: parsed.error.issues },
      });
    }

    const serverConfig = parsed.data;
    if (serverConfig.enabled === false) {
      return;
    }
    if (
      this.connections.has(serverConfig.name) ||
      this.connecting.has(serverConfig.name)
    ) {
      throw new McpError(
        `MCP server "${serverConfig.name}" is already connected or connecting`,
        { details: { serverName: serverConfig.name } },
      );
    }

    this.connecting.add(serverConfig.name);
    const client = this.clientFactory(serverConfig);
    const transport = this.transportFactory(serverConfig);

    try {
      await client.connect(transport);
      this.connections.set(serverConfig.name, {
        config: serverConfig,
        client,
        transport,
        tools: undefined,
      });
    } catch (err) {
      await closeConnection({ client, transport });
      throw toMcpError(
        err,
        `Failed to connect to MCP server "${serverConfig.name}"`,
        {
          serverName: serverConfig.name,
          transport: serverConfig.transport,
        },
      );
    } finally {
      this.connecting.delete(serverConfig.name);
    }
  }

  /** Validates and connects all enabled MCP servers, rolling back the batch on failure. */
  async connectAll(configs: readonly McpServerConfigInput[]): Promise<void> {
    const validated: McpServerConfig[] = [];
    for (const raw of configs) {
      const parsed = McpServerConfigSchema.safeParse(raw);
      if (!parsed.success) {
        throw new McpError("Invalid MCP server configuration", {
          cause: parsed.error,
          details: { issues: parsed.error.issues },
        });
      }
      validated.push(parsed.data);
    }

    const connectedInBatch: string[] = [];
    try {
      for (const serverConfig of validated) {
        if (serverConfig.enabled === false) {
          continue;
        }
        await this.connect(serverConfig);
        connectedInBatch.push(serverConfig.name);
      }
    } catch (err) {
      await Promise.allSettled(
        connectedInBatch.map((name) => this.disconnect(name)),
      );
      throw err;
    }
  }

  /** Lists tools from all connected servers, or from a specific named server. */
  async listTools(serverName?: string): Promise<McpDiscoveredTool[]> {
    const targets = this.resolveTargetConnections(serverName);
    const allTools: McpDiscoveredTool[] = [];

    for (const conn of targets) {
      const discovered = await this.fetchServerTools(conn);
      conn.tools = discovered;
      allTools.push(...discovered);
    }

    return allTools;
  }

  /** Adapts discovered MCP tools into `@harness/contracts` {@link ToolDefinition}s. */
  async toToolDefinitions(
    options: McpToolQueryOptions = {},
  ): Promise<ToolDefinition[]> {
    const targets = this.resolveTargetConnections(options.serverName);
    const definitions: ToolDefinition[] = [];

    for (const conn of targets) {
      if (options.refresh === true || conn.tools === undefined) {
        conn.tools = await this.fetchServerTools(conn);
      }
      for (const tool of conn.tools) {
        definitions.push(this.adaptTool(tool));
      }
    }

    return definitions;
  }

  /** Adapts and registers discovered MCP tools into a {@link ToolRegistry}. */
  async registerInto(
    registry: ToolRegistry,
    options: McpToolQueryOptions = {},
  ): Promise<ToolDefinition[]> {
    const definitions = await this.toToolDefinitions(options);
    for (const definition of definitions) {
      registry.register(definition);
    }
    return definitions;
  }

  /** Returns the names of currently connected MCP servers. */
  getConnectedServers(): string[] {
    return Array.from(this.connections.keys());
  }

  /** Disconnects and closes a single MCP server by name. */
  async disconnect(serverName: string): Promise<boolean> {
    const conn = this.connections.get(serverName);
    if (conn === undefined) {
      return false;
    }
    this.connections.delete(serverName);
    await closeConnection(conn);
    return true;
  }

  /** Cleanly closes all connected MCP clients and transports. */
  async dispose(): Promise<void> {
    const active = Array.from(this.connections.values());
    this.connections.clear();
    await Promise.allSettled(active.map((conn) => closeConnection(conn)));
  }

  private resolveTargetConnections(serverName?: string): ServerConnection[] {
    if (serverName !== undefined) {
      const conn = this.connections.get(serverName);
      if (conn === undefined) {
        throw new McpError(`MCP server "${serverName}" is not connected`, {
          details: { serverName },
        });
      }
      return [conn];
    }
    return Array.from(this.connections.values());
  }

  private async fetchServerTools(
    conn: ServerConnection,
  ): Promise<McpDiscoveredTool[]> {
    const prefix = conn.config.toolPrefix ?? conn.config.name;
    const discovered: McpDiscoveredTool[] = [];
    let cursor: string | undefined;

    try {
      do {
        const response = await conn.client.listTools(
          cursor !== undefined ? { cursor } : undefined,
        );
        for (const remoteTool of response.tools) {
          discovered.push({
            serverName: conn.config.name,
            toolPrefix: prefix,
            remoteName: remoteTool.name,
            name: `${prefix}__${remoteTool.name}`,
            description:
              remoteTool.description !== undefined &&
              remoteTool.description.trim().length > 0
                ? remoteTool.description
                : `MCP tool "${remoteTool.name}" from server "${conn.config.name}"`,
            inputJsonSchema: { ...remoteTool.inputSchema },
            riskLevel: conn.config.defaultRiskLevel,
          });
        }
        cursor = response.nextCursor;
      } while (cursor !== undefined && cursor.length > 0);
    } catch (err) {
      throw toMcpError(
        err,
        `Failed to list tools from MCP server "${conn.config.name}"`,
        { serverName: conn.config.name },
      );
    }

    return discovered;
  }

  private adaptTool(tool: McpDiscoveredTool): ToolDefinition {
    return {
      name: tool.name,
      description: tool.description,
      source: "mcp",
      riskLevel: tool.riskLevel,
      inputSchema: MCP_INPUT_SCHEMA,
      inputJsonSchema: { ...tool.inputJsonSchema },
      execute: async (
        input: Record<string, unknown>,
        ctx: ToolContext,
      ): Promise<ToolExecutionOutput> => {
        const conn = this.connections.get(tool.serverName);
        if (conn === undefined) {
          throw new McpError(
            `MCP server "${tool.serverName}" is not connected`,
            {
              details: {
                serverName: tool.serverName,
                remoteToolName: tool.remoteName,
                toolName: tool.name,
              },
            },
          );
        }

        if (ctx.signal?.aborted === true) {
          throw new McpError(`MCP tool "${tool.name}" execution was aborted`, {
            cause: ctx.signal.reason,
            details: {
              serverName: tool.serverName,
              remoteToolName: tool.remoteName,
              toolName: tool.name,
            },
          });
        }

        const requestOptions: RequestOptions = {
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
          ...(conn.config.timeoutMs !== undefined
            ? { timeout: conn.config.timeoutMs }
            : {}),
        };

        try {
          const result = await conn.client.callTool(
            { name: tool.remoteName, arguments: input },
            undefined,
            requestOptions,
          );
          return normalizeCallToolResult(
            result,
            tool.serverName,
            tool.remoteName,
          );
        } catch (err) {
          throw toMcpError(err, `MCP tool "${tool.name}" execution failed`, {
            serverName: tool.serverName,
            remoteToolName: tool.remoteName,
            toolName: tool.name,
          });
        }
      },
    };
  }
}
