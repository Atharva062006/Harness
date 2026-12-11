import { z } from "zod";
import {
  ReviewFindingSchema,
  createEventId,
  createId,
  createSubagentId,
  type CanonicalMessage,
  type EventBus,
  type ExecutionSandbox,
  type ProviderRegistry,
  type ReviewReport,
  type RunId,
  type SessionId,
  type VerifyGateResult,
  type VerifyReviewCompletedEvent,
  type WorkspaceHandle,
  type WorkspaceProvider,
} from "@harness/contracts";
import { emitVerifyEvent, type VerifyEventEmitter } from "./event-helper.js";

const RawReviewPayloadSchema = z.object({
  passed: z.boolean(),
  summary: z.string(),
  findings: z.array(ReviewFindingSchema).default([]),
});

const DEFAULT_MAX_DIFF_CHARS = 24_000;
const DEFAULT_MAX_GATE_OUTPUT_CHARS = 1_500;

const REVIEWER_SYSTEM_PROMPT = [
  "You are an independent Tier 2 code reviewer with fresh context.",
  "Inspect the task goal, Tier 1 deterministic gate summaries, and git diff.",
  "Check for bugs, regressions, edge cases, security issues, and missing tests.",
  "Respond with ONLY valid JSON matching:",
  '{ "passed": boolean, "summary": string, "findings": [{ "severity": "error" | "warning" | "info", "message": string, "file"?: string, "line"?: number }] }',
].join("\n");

/** Configuration options for {@link IndependentReviewer}. */
export interface IndependentReviewerOptions {
  providerRegistry: ProviderRegistry;
  sandbox?: ExecutionSandbox;
  workspaceProvider?: WorkspaceProvider;
  workspaceHandle?: WorkspaceHandle;
  eventBus?: EventBus;
  emitEvent?: VerifyEventEmitter;
  maxDiffChars?: number;
  maxGateOutputChars?: number;
}

/** Input payload for a single Tier 2 independent review pass. */
export interface IndependentReviewInput {
  sessionId: SessionId;
  runId?: RunId;
  workspaceRoot: string;
  goal: string;
  gateResults: readonly VerifyGateResult[];
  reviewModelProfileId?: string;
  workspaceHandle?: WorkspaceHandle;
  nextSeq?: () => number;
  signal?: AbortSignal;
}

function extractTextFromMessage(message: CanonicalMessage): string {
  return message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

function stripMarkdownFences(text: string): string {
  const fenced = /```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/i.exec(text);
  if (fenced?.[1] !== undefined) {
    return fenced[1].trim();
  }
  return text
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
}

function extractJsonObjectCandidate(text: string): string {
  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return text.slice(firstBrace, lastBrace + 1);
  }
  return text;
}

/** Parses and Zod-validates raw reviewer model text into a structured review payload. */
export function parseReviewResponse(
  rawText: string,
): Omit<ReviewReport, "reviewerSubagentId" | "durationMs"> {
  const stripped = stripMarkdownFences(rawText.trim());
  if (stripped.length === 0) {
    return {
      passed: false,
      summary: "Independent reviewer returned an empty response.",
      findings: [
        {
          severity: "error",
          message: "Malformed reviewer output: response was empty.",
        },
      ],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped);
  } catch {
    try {
      parsed = JSON.parse(extractJsonObjectCandidate(stripped));
    } catch {
      return {
        passed: false,
        summary: "Independent reviewer returned invalid JSON.",
        findings: [
          {
            severity: "error",
            message: `Malformed reviewer output: invalid JSON (${stripped.slice(0, 200)})`,
          },
        ],
      };
    }
  }

  const validated = RawReviewPayloadSchema.safeParse(parsed);
  if (!validated.success) {
    return {
      passed: false,
      summary: "Independent reviewer JSON failed schema validation.",
      findings: [
        {
          severity: "error",
          message: `Malformed reviewer output: ${validated.error.issues.map((i) => i.message).join("; ")}`,
        },
      ],
    };
  }

  return validated.data;
}

function truncateBounded(text: string, maxChars: number, label: string): string {
  if (text.length <= maxChars) {
    return text;
  }
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n... [${label} truncated: ${omitted} chars omitted]`;
}

function formatReviewPrompt(
  goal: string,
  gateResults: readonly VerifyGateResult[],
  diff: string,
  maxGateOutputChars: number,
): string {
  const gateSection =
    gateResults.length === 0
      ? "(no Tier 1 gates ran)"
      : gateResults
          .map((gate) => {
            const status = gate.passed ? "PASSED" : "FAILED";
            const output = gate.output.trim()
              ? truncateBounded(gate.output.trim(), maxGateOutputChars, "output")
              : "(no output)";
            return `- ${gate.gateName} [${gate.kind}]: ${status} (exit=${gate.exitCode ?? "n/a"}, ${gate.durationMs}ms)\n${output}`;
          })
          .join("\n\n");

  return [
    `## Task Goal\n${goal}`,
    `## Tier 1 Gate Summaries\n${gateSection}`,
    `## Workspace Changes\n${diff}`,
  ].join("\n\n");
}

/** Tier 2 fresh-context reviewer subagent auditing diffs and Tier 1 gate outcomes. */
export class IndependentReviewer {
  private readonly providerRegistry: ProviderRegistry;
  private readonly sandbox?: ExecutionSandbox;
  private readonly workspaceProvider?: WorkspaceProvider;
  private readonly workspaceHandle?: WorkspaceHandle;
  private readonly eventBus?: EventBus;
  private readonly emitEvent?: VerifyEventEmitter;
  private readonly maxDiffChars: number;
  private readonly maxGateOutputChars: number;

  constructor(options: IndependentReviewerOptions) {
    this.providerRegistry = options.providerRegistry;
    this.sandbox = options.sandbox;
    this.workspaceProvider = options.workspaceProvider;
    this.workspaceHandle = options.workspaceHandle;
    this.eventBus = options.eventBus;
    this.emitEvent = options.emitEvent;
    this.maxDiffChars = options.maxDiffChars ?? DEFAULT_MAX_DIFF_CHARS;
    this.maxGateOutputChars =
      options.maxGateOutputChars ?? DEFAULT_MAX_GATE_OUTPUT_CHARS;
  }

  /** Runs a single-turn fresh-context review and emits `verify.review_completed`. */
  async review(input: IndependentReviewInput): Promise<ReviewReport> {
    const startTime = Date.now();
    const reviewerSubagentId = createSubagentId();
    const rawDiff = await this.collectDiff(input);
    const boundedDiff = truncateBounded(rawDiff, this.maxDiffChars, "diff");

    const prompt = formatReviewPrompt(
      input.goal,
      input.gateResults,
      boundedDiff,
      this.maxGateOutputChars,
    );

    const adapter = input.reviewModelProfileId
      ? await this.providerRegistry.getAdapter(input.reviewModelProfileId)
      : await this.providerRegistry.getAdapterForRole("reviewer");

    const userMessage: CanonicalMessage = {
      id: createId("msg"),
      role: "user",
      parts: [{ type: "text", text: prompt }],
      createdAt: new Date().toISOString(),
    };

    const response = await adapter.generate({
      role: "reviewer",
      system: REVIEWER_SYSTEM_PROMPT,
      messages: [userMessage],
      temperature: 0,
      signal: input.signal,
    });

    const parsed = parseReviewResponse(extractTextFromMessage(response.message));
    const durationMs = Math.max(0, Date.now() - startTime);

    const report: ReviewReport = {
      passed: parsed.passed,
      summary: parsed.summary,
      findings: parsed.findings,
      reviewerSubagentId,
      durationMs,
    };

    await this.publishReviewCompleted(report, input);
    return report;
  }

  private async collectDiff(input: IndependentReviewInput): Promise<string> {
    const handle = input.workspaceHandle ?? this.workspaceHandle;
    if (this.workspaceProvider && handle) {
      const diff = await this.workspaceProvider.diff(handle);
      if (diff.trim().length > 0) {
        return diff;
      }
    }

    if (this.sandbox) {
      const diffResult = await this.sandbox.exec("git diff HEAD", {
        cwd: input.workspaceRoot,
        signal: input.signal,
      });
      if (diffResult.exitCode === 0 && diffResult.stdout.trim().length > 0) {
        return diffResult.stdout;
      }

      const statusResult = await this.sandbox.exec("git status --short", {
        cwd: input.workspaceRoot,
        signal: input.signal,
      });
      if (
        statusResult.exitCode === 0 &&
        statusResult.stdout.trim().length > 0
      ) {
        return `Git status:\n${statusResult.stdout.trim()}`;
      }

      return "(no changes detected)";
    }

    return "(diff unavailable)";
  }

  private async publishReviewCompleted(
    report: ReviewReport,
    input: IndependentReviewInput,
  ): Promise<void> {
    if (!this.eventBus && !this.emitEvent) {
      return;
    }

    const event: VerifyReviewCompletedEvent = {
      eventId: createEventId(),
      seq: input.nextSeq ? input.nextSeq() : 0,
      sessionId: input.sessionId,
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(report.reviewerSubagentId !== undefined
        ? { subagentId: report.reviewerSubagentId }
        : {}),
      timestamp: new Date().toISOString(),
      type: "verify.review_completed",
      passed: report.passed,
      ...(report.reviewerSubagentId !== undefined
        ? { reviewerSubagentId: report.reviewerSubagentId }
        : {}),
      summary: report.summary,
      issuesCount: report.findings.length,
      findings: report.findings,
    };

    await emitVerifyEvent(event, this.eventBus, this.emitEvent);
  }
}
