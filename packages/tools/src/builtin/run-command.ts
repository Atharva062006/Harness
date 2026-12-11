import type {
  SandboxExecOptions,
  SandboxExecResult,
  ToolDefinition,
} from "@harness/contracts";
import { z } from "zod";
import { formatErrorMessage, resolveConfinedPath } from "./path-utils.js";

/** Input schema for the built-in `run_command` tool. */
export const RunCommandInputSchema = z.object({
  command: z.string().min(1).describe("Shell command to execute inside the sandbox."),
  cwd: z.string().optional().describe("Optional workspace-relative working directory."),
  timeoutMs: z.number().int().positive().max(600_000).optional().describe("Execution timeout in milliseconds."),
  maxOutputBytes: z.number().int().positive().max(1_000_000).optional().describe("Maximum captured output bytes."),
});

/** Parsed input type for {@link runCommandTool}. */
export type RunCommandInput = z.infer<typeof RunCommandInputSchema>;

function formatCommandOutput(result: SandboxExecResult): string {
  const statusParts = [
    `exitCode: ${result.exitCode}`,
    `durationMs: ${result.durationMs}`,
  ];
  if (result.timedOut) {
    statusParts.push("timedOut: true");
  }
  if (result.aborted) {
    statusParts.push("aborted: true");
  }
  if (result.truncated) {
    statusParts.push("truncated: true");
  }

  const sections = [statusParts.join(" | ")];
  if (result.stdout.length > 0) {
    sections.push(`stdout:\n${result.stdout}`);
  }
  if (result.stderr.length > 0) {
    sections.push(`stderr:\n${result.stderr}`);
  }
  return sections.join("\n\n");
}

/** Built-in tool executing shell commands inside the active {@link ExecutionSandbox}. */
export const runCommandTool: ToolDefinition<RunCommandInput> = {
  name: "run_command",
  description: "Execute a command inside the workspace sandbox and return exit code, stdout, stderr, and status flags.",
  source: "builtin",
  riskLevel: "execute",
  inputSchema: RunCommandInputSchema,
  async execute(input, ctx) {
    const execOptions: SandboxExecOptions = {};
    if (input.cwd !== undefined) {
      const confined = resolveConfinedPath(ctx.workspaceRoot, input.cwd);
      if (!confined.ok) {
        return { content: confined.error, isError: true };
      }
      execOptions.cwd = confined.resolved;
    }
    if (input.timeoutMs !== undefined) {
      execOptions.timeoutMs = input.timeoutMs;
    }
    if (input.maxOutputBytes !== undefined) {
      execOptions.maxOutputBytes = input.maxOutputBytes;
    }
    if (ctx.signal !== undefined) {
      execOptions.signal = ctx.signal;
    }

    let result: SandboxExecResult;
    try {
      result = await ctx.sandbox.exec(input.command, execOptions);
    } catch (err) {
      return {
        content: `Command execution failed: ${formatErrorMessage(err)}`,
        isError: true,
      };
    }

    const failed =
      result.exitCode !== 0 ||
      result.timedOut === true ||
      result.aborted === true;

    return {
      content: formatCommandOutput(result),
      isError: failed,
      ...(result.truncated !== undefined ? { truncated: result.truncated } : {}),
      data: result,
      metadata: {
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        timedOut: result.timedOut ?? false,
        aborted: result.aborted ?? false,
      },
    };
  },
};
