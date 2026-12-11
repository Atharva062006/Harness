import path from "node:path";
import {
  PermissionDeniedError,
  createEventId,
  type EventBus,
  type ExecutionSandbox,
  type GateId,
  type ReviewSeverity,
  type RunId,
  type SandboxExecResult,
  type SessionId,
  type VerificationIssue,
  type VerifyGateCompletedEvent,
  type VerifyGateConfig,
  type VerifyGateResult,
  type VerifyMode,
} from "@harness/contracts";
import { emitVerifyEvent, type VerifyEventEmitter } from "./event-helper.js";

/** Configuration options for {@link DeterministicGateRunner}. */
export interface DeterministicGateRunnerOptions {
  sandbox: ExecutionSandbox;
  eventBus?: EventBus;
  emitEvent?: VerifyEventEmitter;
  defaultTimeoutMs?: number;
  maxOutputBytes?: number;
}

/** Per-invocation options for {@link DeterministicGateRunner.runGates}. */
export interface GateRunOptions {
  mode?: VerifyMode;
  signal?: AbortSignal;
  sessionId?: SessionId;
  runId?: RunId;
  nextSeq?: () => number;
}

const QUICK_MODE_KINDS = new Set(["lint", "typecheck"]);
const DEFAULT_GATE_TIMEOUT_MS = 120_000;
const MAX_SUMMARY_CHARS = 500;

/** Filters gates by enabled state and verification mode (`quick` runs `lint` + `typecheck` only). */
export function filterGatesForMode(
  gates: readonly VerifyGateConfig[],
  mode: VerifyMode = "standard",
): VerifyGateConfig[] {
  return gates.filter((gate) => {
    if (gate.enabled === false) {
      return false;
    }
    if (mode === "quick") {
      return QUICK_MODE_KINDS.has(gate.kind);
    }
    return true;
  });
}

function resolveConfinedCwd(
  workspaceRoot: string,
  gateCwd?: string,
): string {
  const root = path.resolve(workspaceRoot);
  if (!gateCwd) {
    return root;
  }
  const resolved = path.resolve(root, gateCwd);
  const relative = path.relative(root, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new PermissionDeniedError(
      `Gate cwd "${gateCwd}" escapes workspace root`,
      { details: { workspaceRoot: root, cwd: resolved } },
    );
  }
  return resolved;
}

function combineOutput(result: SandboxExecResult): string {
  return [result.stdout.trim(), result.stderr.trim()]
    .filter((part) => part.length > 0)
    .join("\n");
}

function summarizeText(text: string, maxChars = MAX_SUMMARY_CHARS): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return `...${trimmed.slice(trimmed.length - maxChars)}`;
}

const TS_PAREN_RE = /^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s+(.+)$/;
const TS_COLON_RE = /^(.+?):(\d+):(\d+)\s+-\s+(error|warning)\s+(TS\d+):\s+(.+)$/;
const ESLINT_ITEM_RE = /^\s+(\d+):(\d+)\s+(error|warning)\s+(.+?)(?:\s{2,}(\S+))?$/;
const UNIX_FILE_LINE_RE = /^([^\s:][^:]*?\.[A-Za-z0-9]+):(\d+):(\d+):\s*(.+)$/;

function parsePositiveLine(raw: string | undefined): number | undefined {
  if (!raw) {
    return undefined;
  }
  const num = Number.parseInt(raw, 10);
  return Number.isFinite(num) && num > 0 ? num : undefined;
}

function makeIssueId(gateId: GateId, index: number): string {
  return `issue_${gateId}_${index + 1}`;
}

/** Extracts structured {@link VerificationIssue} diagnostics from deterministic gate output. */
export function extractGateIssues(
  gate: VerifyGateConfig,
  execResult: SandboxExecResult,
  output: string,
): VerificationIssue[] {
  const passed =
    execResult.exitCode === 0 && !execResult.timedOut && !execResult.aborted;
  if (passed) {
    return [];
  }

  const issues: VerificationIssue[] = [];
  const lines = output.split(/\r?\n/);
  let eslintCurrentFile: string | undefined;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      eslintCurrentFile = undefined;
      continue;
    }

    const tsMatch = TS_PAREN_RE.exec(line) ?? TS_COLON_RE.exec(line);
    if (tsMatch) {
      const file = tsMatch[1]?.trim();
      const lineNum = parsePositiveLine(tsMatch[2]);
      const severity: ReviewSeverity =
        tsMatch[4] === "warning" ? "warning" : "error";
      const code = tsMatch[5] ?? "TS";
      const detail = tsMatch[6]?.trim() ?? trimmed;
      issues.push({
        id: makeIssueId(gate.id, issues.length),
        source: "gate",
        severity,
        title: `TypeScript ${code}`,
        detail,
        ...(file ? { file } : {}),
        ...(lineNum !== undefined ? { line: lineNum } : {}),
        gateId: gate.id,
      });
      continue;
    }

    const eslintMatch = ESLINT_ITEM_RE.exec(line);
    if (eslintMatch) {
      const lineNum = parsePositiveLine(eslintMatch[1]);
      const severity: ReviewSeverity =
        eslintMatch[3] === "warning" ? "warning" : "error";
      const message = eslintMatch[4]?.trim() ?? trimmed;
      const rule = eslintMatch[5]?.trim();
      issues.push({
        id: makeIssueId(gate.id, issues.length),
        source: "gate",
        severity,
        title: rule ? `ESLint ${rule}` : "ESLint",
        detail: message,
        ...(eslintCurrentFile ? { file: eslintCurrentFile } : {}),
        ...(lineNum !== undefined ? { line: lineNum } : {}),
        gateId: gate.id,
      });
      continue;
    }

    const unixMatch = UNIX_FILE_LINE_RE.exec(line);
    if (unixMatch) {
      const file = unixMatch[1]?.trim();
      const lineNum = parsePositiveLine(unixMatch[2]);
      const detail = unixMatch[4]?.trim() ?? trimmed;
      const severity: ReviewSeverity = /\bwarning\b/i.test(detail)
        ? "warning"
        : "error";
      issues.push({
        id: makeIssueId(gate.id, issues.length),
        source: "gate",
        severity,
        title: `${gate.name} diagnostic`,
        detail,
        ...(file ? { file } : {}),
        ...(lineNum !== undefined ? { line: lineNum } : {}),
        gateId: gate.id,
      });
      continue;
    }

    const nextLine = lines[i + 1] ?? "";
    if (!/^\s/.test(line) && ESLINT_ITEM_RE.test(nextLine)) {
      eslintCurrentFile = trimmed;
    } else if (!/^\s/.test(line)) {
      eslintCurrentFile = undefined;
    }
  }

  if (issues.length === 0) {
    let title = `${gate.name} failed (exit code ${execResult.exitCode})`;
    if (execResult.timedOut) {
      title = `${gate.name} timed out`;
    } else if (execResult.aborted) {
      title = `${gate.name} aborted`;
    }

    issues.push({
      id: makeIssueId(gate.id, 0),
      source: "gate",
      severity: "error",
      title,
      detail:
        output.length > 0
          ? summarizeText(output)
          : `Command "${gate.command}" failed with exit code ${execResult.exitCode}.`,
      gateId: gate.id,
    });
  }

  return issues;
}

/** Executes Tier 1 deterministic verification gates via an {@link ExecutionSandbox}. */
export class DeterministicGateRunner {
  private readonly sandbox: ExecutionSandbox;
  private readonly eventBus?: EventBus;
  private readonly emitEvent?: VerifyEventEmitter;
  private readonly defaultTimeoutMs: number;
  private readonly maxOutputBytes?: number;

  constructor(options: DeterministicGateRunnerOptions) {
    this.sandbox = options.sandbox;
    this.eventBus = options.eventBus;
    this.emitEvent = options.emitEvent;
    this.defaultTimeoutMs =
      options.defaultTimeoutMs ?? DEFAULT_GATE_TIMEOUT_MS;
    this.maxOutputBytes = options.maxOutputBytes;
  }

  /** Runs filtered Tier 1 gates sequentially and returns structured results. */
  async runGates(
    workspaceRoot: string,
    gates: readonly VerifyGateConfig[],
    options: GateRunOptions = {},
  ): Promise<VerifyGateResult[]> {
    const mode = options.mode ?? "standard";
    const activeGates = filterGatesForMode(gates, mode);
    const results: VerifyGateResult[] = [];
    let localSeq = 0;
    const nextSeq = options.nextSeq ?? (() => localSeq++);

    for (const gate of activeGates) {
      if (options.signal?.aborted) {
        const abortedResult: VerifyGateResult = {
          gateId: gate.id,
          gateName: gate.name,
          kind: gate.kind,
          passed: false,
          durationMs: 0,
          output: "Verification aborted prior to running gate.",
          issues: [
            {
              id: makeIssueId(gate.id, 0),
              source: "gate",
              severity: "error",
              title: `${gate.name} aborted`,
              detail: "Verification aborted prior to running gate.",
              gateId: gate.id,
            },
          ],
        };
        results.push(abortedResult);
        await this.publishGateCompleted(abortedResult, options, nextSeq);
        break;
      }

      const cwd = resolveConfinedCwd(workspaceRoot, gate.cwd);
      const timeoutMs = gate.timeoutMs ?? this.defaultTimeoutMs;
      const startTime = Date.now();

      const execResult = await this.sandbox.exec(gate.command, {
        cwd,
        timeoutMs,
        signal: options.signal,
        ...(this.maxOutputBytes !== undefined
          ? { maxOutputBytes: this.maxOutputBytes }
          : {}),
      });

      const durationMs =
        execResult.durationMs >= 0
          ? execResult.durationMs
          : Math.max(0, Date.now() - startTime);
      const output = combineOutput(execResult);
      const passed =
        execResult.exitCode === 0 &&
        !execResult.timedOut &&
        !execResult.aborted;
      const issues = extractGateIssues(gate, execResult, output);

      const gateResult: VerifyGateResult = {
        gateId: gate.id,
        gateName: gate.name,
        kind: gate.kind,
        passed,
        exitCode: execResult.exitCode,
        durationMs,
        output,
        issues,
      };
      results.push(gateResult);
      await this.publishGateCompleted(gateResult, options, nextSeq);
    }

    return results;
  }

  private async publishGateCompleted(
    gateResult: VerifyGateResult,
    options: GateRunOptions,
    nextSeq: () => number,
  ): Promise<void> {
    if (!options.sessionId || (!this.eventBus && !this.emitEvent)) {
      return;
    }

    const event: VerifyGateCompletedEvent = {
      eventId: createEventId(),
      seq: nextSeq(),
      sessionId: options.sessionId,
      ...(options.runId !== undefined ? { runId: options.runId } : {}),
      timestamp: new Date().toISOString(),
      type: "verify.gate_completed",
      gateId: gateResult.gateId,
      gateName: gateResult.gateName,
      kind: gateResult.kind,
      passed: gateResult.passed,
      ...(gateResult.exitCode !== undefined
        ? { exitCode: gateResult.exitCode }
        : {}),
      durationMs: gateResult.durationMs,
      summary: gateResult.passed
        ? `${gateResult.gateName} passed`
        : `${gateResult.gateName} failed with ${gateResult.issues.length} issue(s)`,
      ...(gateResult.output.length > 0
        ? { output: summarizeText(gateResult.output, 2000) }
        : {}),
    };

    await emitVerifyEvent(event, this.eventBus, this.emitEvent);
  }
}
