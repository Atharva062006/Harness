import type {
  MetricsSummary,
  ModelConfig,
  PermissionPromptRequest,
  PermissionPromptResponse,
  ProvidersConfigResponse,
  RoleModelRouting,
  SandboxMode,
  SessionId,
  SessionSummary,
  VerifyMode,
  WorkspaceDiffResponse,
} from "@harness/contracts";
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from "react";
import { AppSidebar, type AppView } from "@/components/AppSidebar";
import { ChatPanel } from "@/components/ChatPanel";
import { DevToolsView } from "@/components/DevToolsView";
import { PermissionDialog } from "@/components/PermissionDialog";
import { SettingsView } from "@/components/SettingsView";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  HarnessBrowserClient,
  type ConnectionState,
} from "@/lib/harness-client";
import { createHostAdapter } from "@/lib/host-adapter";
import {
  buildSessionViewState,
  createEmptySessionViewState,
  reduceSessionEvent,
  type SessionViewState,
} from "@/lib/session-reducer";

/** Root application shell connecting to `@harness/server` over browser WebSocket and HTTP. */
export function App(): JSX.Element {
  const hostAdapter = useMemo(() => createHostAdapter(), []);
  const [serverUrl, setServerUrl] = useState(() =>
    hostAdapter.getDefaultServerUrl(),
  );
  const clientRef = useRef<HarnessBrowserClient | null>(null);
  if (clientRef.current === null) {
    clientRef.current = new HarnessBrowserClient(serverUrl);
  }
  const client = clientRef.current;

  const [connectionState, setConnectionState] = useState<ConnectionState>(
    "disconnected",
  );
  const [sandboxMode, setSandboxMode] = useState<SandboxMode>("local");
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<SessionId | undefined>(
    undefined,
  );
  const [sessionState, setSessionState] = useState<SessionViewState>(
    createEmptySessionViewState,
  );
  const [permissionQueue, setPermissionQueue] = useState<
    PermissionPromptRequest[]
  >([]);
  const [metrics, setMetrics] = useState<MetricsSummary | undefined>(undefined);
  const [diffData, setDiffData] = useState<WorkspaceDiffResponse | undefined>(
    undefined,
  );
  const [diffLoading, setDiffLoading] = useState(false);
  const [providersConfig, setProvidersConfig] = useState<
    ProvidersConfigResponse | undefined
  >(undefined);
  const [activeView, setActiveView] = useState<AppView>("chat");
  const [recentWorkspaces, setRecentWorkspaces] = useState<string[]>(() =>
    hostAdapter.getRecentWorkspaces(),
  );
  const [bannerError, setBannerError] = useState<string | null>(null);

  const refreshMetricsAndDiff = useCallback(
    async (sessionId: SessionId) => {
      try {
        const [m, d] = await Promise.all([
          client.getSessionMetrics(sessionId),
          client.getSessionDiff(sessionId),
        ]);
        setMetrics(m);
        setDiffData(d);
      } catch {
        // Ignore transient refresh failures.
      }
    },
    [client],
  );

  const loadSession = useCallback(
    async (sessionId: SessionId) => {
      setActiveSessionId(sessionId);
      setBannerError(null);
      try {
        const historyRes = await client.sendCommand({
          type: "session.history",
          sessionId,
          includeEphemeral: false,
        });
        if (historyRes.type === "session.history.result") {
          setSessionState(buildSessionViewState(historyRes.events));
        }
        const pending = await client.getPendingPermissions(sessionId);
        setPermissionQueue(pending);
        await refreshMetricsAndDiff(sessionId);
      } catch (err) {
        setBannerError(err instanceof Error ? err.message : String(err));
      }
    },
    [client, refreshMetricsAndDiff],
  );

  const connectAndSync = useCallback(async () => {
    setBannerError(null);
    try {
      await client.connect();
      const [health, listRes, cfg] = await Promise.all([
        client.getHealth(),
        client.sendCommand({ type: "session.list" }),
        client.getProvidersConfig(),
      ]);
      setSandboxMode(health.sandboxMode);
      setProvidersConfig(cfg);
      if (listRes.type === "session.list.result") {
        setSessions(listRes.sessions);
        if (activeSessionId === undefined && listRes.sessions[0] !== undefined) {
          await loadSession(listRes.sessions[0].sessionId);
        }
      }
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    }
  }, [activeSessionId, client, loadSession]);

  useEffect(() => {
    const unsubState = client.onConnectionState(setConnectionState);
    const unsubEvents = client.onServerEvent((serverEvent) => {
      if (serverEvent.type === "canonical.event") {
        const event = serverEvent.event;
        if (event.sessionId !== activeSessionId) {
          return;
        }
        setSessionState((prev) => reduceSessionEvent(prev, event));
        if (
          event.type === "turn.completed" ||
          event.type === "verify.loop_iteration"
        ) {
          void refreshMetricsAndDiff(event.sessionId);
        }
        return;
      }

      if (serverEvent.type === "permission.prompt") {
        const req = serverEvent.request;
        if (activeSessionId !== undefined && req.sessionId !== activeSessionId) {
          return;
        }
        setPermissionQueue((prev) =>
          prev.some((p) => p.requestId === req.requestId) ? prev : [...prev, req],
        );
      }
    });

    void connectAndSync();
    return () => {
      unsubState();
      unsubEvents();
    };
  }, [activeSessionId, client, connectAndSync, refreshMetricsAndDiff]);

  const handleServerUrlChange = (nextUrl: string): void => {
    hostAdapter.saveServerUrl(nextUrl);
    setServerUrl(nextUrl);
    client.setBaseUrl(nextUrl);
  };

  const handleCreateSession = async (
    workspaceRoot: string,
    title?: string,
  ): Promise<void> => {
    setBannerError(null);
    try {
      setRecentWorkspaces(hostAdapter.addRecentWorkspace(workspaceRoot));
      const ack = await client.sendCommand({
        type: "session.create",
        workspaceRoot,
        ...(title !== undefined ? { title } : {}),
      });
      if (ack.type === "ack" && ack.sessionId !== undefined) {
        const listRes = await client.sendCommand({ type: "session.list" });
        if (listRes.type === "session.list.result") {
          setSessions(listRes.sessions);
        }
        await loadSession(ack.sessionId);
      }
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSandboxChange = async (mode: SandboxMode): Promise<void> => {
    try {
      const updated = await client.setSandboxMode(mode);
      setSandboxMode(updated);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSendPrompt = async (content: string): Promise<void> => {
    if (activeSessionId === undefined) {
      return;
    }
    setBannerError(null);
    try {
      await client.sendCommand({
        type: "turn.send",
        sessionId: activeSessionId,
        content,
      });
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRunVerify = async (
    mode: VerifyMode,
    goal?: string,
  ): Promise<void> => {
    if (activeSessionId === undefined) {
      return;
    }
    setBannerError(null);
    try {
      await client.sendCommand({
        type: "verify.run",
        sessionId: activeSessionId,
        mode,
        ...(goal !== undefined ? { goal } : {}),
      });
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePermissionRespond = async (
    response: PermissionPromptResponse,
  ): Promise<void> => {
    const target = permissionQueue.find(
      (item) => item.requestId === response.requestId,
    );
    setPermissionQueue((prev) =>
      prev.filter((item) => item.requestId !== response.requestId),
    );
    if (target === undefined) {
      return;
    }
    try {
      await client.respondPermission(target.sessionId, response);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRefreshDiff = async (): Promise<void> => {
    if (activeSessionId === undefined) {
      return;
    }
    setDiffLoading(true);
    try {
      setDiffData(await client.getSessionDiff(activeSessionId));
    } finally {
      setDiffLoading(false);
    }
  };

  const activeProfile = useMemo(() => {
    if (providersConfig === undefined) {
      return undefined;
    }
    const targetId =
      providersConfig.routing.roles?.coder ??
      providersConfig.routing.defaultProfileId;
    return (
      providersConfig.profiles.find((p) => p.id === targetId) ??
      providersConfig.profiles[0]
    );
  }, [providersConfig]);

  const activeModelLabel =
    activeProfile !== undefined
      ? `${activeProfile.provider} / ${activeProfile.model}`
      : undefined;

  const activeSession = useMemo(
    () => sessions.find((s) => s.sessionId === activeSessionId),
    [sessions, activeSessionId],
  );

  const activeSessionPermissions = useMemo(
    () =>
      activeSessionId === undefined
        ? []
        : permissionQueue.filter((p) => p.sessionId === activeSessionId),
    [permissionQueue, activeSessionId],
  );

  const backgroundPermissions = useMemo(
    () =>
      permissionQueue.filter((p) => p.sessionId !== activeSessionId),
    [permissionQueue, activeSessionId],
  );

  const viewTitle =
    activeView === "settings"
      ? "Settings"
      : activeView === "devtools"
        ? "DevTools (Temporary)"
        : activeSession?.title ?? activeSessionId ?? "Chat";

  return (
    <TooltipProvider>
      <SidebarProvider>
        <AppSidebar
          activeView={activeView}
          connectionState={connectionState}
          sandboxMode={sandboxMode}
          sessions={sessions}
          {...(activeSessionId !== undefined ? { activeSessionId } : {})}
          hostAdapter={hostAdapter}
          recentWorkspaces={recentWorkspaces}
          onSelectView={(view) => {
            if (view === "settings") {
              void client
                .getProvidersConfig()
                .then(setProvidersConfig)
                .catch(() => undefined);
            }
            setActiveView(view);
          }}
          onReconnect={() => void connectAndSync()}
          onCreateSession={(ws, title) => void handleCreateSession(ws, title)}
          onSelectSession={(id) => void loadSession(id)}
        />

        <SidebarInset className="flex h-svh min-w-0 flex-col overflow-hidden">
          <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b px-4">
            <div className="flex min-w-0 items-center gap-2">
              <SidebarTrigger />
              <Separator orientation="vertical" className="h-4" />
              <span className="truncate text-sm font-semibold">{viewTitle}</span>
            </div>
            {activeView !== "chat" && activeSessionPermissions.length > 0 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setActiveView("chat")}
              >
                <Badge variant="destructive">
                  {activeSessionPermissions.length} Approval Pending
                </Badge>
              </Button>
            )}
          </header>

          {bannerError !== null && (
            <div className="border-b p-3">
              <Alert
                variant="destructive"
                className="flex items-center justify-between gap-3"
              >
                <div>
                  <AlertTitle>Error</AlertTitle>
                  <AlertDescription>{bannerError}</AlertDescription>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setBannerError(null)}
                >
                  Dismiss
                </Button>
              </Alert>
            </div>
          )}

          {activeView === "chat" && (
            <ChatPanel
              {...(activeSessionId !== undefined
                ? { sessionId: activeSessionId }
                : {})}
              {...(activeModelLabel !== undefined ? { activeModelLabel } : {})}
              {...(activeProfile !== undefined
                ? { activeModelId: activeProfile.model }
                : {})}
              timeline={sessionState.timeline}
              turnActive={sessionState.turnActive}
              disabled={activeSessionId === undefined}
              {...(metrics !== undefined ? { metrics } : {})}
              pendingPermissions={activeSessionPermissions}
              onSendPrompt={(text) => void handleSendPrompt(text)}
              onAbort={() => {
                if (activeSessionId !== undefined) {
                  void client.sendCommand({
                    type: "turn.abort",
                    sessionId: activeSessionId,
                  });
                }
              }}
              onCompact={() => {
                if (activeSessionId !== undefined) {
                  void client.sendCommand({
                    type: "context.compact",
                    sessionId: activeSessionId,
                  });
                }
              }}
              onQuickVerify={() => void handleRunVerify("quick")}
              onOpenSettings={() => {
                void client
                  .getProvidersConfig()
                  .then(setProvidersConfig)
                  .catch(() => undefined);
                setActiveView("settings");
              }}
              onRespondPermission={(res) => void handlePermissionRespond(res)}
            />
          )}

          {activeView === "settings" && (
            <SettingsView
              serverUrl={serverUrl}
              sandboxMode={sandboxMode}
              {...(providersConfig !== undefined
                ? { config: providersConfig }
                : {})}
              onServerUrlChange={handleServerUrlChange}
              onReconnect={() => void connectAndSync()}
              onSandboxChange={(mode) => void handleSandboxChange(mode)}
              onUpsertProfile={async (profile: ModelConfig) => {
                setProvidersConfig(await client.upsertProviderProfile(profile));
              }}
              onDeleteProfile={async (id: string) => {
                setProvidersConfig(await client.deleteProviderProfile(id));
              }}
              onUpdateRouting={async (routing: RoleModelRouting) => {
                setProvidersConfig(await client.updateProviderRouting(routing));
              }}
            />
          )}

          {activeView === "devtools" && (
            <DevToolsView
              verifyState={sessionState.verify}
              {...(diffData !== undefined ? { diffData } : {})}
              diffLoading={diffLoading}
              {...(metrics !== undefined ? { metrics } : {})}
              traces={sessionState.traces}
              disabled={activeSessionId === undefined}
              onRunVerify={(mode, goal) => void handleRunVerify(mode, goal)}
              onRefreshDiff={() => void handleRefreshDiff()}
              onRefreshMetrics={() => {
                if (activeSessionId !== undefined) {
                  void refreshMetricsAndDiff(activeSessionId);
                }
              }}
            />
          )}
        </SidebarInset>

        <PermissionDialog
          queue={backgroundPermissions}
          onRespond={(res) => void handlePermissionRespond(res)}
        />
      </SidebarProvider>
    </TooltipProvider>
  );
}
