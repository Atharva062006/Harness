/**
 * `@harness/mcp` — MCP client manager and Zod configuration schemas.
 */

export {
  HttpMcpServerConfigSchema,
  McpServerConfigSchema,
  StdioMcpServerConfigSchema,
  parseMcpServerConfig,
  type HttpMcpServerConfig,
  type McpServerConfig,
  type McpServerConfigInput,
  type StdioMcpServerConfig,
} from "./config.js";
export {
  McpClientManager,
  type McpCallToolResponse,
  type McpClient,
  type McpClientManagerOptions,
  type McpDiscoveredTool,
  type McpListToolsResponse,
  type McpRemoteTool,
  type McpToolQueryOptions,
} from "./mcp-manager.js";
