/** Abstracts OS-specific desktop capabilities so `apps/web` runs identically in browser or Electron. */
export interface HostPlatformAdapter {
  readonly platform: "browser" | "electron";
  readonly canPickDirectoryNatively: boolean;
  pickWorkspaceDirectory(currentPath?: string): Promise<string | null>;
  getDefaultServerUrl(): string;
  saveServerUrl(url: string): void;
  getRecentWorkspaces(): string[];
  addRecentWorkspace(workspacePath: string): string[];
}

interface ElectronHostBridge {
  pickDirectory?: (currentPath?: string) => Promise<string | null>;
  defaultServerUrl?: string;
}

const STORAGE_SERVER_URL = "harness.web.serverUrl";
const STORAGE_RECENT_WORKSPACES = "harness.web.recentWorkspaces";
const DEFAULT_SERVER_URL = "http://127.0.0.1:3100";

function safeReadStorage(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function safeWriteStorage(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

/** Browser implementation of {@link HostPlatformAdapter} backed by URL params and localStorage. */
export class BrowserHostAdapter implements HostPlatformAdapter {
  readonly platform = "browser" as const;
  readonly canPickDirectoryNatively = false;

  async pickWorkspaceDirectory(): Promise<string | null> {
    return null;
  }

  getDefaultServerUrl(): string {
    try {
      const search = globalThis.location?.search ?? "";
      const fromQuery = new URLSearchParams(search).get("server");
      if (fromQuery !== null && fromQuery.trim().length > 0) {
        return fromQuery.trim();
      }
    } catch {
      // Ignore location access errors in tests.
    }
    return safeReadStorage(STORAGE_SERVER_URL) ?? DEFAULT_SERVER_URL;
  }

  saveServerUrl(url: string): void {
    safeWriteStorage(STORAGE_SERVER_URL, url.trim());
  }

  getRecentWorkspaces(): string[] {
    const raw = safeReadStorage(STORAGE_RECENT_WORKSPACES);
    if (raw === null) {
      return [];
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed)
        ? parsed.filter((item): item is string => typeof item === "string" && item.length > 0)
        : [];
    } catch {
      return [];
    }
  }

  addRecentWorkspace(workspacePath: string): string[] {
    const trimmed = workspacePath.trim();
    if (trimmed.length === 0) {
      return this.getRecentWorkspaces();
    }
    const next = [
      trimmed,
      ...this.getRecentWorkspaces().filter((item) => item !== trimmed),
    ].slice(0, 8);
    safeWriteStorage(STORAGE_RECENT_WORKSPACES, JSON.stringify(next));
    return next;
  }
}

/** Creates the active {@link HostPlatformAdapter}, using an Electron bridge when present. */
export function createHostAdapter(): HostPlatformAdapter {
  const browser = new BrowserHostAdapter();
  const bridge = (globalThis as { harnessDesktop?: ElectronHostBridge }).harnessDesktop;
  if (bridge === undefined) {
    return browser;
  }
  return {
    platform: "electron",
    canPickDirectoryNatively: typeof bridge.pickDirectory === "function",
    pickWorkspaceDirectory: async (currentPath) =>
      bridge.pickDirectory ? bridge.pickDirectory(currentPath) : null,
    getDefaultServerUrl: () =>
      bridge.defaultServerUrl ?? browser.getDefaultServerUrl(),
    saveServerUrl: (url) => browser.saveServerUrl(url),
    getRecentWorkspaces: () => browser.getRecentWorkspaces(),
    addRecentWorkspace: (workspacePath) =>
      browser.addRecentWorkspace(workspacePath),
  };
}
