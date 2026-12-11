import { readdir, readFile, stat } from "node:fs/promises";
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

const DEFAULT_MAX_MATCHES = 100;

/** Input schema for the built-in `grep` tool. */
export const GrepInputSchema = z.object({
  pattern: z.string().min(1).describe("Literal substring or regular expression to search for."),
  path: z.string().optional().describe("Workspace-relative file or directory path to search (defaults to '.')."),
  isRegex: z.boolean().optional().describe("Interpret pattern as a regular expression when true."),
  caseSensitive: z.boolean().optional().describe("Case-sensitive matching (defaults to true)."),
  filePattern: z.string().optional().describe("Optional glob filter on file names or relative paths."),
  includeIgnored: z.boolean().optional().describe("Include .git and node_modules directories."),
  maxMatches: z.number().int().positive().max(2000).optional().describe("Maximum number of line matches returned."),
});

/** Parsed input type for {@link grepTool}. */
export type GrepInput = z.infer<typeof GrepInputSchema>;

interface GrepMatch {
  file: string;
  line: number;
  text: string;
}

/** Built-in tool performing literal or regex text search inside the workspace. */
export const grepTool: ToolDefinition<GrepInput> = {
  name: "grep",
  description: "Search file contents inside the workspace for a literal string or regular expression.",
  source: "builtin",
  riskLevel: "read",
  inputSchema: GrepInputSchema,
  async execute(input, ctx) {
    const confined = await resolveRealConfinedPath(
      ctx.workspaceRoot,
      input.path ?? ".",
    );
    if (!confined.ok) {
      return { content: confined.error, isError: true };
    }

    const caseSensitive = input.caseSensitive !== false;
    let lineMatches: (line: string) => boolean;
    if (input.isRegex === true) {
      try {
        const regex = new RegExp(input.pattern, caseSensitive ? "" : "i");
        lineMatches = (line: string) => regex.test(line);
      } catch (err) {
        return {
          content: `Invalid regular expression "${input.pattern}": ${formatErrorMessage(err)}`,
          isError: true,
        };
      }
    } else {
      const needle = caseSensitive ? input.pattern : input.pattern.toLowerCase();
      lineMatches = caseSensitive
        ? (line: string) => line.includes(needle)
        : (line: string) => line.toLowerCase().includes(needle);
    }

    const fileFilter =
      input.filePattern !== undefined
        ? {
            matchFullPath: input.filePattern.includes("/") || input.filePattern.includes("\\"),
            regex: globToRegExp(input.filePattern),
          }
        : undefined;

    const includeIgnored = input.includeIgnored === true;
    const maxMatches = input.maxMatches ?? DEFAULT_MAX_MATCHES;
    const matches: GrepMatch[] = [];
    let truncated = false;

    const searchFile = async (absFile: string, workspaceRel: string): Promise<void> => {
      if (ctx.signal?.aborted || truncated) {
        return;
      }
      if (fileFilter !== undefined) {
        const target = fileFilter.matchFullPath
          ? workspaceRel
          : path.posix.basename(workspaceRel);
        if (!fileFilter.regex.test(target)) {
          return;
        }
      }

      const raw = await readFile(absFile, "utf8");
      if (raw.includes("\0")) {
        return;
      }
      const lines = raw.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const text = lines[i] ?? "";
        if (!lineMatches(text)) {
          continue;
        }
        if (matches.length >= maxMatches) {
          truncated = true;
          return;
        }
        matches.push({ file: workspaceRel, line: i + 1, text });
      }
    };

    const walkDir = async (absDir: string, workspacePrefix: string): Promise<void> => {
      if (ctx.signal?.aborted || truncated) {
        return;
      }
      const dirEntries = await readdir(absDir, { withFileTypes: true });
      dirEntries.sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of dirEntries) {
        if (ctx.signal?.aborted || truncated) {
          return;
        }
        if (!includeIgnored && DEFAULT_IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        const nextRel =
          workspacePrefix === "." ? entry.name : `${workspacePrefix}/${entry.name}`;
        const nextAbs = path.join(absDir, entry.name);
        if (entry.isDirectory()) {
          await walkDir(nextAbs, toPosixPath(nextRel));
        } else if (entry.isFile()) {
          await searchFile(nextAbs, toPosixPath(nextRel));
        }
      }
    };

    try {
      const targetStat = await stat(confined.resolved);
      if (targetStat.isFile()) {
        await searchFile(confined.resolved, confined.relative);
      } else if (targetStat.isDirectory()) {
        await walkDir(confined.resolved, confined.relative);
      } else {
        return {
          content: `Path "${confined.relative}" is neither a file nor a directory.`,
          isError: true,
        };
      }
    } catch (err) {
      return {
        content: `Failed to search "${confined.relative}": ${formatErrorMessage(err)}`,
        isError: true,
      };
    }

    if (matches.length === 0) {
      return {
        content: "No matches found.",
        truncated: false,
        data: { matches },
        metadata: { count: 0 },
      };
    }

    const formatted = matches
      .map((m) => `${m.file}:${m.line}:${m.text}`)
      .join("\n");
    const content = truncated
      ? `${formatted}\n...[truncated at ${maxMatches} matches]`
      : formatted;

    return {
      content,
      truncated,
      data: { matches },
      metadata: { count: matches.length },
    };
  },
};
