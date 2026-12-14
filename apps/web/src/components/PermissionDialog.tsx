import type {
  PermissionPromptRequest,
  PermissionPromptResponse,
} from "@harness/contracts";
import type { JSX } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";

export interface PermissionDialogProps {
  readonly queue: readonly PermissionPromptRequest[];
  readonly onRespond: (response: PermissionPromptResponse) => void;
}

/** Interactive AlertDialog prompting for tool approval (`Allow Once`, `Allow for Session`, `Deny`). */
export function PermissionDialog({
  queue,
  onRespond,
}: PermissionDialogProps): JSX.Element {
  const current = queue[0];

  return (
    <AlertDialog open={current !== undefined}>
      <AlertDialogContent className="flex max-h-[85vh] flex-col overflow-hidden sm:max-w-lg">
        {current !== undefined && (
          <>
            <AlertDialogHeader className="shrink-0">
              <div className="flex w-full items-center justify-between gap-2">
                <AlertDialogTitle>Approve Tool Execution</AlertDialogTitle>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Badge variant="outline">{current.riskLevel}</Badge>
                  {queue.length > 1 && (
                    <Badge variant="secondary">+{queue.length - 1} queued</Badge>
                  )}
                </div>
              </div>
              <AlertDialogDescription>
                {current.reason ??
                  `Tool "${current.toolName}" requires permission to proceed.`}
              </AlertDialogDescription>
            </AlertDialogHeader>

            <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
              <div className="flex min-w-0 items-center justify-between gap-2 text-xs">
                <span className="truncate font-mono font-semibold">
                  {current.toolName}
                </span>
                <span className="text-muted-foreground shrink-0 font-mono text-[11px]">
                  {current.toolCallId}
                </span>
              </div>
              <ScrollArea className="bg-muted max-h-60 w-full min-w-0 rounded-md border">
                <pre className="p-3 font-mono text-xs break-all whitespace-pre-wrap">
                  {JSON.stringify(current.input, null, 2)}
                </pre>
              </ScrollArea>
            </div>

            <AlertDialogFooter className="shrink-0">
              <AlertDialogCancel
                onClick={() =>
                  onRespond({
                    requestId: current.requestId,
                    approved: false,
                    reason: "Denied by user in Web UI",
                  })
                }
              >
                Deny
              </AlertDialogCancel>
              <Button
                type="button"
                variant="secondary"
                onClick={() =>
                  onRespond({
                    requestId: current.requestId,
                    approved: true,
                    rememberForSession: true,
                  })
                }
              >
                Allow for Session
              </Button>
              <AlertDialogAction
                onClick={() =>
                  onRespond({
                    requestId: current.requestId,
                    approved: true,
                    rememberForSession: false,
                  })
                }
              >
                Allow Once
              </AlertDialogAction>
            </AlertDialogFooter>
          </>
        )}
      </AlertDialogContent>
    </AlertDialog>
  );
}
