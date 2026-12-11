import { z } from "zod";
import {
  ReviewFindingSchema,
  ReviewSeveritySchema,
  VerifyGateKindSchema,
  VerifyLoopPhaseSchema,
} from "./events.js";
import {
  GateIdSchema,
  SubagentIdSchema,
  type SessionId,
} from "./ids.js";

/** Zod schema for verification depth modes. */
export const VerifyModeSchema = z.enum(["quick", "standard", "deep"]);

/** Verification execution intensity mode. */
export type VerifyMode = z.infer<typeof VerifyModeSchema>;

/** Zod schema validating configuration for an individual Tier 1 deterministic gate. */
export const VerifyGateConfigSchema = z.object({
  id: GateIdSchema,
  name: z.string().min(1),
  kind: VerifyGateKindSchema,
  command: z.string().min(1),
  cwd: z.string().min(1).optional(),
  timeoutMs: z.number().int().positive().optional(),
  required: z.boolean().optional(),
  enabled: z.boolean().optional(),
});

/** Configuration for an individual Tier 1 deterministic verification gate. */
export type VerifyGateConfig = z.infer<typeof VerifyGateConfigSchema>;

/** Zod schema validating configuration for an explicit `/verify` verification loop run. */
export const VerifyConfigSchema = z.object({
  mode: VerifyModeSchema.optional(),
  maxIterations: z.number().int().positive(),
  gates: z.array(VerifyGateConfigSchema),
  runIndependentReview: z.boolean(),
  reviewModelProfileId: z.string().min(1).optional(),
  autoDetectGates: z.boolean().optional(),
});

/** Configuration governing an explicit `/verify` verification loop run. */
export type VerifyConfig = z.infer<typeof VerifyConfigSchema>;

/** Zod schema validating normalized issues raised by deterministic gates or independent review. */
export const VerificationIssueSchema = z.object({
  id: z.string().min(1),
  source: z.enum(["gate", "review"]),
  severity: ReviewSeveritySchema,
  title: z.string().min(1),
  detail: z.string(),
  file: z.string().optional(),
  line: z.number().int().positive().optional(),
  gateId: GateIdSchema.optional(),
  suggestion: z.string().optional(),
});

/** Normalized issue raised by either a Tier 1 deterministic gate or Tier 2 review. */
export type VerificationIssue = z.infer<typeof VerificationIssueSchema>;

/** Zod schema validating the execution outcome of a single Tier 1 gate. */
export const VerifyGateResultSchema = z.object({
  gateId: GateIdSchema,
  gateName: z.string().min(1),
  kind: VerifyGateKindSchema,
  passed: z.boolean(),
  exitCode: z.number().int().optional(),
  durationMs: z.number().nonnegative(),
  output: z.string(),
  issues: z.array(VerificationIssueSchema),
});

/** Execution outcome of a single Tier 1 deterministic verification gate. */
export type VerifyGateResult = z.infer<typeof VerifyGateResultSchema>;

/** Zod schema validating the Tier 2 independent reviewer subagent verdict. */
export const ReviewReportSchema = z.object({
  passed: z.boolean(),
  summary: z.string(),
  findings: z.array(ReviewFindingSchema),
  reviewerSubagentId: SubagentIdSchema.optional(),
  durationMs: z.number().nonnegative(),
});

/** Structured verdict produced by the Tier 2 independent reviewer subagent. */
export type ReviewReport = z.infer<typeof ReviewReportSchema>;

/** Zod schema validating the aggregate result of a verification loop run. */
export const VerifyRunResultSchema = z.object({
  passed: z.boolean(),
  mode: VerifyModeSchema,
  iterations: z.number().int().nonnegative(),
  maxIterations: z.number().int().positive(),
  phase: VerifyLoopPhaseSchema,
  gateResults: z.array(VerifyGateResultSchema),
  reviewReport: ReviewReportSchema.optional(),
  issues: z.array(VerificationIssueSchema),
  durationMs: z.number().nonnegative(),
});

/** Aggregate result emitted at the completion of a verification loop run. */
export type VerifyRunResult = z.infer<typeof VerifyRunResultSchema>;

/**
 * Verification orchestrator implementing the Trust Pyramid (Tier 1 deterministic
 * gates and Tier 2 independent reviewer loop).
 */
export interface Verifier {
  /**
   * Inspects the workspace stack and config files to auto-detect applicable gates.
   *
   * @param workspaceRoot - Absolute path to the workspace directory.
   * @returns Discovered gate configurations in recommended execution order.
   */
  detectGates(workspaceRoot: string): Promise<VerifyGateConfig[]>;

  /**
   * Executes a list of Tier 1 deterministic gates against the workspace.
   *
   * @param workspaceRoot - Absolute path to the workspace directory.
   * @param gates - Gate configurations to execute.
   * @param signal - Optional cancellation signal.
   * @returns Results for each executed gate.
   */
  runGates(
    workspaceRoot: string,
    gates: readonly VerifyGateConfig[],
    signal?: AbortSignal,
  ): Promise<VerifyGateResult[]>;

  /**
   * Runs the full verification state machine (gates, review, and optional fix loop).
   *
   * @param options - Session context, workspace root, task goal, and config overrides.
   * @returns Final aggregate verification result.
   */
  verify(options: {
    sessionId: SessionId;
    workspaceRoot: string;
    goal: string;
    config?: Partial<VerifyConfig>;
    signal?: AbortSignal;
  }): Promise<VerifyRunResult>;
}
