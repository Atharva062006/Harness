/**
 * `@harness/verifier` — Stack gate detection, deterministic Tier 1 gate execution,
 * Tier 2 fresh-context independent reviewer, and Write -> Verify -> Fix loop.
 */

export { type VerifyEventEmitter } from "./event-helper.js";
export {
  VerifyFileConfigSchema,
  detectVerificationGates,
  loadVerifyConfig,
  type VerifyFileConfig,
} from "./gate-detector.js";
export {
  DeterministicGateRunner,
  extractGateIssues,
  filterGatesForMode,
  type DeterministicGateRunnerOptions,
  type GateRunOptions,
} from "./gate-runner.js";
export {
  IndependentReviewer,
  parseReviewResponse,
  type IndependentReviewInput,
  type IndependentReviewerOptions,
} from "./reviewer.js";
export {
  DefaultVerifier,
  type DefaultVerifierOptions,
  type FixIterationContext,
  type FixIterationHandler,
  type VerifyCallOptions,
} from "./verification-loop.js";
