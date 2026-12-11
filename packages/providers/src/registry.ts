import {
  ConfigError,
  type AgentRole,
  type ModelAdapter,
  type ModelConfig,
  type ProviderRegistry,
  type RoleModelRouting,
} from "@harness/contracts";
import { VercelAiSdkAdapter } from "./ai-sdk-adapter.js";
import type { FileConfigStore } from "./config-store.js";

/** Configuration options for {@link DefaultProviderRegistry}. */
export interface DefaultProviderRegistryOptions {
  profiles: ModelConfig[];
  routing: RoleModelRouting;
  env?: Record<string, string | undefined>;
  adapterFactory?: (
    config: ModelConfig,
    env: Record<string, string | undefined>,
  ) => ModelAdapter;
}

/** Resolves configured BYOK {@link ModelConfig} profiles and caches {@link ModelAdapter} instances by profile and role. */
export class DefaultProviderRegistry implements ProviderRegistry {
  private readonly profilesById = new Map<string, ModelConfig>();
  private readonly adaptersById = new Map<string, ModelAdapter>();
  private routing: RoleModelRouting;
  private readonly env: Record<string, string | undefined>;
  private readonly adapterFactory: (
    config: ModelConfig,
    env: Record<string, string | undefined>,
  ) => ModelAdapter;

  constructor(options: DefaultProviderRegistryOptions) {
    this.routing = options.routing;
    this.env = options.env ?? process.env;
    this.adapterFactory =
      options.adapterFactory ?? ((config, env) => new VercelAiSdkAdapter(config, { env }));
    this.reload({ profiles: options.profiles, routing: options.routing });
  }

  /** Atomically replaces registered profiles and role routing, clearing cached adapters. */
  reload(options: {
    readonly profiles: readonly ModelConfig[];
    readonly routing: RoleModelRouting;
  }): void {
    const nextProfiles = new Map<string, ModelConfig>();
    for (const profile of options.profiles) {
      if (nextProfiles.has(profile.id)) {
        throw new ConfigError(`Duplicate model profile ID "${profile.id}"`, {
          details: { profileId: profile.id },
        });
      }
      nextProfiles.set(profile.id, profile);
    }

    this.profilesById.clear();
    for (const [id, profile] of nextProfiles) {
      this.profilesById.set(id, profile);
    }
    this.adaptersById.clear();
    this.routing = options.routing;
  }

  /** Loads provider profiles and role routing from a {@link FileConfigStore}. */
  static async fromConfigStore(
    store: FileConfigStore,
    options: Omit<DefaultProviderRegistryOptions, "profiles" | "routing"> = {},
  ): Promise<DefaultProviderRegistry> {
    const config = await store.read();
    return new DefaultProviderRegistry({
      profiles: config.profiles,
      routing: config.routing,
      ...options,
    });
  }

  /** Lists all registered model profile configurations. */
  listProfiles(): ModelConfig[] {
    return Array.from(this.profilesById.values());
  }

  /** Resolves the effective {@link ModelConfig} assigned to an {@link AgentRole}. */
  resolveModelConfig(role: AgentRole): ModelConfig {
    const profileId = this.routing.roles?.[role] ?? this.routing.defaultProfileId;
    const profile = this.profilesById.get(profileId);
    if (profile === undefined) {
      throw new ConfigError(`Model profile "${profileId}" not found for role "${role}"`, {
        details: { role, profileId },
      });
    }
    return profile;
  }

  /** Returns a cached or newly constructed {@link ModelAdapter} for the given profile ID. */
  async getAdapter(profileId: string): Promise<ModelAdapter> {
    const cached = this.adaptersById.get(profileId);
    if (cached !== undefined) {
      return cached;
    }

    const profile = this.profilesById.get(profileId);
    if (profile === undefined) {
      throw new ConfigError(`Model profile "${profileId}" is not registered`, {
        details: { profileId },
      });
    }

    const adapter = this.adapterFactory(profile, this.env);
    this.adaptersById.set(profileId, adapter);
    return adapter;
  }

  /** Resolves and returns the {@link ModelAdapter} configured for an {@link AgentRole}. */
  async getAdapterForRole(role: AgentRole): Promise<ModelAdapter> {
    const config = this.resolveModelConfig(role);
    return this.getAdapter(config.id);
  }
}
