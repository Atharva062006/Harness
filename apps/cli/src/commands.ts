import path from "node:path";
import {
  AgentRoleSchema,
  ProviderKindSchema,
  SandboxModeSchema,
  VerifyModeSchema,
  type AgentRole,
  type ApiKeySource,
  type MetricsSummary,
  type ModelConfig,
  type ProviderKind,
  type SandboxMode,
  type SessionId,
  type VerifyMode,
} from "@harness/contracts";
import {
  type FileConfigStore,
  type HarnessProvidersConfig,
} from "@harness/providers";
import type { HarnessRuntime } from "@harness/server";
import { z } from "zod";
import type { WsHarnessClient } from "./client.js";

/** Discriminated union of parsed CLI slash commands. */
export type ParsedSlashCommand =
  | { readonly type: "help" }
  | { readonly type: "auth"; readonly subcommand: "interactive" }
  | { readonly type: "auth"; readonly subcommand: "list" }
  | {
      readonly type: "auth";
      readonly subcommand: "set";
      readonly id: string;
      readonly provider: ProviderKind;
      readonly model: string;
      readonly keyOrEnv?: string;
      readonly baseUrl?: string;
    }
  | { readonly type: "model"; readonly subcommand: "list" }
  | {
      readonly type: "model";
      readonly subcommand: "use";
      readonly profileId: string;
    }
  | {
      readonly type: "model";
      readonly subcommand: "role";
      readonly role: AgentRole;
      readonly profileId: string;
    }
  | {
      readonly type: "verify";
      readonly mode?: VerifyMode;
      readonly goal?: string;
    }
  | { readonly type: "sandbox"; readonly action: "status" }
  | {
      readonly type: "sandbox";
      readonly action: "set";
      readonly mode: SandboxMode;
    }
  | {
      readonly type: "trace";
      readonly view: "all" | "metrics" | "path";
    }
  | { readonly type: "compact" }
  | { readonly type: "abort"; readonly reason?: string }
  | { readonly type: "new"; readonly title?: string }
  | { readonly type: "exit" }
  | {
      readonly type: "invalid";
      readonly command: string;
      readonly message: string;
    };

/** Execution context passed to {@link executeSlashCommand}. */
export interface SlashCommandContext {
  readonly client: WsHarnessClient;
  readonly configStore: FileConfigStore;
  readonly sessionId: SessionId;
  readonly setSessionId: (sessionId: SessionId) => void;
  readonly workspaceRoot: string;
  readonly dataDir: string;
  readonly runtime?: HarnessRuntime;
  readonly prompt?: (question: string) => Promise<string | null>;
}

/** Result returned by {@link executeSlashCommand}. */
export interface SlashCommandResult {
  readonly output: string;
  readonly exit?: boolean;
}

const UrlSchema = z.string().url();

function tokenizeArgs(
  raw: string,
): { readonly ok: true; readonly tokens: string[] } | { readonly ok: false; readonly error: string } {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === undefined) {
      continue;
    }

    if (escaped) {
      current += ch;
      escaped = false;
      inToken = true;
      continue;
    }

    if (ch === "\\" && quote !== "'") {
      escaped = true;
      inToken = true;
      continue;
    }

    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      inToken = true;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (escaped) {
    current += "\\";
  }
  if (quote !== null) {
    return { ok: false, error: "Unterminated quoted string in command" };
  }
  if (inToken) {
    tokens.push(current);
  }
  return { ok: true, tokens };
}

function parseAuthCommand(args: readonly string[]): ParsedSlashCommand {
  const sub = args[0];
  if (sub === undefined) {
    return { type: "auth", subcommand: "interactive" };
  }
  if (sub === "list") {
    if (args.length > 1) {
      return { type: "invalid", command: "/auth", message: "Usage: /auth list" };
    }
    return { type: "auth", subcommand: "list" };
  }
  if (sub !== "set") {
    return {
      type: "invalid",
      command: "/auth",
      message: "Usage: /auth [list | set <id> <provider> <model> [envOrInlineKey] [--base-url <url>]]",
    };
  }

  const positional: string[] = [];
  let baseUrl: string | undefined;
  for (let i = 1; i < args.length; i += 1) {
    const token = args[i];
    if (token === undefined) {
      continue;
    }
    if (token === "--base-url") {
      const next = args[i + 1];
      if (next === undefined) {
        return {
          type: "invalid",
          command: "/auth",
          message: "Missing value for --base-url",
        };
      }
      baseUrl = next;
      i += 1;
      continue;
    }
    if (token.startsWith("--base-url=")) {
      baseUrl = token.slice("--base-url=".length);
      continue;
    }
    if (token.startsWith("--")) {
      return {
        type: "invalid",
        command: "/auth",
        message: `Unknown option: ${token}`,
      };
    }
    positional.push(token);
  }

  const [id, providerRaw, model, keyOrEnv, extra] = positional;
  if (id === undefined || providerRaw === undefined || model === undefined || extra !== undefined) {
    return {
      type: "invalid",
      command: "/auth",
      message: "Usage: /auth set <id> <provider> <model> [envOrInlineKey] [--base-url <url>]",
    };
  }

  const provider = ProviderKindSchema.safeParse(providerRaw);
  if (!provider.success) {
    return {
      type: "invalid",
      command: "/auth",
      message: `Invalid provider "${providerRaw}". Expected one of: ${ProviderKindSchema.options.join(", ")}`,
    };
  }

  if (baseUrl !== undefined && !UrlSchema.safeParse(baseUrl).success) {
    return {
      type: "invalid",
      command: "/auth",
      message: `Invalid --base-url "${baseUrl}". Expected a valid URL.`,
    };
  }

  return {
    type: "auth",
    subcommand: "set",
    id,
    provider: provider.data,
    model,
    ...(keyOrEnv !== undefined ? { keyOrEnv } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
  };
}

function parseModelCommand(args: readonly string[]): ParsedSlashCommand {
  const sub = args[0];
  if (sub === undefined || sub === "list") {
    if (args.length > 1) {
      return { type: "invalid", command: "/model", message: "Usage: /model list" };
    }
    return { type: "model", subcommand: "list" };
  }
  if (sub === "use") {
    const profileId = args[1];
    if (profileId === undefined || args.length !== 2) {
      return { type: "invalid", command: "/model", message: "Usage: /model use <profileId>" };
    }
    return { type: "model", subcommand: "use", profileId };
  }
  if (sub === "role") {
    const roleRaw = args[1];
    const profileId = args[2];
    if (roleRaw === undefined || profileId === undefined || args.length !== 3) {
      return {
        type: "invalid",
        command: "/model",
        message: "Usage: /model role <agentRole> <profileId>",
      };
    }
    const role = AgentRoleSchema.safeParse(roleRaw);
    if (!role.success) {
      return {
        type: "invalid",
        command: "/model",
        message: `Invalid role "${roleRaw}". Expected one of: ${AgentRoleSchema.options.join(", ")}`,
      };
    }
    return { type: "model", subcommand: "role", role: role.data, profileId };
  }
  return {
    type: "invalid",
    command: "/model",
    message: "Usage: /model [list | use <profileId> | role <agentRole> <profileId>]",
  };
}

/** Parses a REPL input line starting with `/` into a {@link ParsedSlashCommand}, or `null` for plain prompts. */
export function parseSlashCommand(input: string): ParsedSlashCommand | null {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/")) {
    return null;
  }

  const tokenized = tokenizeArgs(trimmed);
  if (!tokenized.ok) {
    return {
      type: "invalid",
      command: trimmed.split(/\s+/, 1)[0] ?? "/",
      message: tokenized.error,
    };
  }

  const [cmdRaw, ...args] = tokenized.tokens;
  if (cmdRaw === undefined || cmdRaw === "/") {
    return {
      type: "invalid",
      command: "/",
      message: "Empty command. Type /help for available commands.",
    };
  }

  const cmd = cmdRaw.toLowerCase();
  switch (cmd) {
    case "/help":
      return { type: "help" };
    case "/auth":
      return parseAuthCommand(args);
    case "/model":
      return parseModelCommand(args);
    case "/verify": {
      const first = args[0];
      if (first !== undefined) {
        const modeParsed = VerifyModeSchema.safeParse(first);
        if (modeParsed.success) {
          const goal = args.slice(1).join(" ").trim();
          return {
            type: "verify",
            mode: modeParsed.data,
            ...(goal.length > 0 ? { goal } : {}),
          };
        }
      }
      const goal = args.join(" ").trim();
      return {
        type: "verify",
        ...(goal.length > 0 ? { goal } : {}),
      };
    }
    case "/sandbox": {
      const arg = args[0];
      if (arg === undefined || arg === "status") {
        if (args.length > 1) {
          return {
            type: "invalid",
            command: "/sandbox",
            message: "Usage: /sandbox [status|local|docker]",
          };
        }
        return { type: "sandbox", action: "status" };
      }
      const mode = SandboxModeSchema.safeParse(arg);
      if (!mode.success || args.length > 1) {
        return {
          type: "invalid",
          command: "/sandbox",
          message: "Usage: /sandbox [status|local|docker]",
        };
      }
      return { type: "sandbox", action: "set", mode: mode.data };
    }
    case "/trace": {
      const view = args[0];
      if (view === undefined) {
        return { type: "trace", view: "all" };
      }
      if ((view === "metrics" || view === "path") && args.length === 1) {
        return { type: "trace", view };
      }
      return {
        type: "invalid",
        command: "/trace",
        message: "Usage: /trace [metrics|path]",
      };
    }
    case "/compact":
      return args.length === 0
        ? { type: "compact" }
        : { type: "invalid", command: "/compact", message: "Usage: /compact" };
    case "/abort": {
      const reason = args.join(" ").trim();
      return {
        type: "abort",
        ...(reason.length > 0 ? { reason } : {}),
      };
    }
    case "/new":
    case "/clear": {
      const title = args.join(" ").trim();
      return {
        type: "new",
        ...(title.length > 0 ? { title } : {}),
      };
    }
    case "/exit":
    case "/quit":
      return { type: "exit" };
    default:
      return {
        type: "invalid",
        command: cmdRaw,
        message: `Unknown command: ${cmdRaw}. Type /help for available commands.`,
      };
  }
}

/** Returns formatted help text listing all supported REPL slash commands. */
export function formatHelpText(): string {
  return [
    "Available commands:",
    "  /help                                               Show this help",
    "  /auth [list | set <id> <provider> <model> [key] [--base-url <url>]]",
    "                                                      Manage BYOK provider profiles",
    "  /model [list | use <id> | role <role> <id>]         Inspect or update model routing",
    "  /verify [quick|standard|deep] [goal...]             Run verification loop",
    "  /sandbox [status|local|docker]                      Inspect or change sandbox mode",
    "  /trace [metrics|path]                               Show session metrics and trace JSONL path",
    "  /compact                                            Compact session conversation history",
    "  /abort [reason]                                     Abort active turn or verification run",
    "  /new [title] | /clear [title]                       Start and switch to a new session",
    "  /exit | /quit                                       Exit the CLI",
  ].join("\n");
}

function parseApiKeyInput(raw?: string): ApiKeySource | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (trimmed.startsWith("env:")) {
    const envVar = trimmed.slice("env:".length).trim();
    return envVar.length > 0 ? { type: "env", envVar } : undefined;
  }
  if (trimmed.startsWith("inline:")) {
    const value = trimmed.slice("inline:".length).trim();
    return value.length > 0 ? { type: "inline", value } : undefined;
  }
  if (/^[A-Z][A-Z0-9_]*$/.test(trimmed)) {
    return { type: "env", envVar: trimmed };
  }
  return { type: "inline", value: trimmed };
}

function describeApiKey(apiKey?: ApiKeySource): string {
  if (apiKey === undefined) {
    return "default env fallback";
  }
  return apiKey.type === "env" ? `env:${apiKey.envVar}` : "inline (***)";
}

async function upsertAuthProfile(
  configStore: FileConfigStore,
  input: {
    readonly id: string;
    readonly provider: ProviderKind;
    readonly model: string;
    readonly keyOrEnv?: string;
    readonly baseUrl?: string;
  },
): Promise<HarnessProvidersConfig> {
  const existing = await configStore.readOrNull();
  const apiKey = parseApiKeyInput(input.keyOrEnv);
  const nextProfile: ModelConfig = {
    id: input.id,
    provider: input.provider,
    model: input.model,
    ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
    ...(apiKey !== undefined ? { apiKey } : {}),
  };

  const profiles = existing ? [...existing.profiles] : [];
  const index = profiles.findIndex((profile) => profile.id === input.id);
  if (index >= 0) {
    profiles[index] = nextProfile;
  } else {
    profiles.push(nextProfile);
  }

  const defaultProfileId =
    existing !== null && profiles.some((p) => p.id === existing.routing.defaultProfileId)
      ? existing.routing.defaultProfileId
      : input.id;

  const updated: HarnessProvidersConfig = {
    profiles,
    routing: {
      defaultProfileId,
      ...(existing?.routing.roles !== undefined ? { roles: existing.routing.roles } : {}),
    },
  };

  await configStore.write(updated);
  return updated;
}

function formatProfilesList(config: HarnessProvidersConfig | null, filePath: string): string {
  if (config === null || config.profiles.length === 0) {
    return `No profiles configured in ${filePath}. Use /auth set <id> <provider> <model> [envOrInlineKey].`;
  }

  const lines = [`Config: ${filePath}`, `Default profile: ${config.routing.defaultProfileId}`];
  const roleEntries = Object.entries(config.routing.roles ?? {});
  if (roleEntries.length > 0) {
    lines.push(
      `Role routing: ${roleEntries.map(([role, id]) => `${role}=${id}`).join(", ")}`,
    );
  }
  lines.push("Profiles:");
  for (const profile of config.profiles) {
    const marker = profile.id === config.routing.defaultProfileId ? "*" : " ";
    const endpoint = profile.baseUrl !== undefined ? ` baseUrl=${profile.baseUrl}` : "";
    lines.push(
      `  ${marker} ${profile.id}: ${profile.provider}/${profile.model} (${describeApiKey(profile.apiKey)})${endpoint}`,
    );
  }
  return lines.join("\n");
}

function formatMetrics(metrics: MetricsSummary): string {
  const lines = [
    `Session metrics (${metrics.sessionId}):`,
    `  LLM calls: ${metrics.totalLlmCalls} | Tool calls: ${metrics.totalToolCalls} (failed: ${metrics.failedToolCalls})`,
    `  Verify runs: ${metrics.verifyRuns} | Compactions: ${metrics.compactionCount} | Duration: ${metrics.totalDurationMs}ms`,
    `  Tokens: in=${metrics.tokens.inputTokens} out=${metrics.tokens.outputTokens} cacheRead=${metrics.tokens.cacheReadTokens} cacheWrite=${metrics.tokens.cacheWriteTokens} total=${metrics.tokens.totalTokens}`,
    `  Estimated cost: $${metrics.tokens.estimatedCostUsd.toFixed(6)}`,
  ];

  const roles = Object.entries(metrics.byRole);
  if (roles.length > 0) {
    lines.push("  By role:");
    for (const [role, stats] of roles) {
      lines.push(
        `    ${role}: calls=${stats.llmCalls} tokens=${stats.tokens.totalTokens} cost=$${stats.tokens.estimatedCostUsd.toFixed(6)}`,
      );
    }
  }
  return lines.join("\n");
}

async function reloadLiveProviders(ctx: SlashCommandContext): Promise<void> {
  if (ctx.runtime !== undefined) {
    await ctx.runtime.reloadProviders();
    return;
  }
  await ctx.client.reloadProviders();
}

async function handleInteractiveAuth(ctx: SlashCommandContext): Promise<SlashCommandResult> {
  if (ctx.prompt === undefined) {
    return {
      output:
        "Interactive /auth requires a prompt callback. Usage: /auth set <id> <provider> <model> [envOrInlineKey] [--base-url <url>]",
    };
  }

  const idRaw = await ctx.prompt("Profile ID [default]: ");
  if (idRaw === null) {
    return { output: "Cancelled /auth setup." };
  }
  const id = idRaw.trim() || "default";

  const providerRaw = await ctx.prompt(
    `Provider (${ProviderKindSchema.options.join(" | ")}) [openai]: `,
  );
  if (providerRaw === null) {
    return { output: "Cancelled /auth setup." };
  }
  const providerValue = providerRaw.trim() || "openai";
  const provider = ProviderKindSchema.safeParse(providerValue);
  if (!provider.success) {
    return { output: `Invalid provider "${providerValue}".` };
  }

  const modelRaw = await ctx.prompt("Model ID: ");
  if (modelRaw === null) {
    return { output: "Cancelled /auth setup." };
  }
  const model = modelRaw.trim();
  if (model.length === 0) {
    return { output: "Model ID is required." };
  }

  const baseUrlRaw = await ctx.prompt("Base URL (optional, Enter to skip): ");
  if (baseUrlRaw === null) {
    return { output: "Cancelled /auth setup." };
  }
  const baseUrl = baseUrlRaw.trim() || undefined;
  if (baseUrl !== undefined && !UrlSchema.safeParse(baseUrl).success) {
    return { output: `Invalid base URL "${baseUrl}".` };
  }

  const keyRaw = await ctx.prompt("API key or env var name (optional, Enter for default): ");
  if (keyRaw === null) {
    return { output: "Cancelled /auth setup." };
  }
  const keyOrEnv = keyRaw.trim() || undefined;

  await upsertAuthProfile(ctx.configStore, {
    id,
    provider: provider.data,
    model,
    ...(keyOrEnv !== undefined ? { keyOrEnv } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
  });
  await reloadLiveProviders(ctx);

  return {
    output: `Saved profile "${id}" (${provider.data}/${model}) to ${ctx.configStore.filePath}.`,
  };
}

/** Executes a parsed slash command against the harness client, config store, or runtime. */
export async function executeSlashCommand(
  command: ParsedSlashCommand,
  ctx: SlashCommandContext,
): Promise<SlashCommandResult> {
  switch (command.type) {
    case "invalid":
      return { output: command.message };

    case "help":
      return { output: formatHelpText() };

    case "auth": {
      if (command.subcommand === "interactive") {
        return handleInteractiveAuth(ctx);
      }
      if (command.subcommand === "list") {
        const config = await ctx.configStore.readOrNull();
        return { output: formatProfilesList(config, ctx.configStore.filePath) };
      }
      await upsertAuthProfile(ctx.configStore, {
        id: command.id,
        provider: command.provider,
        model: command.model,
        ...(command.keyOrEnv !== undefined ? { keyOrEnv: command.keyOrEnv } : {}),
        ...(command.baseUrl !== undefined ? { baseUrl: command.baseUrl } : {}),
      });
      await reloadLiveProviders(ctx);
      return {
        output: `Saved profile "${command.id}" (${command.provider}/${command.model}) to ${ctx.configStore.filePath}.`,
      };
    }

    case "model": {
      const config = await ctx.configStore.readOrNull();
      if (command.subcommand === "list") {
        return { output: formatProfilesList(config, ctx.configStore.filePath) };
      }
      if (config === null || config.profiles.length === 0) {
        return {
          output: `No profiles configured in ${ctx.configStore.filePath}. Run /auth set first.`,
        };
      }
      if (!config.profiles.some((p) => p.id === command.profileId)) {
        return {
          output: `Profile "${command.profileId}" not found in ${ctx.configStore.filePath}.`,
        };
      }
      if (command.subcommand === "use") {
        const updated: HarnessProvidersConfig = {
          ...config,
          routing: {
            ...config.routing,
            defaultProfileId: command.profileId,
          },
        };
        await ctx.configStore.write(updated);
        await reloadLiveProviders(ctx);
        return { output: `Default model profile set to "${command.profileId}".` };
      }
      const updated: HarnessProvidersConfig = {
        ...config,
        routing: {
          ...config.routing,
          roles: {
            ...config.routing.roles,
            [command.role]: command.profileId,
          },
        },
      };
      await ctx.configStore.write(updated);
      await reloadLiveProviders(ctx);
      return {
        output: `Assigned role "${command.role}" to profile "${command.profileId}".`,
      };
    }

    case "verify": {
      const ack = await ctx.client.sendCommand({
        type: "verify.run",
        sessionId: ctx.sessionId,
        ...(command.mode !== undefined ? { mode: command.mode } : {}),
        ...(command.goal !== undefined ? { goal: command.goal } : {}),
      });
      return {
        output:
          ack.type === "ack" && ack.message !== undefined
            ? ack.message
            : "Verification completed.",
      };
    }

    case "sandbox": {
      if (command.action === "status") {
        const mode =
          ctx.runtime !== undefined
            ? ctx.runtime.getSandboxMode()
            : (await ctx.client.getHealth()).sandboxMode;
        return { output: `Sandbox mode: ${mode}` };
      }
      if (ctx.runtime !== undefined) {
        ctx.runtime.setSandboxMode(command.mode);
        return { output: `Sandbox mode set to "${command.mode}".` };
      }
      const health = await ctx.client.getHealth();
      return {
        output: `Attached server is running with sandbox mode "${health.sandboxMode}". Remote sandbox mode cannot be changed over the protocol; restart the daemon with --sandbox ${command.mode}.`,
      };
    }

    case "trace": {
      const safeSessionId = path
        .basename(ctx.sessionId)
        .replace(/[^a-zA-Z0-9._-]/g, "_");
      const tracePath = path.join(ctx.dataDir, "traces", `${safeSessionId}.jsonl`);
      if (command.view === "path") {
        return { output: `Trace file: ${tracePath}` };
      }
      const metrics = await ctx.client.getMetrics(ctx.sessionId);
      const metricsText = formatMetrics(metrics);
      if (command.view === "metrics") {
        return { output: metricsText };
      }
      return { output: `${metricsText}\nTrace file: ${tracePath}` };
    }

    case "compact": {
      const ack = await ctx.client.sendCommand({
        type: "context.compact",
        sessionId: ctx.sessionId,
      });
      return {
        output:
          ack.type === "ack" && ack.message !== undefined
            ? ack.message
            : "Context compacted.",
      };
    }

    case "abort": {
      const ack = await ctx.client.sendCommand({
        type: "turn.abort",
        sessionId: ctx.sessionId,
        ...(command.reason !== undefined ? { reason: command.reason } : {}),
      });
      return {
        output:
          ack.type === "ack" && ack.message !== undefined
            ? ack.message
            : "Abort signal sent.",
      };
    }

    case "new": {
      const ack = await ctx.client.sendCommand({
        type: "session.create",
        workspaceRoot: ctx.workspaceRoot,
        ...(command.title !== undefined ? { title: command.title } : {}),
      });
      if (ack.type === "ack" && ack.sessionId !== undefined) {
        ctx.setSessionId(ack.sessionId);
        return { output: `Switched to new session ${ack.sessionId}.` };
      }
      return { output: "Created new session." };
    }

    case "exit":
      return { output: "Goodbye.", exit: true };
  }
}
