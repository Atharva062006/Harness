import { z } from "zod";

/** Zod schema for canonical harness error codes. */
export const HarnessErrorCodeSchema = z.enum([
  "CONFIG_ERROR",
  "PROVIDER_ERROR",
  "RATE_LIMIT_ERROR",
  "AUTH_ERROR",
  "CONTEXT_OVERFLOW",
  "PERMISSION_DENIED",
  "SANDBOX_ERROR",
  "TOOL_EXECUTION_ERROR",
  "MCP_ERROR",
  "VERIFICATION_FAILED",
  "ABORTED",
  "NOT_FOUND",
  "VALIDATION_ERROR",
  "INTERNAL_ERROR",
]);

/** Canonical union of harness error classification codes. */
export type HarnessErrorCode = z.infer<typeof HarnessErrorCodeSchema>;

/** Zod schema for JSON-safe serialized errors transported across event logs and RPC boundaries. */
export const SerializedErrorSchema = z.object({
  code: HarnessErrorCodeSchema,
  message: z.string(),
  retryable: z.boolean(),
  causeMessage: z.string().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});

/** Serialized error payload produced by {@link HarnessError.toJSON} and {@link serializeError}. */
export type SerializedError = z.infer<typeof SerializedErrorSchema>;

/** Options accepted by {@link HarnessError}. */
export interface HarnessErrorOptions {
  /** Structured classification code for the error. */
  readonly code: HarnessErrorCode;
  /** Whether the failed operation is safe to retry automatically. */
  readonly retryable?: boolean;
  /** Optional structured diagnostic context safe for serialization. */
  readonly details?: Record<string, unknown>;
  /** Optional underlying error or thrown value. */
  readonly cause?: unknown;
}

/** Common options accepted by concrete {@link HarnessError} subclasses. */
export interface HarnessErrorSubclassOptions {
  /** Whether the failed operation is safe to retry automatically. */
  readonly retryable?: boolean;
  /** Optional structured diagnostic context safe for serialization. */
  readonly details?: Record<string, unknown>;
  /** Optional underlying error or thrown value. */
  readonly cause?: unknown;
}

/** Error codes permitted when constructing a {@link ProviderError}. */
export type ProviderErrorCode = Extract<
  HarnessErrorCode,
  "PROVIDER_ERROR" | "RATE_LIMIT_ERROR" | "AUTH_ERROR"
>;

/** Options accepted by {@link ProviderError}. */
export interface ProviderErrorOptions extends HarnessErrorSubclassOptions {
  /** Specific provider failure classification; defaults to `"PROVIDER_ERROR"`. */
  readonly code?: ProviderErrorCode;
}

function extractErrorMessage(value: unknown): string {
  if (value instanceof Error) {
    return value.message.length > 0 ? value.message : value.name;
  }
  if (typeof value === "string") {
    return value;
  }
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint" ||
    value === null ||
    value === undefined
  ) {
    return String(value);
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * Base typed error class for all harness subsystems.
 * Carries a stable {@link HarnessErrorCode}, retryability flag, and serializable metadata.
 */
export class HarnessError extends Error {
  /** Canonical error classification code. */
  readonly code: HarnessErrorCode;
  /** Indicates whether callers may safely retry the failing operation. */
  readonly retryable: boolean;
  /** Optional structured diagnostic metadata. */
  readonly details?: Record<string, unknown>;

  constructor(message: string, options: HarnessErrorOptions) {
    super(
      message,
      options.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = new.target.name;
    this.code = options.code;
    this.retryable = options.retryable ?? false;
    this.details = options.details;
    Object.setPrototypeOf(this, new.target.prototype);
  }

  /** Serializes this error into a JSON-safe {@link SerializedError} record. */
  toJSON(): SerializedError {
    const causeMessage =
      this.cause !== undefined ? extractErrorMessage(this.cause) : undefined;
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(causeMessage !== undefined ? { causeMessage } : {}),
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}

/** Error raised when harness or provider configuration is missing or invalid. */
export class ConfigError extends HarnessError {
  constructor(message: string, options: HarnessErrorSubclassOptions = {}) {
    super(message, {
      code: "CONFIG_ERROR",
      retryable: options.retryable ?? false,
      details: options.details,
      cause: options.cause,
    });
  }
}

/**
 * Error raised when an LLM provider request fails.
 * Defaults `retryable` to `true` when `code` is `"RATE_LIMIT_ERROR"`, otherwise `false`.
 */
export class ProviderError extends HarnessError {
  constructor(message: string, options: ProviderErrorOptions = {}) {
    const code = options.code ?? "PROVIDER_ERROR";
    const retryable = options.retryable ?? code === "RATE_LIMIT_ERROR";
    super(message, {
      code,
      retryable,
      details: options.details,
      cause: options.cause,
    });
  }
}

/** Error raised when a tool call or workspace action is blocked by permission policy. */
export class PermissionDeniedError extends HarnessError {
  constructor(message: string, options: HarnessErrorSubclassOptions = {}) {
    super(message, {
      code: "PERMISSION_DENIED",
      retryable: options.retryable ?? false,
      details: options.details,
      cause: options.cause,
    });
  }
}

/** Error raised when an execution sandbox (local or Docker) fails to start, run, or isolate. */
export class SandboxError extends HarnessError {
  constructor(message: string, options: HarnessErrorSubclassOptions = {}) {
    super(message, {
      code: "SANDBOX_ERROR",
      retryable: options.retryable ?? false,
      details: options.details,
      cause: options.cause,
    });
  }
}

/** Error raised when a built-in or external tool fails during execution. */
export class ToolExecutionError extends HarnessError {
  constructor(message: string, options: HarnessErrorSubclassOptions = {}) {
    super(message, {
      code: "TOOL_EXECUTION_ERROR",
      retryable: options.retryable ?? false,
      details: options.details,
      cause: options.cause,
    });
  }
}

/** Error raised when an MCP server connection, handshake, or tool call fails. */
export class McpError extends HarnessError {
  constructor(message: string, options: HarnessErrorSubclassOptions = {}) {
    super(message, {
      code: "MCP_ERROR",
      retryable: options.retryable ?? false,
      details: options.details,
      cause: options.cause,
    });
  }
}

/** Error raised when deterministic gates or independent review reject verification. */
export class VerificationFailedError extends HarnessError {
  constructor(message: string, options: HarnessErrorSubclassOptions = {}) {
    super(message, {
      code: "VERIFICATION_FAILED",
      retryable: options.retryable ?? false,
      details: options.details,
      cause: options.cause,
    });
  }
}

/** Error raised when prompt/context size exceeds the model context window. */
export class ContextOverflowError extends HarnessError {
  constructor(message: string, options: HarnessErrorSubclassOptions = {}) {
    super(message, {
      code: "CONTEXT_OVERFLOW",
      retryable: options.retryable ?? false,
      details: options.details,
      cause: options.cause,
    });
  }
}

/** Error raised when schema or boundary input validation fails. */
export class ValidationError extends HarnessError {
  constructor(message: string, options: HarnessErrorSubclassOptions = {}) {
    super(message, {
      code: "VALIDATION_ERROR",
      retryable: options.retryable ?? false,
      details: options.details,
      cause: options.cause,
    });
  }
}

/** Type guard verifying whether an unknown thrown value is a {@link HarnessError}. */
export function isHarnessError(err: unknown): err is HarnessError {
  return err instanceof HarnessError;
}

/**
 * Normalizes any unknown error or thrown value into a JSON-safe {@link SerializedError}.
 *
 * @param err - Caught error, {@link HarnessError}, string, or arbitrary value.
 * @returns A validated {@link SerializedError} payload.
 */
export function serializeError(err: unknown): SerializedError {
  if (isHarnessError(err)) {
    return err.toJSON();
  }
  if (err instanceof Error) {
    const causeMessage =
      err.cause !== undefined ? extractErrorMessage(err.cause) : undefined;
    return {
      code: err.name === "AbortError" ? "ABORTED" : "INTERNAL_ERROR",
      message: err.message.length > 0 ? err.message : err.name,
      retryable: false,
      ...(causeMessage !== undefined ? { causeMessage } : {}),
    };
  }
  const parsed = SerializedErrorSchema.safeParse(err);
  if (parsed.success) {
    return parsed.data;
  }
  return {
    code: "INTERNAL_ERROR",
    message: extractErrorMessage(err),
    retryable: false,
  };
}
