import type { ToolDefinition } from "@harness/contracts";
import { z } from "zod";
import { formatErrorMessage, resolveConfinedPath } from "./path-utils.js";

const DEFAULT_MAX_READ_CHARS = 32_000;

/** Input schema for the built-in `read_file` tool. */
export const ReadFileInputSchema = z.object({
  path: z.string().min(1).describe("Workspace-relative path to the file to read."),
  startLine: z.number().int().positive().optional().describe("Optional 1-based start line."),
  endLine: z.number().int().positive().optional().describe("Optional 1-based inclusive end line."),
  maxChars: z.number().int().positive().max(200_000).optional().describe("Maximum character budget for returned output."),
});

/** Parsed input type for {@link readFileTool}. */
export type ReadFileInput = z.infer<typeof ReadFileInputSchema>;

/** Built-in tool reading UTF-8 file contents with line numbers and size bounds. */
export const readFileTool: ToolDefinition<ReadFileInput> = {
  name: "read_file",
  description: "Read a UTF-8 file inside the workspace with optional 1-based line range and line-numbered output.",
  source: "builtin",
  riskLevel: "read",
  inputSchema: ReadFileInputSchema,
  async execute(input, ctx) {
    const confined = resolveConfinedPath(ctx.workspaceRoot, input.path);
    if (!confined.ok) {
      return { content: confined.error, isError: true };
    }
    if (confined.relative === ".") {
      return { content: "Cannot read workspace root directory as a file.", isError: true };
    }
    if (
      input.startLine !== undefined &&
      input.endLine !== undefined &&
      input.endLine < input.startLine
    ) {
      return {
        content: "Invalid line range: endLine must be greater than or equal to startLine.",
        isError: true,
      };
    }

    let raw: string;
    try {
      raw = await ctx.sandbox.readFile(confined.relative);
    } catch (err) {
      return {
        content: `Failed to read "${confined.relative}": ${formatErrorMessage(err)}`,
        isError: true,
      };
    }

    if (raw.length === 0) {
      return {
        content: "",
        truncated: false,
        data: { path: confined.relative, totalLines: 0, startLine: 0, endLine: 0 },
        metadata: { path: confined.relative, totalLines: 0 },
      };
    }

    const lines = raw.split(/\r?\n/);
    const totalLines = lines.length;
    const start = input.startLine ?? 1;
    if (start > totalLines) {
      return {
        content: `Requested startLine ${start} exceeds file length (${totalLines} lines) in "${confined.relative}".`,
        isError: true,
      };
    }

    const end = Math.min(input.endLine ?? totalLines, totalLines);
    const numbered: string[] = [];
    for (let idx = start - 1; idx < end; idx += 1) {
      numbered.push(`${idx + 1}: ${lines[idx] ?? ""}`);
    }

    const maxChars = input.maxChars ?? DEFAULT_MAX_READ_CHARS;
    let formatted = numbered.join("\n");
    let truncated = false;
    if (formatted.length > maxChars) {
      formatted = `${formatted.slice(0, maxChars)}\n...[truncated at ${maxChars} chars]`;
      truncated = true;
    }

    return {
      content: formatted,
      truncated,
      data: { path: confined.relative, totalLines, startLine: start, endLine: end },
      metadata: { path: confined.relative, totalLines, startLine: start, endLine: end },
    };
  },
};
