import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import {
  ConfigError,
  ModelConfigSchema,
  RoleModelRoutingSchema,
  type ModelConfig,
  type ProviderKind,
} from "@harness/contracts";

/** Zod schema for the persisted BYOK provider configuration file. */
export const HarnessProvidersConfigSchema = z.object({
  profiles: z.array(ModelConfigSchema),
  routing: RoleModelRoutingSchema,
});

/** Validated BYOK provider configuration persisted on disk. */
export type HarnessProvidersConfig = z.infer<typeof HarnessProvidersConfigSchema>;

const PROVIDER_ENV_FALLBACKS: Record<ProviderKind, readonly string[]> = {
  anthropic: ["ANTHROPIC_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  google: ["GEMINI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"],
  "openai-compatible": ["OPENROUTER_API_KEY"],
};

function expandPath(filePath?: string): string {
  if (filePath === undefined) {
    return join(homedir(), ".harness", "config.json");
  }
  if (filePath === "~") {
    return homedir();
  }
  if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
    return join(homedir(), filePath.slice(2));
  }
  return resolve(filePath);
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return value.trim().length > 0 ? value : undefined;
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/** Resolves the API key for a {@link ModelConfig} from explicit settings or standard provider env vars. */
export function resolveApiKey(
  config: ModelConfig,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  if (config.apiKey !== undefined) {
    if (config.apiKey.type === "inline") {
      return nonEmpty(config.apiKey.value);
    }
    return nonEmpty(env[config.apiKey.envVar]);
  }

  for (const envVar of PROVIDER_ENV_FALLBACKS[config.provider]) {
    const resolved = nonEmpty(env[envVar]);
    if (resolved !== undefined) {
      return resolved;
    }
  }
  return undefined;
}

/** Reads and writes Zod-validated BYOK provider configuration in `~/.harness/config.json` or a custom path. */
export class FileConfigStore {
  /** Resolved filesystem path of the configuration JSON file. */
  readonly filePath: string;

  constructor(filePath?: string) {
    this.filePath = expandPath(filePath);
  }

  /** Reads and validates the configuration file, throwing {@link ConfigError} if missing or invalid. */
  async read(): Promise<HarnessProvidersConfig> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if (isEnoent(error)) {
        throw new ConfigError(`Config file not found at ${this.filePath}`, {
          cause: error,
          details: { path: this.filePath },
        });
      }
      throw new ConfigError(`Failed to read config file at ${this.filePath}`, {
        cause: error,
        details: { path: this.filePath },
      });
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (error) {
      throw new ConfigError(`Invalid JSON in config file at ${this.filePath}`, {
        cause: error,
        details: { path: this.filePath },
      });
    }

    const result = HarnessProvidersConfigSchema.safeParse(parsedJson);
    if (!result.success) {
      throw new ConfigError(`Invalid provider config in ${this.filePath}`, {
        cause: result.error,
        details: {
          path: this.filePath,
          issues: result.error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        },
      });
    }
    return result.data;
  }

  /** Reads and validates the configuration file, returning `null` if the file does not exist. */
  async readOrNull(): Promise<HarnessProvidersConfig | null> {
    try {
      return await this.read();
    } catch (error) {
      if (error instanceof ConfigError && isEnoent(error.cause)) {
        return null;
      }
      throw error;
    }
  }

  /** Validates and atomically writes the provider configuration file, creating parent directories if needed. */
  async write(config: HarnessProvidersConfig): Promise<void> {
    const result = HarnessProvidersConfigSchema.safeParse(config);
    if (!result.success) {
      throw new ConfigError(`Cannot write invalid provider config to ${this.filePath}`, {
        cause: result.error,
        details: {
          path: this.filePath,
          issues: result.error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        },
      });
    }

    try {
      await mkdir(dirname(this.filePath), { recursive: true });
      await writeFile(this.filePath, `${JSON.stringify(result.data, null, 2)}\n`, "utf8");
    } catch (error) {
      throw new ConfigError(`Failed to write config file at ${this.filePath}`, {
        cause: error,
        details: { path: this.filePath },
      });
    }
  }
}
