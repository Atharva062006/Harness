import {
  ConfigError,
  createEventId,
  type EventBus,
  type ExecutionSandbox,
  type ProviderRegistry,
  type ReviewReport,
  type RunId,
  type SessionId,
  type VerificationIssue,
  type Verifier,
  type VerifyConfig,
  type VerifyGateConfig,
  type VerifyGateResult,
  type VerifyLoopIterationEvent,
  type VerifyMode,
  type VerifyRunResult,
  type VerifyStartedEvent,
  type WorkspaceHandle,
  type WorkspaceProvider,
} from "@harness/contracts";
import { emitVerifyEvent, type VerifyEventEmitter } from "./event-helper.js";
import {
  detectVerificationGates,
  loadVerifyConfig,
} from "./gate-detector.js";
import {
  DeterministicGateRunner,
  filterGatesForMode,
} from "./gate-runner.js";
import { IndependentReviewer } from "./reviewer.js";

/** Context passed to {@link FixIterationHandler} between failed verification iterations. */
export interface FixIterationContext {
  sessionId: SessionId;
  runId?: RunId;
  workspaceRoot: string;
  goal: string;
  iteration: number;
  maxIterations: number;
  mode: VerifyMode;
  gateResults: VerifyGateResult[];
  reviewReport?: ReviewReport;
  issues: VerificationIssue[];
  signal?: AbortSignal;
}

/** Callback invoked to fix reported verification issues before the next iteration. */
export type FixIterationHandler = (ctx: FixIterationContext) => Promise<void>;

/** Configuration options for {@link DefaultVerifier}. */
export interface DefaultVerifierOptions {
  sandbox?: ExecutionSandbox;
  sandboxFactory?: (
    workspaceRoot: string,
  ) => ExecutionSandbox | Promise<ExecutionSandbox>;
  providerRegistry?: ProviderRegistry;
  workspaceProvider?: WorkspaceProvider;
  workspaceHandle?: WorkspaceHandle;
  eventBus?: EventBus;
  emitEvent?: VerifyEventEmitter;
  fixHandler?: FixIterationHandler;
  defaultMode?: VerifyMode;
  defaultMaxIterations?: number;
  defaultRunIndependentReview?: boolean;
  gateRunner?: DeterministicGateRunner;
  reviewer?: IndependentReviewer;
}

/** Options accepted by {@link DefaultVerifier.verify}. */
export interface VerifyCallOptions {
  sessionId: SessionId;
  workspaceRoot: string;
  goal: string;
  config?: Partial<VerifyConfig>;
  signal?: AbortSignal;
  runId?: RunId;
  workspaceHandle?: WorkspaceHandle;
  fixHandler?: FixIterationHandler;
}

const DEFAULT_MAX_ITERATIONS = 3;

function summarizeTitle(message: string, severity: string): string {
  const firstLine = message.split(/\r?\n/)[0]?.trim() ?? "";
  if (firstLine.length === 0) {
    return `Review ${severity}`;
  }
  return firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine;
}

function reviewToIssues(report: ReviewReport): VerificationIssue[] {
  const issues: VerificationIssue[] = report.findings.map((finding, index) => ({
    id: `issue_review_${index + 1}`,
    source: "review",
    severity: finding.severity,
    title: summarizeTitle(finding.message, finding.severity),
    detail: finding.message,
    ...(finding.file !== undefined ? { file: finding.file } : {}),
    ...(finding.line !== undefined ? { line: finding.line } : {}),
  }));

  if (!report.passed && issues.length === 0) {
    issues.push({
      id: "issue_review_1",
      source: "review",
      severity: "error",
      title: "Independent review rejected changes",
      detail:
        report.summary.trim().length > 0
          ? report.summary
          : "Independent reviewer reported failure without specific findings.",
    });
  }

  return issues;
}

/** Default {@link Verifier} orchestrating Tier 1 gates, Tier 2 review, and the fix loop. */
export class DefaultVerifier implements Verifier {
  private readonly sandbox?: ExecutionSandbox;
  private readonly sandboxFactory?: (
    workspaceRoot: string,
  ) => ExecutionSandbox | Promise<ExecutionSandbox>;
  private readonly providerRegistry?: ProviderRegistry;
  private readonly workspaceProvider?: WorkspaceProvider;
  private readonly workspaceHandle?: WorkspaceHandle;
  private readonly eventBus?: EventBus;
  private readonly emitEvent?: VerifyEventEmitter;
  private readonly fixHandler?: FixIterationHandler;
  private readonly defaultMode: VerifyMode;
  private readonly defaultMaxIterations: number;
  private readonly defaultRunIndependentReview: boolean;
  private readonly gateRunner?: DeterministicGateRunner;
  private readonly reviewer?: IndependentReviewer;

  constructor(options: DefaultVerifierOptions = {}) {
    this.sandbox = options.sandbox;
    this.sandboxFactory = options.sandboxFactory;
    this.providerRegistry = options.providerRegistry;
    this.workspaceProvider = options.workspaceProvider;
    this.workspaceHandle = options.workspaceHandle;
    this.eventBus = options.eventBus;
    this.emitEvent = options.emitEvent;
    this.fixHandler = options.fixHandler;
    this.defaultMode = options.defaultMode ?? "standard";
    this.defaultMaxIterations =
      options.defaultMaxIterations ?? DEFAULT_MAX_ITERATIONS;
    this.defaultRunIndependentReview =
      options.defaultRunIndependentReview ?? false;
    this.gateRunner = options.gateRunner;
    this.reviewer = options.reviewer;
  }

  /** Detects applicable Tier 1 deterministic gates from workspace manifests. */
  async detectGates(workspaceRoot: string): Promise<VerifyGateConfig[]> {
    return detectVerificationGates(workspaceRoot);
  }

  /** Runs the supplied Tier 1 deterministic gates against the workspace. */
  async runGates(
    workspaceRoot: string,
    gates: readonly VerifyGateConfig[],
    signal?: AbortSignal,
  ): Promise<VerifyGateResult[]> {
    const runner = await this.resolveGateRunner(workspaceRoot);
    return runner.runGates(workspaceRoot, gates, { signal });
  }

  /** Runs the closed Write -> Verify -> Issues Found -> Fix loop up to `maxIterations`. */
  async verify(options: VerifyCallOptions): Promise<VerifyRunResult> {
    const startTime = Date.now();
    const fileConfig = await loadVerifyConfig(options.workspaceRoot);

    const mode: VerifyMode =
      options.config?.mode ?? fileConfig?.mode ?? this.defaultMode;
    const maxIterations =
      options.config?.maxIterations ??
      fileConfig?.maxIterations ??
      this.defaultMaxIterations;
    if (!Number.isInteger(maxIterations) || maxIterations < 1) {
      throw new ConfigError("maxIterations must be a positive integer", {
        details: { maxIterations },
      });
    }
    const runIndependentReview =
      options.config?.runIndependentReview ??
      fileConfig?.runIndependentReview ??
      (mode === "deep" ? true : this.defaultRunIndependentReview);
    const shouldRunReview = runIndependentReview || mode === "deep";
    const reviewModelProfileId =
      options.config?.reviewModelProfileId ?? fileConfig?.reviewModelProfileId;

    const configuredGates = options.config?.gates ?? fileConfig?.gates;
    const autoDetect =
      options.config?.autoDetectGates ??
      fileConfig?.autoDetectGates ??
      configuredGates === undefined;

    const gates: VerifyGateConfig[] = configuredGates
      ? [...configuredGates]
      : [];
    if (autoDetect) {
      const detected = await this.detectGates(options.workspaceRoot);
      const seenIds = new Set(gates.map((g) => g.id));
      for (const gate of detected) {
        if (!seenIds.has(gate.id)) {
          gates.push(gate);
        }
      }
    }

    const fixHandler = options.fixHandler ?? this.fixHandler;
    const sandbox = await this.resolveSandbox(options.workspaceRoot);
    const gateRunner =
      this.gateRunner ??
      new DeterministicGateRunner({
        sandbox,
        eventBus: this.eventBus,
        emitEvent: this.emitEvent,
      });

    const reviewer = shouldRunReview
      ? this.resolveReviewer(sandbox, options.workspaceHandle)
      : undefined;

    let seq = 0;
    const nextSeq = (): number => seq++;

    const startedEvent: VerifyStartedEvent = {
      eventId: createEventId(),
      seq: nextSeq(),
      sessionId: options.sessionId,
      ...(options.runId !== undefined ? { runId: options.runId } : {}),
      timestamp: new Date().toISOString(),
      type: "verify.started",
      goal: options.goal,
      maxIterations,
      ...(options.workspaceHandle?.id !== undefined
        ? { workspaceId: options.workspaceHandle.id }
        : this.workspaceHandle?.id !== undefined
          ? { workspaceId: this.workspaceHandle.id }
          : {}),
    };
    await emitVerifyEvent(startedEvent, this.eventBus, this.emitEvent);

    let lastGateResults: VerifyGateResult[] = [];
    let lastReviewReport: ReviewReport | undefined;
    let lastIssues: VerificationIssue[] = [];
    let completedIterations = 0;

    for (let iteration = 1; iteration <= maxIterations; iteration += 1) {
      completedIterations = iteration;
      const executedGates = filterGatesForMode(gates, mode);
      const gateById = new Map(executedGates.map((g) => [g.id, g]));

      lastGateResults = await gateRunner.runGates(options.workspaceRoot, gates, {
        mode,
        signal: options.signal,
        sessionId: options.sessionId,
        runId: options.runId,
        nextSeq,
      });

      const tier1Passed = lastGateResults.every((result) => {
        if (result.passed) {
          return true;
        }
        const gateConfig = gateById.get(result.gateId);
        return gateConfig?.required === false;
      });

      const iterationIssues: VerificationIssue[] = lastGateResults.flatMap(
        (result) => result.issues,
      );

      lastReviewReport = undefined;
      let tier2Passed = true;

      if (tier1Passed && reviewer && !options.signal?.aborted) {
        lastReviewReport = await reviewer.review({
          sessionId: options.sessionId,
          runId: options.runId,
          workspaceRoot: options.workspaceRoot,
          goal: options.goal,
          gateResults: lastGateResults,
          reviewModelProfileId,
          workspaceHandle: options.workspaceHandle,
          nextSeq,
          signal: options.signal,
        });
        tier2Passed = lastReviewReport.passed;
        iterationIssues.push(...reviewToIssues(lastReviewReport));
      }

      lastIssues = iterationIssues;
      const iterationPassed =
        tier1Passed && tier2Passed && !options.signal?.aborted;

      if (iterationPassed) {
        await this.publishLoopIteration({
          sessionId: options.sessionId,
          runId: options.runId,
          seq: nextSeq(),
          iteration,
          maxIterations,
          phase: "passed",
          passed: true,
          summary: `Verification passed on iteration ${iteration}/${maxIterations}`,
        });

        return {
          passed: true,
          mode,
          iterations: iteration,
          maxIterations,
          phase: "passed",
          gateResults: lastGateResults,
          ...(lastReviewReport !== undefined
            ? { reviewReport: lastReviewReport }
            : {}),
          issues: lastIssues,
          durationMs: Math.max(0, Date.now() - startTime),
        };
      }

      if (iteration >= maxIterations || !fixHandler || options.signal?.aborted) {
        const reason = options.signal?.aborted
          ? "Verification aborted"
          : !fixHandler
            ? `Verification failed on iteration ${iteration}/${maxIterations} with no fix handler`
            : `Verification failed after ${maxIterations} iteration(s)`;

        await this.publishLoopIteration({
          sessionId: options.sessionId,
          runId: options.runId,
          seq: nextSeq(),
          iteration,
          maxIterations,
          phase: "failed",
          passed: false,
          summary: reason,
        });

        return {
          passed: false,
          mode,
          iterations: iteration,
          maxIterations,
          phase: "failed",
          gateResults: lastGateResults,
          ...(lastReviewReport !== undefined
            ? { reviewReport: lastReviewReport }
            : {}),
          issues: lastIssues,
          durationMs: Math.max(0, Date.now() - startTime),
        };
      }

      await this.publishLoopIteration({
        sessionId: options.sessionId,
        runId: options.runId,
        seq: nextSeq(),
        iteration,
        maxIterations,
        phase: "fix",
        passed: false,
        summary: `Found ${lastIssues.length} issue(s); invoking fix handler`,
      });

      await fixHandler({
        sessionId: options.sessionId,
        runId: options.runId,
        workspaceRoot: options.workspaceRoot,
        goal: options.goal,
        iteration,
        maxIterations,
        mode,
        gateResults: lastGateResults,
        reviewReport: lastReviewReport,
        issues: lastIssues,
        signal: options.signal,
      });
    }

    return {
      passed: false,
      mode,
      iterations: completedIterations,
      maxIterations,
      phase: "failed",
      gateResults: lastGateResults,
      ...(lastReviewReport !== undefined
        ? { reviewReport: lastReviewReport }
        : {}),
      issues: lastIssues,
      durationMs: Math.max(0, Date.now() - startTime),
    };
  }

  private async resolveSandbox(
    workspaceRoot: string,
  ): Promise<ExecutionSandbox> {
    if (this.sandbox) {
      return this.sandbox;
    }
    if (this.sandboxFactory) {
      return this.sandboxFactory(workspaceRoot);
    }
    throw new ConfigError(
      "DefaultVerifier requires either sandbox or sandboxFactory",
    );
  }

  private async resolveGateRunner(
    workspaceRoot: string,
  ): Promise<DeterministicGateRunner> {
    if (this.gateRunner) {
      return this.gateRunner;
    }
    const sandbox = await this.resolveSandbox(workspaceRoot);
    return new DeterministicGateRunner({
      sandbox,
      eventBus: this.eventBus,
      emitEvent: this.emitEvent,
    });
  }

  private resolveReviewer(
    sandbox: ExecutionSandbox,
    workspaceHandle?: WorkspaceHandle,
  ): IndependentReviewer {
    if (this.reviewer) {
      return this.reviewer;
    }
    if (!this.providerRegistry) {
      throw new ConfigError(
        "Independent review requires a ProviderRegistry or reviewer instance",
      );
    }
    return new IndependentReviewer({
      providerRegistry: this.providerRegistry,
      sandbox,
      workspaceProvider: this.workspaceProvider,
      workspaceHandle: workspaceHandle ?? this.workspaceHandle,
      eventBus: this.eventBus,
      emitEvent: this.emitEvent,
    });
  }

  private async publishLoopIteration(params: {
    sessionId: SessionId;
    runId?: RunId;
    seq: number;
    iteration: number;
    maxIterations: number;
    phase: VerifyLoopIterationEvent["phase"];
    passed: boolean;
    summary: string;
  }): Promise<void> {
    if (!this.eventBus && !this.emitEvent) {
      return;
    }
    const event: VerifyLoopIterationEvent = {
      eventId: createEventId(),
      seq: params.seq,
      sessionId: params.sessionId,
      ...(params.runId !== undefined ? { runId: params.runId } : {}),
      timestamp: new Date().toISOString(),
      type: "verify.loop_iteration",
      iteration: params.iteration,
      maxIterations: params.maxIterations,
      phase: params.phase,
      passed: params.passed,
      summary: params.summary,
    };
    await emitVerifyEvent(event, this.eventBus, this.emitEvent);
  }
}
