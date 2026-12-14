import type { SandboxMode, SessionId, SessionSummary } from "@harness/contracts";
import {
  MessageSquare,
  Plus,
  RefreshCw,
  Settings,
  Wrench,
} from "lucide-react";
import { useState, type JSX } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
} from "@/components/ui/empty";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupAction,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  SidebarSeparator,
} from "@/components/ui/sidebar";
import type { ConnectionState } from "@/lib/harness-client";
import type { HostPlatformAdapter } from "@/lib/host-adapter";

export type AppView = "chat" | "settings" | "devtools";

export interface AppSidebarProps {
  readonly activeView: AppView;
  readonly connectionState: ConnectionState;
  readonly sandboxMode: SandboxMode;
  readonly sessions: readonly SessionSummary[];
  readonly activeSessionId?: SessionId;
  readonly hostAdapter: HostPlatformAdapter;
  readonly recentWorkspaces: readonly string[];
  readonly onSelectView: (view: AppView) => void;
  readonly onReconnect: () => void;
  readonly onCreateSession: (workspaceRoot: string, title?: string) => void;
  readonly onSelectSession: (sessionId: SessionId) => void;
}

/** Collapsible shadcn Sidebar with view navigation, session list, and new-session dialog. */
export function AppSidebar({
  activeView,
  connectionState,
  sandboxMode,
  sessions,
  activeSessionId,
  hostAdapter,
  recentWorkspaces,
  onSelectView,
  onReconnect,
  onCreateSession,
  onSelectSession,
}: AppSidebarProps): JSX.Element {
  const [dialogOpen, setDialogOpen] = useState(false);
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
    setDialogOpen(false);
    onSelectView("chat");
  };

  const statusVariant =
    connectionState === "connected"
      ? "default"
      : connectionState === "error"
        ? "destructive"
        : "secondary";

  return (
    <Sidebar collapsible="icon">
      <SidebarHeader className="gap-2">
        <div className="flex items-center justify-between px-2 py-1 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0">
          <span className="truncate text-sm font-semibold tracking-tight group-data-[collapsible=icon]:hidden">
            Agent Harness
          </span>
          <Badge
            variant="outline"
            className="group-data-[collapsible=icon]:hidden"
          >
            {hostAdapter.platform}
          </Badge>
        </div>

        <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
          <DialogTrigger asChild>
            <Button
              type="button"
              size="sm"
              className="w-full justify-start group-data-[collapsible=icon]:size-8 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:p-0"
            >
              <Plus data-icon="inline-start" />
              <span className="group-data-[collapsible=icon]:hidden">
                New Session
              </span>
            </Button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>New Session</DialogTitle>
              <DialogDescription>
                Choose a workspace directory for the coding agent session.
              </DialogDescription>
            </DialogHeader>
            <form onSubmit={handleCreate}>
              <FieldGroup className="gap-4">
                <Field>
                  <FieldLabel htmlFor="new-session-workspace">
                    Workspace Path
                  </FieldLabel>
                  <div className="flex gap-2">
                    <Input
                      id="new-session-workspace"
                      value={workspaceInput}
                      onChange={(e) => setWorkspaceInput(e.target.value)}
                      placeholder="D:\repo"
                      list="sidebar-recent-workspaces"
                      className="font-mono text-xs"
                    />
                    {hostAdapter.canPickDirectoryNatively && (
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => void handleBrowse()}
                      >
                        Browse
                      </Button>
                    )}
                  </div>
                  <datalist id="sidebar-recent-workspaces">
                    {recentWorkspaces.map((ws) => (
                      <option key={ws} value={ws} />
                    ))}
                  </datalist>
                </Field>
                <Field>
                  <FieldLabel htmlFor="new-session-title">
                    Title (optional)
                  </FieldLabel>
                  <Input
                    id="new-session-title"
                    value={titleInput}
                    onChange={(e) => setTitleInput(e.target.value)}
                    placeholder="e.g. Refactor auth module"
                  />
                </Field>
              </FieldGroup>
              <DialogFooter className="mt-4">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setDialogOpen(false)}
                >
                  Cancel
                </Button>
                <Button type="submit" disabled={workspaceInput.trim().length === 0}>
                  Create Session
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      </SidebarHeader>

      <SidebarSeparator />

      <SidebarContent className="overflow-x-clip">
        <SidebarGroup>
          <SidebarGroupLabel>Workspace</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton
                  isActive={activeView === "chat"}
                  tooltip="Chat"
                  onClick={() => onSelectView("chat")}
                >
                  <MessageSquare />
                  <span>Chat</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
              <SidebarMenuItem>
                <SidebarMenuButton
                  isActive={activeView === "settings"}
                  tooltip="Settings"
                  onClick={() => onSelectView("settings")}
                >
                  <Settings />
                  <span>Settings</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
              <SidebarMenuItem>
                <SidebarMenuButton
                  isActive={activeView === "devtools"}
                  tooltip="DevTools (Temporary)"
                  onClick={() => onSelectView("devtools")}
                >
                  <Wrench />
                  <span>DevTools</span>
                </SidebarMenuButton>
                <SidebarMenuBadge>temp</SidebarMenuBadge>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>

        <SidebarSeparator />

        <SidebarGroup className="flex min-h-0 flex-1 flex-col">
          <SidebarGroupLabel>Sessions ({sessions.length})</SidebarGroupLabel>
          <SidebarGroupAction
            title="Refresh sessions"
            aria-label="Refresh sessions"
            onClick={onReconnect}
          >
            <RefreshCw />
          </SidebarGroupAction>
          <SidebarGroupContent className="min-h-0 flex-1 overflow-y-auto overflow-x-clip">
            {sessions.length === 0 ? (
              <Empty className="p-4 group-data-[collapsible=icon]:hidden">
                <EmptyHeader>
                  <EmptyDescription>
                    No sessions yet. Click New Session above.
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <SidebarMenu>
                {sessions.map((session) => {
                  const selected = session.sessionId === activeSessionId;
                  const label =
                    session.title ?? session.sessionId.slice(0, 18);
                  return (
                    <SidebarMenuItem key={session.sessionId}>
                      <SidebarMenuButton
                        isActive={selected}
                        tooltip={label}
                        onClick={() => {
                          onSelectSession(session.sessionId);
                          onSelectView("chat");
                        }}
                      >
                        <MessageSquare />
                        <span className="truncate">{label}</span>
                      </SidebarMenuButton>
                      <SidebarMenuBadge>{session.eventCount}</SidebarMenuBadge>
                    </SidebarMenuItem>
                  );
                })}
              </SidebarMenu>
            )}
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>

      <SidebarSeparator />

      <SidebarFooter className="gap-1.5 group-data-[collapsible=icon]:hidden">
        <div className="flex items-center justify-between gap-2 px-2 py-0.5">
          <Badge variant={statusVariant}>{connectionState}</Badge>
          <Badge variant="outline">{sandboxMode}</Badge>
        </div>
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  );
}
