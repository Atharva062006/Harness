import type {
  CanonicalEvent,
  MetricsSummary,
  VerifyMode,
  WorkspaceDiffResponse,
} from "@harness/contracts";
import type { JSX } from "react";
import { DiffPanel } from "@/components/DiffPanel";
import { MetricsTracePanel } from "@/components/MetricsTracePanel";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { VerifyPanel } from "@/components/VerifyPanel";
import type { VerifyUiState } from "@/lib/session-reducer";

export type DevToolsTab = "verify" | "diff" | "metrics";

export interface DevToolsViewProps {
  readonly activeTab?: DevToolsTab;
  readonly onTabChange?: (tab: DevToolsTab) => void;
  readonly verifyState: VerifyUiState;
  readonly diffData?: WorkspaceDiffResponse;
  readonly diffLoading: boolean;
  readonly metrics?: MetricsSummary;
  readonly traces: readonly CanonicalEvent[];
  readonly disabled: boolean;
  readonly onRunVerify: (mode: VerifyMode, goal?: string) => void;
  readonly onRefreshDiff: () => void;
  readonly onRefreshMetrics: () => void;
}

/** Temporary DevTools tab housing Verify, Diff, and Metrics/Traces panels. */
export function DevToolsView({
  activeTab = "verify",
  onTabChange,
  verifyState,
  diffData,
  diffLoading,
  metrics,
  traces,
  disabled,
  onRunVerify,
  onRefreshDiff,
  onRefreshMetrics,
}: DevToolsViewProps): JSX.Element {
  return (
    <Tabs
      value={activeTab}
      onValueChange={(v) => onTabChange?.(v as DevToolsTab)}
      className="flex min-h-0 flex-1 flex-col gap-0"
    >
      <div className="border-b px-4 py-2">
        <TabsList>
          <TabsTrigger value="verify">Verify</TabsTrigger>
          <TabsTrigger value="diff">Diff</TabsTrigger>
          <TabsTrigger value="metrics">Metrics & Traces</TabsTrigger>
        </TabsList>
      </div>
      <TabsContent value="verify" className="min-h-0 flex-1">
        <VerifyPanel
          verifyState={verifyState}
          disabled={disabled}
          onRunVerify={onRunVerify}
        />
      </TabsContent>
      <TabsContent value="diff" className="min-h-0 flex-1">
        <DiffPanel
          {...(diffData !== undefined ? { diffData } : {})}
          loading={diffLoading}
          disabled={disabled}
          onRefresh={onRefreshDiff}
        />
      </TabsContent>
      <TabsContent value="metrics" className="min-h-0 flex-1">
        <MetricsTracePanel
          {...(metrics !== undefined ? { metrics } : {})}
          traces={traces}
          disabled={disabled}
          onRefresh={onRefreshMetrics}
        />
      </TabsContent>
    </Tabs>
  );
}
