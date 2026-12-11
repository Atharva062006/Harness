import type { ToolDefinition } from "@harness/contracts";
import { z } from "zod";
import { formatErrorMessage, resolveConfinedPath } from "./path-utils.js";

/** Input schema for the built-in `edit_file` tool. */
export const EditFileInputSchema = z.object({
  path: z.string().min(1).describe("Workspace-relative path of the file to edit."),
  target: z.string().min(1).describe("Exact literal text to replace."),
  replacement: z.string().describe("Replacement text."),
  replaceAll: z.boolean().optional().describe("Replace all occurrences when multiple matches exist."),
});

/** Parsed input type for {@link editFileTool}. */
export type EditFileInput = z.infer<typeof EditFileInputSchema>;

function countExactOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

function buildCompactDiff(
  filePath: string,
  before: string,
  after: string,
): string {
  const beforeLines = before.split(/\r?\n/);
  const afterLines = after.split(/\r?\n/);
  let prefix = 0;
  while (
    prefix < beforeLines.length &&
    prefix < afterLines.length &&
    beforeLines[prefix] === afterLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix &&
    suffix < afterLines.length - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] ===
      afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const removed = beforeLines.slice(prefix, beforeLines.length - suffix);
  const added = afterLines.slice(prefix, afterLines.length - suffix);
  const lines = [
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -${prefix + 1},${removed.length} +${prefix + 1},${added.length} @@`,
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
  ];
  return lines.join("\n");
}

/** Built-in tool performing exact literal text replacement via sandbox read and write. */
export const editFileTool: ToolDefinition<EditFileInput> = {
  name: "edit_file",
  description: "Edit a file inside the workspace by replacing an exact literal target string.",
  source: "builtin",
  riskLevel: "write",
  inputSchema: EditFileInputSchema,
  async execute(input, ctx) {
    const confined = resolveConfinedPath(ctx.workspaceRoot, input.path);
    if (!confined.ok) {
      return { content: confined.error, isError: true };
    }
    if (confined.relative === ".") {
      return { content: "Cannot edit workspace root directory.", isError: true };
    }

    let current: string;
    try {
      current = await ctx.sandbox.readFile(confined.relative);
    } catch (err) {
      return {
        content: `Failed to read "${confined.relative}": ${formatErrorMessage(err)}`,
        isError: true,
      };
    }

    const matchCount = countExactOccurrences(current, input.target);
    if (matchCount === 0) {
      return {
        content: `Target text not found in "${confined.relative}" (0 matches).`,
        isError: true,
      };
    }
    if (matchCount > 1 && input.replaceAll !== true) {
      return {
        content: `Target text matched ${matchCount} times in "${confined.relative}"; set replaceAll: true or provide a more specific target.`,
        isError: true,
      };
    }

    const updated = current.split(input.target).join(input.replacement);
    try {
      await ctx.sandbox.writeFile(confined.relative, updated);
    } catch (err) {
      return {
        content: `Failed to write "${confined.relative}": ${formatErrorMessage(err)}`,
        isError: true,
      };
    }

    const diff = buildCompactDiff(confined.relative, current, updated);
    const suffix = matchCount === 1 ? "" : "s";
    return {
      content: `Edited "${confined.relative}" (${matchCount} replacement${suffix}).\n${diff}`,
      data: { path: confined.relative, replacements: matchCount, diff },
      metadata: { path: confined.relative, replacements: matchCount },
    };
  },
};
