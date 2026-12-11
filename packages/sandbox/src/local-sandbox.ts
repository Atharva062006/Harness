import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  type ExecutionSandbox,
  type PermissionPolicy,
  type SandboxExecOptions,
  type SandboxExecResult,
  type SandboxMode,
} from "@harness/contracts";
import { DefaultPermissionPolicy } from "./permission-policy.js";
import {
  DEFAULT_EXEC_TIMEOUT_MS,
  DEFAULT_MAX_OUTPUT_BYTES,
  runChildProcess,
} from "./process-runner.js";

/** Configuration options for {@link LocalSandbox}. */
export interface LocalSandboxOptions {
  workspaceRoot: string;
  policy?: PermissionPolicy;
  defaultTimeoutMs?: number;
  defaultMaxOutputBytes?: number;
  env?: Record<string, string>;
}

/** Host-process {@link ExecutionSandbox} confining file operations and commands to a workspace. */
export class LocalSandbox implements ExecutionSandbox {
  readonly mode: SandboxMode = "local";
  readonly workspaceRoot: string;
  private readonly policy: PermissionPolicy;
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxOutputBytes: number;
  private readonly baseEnv: Record<string, string> | undefined;

  constructor(options: LocalSandboxOptions) {
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.policy = options.policy ?? new DefaultPermissionPolicy();
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
    this.defaultMaxOutputBytes =
      options.defaultMaxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.baseEnv = options.env;
  }

  /** Executes a shell command inside a workspace-confined working directory. */
  async exec(
    command: string,
    options: SandboxExecOptions = {},
  ): Promise<SandboxExecResult> {
    const cwd =
      options.cwd !== undefined
        ? this.policy.resolvePath(options.cwd, this.workspaceRoot)
        : this.policy.resolvePath(".", this.workspaceRoot);

    const mergedEnv =
      this.baseEnv !== undefined || options.env !== undefined
        ? { ...this.baseEnv, ...options.env }
        : undefined;

    return runChildProcess({
      command,
      shell: true,
      cwd,
      ...(mergedEnv !== undefined ? { env: mergedEnv } : {}),
      timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
      maxOutputBytes: options.maxOutputBytes ?? this.defaultMaxOutputBytes,
    });
  }

  /** Reads a UTF-8 file confined to the sandbox workspace. */
  async readFile(targetPath: string): Promise<string> {
    const resolved = this.policy.resolvePath(targetPath, this.workspaceRoot);
    return fs.readFile(resolved, "utf8");
  }

  /** Writes a UTF-8 file confined to the sandbox workspace, creating parent directories if needed. */
  async writeFile(targetPath: string, content: string): Promise<void> {
    const resolved = this.policy.resolvePath(targetPath, this.workspaceRoot);
    await fs.mkdir(path.dirname(resolved), { recursive: true });
    await fs.writeFile(resolved, content, "utf8");
  }

  /** Checks whether a path exists inside the sandbox workspace. */
  async exists(targetPath: string): Promise<boolean> {
    const resolved = this.policy.resolvePath(targetPath, this.workspaceRoot);
    try {
      await fs.access(resolved);
      return true;
    } catch {
      return false;
    }
  }
}
