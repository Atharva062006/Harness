import type { SandboxMode, SessionId, SessionSummary } from "@harness/contracts";
import { RefreshCw } from "lucide-react";
import { useState, type JSX } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
} from "@/components/ui/empty";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type { ConnectionState } from "@/lib/harness-client";
import type { HostPlatformAdapter } from "@/lib/host-adapter";

export interface SidebarProps {
  readonly serverUrl: string;
  readonly connectionState: ConnectionState;
  readonly sandboxMode: SandboxMode;
  readonly sessions: readonly SessionSummary[];
  readonly activeSessionId?: SessionId;
  readonly hostAdapter: HostPlatformAdapter;
  readonly recentWorkspaces: readonly string[];
  readonly onServerUrlChange: (url: string) => void;
  readonly onReconnect: () => void;
  readonly onSandboxChange: (mode: SandboxMode) => void;
  readonly onCreateSession: (workspaceRoot: string, title?: string) => void;
  readonly onSelectSession: (sessionId: SessionId) => void;
  readonly onOpenSettings: () => void;
}

/** Left navigation sidebar using official shadcn/ui primitives. */
export function Sidebar({
  serverUrl,
  connectionState,
  sandboxMode,
  sessions,
  activeSessionId,
  hostAdapter,
  recentWorkspaces,
  onServerUrlChange,
  onReconnect,
  onSandboxChange,
  onCreateSession,
  onSelectSession,
  onOpenSettings,
}: SidebarProps): JSX.Element {
  const [urlDraft, setUrlDraft] = useState(serverUrl);
  const [workspaceInput, setWorkspaceInput] = useState(
    recentWorkspaces[0] ?? "",
  );
  const [titleInput, setTitleInput] = useState("");

  const handleBrowse = async (): Promise<void> => {
    const picked = await hostAdapter.pickWorkspaceDirectory(workspaceInput);
    if (picked !== null) {
      setWorkspaceInput(picked);
    }
  };

  const handleCreate = (e: React.FormEvent): void => {
    e.preventDefault();
    const target = workspaceInput.trim();
    if (target.length === 0) {
      return;
    }
    onCreateSession(target, titleInput.trim() || undefined);
    setTitleInput("");
  };

  const statusVariant =
    connectionState === "connected"
      ? "default"
      : connectionState === "error"
        ? "destructive"
        : "secondary";

  return (
    <aside className="bg-card flex h-full w-72 shrink-0 flex-col border-r">
      <div className="flex items-center justify-between px-4 py-3">
        <span className="text-sm font-semibold tracking-tight">
          Agent Harness
        </span>
        <Badge variant={statusVariant}>{connectionState}</Badge>
      </div>

      <Separator />

      <FieldGroup className="gap-3 p-3">
        <Field className="gap-2">
          <div className="flex items-center justify-between">
            <FieldLabel htmlFor="server-url-input" className="text-xs">
              Server URL
            </FieldLabel>
            <Badge variant="outline">{hostAdapter.platform}</Badge>
          </div>
          <div className="flex gap-1.5">
            <Input
              id="server-url-input"
              value={urlDraft}
              onChange={(e) => setUrlDraft(e.target.value)}
              placeholder="http://127.0.0.1:3100"
              className="h-8 text-xs font-mono"
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                onServerUrlChange(urlDraft);
                onReconnect();
              }}
            >
              Connect
            </Button>
          </div>
        </Field>

        <Field orientation="horizontal" className="justify-between">
          <FieldLabel className="text-xs">Sandbox</FieldLabel>
          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            value={sandboxMode}
            onValueChange={(value: string) => {
              if (value === "local" || value === "docker") {
                onSandboxChange(value);
              }
            }}
          >
            <ToggleGroupItem value="local">local</ToggleGroupItem>
            <ToggleGroupItem value="docker">docker</ToggleGroupItem>
          </ToggleGroup>
        </Field>

        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="w-full justify-start"
          onClick={onOpenSettings}
        >
          BYOK Providers & Models
        </Button>
      </FieldGroup>

      <Separator />

      <form onSubmit={handleCreate} className="p-3">
        <FieldGroup className="gap-2">
          <Field className="gap-2">
            <FieldLabel htmlFor="workspace-path-input" className="text-xs">
              New Session
            </FieldLabel>
            <div className="flex gap-1.5">
              <Input
                id="workspace-path-input"
                value={workspaceInput}
                onChange={(e) => setWorkspaceInput(e.target.value)}
                placeholder="Workspace path (e.g. D:\repo)"
                list="recent-workspaces"
                className="h-8 text-xs font-mono"
              />
              {hostAdapter.canPickDirectoryNatively && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void handleBrowse()}
                >
                  Browse
                </Button>
              )}
            </div>
            <datalist id="recent-workspaces">
              {recentWorkspaces.map((ws) => (
                <option key={ws} value={ws} />
              ))}
            </datalist>
            <div className="flex gap-1.5">
              <Input
                value={titleInput}
                onChange={(e) => setTitleInput(e.target.value)}
                placeholder="Title (optional)"
                className="h-8 text-xs"
              />
              <Button type="submit" size="sm" className="shrink-0">
                New
              </Button>
            </div>
          </Field>
        </FieldGroup>
      </form>

      <Separator />

      <div className="flex items-center justify-between px-3 pt-2.5 pb-1">
        <span className="text-muted-foreground text-xs font-medium">
          Sessions ({sessions.length})
        </span>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          onClick={onReconnect}
          aria-label="Refresh sessions"
        >
          <RefreshCw />
        </Button>
      </div>

      <ScrollArea className="min-h-0 flex-1 px-2 pb-3">
        <div className="flex flex-col gap-1">
          {sessions.length === 0 ? (
            <Empty className="p-4">
              <EmptyHeader>
                <EmptyDescription>
                  No sessions yet. Create one above.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            sessions.map((session) => {
              const selected = session.sessionId === activeSessionId;
              return (
                <Button
                  key={session.sessionId}
                  type="button"
                  variant={selected ? "secondary" : "ghost"}
                  onClick={() => onSelectSession(session.sessionId)}
                  className="h-auto w-full flex-col items-start gap-0.5 px-2.5 py-2 text-left"
                >
                  <span className="w-full truncate text-xs font-medium">
                    {session.title ?? session.sessionId.slice(0, 18)}
                  </span>
                  <span className="text-muted-foreground w-full truncate font-mono text-[10px]">
                    {session.workspaceRoot}
                  </span>
                  <span className="text-muted-foreground text-[10px]">
                    {session.eventCount} events
                  </span>
                </Button>
              );
            })
          )}
        </div>
      </ScrollArea>
    </aside>
  );
}
