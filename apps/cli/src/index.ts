/**
 * `@harness/cli` — Streaming CLI REPL, slash command handlers, and WebSocket protocol client.
 */

export {
  deriveHttpUrl,
  WsHarnessClient,
  type HealthStatus,
  type WsHarnessClientOptions,
} from "./client.js";
export {
  executeSlashCommand,
  formatHelpText,
  parseSlashCommand,
  type ParsedSlashCommand,
  type SlashCommandContext,
  type SlashCommandResult,
} from "./commands.js";
export {
  TerminalRenderer,
  type TerminalRendererOptions,
} from "./renderer.js";
export {
  formatCliHelp,
  parseCliArgs,
  runCliRepl,
  type CliOptions,
  type RunCliOptions,
} from "./repl.js";
