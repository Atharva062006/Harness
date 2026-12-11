import { readdir } from "node:fs/promises";
import path from "node:path";
import type { ToolDefinition } from "@harness/contracts";
import { z } from "zod";
import { globToRegExp } from "./glob-utils.js";
import {
  DEFAULT_IGNORED_DIRS,
  formatErrorMessage,
  resolveRealConfinedPath,
  toPosixPath,
} from "./path-utils.js";

const DEFAULT_MAX_RESULTS = 200;

/** Input schema for the built-in `glob` tool. */
export const GlobInputSchema = z.object({
  pattern: z.string().min(1).describe("Glob pattern to match relative file paths (e.g. 'src/**/*.ts')."),
  path: z.string().optional().describe("Optional workspace-relative subdirectory to search inside."),
  includeIgnored: z.boolean().optional().describe("Include .git and node_modules directories."),
  maxResults: z.number().int().positive().max(5000).optional().describe("Maximum number of matching file paths."),
});

/** Parsed input type for {@link globTool}. */
export type GlobInput = z.infer<typeof GlobInputSchema>;

/** Built-in tool matching relative file paths inside the workspace using glob patterns. */
export const globTool: ToolDefinition<GlobInput> = {
  name: "glob",
  description: "Find files inside the workspace matching a glob pattern, ignoring .git and node_modules by default.",
  source: "builtin",
  riskLevel: "read",
  inputSchema: GlobInputSchema,
  async execute(input, ctx) {
    const confined = await resolveRealConfinedPath(
      ctx.workspaceRoot,
      input.path ?? ".",
    );
    if (!confined.ok) {
      return { content: confined.error, isError: true };
    }

    const matcher = globToRegExp(input.pattern);
    const includeIgnored = input.includeIgnored === true;
    const maxResults = input.maxResults ?? DEFAULT_MAX_RESULTS;
    const matches: string[] = [];
    let truncated = false;

    const walk = async (absDir: string, relToBase: string): Promise<void> => {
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
        const nextRelToBase =
          relToBase.length > 0 ? `${relToBase}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          await walk(path.join(absDir, entry.name), nextRelToBase);
          if (truncated) {
            return;
          }
          continue;
        }
        if (!entry.isFile()) {
          continue;
        }
        const posixRelToBase = toPosixPath(nextRelToBase);
        if (!matcher.test(posixRelToBase)) {
          continue;
        }
        if (matches.length >= maxResults) {
          truncated = true;
          return;
        }
        const workspaceRel =
          confined.relative === "."
            ? posixRelToBase
            : `${confined.relative}/${posixRelToBase}`;
        matches.push(workspaceRel);
      }
    };

    try {
      await walk(confined.resolved, "");
    } catch (err) {
      return {
        content: `Failed to search "${confined.relative}": ${formatErrorMessage(err)}`,
        isError: true,
      };
    }

    if (matches.length === 0) {
      return {
        content: "No matching files found.",
        truncated: false,
        data: { matches },
        metadata: { count: 0 },
      };
    }

    const body = matches.join("\n");
    const content = truncated
      ? `${body}\n...[truncated at ${maxResults} matches]`
      : body;

    return {
      content,
      truncated,
      data: { matches },
      metadata: { count: matches.length },
    };
  },
};
