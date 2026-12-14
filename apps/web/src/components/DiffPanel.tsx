import type { WorkspaceDiffResponse } from "@harness/contracts";
import { RefreshCw } from "lucide-react";
import type { JSX } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
} from "@/components/ui/empty";
import { ScrollArea } from "@/components/ui/scroll-area";

export interface DiffPanelProps {
  readonly diffData?: WorkspaceDiffResponse;
  readonly loading: boolean;
  readonly disabled: boolean;
  readonly onRefresh: () => void;
}

function renderDiffLines(diff: string): JSX.Element[] {
  return diff.split(/\r?\n/).map((line, index) => {
    const lineClass =
      line.startsWith("+") && !line.startsWith("+++")
        ? "text-foreground bg-muted/60"
        : line.startsWith("-") && !line.startsWith("---")
          ? "text-destructive bg-destructive/10"
          : line.startsWith("@@")
            ? "text-muted-foreground font-semibold"
            : "text-muted-foreground";
    return (
      <div key={`${index}-${line.slice(0, 12)}`} className={`px-2 ${lineClass}`}>
        {line || " "}
      </div>
    );
  });
}

/** Workspace git status and unified diff preview panel using official shadcn/ui primitives. */
export function DiffPanel({
  diffData,
  loading,
  disabled,
  onRefresh,
}: DiffPanelProps): JSX.Element {
  return (
    <ScrollArea className="h-full p-3">
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold">Workspace Diff</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={disabled || loading}
            onClick={onRefresh}
          >
            <RefreshCw
              data-icon="inline-start"
              className={loading ? "animate-spin" : undefined}
            />
            Refresh
          </Button>
        </div>

        {diffData === undefined ? (
          <Empty className="p-6">
            <EmptyHeader>
              <EmptyDescription>
                Select a session and refresh to inspect git workspace changes.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : !diffData.isGitRepo ? (
          <Card>
            <CardContent className="text-muted-foreground text-xs">
              Active workspace is not a Git repository. Inline edit diffs still
              appear in tool cards inside the chat stream.
            </CardContent>
          </Card>
        ) : (
          <>
            <Card>
              <CardHeader>
                <CardTitle className="text-xs">
                  Changed Files ({diffData.files.length})
                </CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-1.5">
                {diffData.files.length === 0 ? (
                  <p className="text-muted-foreground text-xs">
                    Working tree clean.
                  </p>
                ) : (
                  diffData.files.map((file) => (
                    <div
                      key={file.path}
                      className="flex items-center justify-between gap-2 text-xs"
                    >
                      <span className="truncate font-mono">{file.path}</span>
                      <Badge variant="outline">{file.status}</Badge>
                    </div>
                  ))
                )}
              </CardContent>
            </Card>

            {diffData.diff.trim().length > 0 && (
              <Card>
                <CardContent className="overflow-x-auto p-2 font-mono text-[11px] leading-relaxed">
                  {renderDiffLines(diffData.diff)}
                </CardContent>
              </Card>
            )}
          </>
        )}
      </div>
    </ScrollArea>
  );
}
