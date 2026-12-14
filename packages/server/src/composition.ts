import { homedir } from "node:os";
import path from "node:path";
import {
  DefaultPrefixCacheStrategy,
  JsonlEventStore,
  SlidingCompactionContextManager,
} from "@harness/context";
import {
  type CacheStrategy,
  type ContextManager,
  type EventBus,
  type EventStore,
  type ExecutionSandbox,
  type MetricsCollector,
  type MetricsSummary,
  type PermissionMode,
  type PermissionPolicy,
  type PermissionRule,
  type ProviderRegistry,
  type SandboxMode,
  type SessionId,
  type ToolRegistry,
  type TraceSink,
  type Verifier,
  type WorkspaceProvider,
} from "@harness/contracts";
import {
  AgentLoop,
  createSpawnSubagentTool,
  SessionEventEmitter,
  SessionManager,
  SubagentRunner,
  ToolDispatcher,
} from "@harness/core";
import { McpClientManager, type McpServerConfigInput } from "@harness/mcp";
import {
  InMemoryEventBus,
  InMemoryMetricsCollector,
  JsonlTraceSink,
} from "@harness/observability";
import { DefaultProviderRegistry, FileConfigStore } from "@harness/providers";
import {
  DefaultPermissionPolicy,
  DefaultWorkspaceProvider,
  DockerSandbox,
  LocalSandbox,
} from "@harness/sandbox";
import { DefaultToolRegistry, registerBuiltinTools } from "@harness/tools";
import { DefaultVerifier } from "@harness/verifier";
import { PermissionPromptBroker } from "./permission-broker.js";

/** Configuration options accepted by {@link createHarnessRuntime}. */
export interface HarnessRuntimeOptions {
  readonly dataDir?: string;
  readonly configFilePath?: string;
  readonly defaultWorkspaceRoot?: string;
  readonly sandboxMode?: SandboxMode;
  readonly permissionMode?: PermissionMode;
  readonly providerRegistry?: ProviderRegistry;
  readonly contextManager?: ContextManager;
  readonly cacheStrategy?: CacheStrategy;
  readonly permissionRules?: readonly PermissionRule[];
  readonly mcpServers?: readonly McpServerConfigInput[];
  readonly promptTimeoutMs?: number;
  readonly enableTraceSink?: boolean;
}

/** Assembled runtime graph exposing core subsystems and server controls. */
export interface HarnessRuntime {
  readonly eventBus: EventBus;
  readonly eventStore: EventStore;
  readonly metricsCollector: MetricsCollector;
  readonly traceSink?: TraceSink;
  readonly emitter: SessionEventEmitter;
  readonly toolRegistry: ToolRegistry;
  readonly permissionPolicy: PermissionPolicy;
  readonly permissionBroker: PermissionPromptBroker;
  readonly workspaceProvider: WorkspaceProvider;
  readonly agentLoop: AgentLoop;
  readonly subagentRunner: SubagentRunner;
  readonly verifier: Verifier;
  readonly sessionManager: SessionManager;
  readonly mcpManager?: McpClientManager;
  getMetricsSummary(sessionId: SessionId): MetricsSummary;
  getHydratedMetricsSummary(sessionId: SessionId): Promise<MetricsSummary>;
  getSandboxMode(): SandboxMode;
  setSandboxMode(mode: SandboxMode): void;
  getPermissionMode(): PermissionMode;
  setPermissionMode(mode: PermissionMode): void;
  getProviderRegistry(): ProviderRegistry;
  reloadProviders(): Promise<void>;
  getConfigStore(): FileConfigStore;
  getDataDir(): string;
  dispose(): Promise<void>;
}

/** Creates and wires the full harness runtime dependency graph. */
export async function createHarnessRuntime(
  options: HarnessRuntimeOptions = {},
): Promise<HarnessRuntime> {
  const dataDir = path.resolve(
    options.dataDir ?? path.join(homedir(), ".harness"),
  );
  const defaultWorkspaceRoot = path.resolve(
    options.defaultWorkspaceRoot ?? process.cwd(),
  );
  let currentSandboxMode: SandboxMode = options.sandboxMode ?? "local";

  const eventBus = new InMemoryEventBus();
  const eventStore = new JsonlEventStore(path.join(dataDir, "sessions"));
  const metricsCollector = new InMemoryMetricsCollector();
  const traceSink =
    options.enableTraceSink !== false
      ? new JsonlTraceSink(path.join(dataDir, "traces"))
      : undefined;

  const emitter = new SessionEventEmitter({
    eventStore,
    eventBus,
    metricsCollector,
    ...(traceSink !== undefined ? { traceSink } : {}),
  });

  const configStore = new FileConfigStore(
    options.configFilePath ?? path.join(dataDir, "config.json"),
  );
  let providerRegistry = options.providerRegistry;
  if (providerRegistry === undefined) {
    const storedConfig = await configStore.readOrNull();
    providerRegistry = new DefaultProviderRegistry(
      storedConfig ?? {
        profiles: [],
        routing: { defaultProfileId: "default" },
      },
    );
  }

  const cacheStrategy =
    options.cacheStrategy ?? new DefaultPrefixCacheStrategy();
  const contextManager =
    options.contextManager ??
    new SlidingCompactionContextManager({ cacheStrategy });

  const permissionBroker = new PermissionPromptBroker({
    ...(options.promptTimeoutMs !== undefined
      ? { promptTimeoutMs: options.promptTimeoutMs }
      : {}),
  });
  const promptHandler = permissionBroker.createPromptHandler();
  const permissionPolicy = new DefaultPermissionPolicy({
    permissionMode: options.permissionMode ?? "ask",
    ...(options.permissionRules !== undefined
      ? { rules: options.permissionRules }
      : {}),
  });

  const createSandbox = (workspaceRoot: string): ExecutionSandbox => {
    if (currentSandboxMode === "docker") {
      return new DockerSandbox({ workspaceRoot, policy: permissionPolicy });
    }
    return new LocalSandbox({ workspaceRoot, policy: permissionPolicy });
  };

  const defaultSandbox = createSandbox(defaultWorkspaceRoot);
  const sandboxFactory = (workspaceRoot: string): ExecutionSandbox =>
    createSandbox(workspaceRoot);
  const workspaceProvider = new DefaultWorkspaceProvider();

  const toolRegistry = new DefaultToolRegistry();
  registerBuiltinTools(toolRegistry);

  let mcpManager: McpClientManager | undefined;
  if (options.mcpServers !== undefined && options.mcpServers.length > 0) {
    mcpManager = new McpClientManager();
    await mcpManager.connectAll(options.mcpServers);
    await mcpManager.registerInto(toolRegistry);
  }

  const toolDispatcher = new ToolDispatcher({
    toolRegistry,
    permissionPolicy,
    promptHandler,
  });

  const agentLoop = new AgentLoop({
    providerRegistry,
    toolRegistry,
    toolDispatcher,
    contextManager,
    eventStore,
    emitter,
    defaultCacheStrategy: cacheStrategy,
  });

  const subagentRunner = new SubagentRunner({
    agentLoop,
    emitter,
    defaultSandbox,
    workspaceProvider,
    sandboxFactory,
  });
  toolRegistry.register(createSpawnSubagentTool(subagentRunner));

  const verifier = new DefaultVerifier({
    sandboxFactory,
    providerRegistry,
    workspaceProvider,
    emitEvent: async (event) => {
      await emitter.emit(event);
    },
    fixHandler: async (ctx) => {
      const issueLines = ctx.issues
        .map((issue, idx) => {
          const location =
            issue.file !== undefined
              ? ` (${issue.file}${issue.line !== undefined ? `:${issue.line}` : ""})`
              : "";
          return `${idx + 1}. [${issue.severity}] ${issue.title}${location}\n${issue.detail}`;
        })
        .join("\n\n");

      const fixPrompt = [
        `Verification failed on iteration ${ctx.iteration}/${ctx.maxIterations} for goal: ${ctx.goal}`,
        "Fix the following verification issues in the workspace:",
        issueLines,
      ].join("\n\n");

      await agentLoop.runTurn({
        sessionId: ctx.sessionId,
        ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
        workspaceRoot: ctx.workspaceRoot,
        sandbox: createSandbox(ctx.workspaceRoot),
        role: "coder",
        content: fixPrompt,
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      });
    },
  });

  const sessionManager = new SessionManager({
    eventStore,
    emitter,
    agentLoop,
    contextManager,
    defaultSandbox,
    sandboxFactory,
    verifier,
    promptHandler,
  });

  return {
    eventBus,
    eventStore,
    metricsCollector,
    ...(traceSink !== undefined ? { traceSink } : {}),
    emitter,
    toolRegistry,
    permissionPolicy,
    permissionBroker,
    workspaceProvider,
    agentLoop,
    subagentRunner,
    verifier,
    sessionManager,
    ...(mcpManager !== undefined ? { mcpManager } : {}),
    getMetricsSummary: (sessionId) => metricsCollector.getSummary(sessionId),
    getHydratedMetricsSummary: async (sessionId) => {
      const summary = metricsCollector.getSummary(sessionId);
      const isEmpty =
        summary.totalLlmCalls === 0 &&
        summary.totalToolCalls === 0 &&
        summary.verifyRuns === 0 &&
        summary.compactionCount === 0;
      if (!isEmpty) {
        return summary;
      }
      const persisted = await eventStore.readSession(sessionId, {
        includeEphemeral: false,
      });
      if (persisted.length === 0) {
        return summary;
      }
      const replay = new InMemoryMetricsCollector();
      for (const event of persisted) {
        replay.record(event);
      }
      return replay.getSummary(sessionId);
    },
    getSandboxMode: () => currentSandboxMode,
    setSandboxMode: (mode) => {
      currentSandboxMode = mode;
    },
    getPermissionMode: () => permissionPolicy.getPermissionMode(),
    setPermissionMode: (mode) => {
      permissionPolicy.setPermissionMode(mode);
    },
    getProviderRegistry: () => providerRegistry,
    reloadProviders: async () => {
      if (providerRegistry instanceof DefaultProviderRegistry) {
        const latest = await configStore.readOrNull();
        providerRegistry.reload(
          latest ?? {
            profiles: [],
            routing: { defaultProfileId: "default" },
          },
        );
      }
    },
    getConfigStore: () => configStore,
    getDataDir: () => dataDir,
    dispose: async () => {
      permissionBroker.dispose();
      const tasks: Array<Promise<unknown>> = [
        workspaceProvider.cleanupAll(),
        ...(mcpManager !== undefined ? [mcpManager.dispose()] : []),
        ...(traceSink?.close !== undefined ? [traceSink.close()] : []),
      ];
      const results = await Promise.allSettled(tasks);
      const rejected = results.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (rejected !== undefined) {
        throw rejected.reason;
      }
    },
  };
}
