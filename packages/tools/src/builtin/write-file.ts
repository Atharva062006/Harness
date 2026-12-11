import type { ToolDefinition } from "@harness/contracts";
import { z } from "zod";
import { formatErrorMessage, resolveConfinedPath } from "./path-utils.js";

/** Input schema for the built-in `write_file` tool. */
export const WriteFileInputSchema = z.object({
  path: z.string().min(1).describe("Workspace-relative path of the file to write."),
  content: z.string().describe("Full UTF-8 content to write to the file."),
});

/** Parsed input type for {@link writeFileTool}. */
export type WriteFileInput = z.infer<typeof WriteFileInputSchema>;

/** Built-in tool writing UTF-8 content to a file through the execution sandbox. */
export const writeFileTool: ToolDefinition<WriteFileInput> = {
  name: "write_file",
  description: "Write or overwrite a UTF-8 file inside the workspace through the execution sandbox.",
  source: "builtin",
  riskLevel: "write",
  inputSchema: WriteFileInputSchema,
  async execute(input, ctx) {
    const confined = resolveConfinedPath(ctx.workspaceRoot, input.path);
    if (!confined.ok) {
      return { content: confined.error, isError: true };
    }
    if (confined.relative === ".") {
      return { content: "Cannot write to workspace root directory.", isError: true };
    }

    try {
      await ctx.sandbox.writeFile(confined.relative, input.content);
    } catch (err) {
      return {
        content: `Failed to write "${confined.relative}": ${formatErrorMessage(err)}`,
        isError: true,
      };
    }

    const bytesWritten = Buffer.byteLength(input.content, "utf8");
    return {
      content: `Wrote ${bytesWritten} bytes to "${confined.relative}".`,
      data: { path: confined.relative, bytesWritten },
      metadata: { path: confined.relative, bytesWritten },
    };
  },
};
