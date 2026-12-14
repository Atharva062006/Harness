import type { VerifyMode } from "@harness/contracts";
import { useState, type JSX } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
} from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { VerifyUiState } from "@/lib/session-reducer";

export interface VerifyPanelProps {
  readonly verifyState: VerifyUiState;
  readonly disabled: boolean;
  readonly onRunVerify: (mode: VerifyMode, goal?: string) => void;
}

/** Trust Pyramid `/verify` panel using official shadcn/ui primitives. */
export function VerifyPanel({
  verifyState,
  disabled,
  onRunVerify,
}: VerifyPanelProps): JSX.Element {
  const [mode, setMode] = useState<VerifyMode>("standard");
  const [goal, setGoal] = useState("");

  return (
    <ScrollArea className="h-full p-3">
      <div className="flex flex-col gap-3">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center justify-between text-sm">
              <span>Trust Pyramid Verification</span>
              {verifyState.phase !== undefined && (
                <Badge
                  variant={
                    verifyState.passed === true
                      ? "default"
                      : verifyState.active
                        ? "secondary"
                        : "destructive"
                  }
                >
                  {verifyState.phase} ({verifyState.iteration}/
                  {verifyState.maxIterations})
                </Badge>
              )}
            </CardTitle>
            <CardDescription className="text-xs">
              Write → Deterministic Gates → Independent Reviewer → Fix Loop
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-2.5">
            <div className="flex gap-2">
              <Select
                value={mode}
                onValueChange={(v) => setMode(v as VerifyMode)}
              >
                <SelectTrigger className="h-8 w-32 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="quick">quick</SelectItem>
                    <SelectItem value="standard">standard</SelectItem>
                    <SelectItem value="deep">deep</SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
              <Input
                value={goal}
                onChange={(e) => setGoal(e.target.value)}
                placeholder="Goal override (optional)"
                className="h-8 text-xs"
              />
            </div>
            <Button
              type="button"
              size="sm"
              disabled={disabled || verifyState.active}
              onClick={() => onRunVerify(mode, goal.trim() || undefined)}
              className="w-full"
            >
              {verifyState.active ? "Verification Running..." : "Run /verify"}
            </Button>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-xs uppercase tracking-wide">
              Tier 1 — Deterministic Gates ({verifyState.gates.length})
            </CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-2">
            {verifyState.gates.length === 0 ? (
              <Empty className="p-4">
                <EmptyHeader>
                  <EmptyDescription>No gate results recorded yet.</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              verifyState.gates.map((gate) => (
                <div
                  key={gate.gateId}
                  className="flex flex-col gap-1.5 rounded-md border p-2.5 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 font-medium">
                      <Badge variant={gate.passed ? "default" : "destructive"}>
                        {gate.passed ? "PASS" : "FAIL"}
                      </Badge>
                      <span>{gate.gateName}</span>
                      {gate.kind !== undefined && (
                        <Badge variant="outline">{gate.kind}</Badge>
                      )}
                    </div>
                    <span className="text-muted-foreground text-[11px]">
                      {gate.durationMs}ms
                    </span>
                  </div>
                  {gate.summary !== undefined && (
                    <p className="text-muted-foreground text-[11px]">
                      {gate.summary}
                    </p>
                  )}
                </div>
              ))
            )}
          </CardContent>
        </Card>

        {verifyState.review !== undefined && (
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center justify-between text-xs uppercase tracking-wide">
                <span>Tier 2 — Independent Reviewer</span>
                <Badge
                  variant={verifyState.review.passed ? "default" : "destructive"}
                >
                  {verifyState.review.passed ? "PASS" : "ISSUES"} (
                  {verifyState.review.issuesCount})
                </Badge>
              </CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-2 text-xs">
              <p>{verifyState.review.summary}</p>
              {(verifyState.review.findings ?? []).map((finding, idx) => (
                <div
                  key={`${finding.file ?? "finding"}-${idx}`}
                  className="bg-muted/40 rounded border p-2 text-[11px]"
                >
                  <div className="flex items-center gap-1.5 font-medium">
                    <Badge
                      variant={
                        finding.severity === "error"
                          ? "destructive"
                          : finding.severity === "warning"
                            ? "secondary"
                            : "outline"
                      }
                    >
                      {finding.severity}
                    </Badge>
                    {finding.file !== undefined && (
                      <span className="font-mono">
                        {finding.file}
                        {finding.line !== undefined ? `:${finding.line}` : ""}
                      </span>
                    )}
                  </div>
                  <p className="text-muted-foreground mt-1">{finding.message}</p>
                </div>
              ))}
            </CardContent>
          </Card>
        )}
      </div>
    </ScrollArea>
  );
}
