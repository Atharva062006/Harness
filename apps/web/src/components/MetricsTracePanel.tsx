import type { CanonicalEvent, MetricsSummary } from "@harness/contracts";
import { RefreshCw } from "lucide-react";
import { useState, type JSX } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
} from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";

export interface MetricsTracePanelProps {
  readonly metrics?: MetricsSummary;
  readonly traces: readonly CanonicalEvent[];
  readonly disabled: boolean;
  readonly onRefresh: () => void;
}

/** Displays session token/cost metrics and canonical event traces using shadcn/ui primitives. */
export function MetricsTracePanel({
  metrics,
  traces,
  disabled,
  onRefresh,
}: MetricsTracePanelProps): JSX.Element {
  const [filter, setFilter] = useState("");
  const needle = filter.trim().toLowerCase();
  const visibleTraces = [...traces]
    .reverse()
    .filter((event) =>
      needle.length === 0 ? true : event.type.toLowerCase().includes(needle),
    )
    .slice(0, 100);

  return (
    <ScrollArea className="h-full p-3">
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold">Metrics & Traces</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={onRefresh}
          >
            <RefreshCw data-icon="inline-start" />
            Refresh
          </Button>
        </div>

        {metrics !== undefined && (
          <Card>
            <CardHeader>
              <CardTitle className="text-xs">Session Summary</CardTitle>
            </CardHeader>
            <CardContent className="grid grid-cols-2 gap-2 text-xs">
              <div className="bg-muted/40 rounded-md border p-2">
                <div className="text-muted-foreground text-[10px]">Tokens</div>
                <div className="font-mono font-semibold">
                  {metrics.tokens.totalTokens.toLocaleString()}
                </div>
                <div className="text-muted-foreground text-[10px]">
                  in {metrics.tokens.inputTokens} / out{" "}
                  {metrics.tokens.outputTokens}
                </div>
              </div>
              <div className="bg-muted/40 rounded-md border p-2">
                <div className="text-muted-foreground text-[10px]">
                  Cache & Cost
                </div>
                <div className="font-mono font-semibold">
                  ${metrics.tokens.estimatedCostUsd.toFixed(4)}
                </div>
                <div className="text-muted-foreground text-[10px]">
                  read {metrics.tokens.cacheReadTokens} / write{" "}
                  {metrics.tokens.cacheWriteTokens}
                </div>
              </div>
              <div className="bg-muted/40 rounded-md border p-2">
                <div className="text-muted-foreground text-[10px]">
                  LLM / Tools
                </div>
                <div className="font-mono font-semibold">
                  {metrics.totalLlmCalls} / {metrics.totalToolCalls}
                </div>
                <div className="text-muted-foreground text-[10px]">
                  failed tools: {metrics.failedToolCalls}
                </div>
              </div>
              <div className="bg-muted/40 rounded-md border p-2">
                <div className="text-muted-foreground text-[10px]">
                  Verify / Compact
                </div>
                <div className="font-mono font-semibold">
                  {metrics.verifyRuns} / {metrics.compactionCount}
                </div>
                <div className="text-muted-foreground text-[10px]">
                  {metrics.totalDurationMs}ms total
                </div>
              </div>
            </CardContent>
          </Card>
        )}

        <div className="flex flex-col gap-2">
          <Input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter events (e.g. tool, verify, llm)..."
            className="h-8 text-xs"
          />
          <div className="flex flex-col gap-1.5">
            {visibleTraces.length === 0 ? (
              <Empty className="p-4">
                <EmptyHeader>
                  <EmptyDescription>No trace events recorded.</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              visibleTraces.map((event) => (
                <div
                  key={event.eventId}
                  className="bg-card flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-[11px]"
                >
                  <div className="flex items-center gap-2 truncate">
                    <Badge variant="outline" className="font-mono">
                      #{event.seq}
                    </Badge>
                    <span className="truncate font-mono font-medium">
                      {event.type}
                    </span>
                  </div>
                  <span className="text-muted-foreground shrink-0 font-mono text-[10px]">
                    {event.timestamp.slice(11, 19)}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </ScrollArea>
  );
}
