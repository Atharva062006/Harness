import type {
  CachePolicyDecision,
  CacheStrategy,
  CacheTtl,
  CanonicalMessage,
} from "@harness/contracts";

/** Configuration options for {@link DefaultPrefixCacheStrategy}. */
export interface DefaultPrefixCacheStrategyOptions {
  readonly ttl?: CacheTtl;
  readonly minSystemChars?: number;
  readonly minHistoryMessages?: number;
}

function hasCacheablePart(message: CanonicalMessage): boolean {
  return message.parts.some(
    (part) => part.type === "text" || part.type === "tool_result",
  );
}

/** Cache strategy that emits no prompt cache hints. */
export class NoopCacheStrategy implements CacheStrategy {
  readonly name = "noop";

  /** Returns an empty cache placement decision. */
  planHints(input: {
    system: string;
    messages: readonly CanonicalMessage[];
    toolCount: number;
  }): CachePolicyDecision {
    return input.toolCount < 0 ? {} : {};
  }
}

/** Default prefix cache strategy placing hints on system, tools, and trailing history. */
export class DefaultPrefixCacheStrategy implements CacheStrategy {
  readonly name = "default-prefix";
  private readonly ttl: CacheTtl;
  private readonly minSystemChars: number;
  private readonly minHistoryMessages: number;

  /** Creates a prefix cache strategy with optional TTL and minimum thresholds. */
  constructor(options: DefaultPrefixCacheStrategyOptions = {}) {
    this.ttl = options.ttl ?? "ephemeral";
    this.minSystemChars = options.minSystemChars ?? 1;
    this.minHistoryMessages = options.minHistoryMessages ?? 1;
  }

  /** Plans system, tool, and trailing history cache breakpoints. */
  planHints(input: {
    system: string;
    messages: readonly CanonicalMessage[];
    toolCount: number;
  }): CachePolicyDecision {
    const attachSystemHint =
      input.system.trim().length >= this.minSystemChars
        ? { scope: "system" as const, ttl: this.ttl, priority: 100 }
        : undefined;

    const attachToolHint =
      input.toolCount > 0
        ? { scope: "tools" as const, ttl: this.ttl, priority: 90 }
        : undefined;

    let messageHintIndices:
      | ReadonlyArray<{
          readonly index: number;
          readonly hint: {
            readonly scope: "history";
            readonly ttl: CacheTtl;
            readonly priority: number;
          };
        }>
      | undefined;

    if (input.messages.length >= this.minHistoryMessages) {
      for (let i = input.messages.length - 1; i >= 0; i--) {
        const msg = input.messages[i];
        if (msg && hasCacheablePart(msg)) {
          messageHintIndices = [
            {
              index: i,
              hint: {
                scope: "history",
                ttl: this.ttl,
                priority: 80,
              },
            },
          ];
          break;
        }
      }
    }

    return {
      ...(attachSystemHint !== undefined ? { attachSystemHint } : {}),
      ...(attachToolHint !== undefined ? { attachToolHint } : {}),
      ...(messageHintIndices !== undefined ? { messageHintIndices } : {}),
    };
  }
}
