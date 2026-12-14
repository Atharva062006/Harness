/**
 * `@harness/server` — Runtime composition root, protocol router, and local HTTP/SSE/WebSocket daemon.
 */

export {
  createHarnessRuntime,
  type HarnessRuntime,
  type HarnessRuntimeOptions,
} from "./composition.js";
export {
  createHarnessServer,
  HarnessServer,
  type HarnessServerAddress,
  type HarnessServerOptions,
} from "./http-server.js";
export {
  PermissionPromptBroker,
  type PermissionPromptBrokerOptions,
  type PermissionPromptListener,
  type PermissionPromptOutcome,
} from "./permission-broker.js";
export { HarnessCommandRouter } from "./protocol-router.js";
export {
  buildProvidersConfigResponse,
  deleteProviderProfile,
  getSessionTraceRecords,
  getSessionWorkspaceDiff,
  redactModelProfile,
  updateProviderRouting,
  upsertProviderProfile,
} from "./web-helpers.js";
