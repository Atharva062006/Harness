import type {
  DirectoryListResponse,
  PermissionMode,
  SandboxMode,
  SessionId,
  SessionSummary,
} from "@harness/contracts";
import {
  ChevronUp,
  Folder,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Settings,
  Trash2,
  Wrench,
} from "lucide-react";
import { useEffect, useState, type JSX } from "react";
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
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
} from "@/components/ui/empty";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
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
  SidebarMenuAction,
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
  readonly permissionMode: PermissionMode;
  readonly sessions: readonly SessionSummary[];
  readonly activeSessionId?: SessionId;
  readonly hostAdapter: HostPlatformAdapter;
  readonly recentWorkspaces: readonly string[];
  readonly onSelectView: (view: AppView) => void;
  readonly onReconnect: () => void;
  readonly onCreateSession: (workspaceRoot: string, title?: string) => void;
  readonly onSelectSession: (sessionId: SessionId) => void;
  readonly onRenameSession: (sessionId: SessionId, title: string) => void;
  readonly onDeleteSession: (sessionId: SessionId) => void;
  readonly onListDirectories: (dirPath?: string) => Promise<DirectoryListResponse>;
}

/** Collapsible shadcn Sidebar with view navigation, session actions, and folder picker. */
export function AppSidebar({
  activeView,
  connectionState,
  sandboxMode,
  permissionMode,
  sessions,
  activeSessionId,
  hostAdapter,
  recentWorkspaces,
  onSelectView,
  onReconnect,
  onCreateSession,
  onSelectSession,
  onRenameSession,
  onDeleteSession,
  onListDirectories,
}: AppSidebarProps): JSX.Element {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [workspaceInput, setWorkspaceInput] = useState(
    recentWorkspaces[0] ?? "",
  );
  const [titleInput, setTitleInput] = useState("");
  const [dirListing, setDirListing] = useState<DirectoryListResponse | null>(
    null,
  );
  const [browserOpen, setBrowserOpen] = useState(false);

  const [renameTarget, setRenameTarget] = useState<SessionSummary | null>(null);
  const [renameValue, setRenameValue] = useState("");

  const loadDirectories = async (target?: string): Promise<void> => {
    try {
      const listing = await onListDirectories(target);
      setDirListing(listing);
      setWorkspaceInput(listing.currentPath);
    } catch {
      setDirListing(null);
    }
  };

  useEffect(() => {
    if (dialogOpen && browserOpen && dirListing === null) {
      void loadDirectories(workspaceInput || undefined);
    }
  });

  const handleBrowse = async (): Promise<void> => {
    if (hostAdapter.canPickDirectoryNatively) {
      const picked = await hostAdapter.pickWorkspaceDirectory(workspaceInput);
      if (picked !== null) {
        setWorkspaceInput(picked);
      }
      return;
    }
    setBrowserOpen((prev) => !prev);
    if (!browserOpen) {
      await loadDirectories(workspaceInput || undefined);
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
    setBrowserOpen(false);
    setDialogOpen(false);
    onSelectView("chat");
  };

  const handleRenameSubmit = (e: React.FormEvent): void => {
    e.preventDefault();
    if (renameTarget === null || renameValue.trim().length === 0) {
      return;
    }
    onRenameSession(renameTarget.sessionId, renameValue.trim());
    setRenameTarget(null);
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
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => void handleBrowse()}
                    >
                      <Folder data-icon="inline-start" />
                      Browse
                    </Button>
                  </div>
                  <datalist id="sidebar-recent-workspaces">
                    {recentWorkspaces.map((ws) => (
                      <option key={ws} value={ws} />
                    ))}
                  </datalist>
                  {browserOpen && dirListing !== null && (
                    <div className="bg-muted/30 flex flex-col gap-1 rounded-md border p-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-muted-foreground truncate font-mono text-[11px]">
                          {dirListing.currentPath}
                        </span>
                        {dirListing.parentPath !== null && (
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            onClick={() =>
                              void loadDirectories(
                                dirListing.parentPath ?? undefined,
                              )
                            }
                          >
                            <ChevronUp data-icon="inline-start" />
                            Up
                          </Button>
                        )}
                      </div>
                      <ScrollArea className="max-h-40">
                        <div className="flex flex-col gap-0.5">
                          {dirListing.directories.map((dir) => (
                            <Button
                              key={dir.path}
                              type="button"
                              size="xs"
                              variant="ghost"
                              className="justify-start font-mono"
                              onClick={() => void loadDirectories(dir.path)}
                            >
                              <Folder data-icon="inline-start" />
                              <span className="truncate">{dir.name}</span>
                            </Button>
                          ))}
                        </div>
                      </ScrollArea>
                    </div>
                  )}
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
                <Button
                  type="submit"
                  disabled={workspaceInput.trim().length === 0}
                >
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
                  const folderName =
                    session.workspaceRoot.split(/[/\\]/).filter(Boolean).pop() ??
                    session.workspaceRoot;
                  return (
                    <SidebarMenuItem key={session.sessionId}>
                      <SidebarMenuButton
                        isActive={selected}
                        tooltip={`${label} (${folderName})`}
                        onClick={() => {
                          onSelectSession(session.sessionId);
                          onSelectView("chat");
                        }}
                      >
                        <MessageSquare />
                        <span className="truncate">{label}</span>
                      </SidebarMenuButton>
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <SidebarMenuAction showOnHover aria-label="Session actions">
                            <MoreHorizontal />
                          </SidebarMenuAction>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent side="right" align="start">
                          <DropdownMenuGroup>
                            <DropdownMenuItem
                              onClick={() => {
                                setRenameTarget(session);
                                setRenameValue(session.title ?? "");
                              }}
                            >
                              <Pencil />
                              <span>Rename</span>
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              variant="destructive"
                              onClick={() => onDeleteSession(session.sessionId)}
                            >
                              <Trash2 />
                              <span>Delete</span>
                            </DropdownMenuItem>
                          </DropdownMenuGroup>
                        </DropdownMenuContent>
                      </DropdownMenu>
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
          <div className="flex items-center gap-1">
            <Badge variant="outline">{permissionMode}</Badge>
            <Badge variant="outline">{sandboxMode}</Badge>
          </div>
        </div>
      </SidebarFooter>
      <SidebarRail />

      <Dialog
        open={renameTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setRenameTarget(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Rename Session</DialogTitle>
            <DialogDescription>
              Update the display title for this session.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleRenameSubmit}>
            <Field>
              <FieldLabel htmlFor="rename-session-input">Title</FieldLabel>
              <Input
                id="rename-session-input"
                value={renameValue}
                onChange={(e) => setRenameValue(e.target.value)}
                placeholder="Session title"
              />
            </Field>
            <DialogFooter className="mt-4">
              <Button
                type="button"
                variant="outline"
                onClick={() => setRenameTarget(null)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={renameValue.trim().length === 0}
              >
                Save
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </Sidebar>
  );
}
