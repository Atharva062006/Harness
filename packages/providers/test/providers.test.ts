import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { APICallError, LoadAPIKeyError, RetryError, type LanguageModel } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ConfigError,
  ProviderError,
  parseToolCallId,
  type CanonicalMessage,
  type ModelAdapter,
  type ModelConfig,
  type ModelToolSpec,
  type StreamChunk,
} from "@harness/contracts";
import {
  DefaultProviderRegistry,
  FileConfigStore,
  VercelAiSdkAdapter,
  convertCanonicalMessages,
  convertTools,
  mapFinishReason,
  mapProviderError,
  mapTokenUsage,
  resolveApiKey,
  toAnthropicCacheControl,
  type HarnessProvidersConfig,
  type ProviderFactories,
} from "../src/index.js";

interface MockLanguageModelV4 {
  readonly specificationVersion: "v4";
  readonly provider: string;
  readonly modelId: string;
  supportedUrls: Record<string, RegExp[]>;
  doGenerate: (options: Record<string, unknown>) => Promise<Record<string, unknown>>;
  doStream: (options: Record<string, unknown>) => Promise<{ stream: ReadableStream<unknown> }>;
}

function createMockLanguageModel(
  overrides: Partial<Pick<MockLanguageModelV4, "doGenerate" | "doStream">> = {},
): LanguageModel {
  const model: MockLanguageModelV4 = {
    specificationVersion: "v4",
    provider: "mock-provider",
    modelId: "mock-model",
    supportedUrls: {},
    doGenerate:
      overrides.doGenerate ??
      (async () => ({
        content: [{ type: "text", text: "ok" }],
        finishReason: { unified: "stop", raw: "end_turn" },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 5, text: 5, reasoning: 0 },
        },
        warnings: [],
      })),
    doStream:
      overrides.doStream ??
      (async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "t1" });
            controller.enqueue({ type: "text-delta", id: "t1", delta: "ok" });
            controller.enqueue({ type: "text-end", id: "t1" });
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "stop", raw: "end_turn" },
              usage: {
                inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 5, text: 5, reasoning: 0 },
              },
            });
            controller.close();
          },
        }),
      })),
  };
  return model as unknown as LanguageModel;
}

function makeMessage(
  role: CanonicalMessage["role"],
  parts: CanonicalMessage["parts"],
  id = "msg-1",
): CanonicalMessage {
  return {
    id,
    role,
    parts,
    createdAt: "2026-12-10T12:00:00.000Z",
  };
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "harness-providers-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("FileConfigStore", () => {
  it("defaults to ~/.harness/config.json", () => {
    const store = new FileConfigStore();
    expect(store.filePath).toBe(join(homedir(), ".harness", "config.json"));
  });

  it("writes and reads validated provider config at a custom path", async () => {
    const dir = await makeTempDir();
    const configPath = join(dir, "nested", "config.json");
    const store = new FileConfigStore(configPath);

    const config: HarnessProvidersConfig = {
      profiles: [
        {
          id: "claude-sonnet",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          apiKey: { type: "env", envVar: "ANTHROPIC_API_KEY" },
          supportsCaching: true,
        },
        {
          id: "local-qwen",
          provider: "openai-compatible",
          model: "qwen2.5-coder",
          baseUrl: "http://localhost:11434/v1",
        },
      ],
      routing: {
        defaultProfileId: "claude-sonnet",
        roles: {
          explorer: "local-qwen",
        },
      },
    };

    await store.write(config);
    const loaded = await store.read();
    expect(loaded).toEqual(config);
  });

  it("returns null from readOrNull when missing and throws ConfigError from read", async () => {
    const dir = await makeTempDir();
    const store = new FileConfigStore(join(dir, "missing.json"));

    expect(await store.readOrNull()).toBeNull();
    await expect(store.read()).rejects.toBeInstanceOf(ConfigError);
  });

  it("throws ConfigError on invalid JSON or invalid Zod schema", async () => {
    const dir = await makeTempDir();
    const fs = await import("node:fs/promises");

    const badJsonPath = join(dir, "bad.json");
    await fs.writeFile(badJsonPath, "{not-json", "utf8");
    await expect(new FileConfigStore(badJsonPath).read()).rejects.toBeInstanceOf(ConfigError);

    const badSchemaPath = join(dir, "bad-schema.json");
    await fs.writeFile(
      badSchemaPath,
      JSON.stringify({
        profiles: [{ id: "x", provider: "unknown-provider", model: "m" }],
        routing: { defaultProfileId: "x" },
      }),
      "utf8",
    );
    await expect(new FileConfigStore(badSchemaPath).read()).rejects.toBeInstanceOf(ConfigError);
  });
});

describe("resolveApiKey", () => {
  it("prioritizes explicit inline and env apiKey settings", () => {
    const inlineCfg: ModelConfig = {
      id: "a",
      provider: "openai",
      model: "gpt-4o",
      apiKey: { type: "inline", value: "sk-inline" },
    };
    expect(resolveApiKey(inlineCfg, { OPENAI_API_KEY: "sk-env" })).toBe("sk-inline");

    const envCfg: ModelConfig = {
      id: "b",
      provider: "openai",
      model: "gpt-4o",
      apiKey: { type: "env", envVar: "CUSTOM_KEY" },
    };
    expect(resolveApiKey(envCfg, { CUSTOM_KEY: "sk-custom", OPENAI_API_KEY: "sk-env" })).toBe(
      "sk-custom",
    );
    expect(resolveApiKey(envCfg, { OPENAI_API_KEY: "sk-env" })).toBeUndefined();
  });

  it("falls back to standard provider environment variables", () => {
    expect(
      resolveApiKey(
        { id: "c1", provider: "anthropic", model: "claude-sonnet-4-5" },
        { ANTHROPIC_API_KEY: "ant-key" },
      ),
    ).toBe("ant-key");

    expect(
      resolveApiKey(
        { id: "o1", provider: "openai", model: "gpt-4o" },
        { OPENAI_API_KEY: "oai-key" },
      ),
    ).toBe("oai-key");

    expect(
      resolveApiKey(
        { id: "g1", provider: "google", model: "gemini-2.5-pro" },
        { GEMINI_API_KEY: "gem-key", GOOGLE_GENERATIVE_AI_API_KEY: "goog-key" },
      ),
    ).toBe("gem-key");

    expect(
      resolveApiKey(
        { id: "g2", provider: "google", model: "gemini-2.5-pro" },
        { GEMINI_API_KEY: "   ", GOOGLE_GENERATIVE_AI_API_KEY: "goog-key" },
      ),
    ).toBe("goog-key");

    expect(
      resolveApiKey(
        {
          id: "or1",
          provider: "openai-compatible",
          model: "deepseek/deepseek-chat",
          baseUrl: "https://openrouter.ai/api/v1",
        },
        { OPENROUTER_API_KEY: "or-key" },
      ),
    ).toBe("or-key");
  });
});

describe("DefaultProviderRegistry", () => {
  const profiles: ModelConfig[] = [
    { id: "primary", provider: "anthropic", model: "claude-sonnet-4-5" },
    { id: "fast", provider: "openai", model: "gpt-4o-mini" },
  ];

  it("lists profiles, resolves roles with default fallback, and caches adapters", async () => {
    const created: string[] = [];
    const registry = new DefaultProviderRegistry({
      profiles,
      routing: {
        defaultProfileId: "primary",
        roles: { explorer: "fast" },
      },
      adapterFactory: (cfg) => {
        created.push(cfg.id);
        return new VercelAiSdkAdapter(cfg, { model: createMockLanguageModel() });
      },
    });

    expect(registry.listProfiles()).toHaveLength(2);
    expect(registry.resolveModelConfig("coder").id).toBe("primary");
    expect(registry.resolveModelConfig("explorer").id).toBe("fast");

    const a1 = await registry.getAdapterForRole("coder");
    const a2 = await registry.getAdapter("primary");
    expect(a1).toBe(a2);
    expect(created).toEqual(["primary"]);
  });

  it("loads from FileConfigStore and throws ConfigError for invalid profile/role references", async () => {
    const dir = await makeTempDir();
    const store = new FileConfigStore(join(dir, "config.json"));
    await store.write({
      profiles,
      routing: { defaultProfileId: "primary", roles: { reviewer: "missing" } },
    });

    const registry = await DefaultProviderRegistry.fromConfigStore(store, {
      adapterFactory: (cfg) =>
        new VercelAiSdkAdapter(cfg, { model: createMockLanguageModel() }) as ModelAdapter,
    });

    await expect(registry.getAdapter("does-not-exist")).rejects.toBeInstanceOf(ConfigError);
    expect(() => registry.resolveModelConfig("reviewer")).toThrowError(ConfigError);

    expect(
      () =>
        new DefaultProviderRegistry({
          profiles: [profiles[0]!, profiles[0]!],
          routing: { defaultProfileId: "primary" },
        }),
    ).toThrowError(ConfigError);
  });
});

describe("Conversion helpers", () => {
  it("maps CacheHint to Anthropic cacheControl only when promptCaching is enabled", () => {
    expect(toAnthropicCacheControl({ scope: "system" }, true)).toEqual({
      anthropic: { cacheControl: { type: "ephemeral" } },
    });
    expect(toAnthropicCacheControl({ scope: "tools", ttl: "5m" }, true)).toEqual({
      anthropic: { cacheControl: { type: "ephemeral", ttl: "5m" } },
    });
    expect(toAnthropicCacheControl({ scope: "history", ttl: "1h" }, true)).toEqual({
      anthropic: { cacheControl: { type: "ephemeral", ttl: "1h" } },
    });
    expect(toAnthropicCacheControl({ scope: "system", ttl: "5m" }, false)).toBeUndefined();
  });

  it("converts CanonicalMessage roles and parts into AI SDK ModelMessages", () => {
    const callId = parseToolCallId("call-1");
    const messages: CanonicalMessage[] = [
      makeMessage("system", [{ type: "text", text: "You are helpful.", cacheHint: { scope: "system" } }]),
      makeMessage("user", [{ type: "text", text: "Read file", cacheHint: { scope: "history", ttl: "5m" } }]),
      makeMessage("assistant", [
        { type: "reasoning", text: "Thinking...", signature: "sig-123" },
        { type: "text", text: "Calling tool" },
        { type: "tool_call", toolCallId: callId, toolName: "read_file", input: { path: "a.ts" } },
      ]),
      makeMessage("tool", [
        {
          type: "tool_result",
          toolCallId: callId,
          toolName: "read_file",
          content: "ENOENT",
          isError: true,
          cacheHint: { scope: "history" },
        },
      ]),
    ];

    const converted = convertCanonicalMessages(messages, true);
    expect(converted.hasSystemMessages).toBe(true);
    expect(converted.messages).toEqual([
      {
        role: "system",
        content: "You are helpful.",
        providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
      },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "Read file",
            providerOptions: { anthropic: { cacheControl: { type: "ephemeral", ttl: "5m" } } },
          },
        ],
      },
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "Thinking...",
            providerOptions: { anthropic: { signature: "sig-123" } },
          },
          { type: "text", text: "Calling tool" },
          {
            type: "tool-call",
            toolCallId: callId,
            toolName: "read_file",
            input: { path: "a.ts" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: callId,
            toolName: "read_file",
            output: { type: "error-text", value: "ENOENT" },
            providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
          },
        ],
      },
    ]);
  });

  it("converts ModelToolSpec[] into AI SDK ToolSet with optional cacheControl", () => {
    const specs: ModelToolSpec[] = [
      {
        name: "read_file",
        description: "Reads a file",
        inputJsonSchema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
        cacheHint: { scope: "tools", ttl: "1h" },
      },
    ];

    const tools = convertTools(specs, true);
    expect(tools).toBeDefined();
    expect(tools?.["read_file"]?.description).toBe("Reads a file");
    expect(tools?.["read_file"]?.providerOptions).toEqual({
      anthropic: { cacheControl: { type: "ephemeral", ttl: "1h" } },
    });
  });

  it("maps finish reasons and token usage", () => {
    expect(mapFinishReason("stop")).toBe("stop");
    expect(mapFinishReason("tool-calls")).toBe("tool_calls");
    expect(mapFinishReason("length")).toBe("length");
    expect(mapFinishReason("content-filter")).toBe("content_filter");
    expect(mapFinishReason("interrupted")).toBe("aborted");
    expect(mapFinishReason("error")).toBe("error");
    expect(mapFinishReason("other")).toBe("stop");

    expect(
      mapTokenUsage({
        inputTokens: 120,
        inputTokenDetails: { noCacheTokens: 80, cacheReadTokens: 30, cacheWriteTokens: 10 },
        outputTokens: 45,
        outputTokenDetails: { textTokens: 35, reasoningTokens: 10 },
        totalTokens: 165,
      }),
    ).toEqual({
      inputTokens: 120,
      outputTokens: 45,
      totalTokens: 165,
      cacheReadTokens: 30,
      cacheWriteTokens: 10,
      reasoningTokens: 10,
    });
  });
});

describe("VercelAiSdkAdapter", () => {
  it("constructs underlying models via provider factories and validates openai-compatible baseUrl", () => {
    const mockModel = createMockLanguageModel();
    const createAnthropic = vi.fn(() => () => mockModel);
    const createOpenAI = vi.fn(() => () => mockModel);
    const createGoogleGenerativeAI = vi.fn(() => () => mockModel);
    const createOpenAICompatible = vi.fn(() => () => mockModel);

    new VercelAiSdkAdapter(
      { id: "a", provider: "anthropic", model: "claude-sonnet-4-5" },
      {
        env: { ANTHROPIC_API_KEY: "k-ant" },
        providers: {
          createAnthropic: createAnthropic as unknown as ProviderFactories["createAnthropic"],
        },
      },
    );
    expect(createAnthropic).toHaveBeenCalledWith({ apiKey: "k-ant" });

    new VercelAiSdkAdapter(
      { id: "o", provider: "openai", model: "gpt-4o", baseUrl: "https://proxy.example/v1" },
      {
        env: { OPENAI_API_KEY: "k-oai" },
        providers: {
          createOpenAI: createOpenAI as unknown as ProviderFactories["createOpenAI"],
        },
      },
    );
    expect(createOpenAI).toHaveBeenCalledWith({
      apiKey: "k-oai",
      baseURL: "https://proxy.example/v1",
    });

    new VercelAiSdkAdapter(
      { id: "g", provider: "google", model: "gemini-2.5-pro" },
      {
        env: { GEMINI_API_KEY: "k-gem" },
        providers: {
          createGoogleGenerativeAI:
            createGoogleGenerativeAI as unknown as ProviderFactories["createGoogleGenerativeAI"],
        },
      },
    );
    expect(createGoogleGenerativeAI).toHaveBeenCalledWith({ apiKey: "k-gem" });

    new VercelAiSdkAdapter(
      {
        id: "compat",
        provider: "openai-compatible",
        model: "qwen",
        baseUrl: "https://openrouter.ai/api/v1",
        headers: { "X-Title": "Harness" },
      },
      {
        env: { OPENROUTER_API_KEY: "k-or" },
        providers: {
          createOpenAICompatible:
            createOpenAICompatible as unknown as ProviderFactories["createOpenAICompatible"],
        },
      },
    );
    expect(createOpenAICompatible).toHaveBeenCalledWith({
      name: "compat",
      baseURL: "https://openrouter.ai/api/v1",
      includeUsage: true,
      apiKey: "k-or",
      headers: { "X-Title": "Harness" },
    });

    expect(
      () =>
        new VercelAiSdkAdapter({
          id: "compat-bad",
          provider: "openai-compatible",
          model: "qwen",
        }),
    ).toThrowError(ConfigError);
  });

  it("executes generate() and normalizes message parts, usage, finishReason, and cacheHints", async () => {
    let capturedOptions: Record<string, unknown> | undefined;
    const mockModel = createMockLanguageModel({
      doGenerate: async (options) => {
        capturedOptions = options;
        return {
          content: [
            {
              type: "reasoning",
              text: "Let me check",
              providerMetadata: { anthropic: { signature: "sig-xyz" } },
            },
            { type: "text", text: "Reading file now." },
            {
              type: "tool-call",
              toolCallId: "call-42",
              toolName: "read_file",
              input: JSON.stringify({ path: "README.md" }),
            },
          ],
          finishReason: { unified: "tool-calls", raw: "tool_use" },
          usage: {
            inputTokens: { total: 100, noCache: 40, cacheRead: 50, cacheWrite: 10 },
            outputTokens: { total: 25, text: 15, reasoning: 10 },
          },
          response: { id: "resp-123", modelId: "claude-sonnet-4-5", timestamp: new Date() },
          warnings: [],
        };
      },
    });

    const adapter = new VercelAiSdkAdapter(
      { id: "ant", provider: "anthropic", model: "claude-sonnet-4-5", maxOutputTokens: 2048 },
      { model: mockModel },
    );

    const response = await adapter.generate({
      role: "coder",
      system: "System prompt",
      systemCacheHint: { scope: "system", ttl: "5m" },
      messages: [makeMessage("user", [{ type: "text", text: "Inspect README" }])],
      tools: [
        {
          name: "read_file",
          description: "Reads a file",
          inputJsonSchema: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
          },
          cacheHint: { scope: "tools" },
        },
      ],
      temperature: 0.2,
    });

    expect(response.finishReason).toBe("tool_calls");
    expect(response.rawResponseId).toBe("resp-123");
    expect(response.usage).toEqual({
      inputTokens: 100,
      outputTokens: 25,
      totalTokens: 125,
      cacheReadTokens: 50,
      cacheWriteTokens: 10,
      reasoningTokens: 10,
    });
    expect(response.message.role).toBe("assistant");
    expect(response.message.parts).toEqual([
      { type: "reasoning", text: "Let me check", signature: "sig-xyz" },
      { type: "text", text: "Reading file now." },
      {
        type: "tool_call",
        toolCallId: parseToolCallId("call-42"),
        toolName: "read_file",
        input: { path: "README.md" },
      },
    ]);

    expect(capturedOptions).toBeDefined();
    const prompt = capturedOptions?.["prompt"] as Array<Record<string, unknown>>;
    expect(prompt[0]).toMatchObject({
      role: "system",
      content: "System prompt",
      providerOptions: { anthropic: { cacheControl: { type: "ephemeral", ttl: "5m" } } },
    });
  });

  it("executes stream() and yields normalized StreamChunks", async () => {
    const mockModel = createMockLanguageModel({
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "reasoning-start", id: "r1" });
            controller.enqueue({ type: "reasoning-delta", id: "r1", delta: "Think..." });
            controller.enqueue({ type: "reasoning-end", id: "r1" });
            controller.enqueue({ type: "text-start", id: "t1" });
            controller.enqueue({ type: "text-delta", id: "t1", delta: "Hello " });
            controller.enqueue({ type: "text-delta", id: "t1", delta: "world" });
            controller.enqueue({ type: "text-end", id: "t1" });
            controller.enqueue({ type: "tool-input-start", id: "call-9", toolName: "list_dir" });
            controller.enqueue({ type: "tool-input-delta", id: "call-9", delta: '{"path":"."}' });
            controller.enqueue({ type: "tool-input-end", id: "call-9" });
            controller.enqueue({
              type: "tool-call",
              toolCallId: "call-9",
              toolName: "list_dir",
              input: '{"path":"."}',
            });
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: {
                inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 12, text: 8, reasoning: 4 },
              },
            });
            controller.close();
          },
        }),
      }),
    });

    const adapter = new VercelAiSdkAdapter(
      { id: "oai", provider: "openai", model: "gpt-4o" },
      { model: mockModel },
    );

    const chunks: StreamChunk[] = [];
    for await (const chunk of adapter.stream({
      role: "coder",
      messages: [makeMessage("user", [{ type: "text", text: "hi" }])],
      tools: [
        {
          name: "list_dir",
          description: "Lists directory",
          inputJsonSchema: { type: "object", properties: { path: { type: "string" } } },
        },
      ],
    })) {
      chunks.push(chunk);
    }

    expect(chunks).toEqual([
      { type: "reasoning_delta", delta: "Think..." },
      { type: "text_delta", delta: "Hello " },
      { type: "text_delta", delta: "world" },
      { type: "tool_call_start", toolCallId: parseToolCallId("call-9"), toolName: "list_dir" },
      { type: "tool_call_delta", toolCallId: parseToolCallId("call-9"), delta: '{"path":"."}' },
      {
        type: "tool_call_complete",
        toolCallId: parseToolCallId("call-9"),
        toolName: "list_dir",
        input: { path: "." },
      },
      {
        type: "usage",
        usage: {
          inputTokens: 20,
          outputTokens: 12,
          totalTokens: 32,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 4,
        },
      },
      {
        type: "finish",
        finishReason: "tool_calls",
        usage: {
          inputTokens: 20,
          outputTokens: 12,
          totalTokens: 32,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 4,
        },
      },
    ]);
  });

  it("maps SDK and stream errors into typed ProviderError", async () => {
    const authErr = new LoadAPIKeyError({ message: "Missing key" });
    expect(mapProviderError(authErr)).toMatchObject({
      code: "AUTH_ERROR",
      retryable: false,
    });

    const api401 = new APICallError({
      message: "Unauthorized",
      url: "https://api.example.com",
      requestBodyValues: {},
      statusCode: 401,
    });
    expect(mapProviderError(api401)).toMatchObject({
      code: "AUTH_ERROR",
      retryable: false,
    });

    const api429 = new APICallError({
      message: "Rate limit",
      url: "https://api.example.com",
      requestBodyValues: {},
      statusCode: 429,
      isRetryable: true,
    });
    expect(mapProviderError(api429)).toMatchObject({
      code: "RATE_LIMIT_ERROR",
      retryable: true,
    });

    const retryWrapped = new RetryError({
      message: "Max retries",
      reason: "maxRetriesExceeded",
      errors: [api429],
    });
    expect(mapProviderError(retryWrapped)).toMatchObject({
      code: "RATE_LIMIT_ERROR",
      retryable: true,
    });

    const api503 = new APICallError({
      message: "Service unavailable",
      url: "https://api.example.com",
      requestBodyValues: {},
      statusCode: 503,
      isRetryable: true,
    });
    expect(mapProviderError(api503)).toMatchObject({
      code: "PROVIDER_ERROR",
      retryable: true,
    });

    const failingGenerateModel = createMockLanguageModel({
      doGenerate: async () => {
        throw api401;
      },
    });
    const adapter = new VercelAiSdkAdapter(
      { id: "ant", provider: "anthropic", model: "claude-sonnet-4-5" },
      { model: failingGenerateModel },
    );

    await expect(
      adapter.generate({
        role: "coder",
        messages: [makeMessage("user", [{ type: "text", text: "hi" }])],
      }),
    ).rejects.toMatchObject({
      name: "ProviderError",
      code: "AUTH_ERROR",
    });

    const failingStreamModel = createMockLanguageModel({
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "error", error: api429 });
            controller.close();
          },
        }),
      }),
    });
    const streamAdapter = new VercelAiSdkAdapter(
      { id: "ant", provider: "anthropic", model: "claude-sonnet-4-5" },
      { model: failingStreamModel },
    );

    const consume = async () => {
      for await (const chunk of streamAdapter.stream({
        role: "coder",
        messages: [makeMessage("user", [{ type: "text", text: "hi" }])],
      })) {
        void chunk;
      }
    };

    await expect(consume()).rejects.toBeInstanceOf(ProviderError);
    await expect(consume()).rejects.toMatchObject({
      code: "RATE_LIMIT_ERROR",
      retryable: true,
    });
  });
});
