import { ToolRiskLevelSchema } from "@harness/contracts";
import { z } from "zod";

const BaseMcpServerConfigSchema = z.object({
  name: z.string().min(1),
  enabled: z.boolean().optional(),
  toolPrefix: z.string().min(1).optional(),
  defaultRiskLevel: ToolRiskLevelSchema.default("network"),
  timeoutMs: z.number().int().positive().optional(),
});

/** Zod schema for stdio MCP server configuration. */
export const StdioMcpServerConfigSchema = BaseMcpServerConfigSchema.extend({
  transport: z.literal("stdio"),
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().min(1).optional(),
});

/** Configuration for a stdio-transport MCP server. */
export type StdioMcpServerConfig = z.output<typeof StdioMcpServerConfigSchema>;

/** Zod schema for HTTP and Streamable HTTP MCP server configuration. */
export const HttpMcpServerConfigSchema = BaseMcpServerConfigSchema.extend({
  transport: z.enum(["http", "streamable-http"]),
  url: z.string().url(),
  headers: z.record(z.string(), z.string()).optional(),
  sessionId: z.string().min(1).optional(),
});

/** Configuration for an HTTP or Streamable HTTP MCP server. */
export type HttpMcpServerConfig = z.output<typeof HttpMcpServerConfigSchema>;

/** Zod schema validating any supported MCP server configuration. */
export const McpServerConfigSchema = z.union([
  StdioMcpServerConfigSchema,
  HttpMcpServerConfigSchema,
]);

/** Parsed MCP server configuration with defaults applied. */
export type McpServerConfig = z.output<typeof McpServerConfigSchema>;

/** Input MCP server configuration prior to default normalization. */
export type McpServerConfigInput = z.input<typeof McpServerConfigSchema>;

/** Parses and validates an unknown value as an {@link McpServerConfig}. */
export function parseMcpServerConfig(input: unknown): McpServerConfig {
  return McpServerConfigSchema.parse(input);
}
