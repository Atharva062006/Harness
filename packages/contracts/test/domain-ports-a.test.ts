import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createSessionId, createToolCallId, createWorkspaceId } from "../src/ids.js";
import { type AgentRole } from "../src/messages.js";
import {
  ApiKeySourceSchema,
  ModelConfigSchema,
  ProviderKindSchema,
  RoleModelRoutingSchema,
  type ModelAdapter,
  type ModelConfig,
  type ProviderRegistry,
  type RoleModelRouting,
} from "../src/providers.js";
import {
  PermissionRuleSchema,
  ToolRiskLevelSchema,
  WorkspaceModeSchema,
  type ExecutionSandbox,
  type PermissionPolicy,
  type PermissionPromptHandler,
  type PermissionRequest,
  type PermissionRule,
  type WorkspaceHandle,
  type WorkspaceProvider,
} from "../src/sandbox.js";
import {
  type ToolContext,
  type ToolDefinition,
  type ToolRegistry,
} from "../src/tools.js";

describe("providers contracts", () => {
  it("validates ProviderKindSchema and ApiKeySourceSchema", () => {
    for (const kind of [
      "anthropic",
      "openai",
      "google",
      "openai-compatible",
    ] as const) {
      expect(ProviderKindSchema.parse(kind)).toBe(kind);
    }
    expect(ProviderKindSchema.safeParse("bedrock").success).toBe(false);

    expect(
      ApiKeySourceSchema.parse({ type: "env", envVar: "OPENAI_API_KEY" }),
    ).toEqual({
      type: "env",
      envVar: "OPENAI_API_KEY",
    });
    expect(
      ApiKeySourceSchema.parse({ type: "inline", value: "sk-test-123" }),
    ).toEqual({
      type: "inline",
      value: "sk-test-123",
    });

    expect(
      ApiKeySourceSchema.safeParse({ type: "env", envVar: "" }).success,
    ).toBe(false);
    expect(
      ApiKeySourceSchema.safeParse({ type: "inline", value: "" }).success,
    ).toBe(false);
    expect(
      ApiKeySourceSchema.safeParse({ type: "file", path: "/tmp/key" }).success,
    ).toBe(false);
  });

  it("validates ModelConfigSchema valid and invalid cases", () => {
    const minimal: ModelConfig = ModelConfigSchema.parse({
      id: "anthropic-sonnet",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
    });
    expect(minimal.id).toBe("anthropic-sonnet");

    const full: ModelConfig = ModelConfigSchema.parse({
      id: "local-qwen",
      provider: "openai-compatible",
      model: "qwen2.5-coder:32b",
      baseUrl: "http://localhost:11434/v1",
      apiKey: { type: "inline", value: "ollama" },
      headers: { "X-Custom-Header": "harness" },
      maxOutputTokens: 8192,
      temperature: 0.2,
      contextWindowTokens: 131072,
      supportsCaching: false,
      supportsReasoning: true,
      supportsTools: true,
    });
    expect(full.baseUrl).toBe("http://localhost:11434/v1");
    expect(full.temperature).toBe(0.2);

    const invalidConfigs: unknown[] = [
      { id: "", provider: "openai", model: "gpt-4o" },
      { id: "p1", provider: "unknown", model: "m1" },
      { id: "p1", provider: "openai", model: "" },
      { id: "p1", provider: "openai", model: "gpt-4o", baseUrl: "not-a-url" },
      { id: "p1", provider: "openai", model: "gpt-4o", maxOutputTokens: 0 },
      { id: "p1", provider: "openai", model: "gpt-4o", maxOutputTokens: 12.5 },
      { id: "p1", provider: "openai", model: "gpt-4o", temperature: -0.1 },
      { id: "p1", provider: "openai", model: "gpt-4o", temperature: 2.5 },
      {
        id: "p1",
        provider: "openai",
        model: "gpt-4o",
        contextWindowTokens: -100,
      },
      {
        id: "p1",
        provider: "openai",
        model: "gpt-4o",
        headers: { "": "empty-header-name" },
      },
      {
        id: "p1",
        provider: "openai",
        model: "gpt-4o",
        apiKey: { type: "env", envVar: "" },
      },
    ];

    for (const candidate of invalidConfigs) {
      expect(ModelConfigSchema.safeParse(candidate).success).toBe(false);
    }
  });

  it("validates RoleModelRoutingSchema with partial role mappings and rejects invalid entries", () => {
    const fallbackOnly: RoleModelRouting = RoleModelRoutingSchema.parse({
      defaultProfileId: "anthropic-sonnet",
    });
    expect(fallbackOnly.roles).toBeUndefined();

    const partialRoles: {
      defaultProfileId: string;
      roles?: Partial<Record<AgentRole, string>>;
    } = RoleModelRoutingSchema.parse({
      defaultProfileId: "anthropic-sonnet",
      roles: {
        coder: "anthropic-sonnet",
        reviewer: "openai-o3",
        compactor: "google-flash",
      },
    });
    expect(partialRoles.roles?.reviewer).toBe("openai-o3");

    const emptyRoles: RoleModelRouting = RoleModelRoutingSchema.parse({
      defaultProfileId: "default",
      roles: {},
    });
    expect(emptyRoles.roles).toEqual({});

    expect(
      RoleModelRoutingSchema.safeParse({ defaultProfileId: "" }).success,
    ).toBe(false);
    expect(
      RoleModelRoutingSchema.safeParse({
        defaultProfileId: "default",
        roles: { unknownRole: "profile-a" },
      }).success,
    ).toBe(false);
    expect(
      RoleModelRoutingSchema.safeParse({
        defaultProfileId: "default",
        roles: { coder: "" },
      }).success,
    ).toBe(false);
  });
});

describe("sandbox contracts", () => {
  it("validates ToolRiskLevelSchema valid and invalid values", () => {
    for (const level of ["read", "write", "execute", "network"] as const) {
      expect(ToolRiskLevelSchema.parse(level)).toBe(level);
    }

    for (const invalid of ["admin", "delete", "", 42, null]) {
      expect(ToolRiskLevelSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("validates PermissionRuleSchema valid and invalid cases", () => {
    const minimal: PermissionRule = PermissionRuleSchema.parse({
      id: "rule-allow-read",
      toolPattern: "read_*",
      action: "allow",
    });
    expect(minimal.action).toBe("allow");

    const full: PermissionRule = PermissionRuleSchema.parse({
      id: "rule-deny-env",
      toolPattern: "*",
      action: "deny",
      riskLevels: ["read", "write"],
      pathPatterns: ["**/.env", "**/.env.*"],
      commandPatterns: ["rm -rf *"],
      reason: "Protect secrets and destructive shell invocations",
    });
    expect(full.riskLevels).toEqual(["read", "write"]);
    expect(full.pathPatterns).toHaveLength(2);

    const invalidRules: unknown[] = [
      { id: "", toolPattern: "read_file", action: "allow" },
      { id: "r1", toolPattern: "", action: "allow" },
      { id: "r1", toolPattern: "read_file", action: "permit" },
      {
        id: "r1",
        toolPattern: "read_file",
        action: "ask",
        riskLevels: ["invalid"],
      },
      {
        id: "r1",
        toolPattern: "read_file",
        action: "deny",
        pathPatterns: [""],
      },
      {
        id: "r1",
        toolPattern: "run_command",
        action: "deny",
        commandPatterns: [""],
      },
    ];

    for (const candidate of invalidRules) {
      expect(PermissionRuleSchema.safeParse(candidate).success).toBe(false);
    }
  });

  it("validates WorkspaceModeSchema valid and invalid values", () => {
    expect(WorkspaceModeSchema.parse("direct")).toBe("direct");
    expect(WorkspaceModeSchema.parse("git-worktree")).toBe("git-worktree");

    for (const invalid of ["worktree", "docker", "", undefined, 123]) {
      expect(WorkspaceModeSchema.safeParse(invalid).success).toBe(false);
    }
  });
});

describe("domain port type ergonomics", () => {
  it("supports typed ToolDefinition, ToolRegistry, sandbox, workspace, and provider mocks", async () => {
    const sessionId = createSessionId();
    const toolCallId = createToolCallId();
    const workspaceId = createWorkspaceId();

    const sandbox: ExecutionSandbox = {
      mode: "local",
      async exec(command, options) {
        return {
          exitCode: 0,
          stdout: `${command}:${options?.cwd ?? "."}`,
          stderr: "",
          durationMs: 5,
        };
      },
      async readFile() {
        return "content";
      },
      async writeFile() {},
      async exists() {
        return true;
      },
    };

    const ReadInputSchema = z.object({ path: z.string().min(1) });
    const readTool: ToolDefinition<{ path: string }> = {
      name: "read_file",
      description: "Read a file in the workspace",
      source: "builtin",
      riskLevel: "read",
      inputSchema: ReadInputSchema,
      async execute(input, ctx) {
        const text = await ctx.sandbox.readFile(input.path);
        return { content: text };
      },
    };

    const registryMap = new Map<string, ToolDefinition>();
    const registry: ToolRegistry = {
      register<TInput>(tool: ToolDefinition<TInput>) {
        registryMap.set(tool.name, tool as unknown as ToolDefinition);
      },
      unregister(name) {
        return registryMap.delete(name);
      },
      get(name) {
        return registryMap.get(name);
      },
      list(filter) {
        return Array.from(registryMap.values()).filter((tool) => {
          if (filter?.source && tool.source !== filter.source) return false;
          if (filter?.riskLevel && tool.riskLevel !== filter.riskLevel) {
            return false;
          }
          return true;
        });
      },
      toModelToolSpecs() {
        return Array.from(registryMap.values()).map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputJsonSchema: tool.inputJsonSchema ?? { type: "object" },
          ...(tool.cacheHint ? { cacheHint: tool.cacheHint } : {}),
        }));
      },
    };

    registry.register(readTool);
    expect(registry.list({ source: "builtin", riskLevel: "read" })).toHaveLength(
      1,
    );
    expect(registry.toModelToolSpecs()[0]?.name).toBe("read_file");

    const ctx: ToolContext = {
      sessionId,
      workspaceId,
      workspaceRoot: "/repo",
      sandbox,
    };
    const retrieved = registry.get("read_file");
    expect(retrieved).toBeDefined();
    if (retrieved) {
      const output = await retrieved.execute({ path: "README.md" }, ctx);
      expect(output.content).toBe("content");
    }

    const req: PermissionRequest = {
      sessionId,
      toolCallId,
      toolName: "read_file",
      riskLevel: "read",
      source: "builtin",
      input: { path: "README.md" },
      targetPaths: ["README.md"],
      workspaceRoot: "/repo",
    };

    const promptHandler: PermissionPromptHandler = async () => ({
      approved: true,
      rememberForSession: true,
    });
    const policy: PermissionPolicy = {
      async evaluate(request) {
        const promptResult = await promptHandler(request);
        return {
          decision: "ask",
          approved: promptResult.approved,
          rememberForSession: promptResult.rememberForSession,
        };
      },
      addSessionRule() {},
      resolvePath(targetPath) {
        return targetPath;
      },
    };
    const resolution = await policy.evaluate(req);
    expect(resolution.approved).toBe(true);

    const handle: WorkspaceHandle = {
      id: workspaceId,
      mode: "direct",
      rootDir: "/repo",
      baseRootDir: "/repo",
      async cleanup() {},
    };
    const workspaceProvider: WorkspaceProvider = {
      async acquire() {
        return handle;
      },
      async diff() {
        return "";
      },
      async cleanupAll() {},
    };
    expect((await workspaceProvider.acquire({ baseRootDir: "/repo" })).id).toBe(
      workspaceId,
    );

    const adapter: ModelAdapter = {
      id: "mock",
      provider: "openai",
      model: "gpt-4o",
      capabilities: {
        streaming: true,
        tools: true,
        reasoning: false,
        promptCaching: false,
      },
      async generate() {
        return {
          message: {
            id: "m1",
            role: "assistant",
            parts: [{ type: "text", text: "ok" }],
            createdAt: "2026-12-10T12:00:00.000Z",
          },
          finishReason: "stop",
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
      },
      async *stream() {
        yield { type: "finish", finishReason: "stop" };
      },
    };
    const providerRegistry: ProviderRegistry = {
      async getAdapter() {
        return adapter;
      },
      async getAdapterForRole() {
        return adapter;
      },
      listProfiles() {
        return [];
      },
      resolveModelConfig() {
        return { id: "mock", provider: "openai", model: "gpt-4o" };
      },
    };
    expect((await providerRegistry.getAdapterForRole("coder")).id).toBe("mock");
  });
});
