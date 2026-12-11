import {
  type CanonicalEvent,
  type MetricsCollector,
  type MetricsSummary,
  type SessionId,
  type TokenMetrics,
  type TokenUsage,
} from "@harness/contracts";

interface RoleAccumulator {
  llmCalls: number;
  tokens: TokenMetrics;
}

interface SessionAccumulator {
  totalLlmCalls: number;
  totalToolCalls: number;
  failedToolCalls: number;
  verifyRuns: number;
  compactionCount: number;
  turnDurationMs: number;
  componentDurationMs: number;
  hasTurnCompleted: boolean;
  tokens: TokenMetrics;
  byRole: Map<string, RoleAccumulator>;
}

function createEmptyTokenMetrics(): TokenMetrics {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
  };
}

function cloneTokenMetrics(metrics: TokenMetrics): TokenMetrics {
  return { ...metrics };
}

function addTokenUsage(target: TokenMetrics, usage: TokenUsage): void {
  target.inputTokens += usage.inputTokens;
  target.outputTokens += usage.outputTokens;
  target.cacheReadTokens += usage.cacheReadTokens ?? 0;
  target.cacheWriteTokens += usage.cacheWriteTokens ?? 0;
  target.totalTokens += usage.totalTokens;
  target.estimatedCostUsd += usage.estimatedCostUsd ?? 0;
}

function createEmptySessionAccumulator(): SessionAccumulator {
  return {
    totalLlmCalls: 0,
    totalToolCalls: 0,
    failedToolCalls: 0,
    verifyRuns: 0,
    compactionCount: 0,
    turnDurationMs: 0,
    componentDurationMs: 0,
    hasTurnCompleted: false,
    tokens: createEmptyTokenMetrics(),
    byRole: new Map<string, RoleAccumulator>(),
  };
}

/** In-memory telemetry aggregator computing per-session and per-role metrics from canonical events. */
export class InMemoryMetricsCollector implements MetricsCollector {
  private readonly sessions = new Map<SessionId, SessionAccumulator>();

  /** Ingests a canonical event and updates session and role counters. */
  record(event: CanonicalEvent): void {
    let acc = this.sessions.get(event.sessionId);
    if (!acc) {
      acc = createEmptySessionAccumulator();
      this.sessions.set(event.sessionId, acc);
    }

    switch (event.type) {
      case "llm.completed": {
        acc.totalLlmCalls += 1;
        acc.componentDurationMs += event.durationMs;
        addTokenUsage(acc.tokens, event.usage);

        let roleAcc = acc.byRole.get(event.role);
        if (!roleAcc) {
          roleAcc = {
            llmCalls: 0,
            tokens: createEmptyTokenMetrics(),
          };
          acc.byRole.set(event.role, roleAcc);
        }
        roleAcc.llmCalls += 1;
        addTokenUsage(roleAcc.tokens, event.usage);
        break;
      }
      case "tool.completed": {
        acc.totalToolCalls += 1;
        if (!event.ok) {
          acc.failedToolCalls += 1;
        }
        acc.componentDurationMs += event.durationMs;
        break;
      }
      case "verify.started": {
        acc.verifyRuns += 1;
        break;
      }
      case "verify.gate_completed": {
        acc.componentDurationMs += event.durationMs;
        break;
      }
      case "context.compacted": {
        acc.compactionCount += 1;
        break;
      }
      case "turn.completed": {
        acc.hasTurnCompleted = true;
        acc.turnDurationMs += event.durationMs;
        break;
      }
      default:
        break;
    }
  }

  /** Returns a defensive {@link MetricsSummary} snapshot for the specified session. */
  getSummary(sessionId: SessionId): MetricsSummary {
    const acc = this.sessions.get(sessionId);
    if (!acc) {
      return {
        sessionId,
        totalLlmCalls: 0,
        totalToolCalls: 0,
        failedToolCalls: 0,
        verifyRuns: 0,
        compactionCount: 0,
        totalDurationMs: 0,
        tokens: createEmptyTokenMetrics(),
        byRole: {},
      };
    }

    const byRole: MetricsSummary["byRole"] = {};
    for (const [role, roleAcc] of acc.byRole.entries()) {
      byRole[role] = {
        llmCalls: roleAcc.llmCalls,
        tokens: cloneTokenMetrics(roleAcc.tokens),
      };
    }

    return {
      sessionId,
      totalLlmCalls: acc.totalLlmCalls,
      totalToolCalls: acc.totalToolCalls,
      failedToolCalls: acc.failedToolCalls,
      verifyRuns: acc.verifyRuns,
      compactionCount: acc.compactionCount,
      totalDurationMs: acc.hasTurnCompleted
        ? acc.turnDurationMs
        : acc.componentDurationMs,
      tokens: cloneTokenMetrics(acc.tokens),
      byRole,
    };
  }

  /** Clears accumulated telemetry for a single session, or all sessions when omitted. */
  reset(sessionId?: SessionId): void {
    if (sessionId !== undefined) {
      this.sessions.delete(sessionId);
      return;
    }
    this.sessions.clear();
  }
}
