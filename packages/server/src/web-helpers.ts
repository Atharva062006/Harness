import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  HarnessError,
  TraceRecordSchema,
  ValidationError,
  type ModelConfig,
  type ProvidersConfigResponse,
  type RedactedModelProfile,
  type RoleModelRouting,
  type SessionId,
  type SessionTracesResponse,
  type TraceRecord,
  type DirectoryListResponse,
  type WorkspaceDiffFile,
  type WorkspaceDiffResponse,
  type WorkspaceFilesResponse,
} from "@harness/contracts";
import type { HarnessRuntime } from "./composition.js";

const execFileAsync = promisify(execFile);

const KNOWN_PROVIDER_ENV_VARS = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "OPENROUTER_API_KEY",
] as const;

function maskSecret(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= 8) {
    return "****";
  }
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

/** Converts a stored {@link ModelConfig} into a secret-safe {@link RedactedModelProfile}. */
export function redactModelProfile(profile: ModelConfig): RedactedModelProfile {
  const { apiKey, ...rest } = profile;
  if (apiKey === undefined) {
    return {
      ...rest,
      apiKeySource: "none",
      hasApiKey: false,
    };
  }
  if (apiKey.type === "env") {
    const envSet = (process.env[apiKey.envVar] ?? "").trim().length > 0;
    return {
      ...rest,
      apiKeySource: "env",
      apiKeyEnvVar: apiKey.envVar,
      hasApiKey: envSet,
    };
  }
  return {
    ...rest,
    apiKeySource: "inline",
    apiKeyPreview: maskSecret(apiKey.value),
    hasApiKey: apiKey.value.trim().length > 0,
  };
}

/** Builds a redacted BYOK provider configuration response from disk. */
export async function buildProvidersConfigResponse(
  runtime: HarnessRuntime,
): Promise<ProvidersConfigResponse> {
  const stored = await runtime.getConfigStore().readOrNull();
  const config = stored ?? {
    profiles: [],
    routing: { defaultProfileId: "default" },
  };
  const detectedEnvVars = KNOWN_PROVIDER_ENV_VARS.filter(
    (name) => (process.env[name] ?? "").trim().length > 0,
  );
  return {
    profiles: config.profiles.map(redactModelProfile),
    routing: config.routing,
    detectedEnvVars: [...detectedEnvVars],
  };
}

/** Upserts a provider profile in config storage and reloads the live registry. */
export async function upsertProviderProfile(
  runtime: HarnessRuntime,
  profile: ModelConfig,
): Promise<ProvidersConfigResponse> {
  const store = runtime.getConfigStore();
  const current = (await store.readOrNull()) ?? {
    profiles: [],
    routing: { defaultProfileId: profile.id },
  };

  const existing = current.profiles.find((p) => p.id === profile.id);
  const mergedProfile: ModelConfig =
    profile.apiKey === undefined && existing?.apiKey !== undefined
      ? { ...profile, apiKey: existing.apiKey }
      : profile;

  const nextProfiles =
    existing !== undefined
      ? current.profiles.map((p) => (p.id === profile.id ? mergedProfile : p))
      : [...current.profiles, mergedProfile];

  const hasValidDefault = nextProfiles.some(
    (p) => p.id === current.routing.defaultProfileId,
  );
  await store.write({
    profiles: nextProfiles,
    routing: {
      ...current.routing,
      defaultProfileId: hasValidDefault
        ? current.routing.defaultProfileId
        : mergedProfile.id,
    },
  });
  await runtime.reloadProviders();
  return buildProvidersConfigResponse(runtime);
}

/** Deletes a provider profile by ID and reloads the live registry. */
export async function deleteProviderProfile(
  runtime: HarnessRuntime,
  profileId: string,
): Promise<ProvidersConfigResponse> {
  const store = runtime.getConfigStore();
  const current = await store.readOrNull();
  if (current === null || !current.profiles.some((p) => p.id === profileId)) {
    throw new HarnessError(`Provider profile not found: ${profileId}`, {
      code: "NOT_FOUND",
    });
  }

  const nextProfiles = current.profiles.filter((p) => p.id !== profileId);
  const nextDefault =
    current.routing.defaultProfileId === profileId
      ? (nextProfiles[0]?.id ?? "default")
      : current.routing.defaultProfileId;

  const nextRoles: RoleModelRouting["roles"] = current.routing.roles
    ? Object.fromEntries(
        Object.entries(current.routing.roles).filter(
          ([, assignedId]) => assignedId !== profileId,
        ),
      )
    : undefined;

  await store.write({
    profiles: nextProfiles,
    routing: {
      defaultProfileId: nextDefault,
      ...(nextRoles !== undefined && Object.keys(nextRoles).length > 0
        ? { roles: nextRoles }
        : {}),
    },
  });
  await runtime.reloadProviders();
  return buildProvidersConfigResponse(runtime);
}

/** Updates role-based model routing and reloads the live registry. */
export async function updateProviderRouting(
  runtime: HarnessRuntime,
  routing: RoleModelRouting,
): Promise<ProvidersConfigResponse> {
  const store = runtime.getConfigStore();
  const current = await store.readOrNull();
  const profiles = current?.profiles ?? [];
  if (profiles.length > 0) {
    if (!profiles.some((p) => p.id === routing.defaultProfileId)) {
      throw new ValidationError(
        `Default profile "${routing.defaultProfileId}" is not configured`,
      );
    }
    for (const [role, assignedId] of Object.entries(routing.roles ?? {})) {
      if (assignedId !== undefined && !profiles.some((p) => p.id === assignedId)) {
        throw new ValidationError(
          `Profile "${assignedId}" assigned to role "${role}" is not configured`,
        );
      }
    }
  }

  await store.write({
    profiles,
    routing,
  });
  await runtime.reloadProviders();
  return buildProvidersConfigResponse(runtime);
}

async function runGit(
  cwd: string,
  args: readonly string[],
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const parentDir = path.dirname(path.resolve(cwd));
  try {
    const result = await execFileAsync("git", args, {
      cwd,
      env: {
        ...process.env,
        ...(parentDir !== path.resolve(cwd)
          ? { GIT_CEILING_DIRECTORIES: parentDir }
          : {}),
      },
      timeout: 10_000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    });
    return { ok: true, stdout: result.stdout, stderr: result.stderr };
  } catch (err) {
    const record = err as { stdout?: string; stderr?: string };
    return {
      ok: false,
      stdout: record.stdout ?? "",
      stderr: record.stderr ?? "",
    };
  }
}

function parsePorcelainStatus(output: string): WorkspaceDiffFile[] {
  const files: WorkspaceDiffFile[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    if (rawLine.length < 4) {
      continue;
    }
    const status = rawLine.slice(0, 2).trim() || "M";
    const filePath = rawLine.slice(3).trim();
    if (filePath.length > 0) {
      files.push({ path: filePath, status });
    }
  }
  return files;
}

/** Computes git status and unified diff for a session's workspace root. */
export async function getSessionWorkspaceDiff(
  runtime: HarnessRuntime,
  sessionId: SessionId,
): Promise<WorkspaceDiffResponse> {
  const events = await runtime.sessionManager.getHistory(sessionId, {
    includeEphemeral: false,
  });
  const created = events.find((event) => event.type === "session.created");
  if (created === undefined || created.type !== "session.created") {
    throw new HarnessError(`Session not found: ${sessionId}`, {
      code: "NOT_FOUND",
    });
  }

  const probe = await runGit(created.workspaceRoot, [
    "rev-parse",
    "--is-inside-work-tree",
  ]);
  if (!probe.ok || probe.stdout.trim() !== "true") {
    return {
      sessionId,
      isGitRepo: false,
      diff: "",
      files: [],
    };
  }

  const statusRes = await runGit(created.workspaceRoot, [
    "status",
    "--porcelain=v1",
    "-uall",
  ]);
  let diffRes = await runGit(created.workspaceRoot, ["diff", "HEAD"]);
  if (!diffRes.ok) {
    diffRes = await runGit(created.workspaceRoot, ["diff"]);
  }

  return {
    sessionId,
    isGitRepo: true,
    diff: diffRes.stdout,
    files: statusRes.ok ? parsePorcelainStatus(statusRes.stdout) : [],
  };
}

/** Reads paginated trace records from the session JSONL trace log (or event store fallback). */
export async function getSessionTraceRecords(
  runtime: HarnessRuntime,
  sessionId: SessionId,
  offset: number,
  limit: number,
): Promise<SessionTracesResponse> {
  if (runtime.traceSink?.flush !== undefined) {
    await runtime.traceSink.flush();
  }

  const tracePath = path.join(runtime.getDataDir(), "traces", `${sessionId}.jsonl`);
  const records: TraceRecord[] = [];
  let loadedFromTraceFile = false;

  try {
    const raw = await readFile(tracePath, "utf8");
    loadedFromTraceFile = true;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        continue;
      }
      const parsed = TraceRecordSchema.safeParse(JSON.parse(trimmed));
      if (parsed.success) {
        records.push(parsed.data);
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  if (!loadedFromTraceFile) {
    const events = await runtime.sessionManager.getHistory(sessionId, {
      includeEphemeral: false,
    });
    for (const event of events) {
      records.push({ recordedAt: event.timestamp, event });
    }
  }

  return {
    sessionId,
    total: records.length,
    offset,
    limit,
    traces: records.slice(offset, offset + limit),
  };
}

/** Lists subdirectories for the browser-mode folder picker. */
export async function listDirectories(
  requestedPath?: string,
): Promise<DirectoryListResponse> {
  const target = path.resolve(
    requestedPath && requestedPath.trim().length > 0
      ? requestedPath.trim()
      : homedir(),
  );
  const entries = await readdir(target, { withFileTypes: true });
  const directories = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => ({
      name: entry.name,
      path: path.join(target, entry.name),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const parent = path.dirname(target);
  return {
    currentPath: target,
    parentPath: parent !== target ? parent : null,
    directories,
  };
}

const IGNORED_FILE_WALK_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  ".harness",
  ".next",
]);

/** Lists workspace-relative files for `@file` mention autocomplete. */
export async function listSessionWorkspaceFiles(
  runtime: HarnessRuntime,
  sessionId: SessionId,
  query = "",
): Promise<WorkspaceFilesResponse> {
  const events = await runtime.sessionManager.getHistory(sessionId, {
    includeEphemeral: false,
  });
  const created = events.find((event) => event.type === "session.created");
  if (created === undefined || created.type !== "session.created") {
    throw new HarnessError(`Session not found: ${sessionId}`, {
      code: "NOT_FOUND",
    });
  }

  const results: string[] = [];
  const needle = query.trim().toLowerCase();
  const queue: string[] = [created.workspaceRoot];

  while (queue.length > 0 && results.length < 300) {
    const dir = queue.shift()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (results.length >= 300) {
        break;
      }
      if (entry.isDirectory()) {
        if (!IGNORED_FILE_WALK_DIRS.has(entry.name)) {
          queue.push(path.join(dir, entry.name));
        }
      } else if (entry.isFile()) {
        const rel = path
          .relative(created.workspaceRoot, path.join(dir, entry.name))
          .split(path.sep)
          .join("/");
        if (needle.length === 0 || rel.toLowerCase().includes(needle)) {
          results.push(rel);
        }
      }
    }
  }

  results.sort();
  return { sessionId, files: results.slice(0, 50) };
}
