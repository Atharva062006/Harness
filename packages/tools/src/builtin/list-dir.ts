import { readdir } from "node:fs/promises";
import path from "node:path";
import type { ToolDefinition } from "@harness/contracts";
import { z } from "zod";
import {
  DEFAULT_IGNORED_DIRS,
  formatErrorMessage,
  resolveRealConfinedPath,
  toPosixPath,
} from "./path-utils.js";

const DEFAULT_MAX_ENTRIES = 200;

/** Input schema for the built-in `list_dir` tool. */
export const ListDirInputSchema = z.object({
  path: z.string().optional().describe("Workspace-relative directory path (defaults to workspace root)."),
  recursive: z.boolean().optional().describe("Whether to recursively list subdirectories."),
  includeIgnored: z.boolean().optional().describe("Include .git and node_modules directories."),
  maxEntries: z.number().int().positive().max(5000).optional().describe("Maximum number of entries to return."),
});

/** Parsed input type for {@link listDirTool}. */
export type ListDirInput = z.infer<typeof ListDirInputSchema>;

/** Built-in tool listing directory contents confined to the workspace root. */
export const listDirTool: ToolDefinition<ListDirInput> = {
  name: "list_dir",
  description: "List files and subdirectories inside a workspace directory, skipping .git and node_modules by default.",
  source: "builtin",
  riskLevel: "read",
  inputSchema: ListDirInputSchema,
  async execute(input, ctx) {
    const confined = await resolveRealConfinedPath(
      ctx.workspaceRoot,
      input.path ?? ".",
    );
    if (!confined.ok) {
      return { content: confined.error, isError: true };
    }

    const includeIgnored = input.includeIgnored === true;
    const recursive = input.recursive === true;
    const maxEntries = input.maxEntries ?? DEFAULT_MAX_ENTRIES;
    const entries: string[] = [];
    let truncated = false;

    const walk = async (absDir: string, relPrefix: string): Promise<void> => {
      if (ctx.signal?.aborted || truncated) {
        return;
      }
      const dirEntries = await readdir(absDir, { withFileTypes: true });
      dirEntries.sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of dirEntries) {
        if (ctx.signal?.aborted) {
          return;
        }
        if (!includeIgnored && DEFAULT_IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        const relPath =
          relPrefix.length > 0 ? `${relPrefix}/${entry.name}` : entry.name;
        const isDir = entry.isDirectory();
        if (entries.length >= maxEntries) {
          truncated = true;
          return;
        }
        entries.push(isDir ? `${toPosixPath(relPath)}/` : toPosixPath(relPath));
        if (isDir && recursive && !truncated) {
          await walk(path.join(absDir, entry.name), relPath);
        }
      }
    };

    try {
      await walk(confined.resolved, "");
    } catch (err) {
      return {
        content: `Failed to list "${confined.relative}": ${formatErrorMessage(err)}`,
        isError: true,
      };
    }

    if (entries.length === 0) {
      return {
        content: "(empty directory)",
        truncated: false,
        data: { path: confined.relative, entries },
        metadata: { path: confined.relative, count: 0 },
      };
    }

    const body = entries.join("\n");
    const content = truncated
      ? `${body}\n...[truncated at ${maxEntries} entries]`
      : body;

    return {
      content,
      truncated,
      data: { path: confined.relative, entries },
      metadata: { path: confined.relative, count: entries.length },
    };
  },
};
