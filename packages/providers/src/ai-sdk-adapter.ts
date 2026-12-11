import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
  APICallError,
  LoadAPIKeyError,
  RetryError,
  generateText,
  jsonSchema,
  streamText,
  tool,
  type AssistantModelMessage,
  type FinishReason as AiFinishReason,
  type JSONSchema7,
  type LanguageModel,
  type LanguageModelUsage,
  type ModelMessage,
  type SystemModelMessage,
  type TextPart as AiTextPart,
  type TextStreamPart,
  type ToolCallPart as AiToolCallPart,
  type ToolModelMessage,
  type ToolResultPart as AiToolResultPart,
  type ToolSet,
  type UserModelMessage,
} from "ai";
import {
  ConfigError,
  ProviderError,
  createId,
  isHarnessError,
  parseToolCallId,
  type CacheHint,
  type CanonicalMessage,
  type FinishReason,
  type MessagePart,
  type ModelAdapter,
  type ModelCapabilities,
  type ModelConfig,
  type ModelRequest,
  type ModelResponse,
  type ModelToolSpec,
  type ProviderErrorCode,
  type ProviderKind,
  type StreamChunk,
  type TokenUsage,
} from "@harness/contracts";
import { resolveApiKey } from "./config-store.js";

/** JSON-compatible value accepted inside AI SDK provider options. */
export type AiJsonValue =
  | null
  | string
  | number
  | boolean
  | { [key: string]: AiJsonValue | undefined }
  | readonly AiJsonValue[];

/** AI SDK `providerOptions` map matching `SharedV4ProviderOptions`. */
export type AiProviderOptions = Record<string, { [key: string]: AiJsonValue | undefined }>;

interface AiReasoningPart {
  type: "reasoning";
  text: string;
  providerOptions?: AiProviderOptions;
}

type AiToolResultOutput =
  | { type: "text"; value: string }
  | { type: "error-text"; value: string };

/** Injectable AI SDK generation functions for testing {@link VercelAiSdkAdapter}. */
export interface AiSdkFunctions {
  generateText: typeof generateText;
  streamText: typeof streamText;
}

/** Injectable provider factory functions for testing {@link VercelAiSdkAdapter}. */
export interface ProviderFactories {
  createAnthropic: typeof createAnthropic;
  createOpenAI: typeof createOpenAI;
  createGoogleGenerativeAI: typeof createGoogleGenerativeAI;
  createOpenAICompatible: typeof createOpenAICompatible;
}

/** Configuration options accepted by {@link VercelAiSdkAdapter}. */
export interface VercelAiSdkAdapterOptions {
  env?: Record<string, string | undefined>;
  model?: LanguageModel;
  sdk?: Partial<AiSdkFunctions>;
  providers?: Partial<ProviderFactories>;
}

/** Context metadata attached to mapped {@link ProviderError} instances. */
export interface ProviderErrorContext {
  provider?: ProviderKind;
  model?: string;
  profileId?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Converts a {@link CacheHint} into Anthropic `providerOptions.anthropic.cacheControl` when caching is enabled. */
export function toAnthropicCacheControl(
  hint: CacheHint | undefined,
  promptCachingEnabled: boolean,
): AiProviderOptions | undefined {
  if (!promptCachingEnabled || hint === undefined) {
    return undefined;
  }
  const cacheControl: { type: "ephemeral"; ttl?: "5m" | "1h" } = {
    type: "ephemeral",
    ...(hint.ttl === "5m" || hint.ttl === "1h" ? { ttl: hint.ttl } : {}),
  };
  return {
    anthropic: {
      cacheControl,
    },
  };
}

function toAiJsonObject(value: Record<string, unknown>): { [key: string]: AiJsonValue | undefined } {
  const out: { [key: string]: AiJsonValue | undefined } = {};
  for (const [k, v] of Object.entries(value)) {
    const converted = toAiJsonValue(v);
    if (converted !== undefined) {
      out[k] = converted;
    }
  }
  return out;
}

function toAiJsonValue(value: unknown): AiJsonValue | undefined {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => toAiJsonValue(item) ?? null);
  }
  if (isRecord(value)) {
    return toAiJsonObject(value);
  }
  return undefined;
}

function toAiProviderOptions(
  options: Record<string, unknown> | undefined,
): AiProviderOptions | undefined {
  if (options === undefined) {
    return undefined;
  }
  const result: AiProviderOptions = {};
  for (const [key, value] of Object.entries(options)) {
    if (isRecord(value)) {
      result[key] = toAiJsonObject(value);
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function convertSystemMessage(
  msg: CanonicalMessage,
  promptCachingEnabled: boolean,
): SystemModelMessage {
  const texts: string[] = [];
  let hint: CacheHint | undefined;
  for (const part of msg.parts) {
    if (part.type === "text") {
      texts.push(part.text);
      if (part.cacheHint !== undefined) {
        hint = part.cacheHint;
      }
    }
  }
  const providerOptions = toAnthropicCacheControl(hint, promptCachingEnabled);
  return {
    role: "system",
    content: texts.join("\n"),
    ...(providerOptions !== undefined ? { providerOptions } : {}),
  };
}

function convertUserMessage(
  msg: CanonicalMessage,
  promptCachingEnabled: boolean,
): UserModelMessage {
  const content: Array<AiTextPart> = [];
  for (const part of msg.parts) {
    if (part.type === "text") {
      const providerOptions = toAnthropicCacheControl(part.cacheHint, promptCachingEnabled);
      content.push({
        type: "text",
        text: part.text,
        ...(providerOptions !== undefined ? { providerOptions } : {}),
      });
    }
  }
  return {
    role: "user",
    content: content.length > 0 ? content : [{ type: "text", text: "" }],
  };
}

function convertToolResultOutput(content: string, isError?: boolean): AiToolResultOutput {
  return isError === true
    ? { type: "error-text", value: content }
    : { type: "text", value: content };
}

function convertAssistantMessage(
  msg: CanonicalMessage,
  promptCachingEnabled: boolean,
): AssistantModelMessage {
  const content: Array<AiTextPart | AiReasoningPart | AiToolCallPart | AiToolResultPart> = [];
  for (const part of msg.parts) {
    if (part.type === "text") {
      const providerOptions = toAnthropicCacheControl(part.cacheHint, promptCachingEnabled);
      content.push({
        type: "text",
        text: part.text,
        ...(providerOptions !== undefined ? { providerOptions } : {}),
      });
    } else if (part.type === "reasoning") {
      const reasoningPart: AiReasoningPart = {
        type: "reasoning",
        text: part.text,
        ...(part.signature !== undefined
          ? { providerOptions: { anthropic: { signature: part.signature } } }
          : {}),
      };
      content.push(reasoningPart);
    } else if (part.type === "tool_call") {
      content.push({
        type: "tool-call",
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        input: part.input,
      });
    } else if (part.type === "tool_result") {
      const providerOptions = toAnthropicCacheControl(part.cacheHint, promptCachingEnabled);
      content.push({
        type: "tool-result",
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        output: convertToolResultOutput(part.content, part.isError),
        ...(providerOptions !== undefined ? { providerOptions } : {}),
      });
    }
  }
  return {
    role: "assistant",
    content: content.length > 0 ? content : [{ type: "text", text: "" }],
  };
}

function convertToolMessage(
  msg: CanonicalMessage,
  promptCachingEnabled: boolean,
): ToolModelMessage {
  const content: Array<AiToolResultPart> = [];
  for (const part of msg.parts) {
    if (part.type === "tool_result") {
      const providerOptions = toAnthropicCacheControl(part.cacheHint, promptCachingEnabled);
      content.push({
        type: "tool-result",
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        output: convertToolResultOutput(part.content, part.isError),
        ...(providerOptions !== undefined ? { providerOptions } : {}),
      });
    }
  }
  return {
    role: "tool",
    content,
  };
}

/** Converts canonical harness messages into AI SDK {@link ModelMessage} items with optional Anthropic cache controls. */
export function convertCanonicalMessages(
  messages: CanonicalMessage[],
  promptCachingEnabled: boolean,
): { messages: ModelMessage[]; hasSystemMessages: boolean } {
  const converted: ModelMessage[] = [];
  let hasSystemMessages = false;

  for (const msg of messages) {
    switch (msg.role) {
      case "system":
        hasSystemMessages = true;
        converted.push(convertSystemMessage(msg, promptCachingEnabled));
        break;
      case "user":
        converted.push(convertUserMessage(msg, promptCachingEnabled));
        break;
      case "assistant":
        converted.push(convertAssistantMessage(msg, promptCachingEnabled));
        break;
      case "tool":
        converted.push(convertToolMessage(msg, promptCachingEnabled));
        break;
    }
  }

  return { messages: converted, hasSystemMessages };
}

/** Converts harness {@link ModelToolSpec} declarations into an AI SDK {@link ToolSet}. */
export function convertTools(
  toolSpecs: ModelToolSpec[] | undefined,
  promptCachingEnabled: boolean,
): ToolSet | undefined {
  if (toolSpecs === undefined || toolSpecs.length === 0) {
    return undefined;
  }

  const tools: ToolSet = {};
  for (const spec of toolSpecs) {
    const providerOptions = toAnthropicCacheControl(spec.cacheHint, promptCachingEnabled);
    tools[spec.name] = tool({
      description: spec.description,
      inputSchema: jsonSchema<Record<string, unknown>>(spec.inputJsonSchema as JSONSchema7),
      ...(providerOptions !== undefined ? { providerOptions } : {}),
    });
  }
  return tools;
}

/** Maps an AI SDK finish reason into a canonical harness {@link FinishReason}. */
export function mapFinishReason(reason: AiFinishReason): FinishReason {
  switch (reason) {
    case "stop":
    case "other":
      return "stop";
    case "tool-calls":
      return "tool_calls";
    case "length":
      return "length";
    case "content-filter":
      return "content_filter";
    case "interrupted":
      return "aborted";
    case "error":
      return "error";
  }
}

/** Normalizes AI SDK {@link LanguageModelUsage} into canonical harness {@link TokenUsage}. */
export function mapTokenUsage(usage: LanguageModelUsage): TokenUsage {
  const inputTokens = Math.max(0, Math.trunc(usage.inputTokens ?? 0));
  const outputTokens = Math.max(0, Math.trunc(usage.outputTokens ?? 0));
  const totalTokens = Math.max(0, Math.trunc(usage.totalTokens ?? inputTokens + outputTokens));
  const cacheReadTokens = usage.inputTokenDetails?.cacheReadTokens;
  const cacheWriteTokens = usage.inputTokenDetails?.cacheWriteTokens;
  const reasoningTokens = usage.outputTokenDetails?.reasoningTokens;

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cacheReadTokens !== undefined && cacheReadTokens >= 0
      ? { cacheReadTokens: Math.trunc(cacheReadTokens) }
      : {}),
    ...(cacheWriteTokens !== undefined && cacheWriteTokens >= 0
      ? { cacheWriteTokens: Math.trunc(cacheWriteTokens) }
      : {}),
    ...(reasoningTokens !== undefined && reasoningTokens >= 0
      ? { reasoningTokens: Math.trunc(reasoningTokens) }
      : {}),
  };
}

function classifyStatusCode(statusCode: number | undefined): {
  code: ProviderErrorCode;
  retryable?: boolean;
} {
  if (statusCode === 401 || statusCode === 403) {
    return { code: "AUTH_ERROR", retryable: false };
  }
  if (statusCode === 429) {
    return { code: "RATE_LIMIT_ERROR", retryable: true };
  }
  if (statusCode !== undefined && (statusCode >= 500 || statusCode === 408 || statusCode === 409)) {
    return { code: "PROVIDER_ERROR", retryable: true };
  }
  return { code: "PROVIDER_ERROR" };
}

function extractStatusCode(error: unknown): number | undefined {
  if (!isRecord(error)) {
    return undefined;
  }
  if (typeof error["statusCode"] === "number") {
    return error["statusCode"];
  }
  if (typeof error["status"] === "number") {
    return error["status"];
  }
  return undefined;
}

interface RetryErrorLike {
  readonly lastError?: unknown;
}

interface LoadApiKeyErrorLike extends Error {
  readonly message: string;
}

interface ApiCallErrorLike extends Error {
  readonly message: string;
  readonly url?: string;
  readonly statusCode?: number;
  readonly isRetryable?: boolean;
}

function isRetryError(error: unknown): error is RetryErrorLike {
  return RetryError.isInstance(error) || (error instanceof Error && error.name === "AI_RetryError");
}

function isLoadApiKeyError(error: unknown): error is LoadApiKeyErrorLike {
  return (
    LoadAPIKeyError.isInstance(error) ||
    (error instanceof Error && error.name === "AI_LoadAPIKeyError")
  );
}

function isApiCallError(error: unknown): error is ApiCallErrorLike {
  return (
    APICallError.isInstance(error) ||
    (error instanceof Error && error.name === "AI_APICallError")
  );
}

/** Maps unknown SDK, HTTP, or provider errors into a typed {@link ProviderError}. */
export function mapProviderError(
  error: unknown,
  context: ProviderErrorContext = {},
): ProviderError {
  if (error instanceof ProviderError) {
    return error;
  }

  if (isRetryError(error) && error.lastError !== undefined) {
    return mapProviderError(error.lastError, context);
  }

  const baseDetails: Record<string, unknown> = {
    ...(context.profileId !== undefined ? { profileId: context.profileId } : {}),
    ...(context.provider !== undefined ? { provider: context.provider } : {}),
    ...(context.model !== undefined ? { model: context.model } : {}),
  };

  if (isLoadApiKeyError(error)) {
    return new ProviderError(error.message, {
      code: "AUTH_ERROR",
      retryable: false,
      cause: error,
      details: baseDetails,
    });
  }

  if (isApiCallError(error)) {
    const classification = classifyStatusCode(error.statusCode);
    const retryable = classification.retryable ?? error.isRetryable ?? false;
    return new ProviderError(error.message, {
      code: classification.code,
      retryable,
      cause: error,
      details: {
        ...baseDetails,
        ...(error.statusCode !== undefined ? { statusCode: error.statusCode } : {}),
        ...(error.url !== undefined && error.url.length > 0 ? { url: error.url } : {}),
      },
    });
  }

  const statusCode = extractStatusCode(error);
  if (statusCode !== undefined) {
    const classification = classifyStatusCode(statusCode);
    const message = error instanceof Error ? error.message : String(error);
    return new ProviderError(message, {
      code: classification.code,
      retryable: classification.retryable ?? false,
      cause: error,
      details: { ...baseDetails, statusCode },
    });
  }

  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "Provider request failed";
  const lower = message.toLowerCase();

  if (
    lower.includes("api key") ||
    lower.includes("unauthorized") ||
    lower.includes("authentication") ||
    lower.includes("invalid key") ||
    lower.includes("forbidden")
  ) {
    return new ProviderError(message, {
      code: "AUTH_ERROR",
      retryable: false,
      cause: error,
      details: baseDetails,
    });
  }

  if (lower.includes("rate limit") || lower.includes("too many requests") || lower.includes("quota")) {
    return new ProviderError(message, {
      code: "RATE_LIMIT_ERROR",
      retryable: true,
      cause: error,
      details: baseDetails,
    });
  }

  return new ProviderError(message, {
    code: "PROVIDER_ERROR",
    retryable: false,
    cause: error,
    details: baseDetails,
  });
}

function buildLanguageModel(
  config: ModelConfig,
  env: Record<string, string | undefined>,
  factories: ProviderFactories,
): LanguageModel {
  const apiKey = resolveApiKey(config, env);

  switch (config.provider) {
    case "anthropic": {
      const provider = factories.createAnthropic({
        ...(apiKey !== undefined ? { apiKey } : {}),
        ...(config.baseUrl !== undefined ? { baseURL: config.baseUrl } : {}),
        ...(config.headers !== undefined ? { headers: config.headers } : {}),
      });
      return provider(config.model);
    }
    case "openai": {
      const provider = factories.createOpenAI({
        ...(apiKey !== undefined ? { apiKey } : {}),
        ...(config.baseUrl !== undefined ? { baseURL: config.baseUrl } : {}),
        ...(config.headers !== undefined ? { headers: config.headers } : {}),
      });
      return provider(config.model);
    }
    case "google": {
      const provider = factories.createGoogleGenerativeAI({
        ...(apiKey !== undefined ? { apiKey } : {}),
        ...(config.baseUrl !== undefined ? { baseURL: config.baseUrl } : {}),
        ...(config.headers !== undefined ? { headers: config.headers } : {}),
      });
      return provider(config.model);
    }
    case "openai-compatible": {
      if (config.baseUrl === undefined) {
        throw new ConfigError(
          `Model profile "${config.id}" with provider "openai-compatible" requires a baseUrl`,
          { details: { profileId: config.id, provider: config.provider } },
        );
      }
      const provider = factories.createOpenAICompatible({
        name: config.id,
        baseURL: config.baseUrl,
        includeUsage: true,
        ...(apiKey !== undefined ? { apiKey } : {}),
        ...(config.headers !== undefined ? { headers: config.headers } : {}),
      });
      return provider(config.model);
    }
  }
}

function buildCapabilities(config: ModelConfig): ModelCapabilities {
  return {
    streaming: true,
    tools: config.supportsTools ?? true,
    reasoning: config.supportsReasoning ?? config.provider !== "openai-compatible",
    promptCaching: config.supportsCaching ?? config.provider === "anthropic",
    ...(config.contextWindowTokens !== undefined
      ? { maxContextTokens: config.contextWindowTokens }
      : {}),
  };
}

function extractReasoningSignature(metadata: unknown): string | undefined {
  if (!isRecord(metadata)) {
    return undefined;
  }
  const anthropicMeta = metadata["anthropic"];
  if (!isRecord(anthropicMeta)) {
    return undefined;
  }
  return typeof anthropicMeta["signature"] === "string" ? anthropicMeta["signature"] : undefined;
}

function mapGenerateResultToResponse(
  result: Awaited<ReturnType<typeof generateText<ToolSet>>>,
): ModelResponse {
  const parts: MessagePart[] = [];

  for (const part of result.content) {
    if (part.type === "reasoning") {
      const signature = extractReasoningSignature(part.providerMetadata);
      parts.push({
        type: "reasoning",
        text: part.text,
        ...(signature !== undefined ? { signature } : {}),
      });
    } else if (part.type === "text") {
      parts.push({
        type: "text",
        text: part.text,
      });
    } else if (part.type === "tool-call") {
      parts.push({
        type: "tool_call",
        toolCallId: parseToolCallId(part.toolCallId),
        toolName: part.toolName,
        input: isRecord(part.input) ? part.input : {},
      });
    }
  }

  if (parts.length === 0) {
    if (result.reasoningText !== undefined && result.reasoningText.length > 0) {
      parts.push({ type: "reasoning", text: result.reasoningText });
    }
    if (result.text.length > 0) {
      parts.push({ type: "text", text: result.text });
    }
    for (const tc of result.toolCalls) {
      parts.push({
        type: "tool_call",
        toolCallId: parseToolCallId(tc.toolCallId),
        toolName: tc.toolName,
        input: isRecord(tc.input) ? tc.input : {},
      });
    }
  }

  const rawResponseId = result.response?.id ?? result.finalStep?.response?.id;

  return {
    message: {
      id: createId("msg"),
      role: "assistant",
      parts,
      createdAt: new Date().toISOString(),
    },
    finishReason: mapFinishReason(result.finishReason),
    usage: mapTokenUsage(result.usage),
    ...(rawResponseId !== undefined && rawResponseId.length > 0 ? { rawResponseId } : {}),
  };
}

/** Adapts Vercel AI SDK v7 language models to the harness {@link ModelAdapter} contract. */
export class VercelAiSdkAdapter implements ModelAdapter {
  /** Configured profile identifier for this adapter instance. */
  readonly id: string;
  /** Provider backend family handling requests. */
  readonly provider: ProviderKind;
  /** Upstream model identifier string. */
  readonly model: string;
  /** Declared capabilities of this model/provider pairing. */
  readonly capabilities: ModelCapabilities;

  private readonly config: ModelConfig;
  private readonly languageModel: LanguageModel;
  private readonly sdk: AiSdkFunctions;

  constructor(config: ModelConfig, options: VercelAiSdkAdapterOptions = {}) {
    this.config = config;
    this.id = config.id;
    this.provider = config.provider;
    this.model = config.model;
    this.capabilities = buildCapabilities(config);

    this.sdk = {
      generateText: options.sdk?.generateText ?? generateText,
      streamText: options.sdk?.streamText ?? streamText,
    };

    const factories: ProviderFactories = {
      createAnthropic: options.providers?.createAnthropic ?? createAnthropic,
      createOpenAI: options.providers?.createOpenAI ?? createOpenAI,
      createGoogleGenerativeAI:
        options.providers?.createGoogleGenerativeAI ?? createGoogleGenerativeAI,
      createOpenAICompatible: options.providers?.createOpenAICompatible ?? createOpenAICompatible,
    };

    this.languageModel =
      options.model ?? buildLanguageModel(config, options.env ?? process.env, factories);
  }

  private buildCallInput(request: ModelRequest) {
    const promptCaching = this.capabilities.promptCaching;
    const { messages, hasSystemMessages } = convertCanonicalMessages(
      request.messages,
      promptCaching,
    );
    const tools = convertTools(
      this.capabilities.tools ? request.tools : undefined,
      promptCaching,
    );

    let instructions: SystemModelMessage | string | undefined;
    if (request.system !== undefined) {
      const systemProviderOptions = toAnthropicCacheControl(
        request.systemCacheHint,
        promptCaching,
      );
      instructions =
        systemProviderOptions !== undefined
          ? { role: "system", content: request.system, providerOptions: systemProviderOptions }
          : request.system;
    }

    const maxOutputTokens = request.maxOutputTokens ?? this.config.maxOutputTokens;
    const temperature = request.temperature ?? this.config.temperature;
    const providerOptions = toAiProviderOptions(request.providerOptions);

    return {
      model: this.languageModel,
      ...(instructions !== undefined ? { instructions } : {}),
      messages,
      ...(hasSystemMessages ? { allowSystemInMessages: true } : {}),
      ...(tools !== undefined ? { tools } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
      ...(request.signal !== undefined ? { abortSignal: request.signal } : {}),
      ...(providerOptions !== undefined ? { providerOptions } : {}),
    };
  }

  /** Executes a single non-streaming completion request via AI SDK `generateText`. */
  async generate(request: ModelRequest): Promise<ModelResponse> {
    try {
      const result = await this.sdk.generateText<ToolSet>(this.buildCallInput(request));
      return mapGenerateResultToResponse(result);
    } catch (error) {
      if (isHarnessError(error)) {
        throw error;
      }
      throw mapProviderError(error, {
        profileId: this.id,
        provider: this.provider,
        model: this.model,
      });
    }
  }

  /** Executes a streaming completion request via AI SDK `streamText` and yields normalized chunks. */
  async *stream(request: ModelRequest): AsyncIterable<StreamChunk> {
    try {
      const result = this.sdk.streamText<ToolSet>(this.buildCallInput(request));

      for await (const part of result.stream) {
        const chunk = this.mapStreamPart(part);
        if (chunk !== undefined) {
          yield chunk;
        }
      }
    } catch (error) {
      if (isHarnessError(error)) {
        throw error;
      }
      throw mapProviderError(error, {
        profileId: this.id,
        provider: this.provider,
        model: this.model,
      });
    }
  }

  private mapStreamPart(part: TextStreamPart<ToolSet>): StreamChunk | undefined {
    switch (part.type) {
      case "text-delta":
        return { type: "text_delta", delta: part.text };
      case "reasoning-delta":
        return { type: "reasoning_delta", delta: part.text };
      case "tool-input-start":
        return {
          type: "tool_call_start",
          toolCallId: parseToolCallId(part.id),
          toolName: part.toolName,
        };
      case "tool-input-delta":
        return {
          type: "tool_call_delta",
          toolCallId: parseToolCallId(part.id),
          delta: part.delta,
        };
      case "tool-call":
        return {
          type: "tool_call_complete",
          toolCallId: parseToolCallId(part.toolCallId),
          toolName: part.toolName,
          input: isRecord(part.input) ? part.input : {},
        };
      case "finish-step":
        return {
          type: "usage",
          usage: mapTokenUsage(part.usage),
        };
      case "finish":
        return {
          type: "finish",
          finishReason: mapFinishReason(part.finishReason),
          usage: mapTokenUsage(part.totalUsage),
        };
      case "abort":
        return {
          type: "finish",
          finishReason: "aborted",
        };
      case "error":
        throw mapProviderError(part.error, {
          profileId: this.id,
          provider: this.provider,
          model: this.model,
        });
      default:
        return undefined;
    }
  }
}
