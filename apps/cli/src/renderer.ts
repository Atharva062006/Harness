import type { CanonicalEvent } from "@harness/contracts";

/** Configuration options for {@link TerminalRenderer}. */
export interface TerminalRendererOptions {
  readonly write: (text: string) => void;
  readonly color?: boolean;
  readonly showReasoning?: boolean;
}

type AnsiStyle = "dim" | "bold" | "red" | "green" | "yellow" | "cyan" | "gray";

const ANSI_CODES: Record<AnsiStyle, string> = {
  dim: "\x1b[2m",
  bold: "\x1b[1m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  gray: "\x1b[90m",
};

function truncateText(text: string, maxLen: number): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLen) {
    return singleLine;
  }
  return `${singleLine.slice(0, maxLen - 3)}...`;
}

function summarizeToolInput(input: Record<string, unknown>): string {
  for (const key of ["path", "command", "pattern", "query", "task"]) {
    const val = input[key];
    if (typeof val === "string" && val.length > 0) {
      return `${key}=${truncateText(val, 80)}`;
    }
  }
  const serialized = JSON.stringify(input);
  return serialized === undefined ? "" : truncateText(serialized, 100);
}

function extractDiffLines(content: string): string[] {
  const lines = content.split(/\r?\n/);
  const startIndex = lines.findIndex(
    (line) => line.startsWith("--- ") || line.startsWith("@@ "),
  );
  if (startIndex === -1) {
    return [];
  }
  return lines.slice(startIndex, startIndex + 24);
}

/** Renders streaming {@link CanonicalEvent}s cleanly to a terminal text writer. */
export class TerminalRenderer {
  private readonly write: (text: string) => void;
  private readonly color: boolean;
  private readonly showReasoning: boolean;
  private streamMode: "none" | "text" | "reasoning" = "none";
  private sawDeltaInStep = false;

  /** Creates a terminal event renderer writing output via `options.write`. */
  constructor(options: TerminalRendererOptions) {
    this.write = options.write;
    this.color = options.color ?? false;
    this.showReasoning = options.showReasoning ?? true;
  }

  /** Flushes a trailing newline if incremental token streaming was active. */
  flush(): void {
    if (this.streamMode !== "none") {
      this.write("\n");
      this.streamMode = "none";
    }
  }

  /** Formats and writes a single {@link CanonicalEvent} to the output stream. */
  render(event: CanonicalEvent): void {
    switch (event.type) {
      case "llm.request":
        this.sawDeltaInStep = false;
        return;

      case "llm.delta":
        this.sawDeltaInStep = true;
        this.renderDelta(event);
        return;

      case "llm.completed": {
        if (!this.sawDeltaInStep) {
          for (const part of event.message.parts) {
            if (part.type === "reasoning" && this.showReasoning && part.text.length > 0) {
              this.writeLine(
                `${this.paint("gray", "[reasoning]")} ${this.paint("dim", part.text)}`,
              );
            } else if (part.type === "text" && part.text.length > 0) {
              this.writeLine(part.text);
            }
          }
        }
        this.sawDeltaInStep = false;
        return;
      }

      case "tool.requested": {
        const args = summarizeToolInput(event.input);
        const detail = args.length > 0 ? `(${args})` : "";
        this.writeLine(`${this.paint("cyan", "[tool]")} ${event.toolName}${detail}`);
        return;
      }

      case "tool.decision": {
        const decisionBadge =
          event.decision === "allow"
            ? this.paint("green", "allow")
            : event.decision === "deny"
              ? this.paint("red", "deny")
              : this.paint("yellow", "ask");
        const approvedText =
          event.approved !== undefined
            ? ` (approved=${String(event.approved)})`
            : "";
        const reasonText =
          event.reason !== undefined ? ` - ${truncateText(event.reason, 100)}` : "";
        this.writeLine(
          `${this.paint("gray", "[permission]")} ${event.toolName}: ${decisionBadge}${approvedText}${reasonText}`,
        );
        return;
      }

      case "tool.completed": {
        const status = event.ok
          ? this.paint("green", "ok")
          : this.paint("red", "failed");
        this.writeLine(
          `${this.paint("cyan", "[tool]")} ${event.toolName} ${status} ${this.paint("dim", `(${event.durationMs}ms)`)}`,
        );
        if (event.toolName === "edit_file" && event.ok) {
          for (const diffLine of extractDiffLines(event.content)) {
            this.writeLine(`  ${this.paintDiffLine(diffLine)}`);
          }
        } else if (!event.ok) {
          const errMsg = event.error?.message ?? event.content;
          if (errMsg.trim().length > 0) {
            this.writeLine(`  ${this.paint("red", truncateText(errMsg, 160))}`);
          }
        }
        return;
      }

      case "verify.started":
        this.writeLine(
          `${this.paint("bold", "[verify]")} started (max ${event.maxIterations} iterations): ${truncateText(event.goal, 120)}`,
        );
        return;

      case "verify.gate_completed": {
        const status = event.passed
          ? this.paint("green", "PASS")
          : this.paint("red", "FAIL");
        const kind = event.kind !== undefined ? ` [${event.kind}]` : "";
        const exit = event.exitCode !== undefined ? ` exit=${event.exitCode}` : "";
        const summary =
          event.summary !== undefined ? `: ${truncateText(event.summary, 120)}` : "";
        this.writeLine(
          `${this.paint("cyan", "[gate]")} ${status} ${event.gateName}${kind} ${this.paint("dim", `(${event.durationMs}ms${exit})`)}${summary}`,
        );
        return;
      }

      case "verify.review_completed": {
        const status = event.passed
          ? this.paint("green", "PASS")
          : this.paint("red", "FAIL");
        this.writeLine(
          `${this.paint("cyan", "[review]")} ${status} (issues: ${event.issuesCount}) ${truncateText(event.summary, 140)}`,
        );
        for (const finding of (event.findings ?? []).slice(0, 10)) {
          const location =
            finding.file !== undefined
              ? `${finding.file}${finding.line !== undefined ? `:${finding.line}` : ""} `
              : "";
          this.writeLine(
            `  - [${finding.severity}] ${location}${truncateText(finding.message, 120)}`,
          );
        }
        return;
      }

      case "verify.loop_iteration": {
        const status = event.passed
          ? this.paint("green", "PASS")
          : this.paint("yellow", "FAIL");
        const summary =
          event.summary !== undefined ? ` - ${truncateText(event.summary, 120)}` : "";
        this.writeLine(
          `${this.paint("bold", "[verify]")} iteration ${event.iteration}/${event.maxIterations} [${event.phase}] ${status}${summary}`,
        );
        return;
      }

      case "subagent.spawned": {
        const isolated = event.isolatedWorktree === true ? " [worktree]" : "";
        this.writeLine(
          `${this.paint("cyan", "[subagent]")} spawned ${event.role} (${event.childSubagentId})${isolated}: ${truncateText(event.task, 100)}`,
        );
        return;
      }

      case "subagent.completed": {
        const status = event.ok
          ? this.paint("green", "ok")
          : this.paint("red", "failed");
        this.writeLine(
          `${this.paint("cyan", "[subagent]")} ${event.role} (${event.childSubagentId}) ${status} ${this.paint("dim", `(${event.durationMs}ms)`)}: ${truncateText(event.summary, 120)}`,
        );
        return;
      }

      case "context.compacted":
        this.writeLine(
          `${this.paint("yellow", "[context]")} compacted (${event.strategy}): ${event.beforeTokens} -> ${event.afterTokens} tokens, dropped ${event.droppedMessageCount} message(s)`,
        );
        return;

      case "turn.completed": {
        const usage = event.totalUsage;
        const usageInfo =
          usage !== undefined
            ? ` tokens=${usage.totalTokens}${usage.estimatedCostUsd !== undefined ? ` cost=$${usage.estimatedCostUsd.toFixed(6)}` : ""}`
            : "";
        this.writeLine(
          this.paint(
            "dim",
            `[turn] ${event.role} finished (${event.finishReason}, ${event.durationMs}ms${usageInfo})`,
          ),
        );
        return;
      }

      case "error": {
        const fatal = event.fatal === true ? " [fatal]" : "";
        this.writeLine(
          this.paint("red", `[error]${fatal} (${event.error.code}): ${event.error.message}`),
        );
        return;
      }

      default:
        return;
    }
  }

  private renderDelta(event: Extract<CanonicalEvent, { type: "llm.delta" }>): void {
    const chunk = event.chunk;
    if (chunk.type === "text_delta") {
      if (this.streamMode === "reasoning") {
        this.write("\n");
      }
      this.write(chunk.delta);
      this.streamMode = "text";
      return;
    }

    if (chunk.type === "reasoning_delta" && this.showReasoning) {
      if (this.streamMode === "text") {
        this.write("\n");
      }
      if (this.streamMode !== "reasoning") {
        this.write(this.paint("gray", "[reasoning] "));
      }
      this.write(this.paint("dim", chunk.delta));
      this.streamMode = "reasoning";
    }
  }

  private writeLine(line: string): void {
    this.flush();
    this.write(`${line}\n`);
  }

  private paintDiffLine(line: string): string {
    if (line.startsWith("+") && !line.startsWith("+++")) {
      return this.paint("green", line);
    }
    if (line.startsWith("-") && !line.startsWith("---")) {
      return this.paint("red", line);
    }
    if (line.startsWith("@@")) {
      return this.paint("cyan", line);
    }
    return this.paint("dim", line);
  }

  private paint(style: AnsiStyle, text: string): string {
    if (!this.color) {
      return text;
    }
    return `${ANSI_CODES[style]}${text}\x1b[0m`;
  }
}
