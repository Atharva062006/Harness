import * as path from "node:path";
import {
  SandboxError,
  createWorkspaceId,
  type WorkspaceAcquireOptions,
  type WorkspaceHandle,
  type WorkspaceId,
  type WorkspaceMode,
  type WorkspaceProvider,
} from "@harness/contracts";
import { runChildProcess } from "./process-runner.js";

/** Result returned by a {@link GitExecutor} invocation. */
export interface GitExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Injectable git CLI executor used by {@link DefaultWorkspaceProvider}. */
export type GitExecutor = (
  args: string[],
  cwd: string,
) => Promise<GitExecResult>;

/** Configuration options for {@link DefaultWorkspaceProvider}. */
export interface DefaultWorkspaceProviderOptions {
  defaultMode?: WorkspaceMode;
  worktreeBaseDir?: string;
  gitBinary?: string;
  gitExecutor?: GitExecutor;
}

/** Manages `"direct"` and `"git-worktree"` workspaces with diffing and lifecycle cleanup. */
export class DefaultWorkspaceProvider implements WorkspaceProvider {
  private readonly defaultMode: WorkspaceMode;
  private readonly worktreeBaseDir: string | undefined;
  private readonly gitBinary: string;
  private readonly gitExecutor: GitExecutor;
  private readonly activeHandles = new Map<WorkspaceId, WorkspaceHandle>();

  constructor(options: DefaultWorkspaceProviderOptions = {}) {
    this.defaultMode = options.defaultMode ?? "direct";
    this.worktreeBaseDir =
      options.worktreeBaseDir !== undefined
        ? path.resolve(options.worktreeBaseDir)
        : undefined;
    this.gitBinary = options.gitBinary ?? "git";
    this.gitExecutor =
      options.gitExecutor ??
      (async (args, cwd) => {
        const result = await runChildProcess({
          command: this.gitBinary,
          args,
          shell: false,
          cwd,
        });
        return {
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
        };
      });
  }

  /** Acquires a direct or isolated git-worktree workspace handle. */
  async acquire(options: WorkspaceAcquireOptions): Promise<WorkspaceHandle> {
    const mode = options.mode ?? this.defaultMode;
    const id = createWorkspaceId();
    const baseRootDir = path.resolve(options.baseRootDir);

    if (mode === "direct") {
      const handle: WorkspaceHandle = {
        id,
        mode: "direct",
        rootDir: baseRootDir,
        baseRootDir,
        cleanup: async () => {
          this.activeHandles.delete(id);
        },
      };
      this.activeHandles.set(id, handle);
      return handle;
    }

    const branchName = options.branchName ?? `harness/${id}`;
    const worktreeDir =
      options.worktreeDir !== undefined
        ? path.resolve(options.worktreeDir)
        : path.join(
            this.worktreeBaseDir ??
              path.join(baseRootDir, ".harness", "worktrees"),
            id,
          );

    const addArgs = ["worktree", "add", "-b", branchName, worktreeDir];
    if (options.baseRef !== undefined) {
      addArgs.push(options.baseRef);
    }

    const addResult = await this.gitExecutor(addArgs, baseRootDir);
    if (addResult.exitCode !== 0) {
      throw new SandboxError(
        `Failed to create git worktree: ${addResult.stderr || addResult.stdout}`,
        {
          details: {
            exitCode: addResult.exitCode,
            baseRootDir,
            worktreeDir,
            branchName,
          },
        },
      );
    }

    let cleaned = false;
    const handle: WorkspaceHandle = {
      id,
      mode: "git-worktree",
      rootDir: worktreeDir,
      baseRootDir,
      branchName,
      cleanup: async () => {
        if (cleaned) {
          return;
        }
        const rmResult = await this.gitExecutor(
          ["worktree", "remove", "--force", worktreeDir],
          baseRootDir,
        );
        if (rmResult.exitCode !== 0) {
          throw new SandboxError(
            `Failed to remove git worktree: ${rmResult.stderr || rmResult.stdout}`,
            {
              details: {
                exitCode: rmResult.exitCode,
                baseRootDir,
                worktreeDir,
              },
            },
          );
        }
        cleaned = true;
        this.activeHandles.delete(id);
      },
    };

    this.activeHandles.set(id, handle);
    return handle;
  }

  /** Produces a unified git diff of changes inside the workspace handle. */
  async diff(handle: WorkspaceHandle): Promise<string> {
    const result = await this.gitExecutor(["diff"], handle.rootDir);
    if (result.exitCode !== 0) {
      throw new SandboxError(
        `Failed to compute git diff: ${result.stderr || result.stdout}`,
        {
          details: {
            exitCode: result.exitCode,
            rootDir: handle.rootDir,
          },
        },
      );
    }
    return result.stdout;
  }

  /** Cleans up all active workspaces tracked by this provider. */
  async cleanupAll(): Promise<void> {
    const handles = Array.from(this.activeHandles.values());
    const results = await Promise.allSettled(
      handles.map((handle) => handle.cleanup()),
    );
    const failures = results.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failures.length > 0) {
      throw new SandboxError(
        `Failed to clean up ${failures.length} workspace(s)`,
        {
          cause: failures[0]?.reason,
          details: { failureCount: failures.length },
        },
      );
    }
  }
}
