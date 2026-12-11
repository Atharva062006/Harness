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

/** Default container image used by {@link DockerSandbox}. */
export const DEFAULT_DOCKER_IMAGE = "node:22-alpine";

/** Injectable executor invoked by {@link DockerSandbox} to run `docker` CLI commands. */
export type DockerCommandExecutor = (
  binary: string,
  args: string[],
  options: SandboxExecOptions,
) => Promise<SandboxExecResult>;

/** Configuration options for {@link DockerSandbox}. */
export interface DockerSandboxOptions {
  workspaceRoot: string;
  image?: string;
  network?: string | boolean;
  memoryLimit?: string;
  cpus?: string | number;
  pidsLimit?: number;
  dockerBinary?: string;
  extraArgs?: readonly string[];
  env?: Record<string, string>;
  policy?: PermissionPolicy;
  defaultTimeoutMs?: number;
  defaultMaxOutputBytes?: number;
  executor?: DockerCommandExecutor;
}

/** Containerized {@link ExecutionSandbox} wrapping `docker run --rm --init` with workspace mounting. */
export class DockerSandbox implements ExecutionSandbox {
  readonly mode: SandboxMode = "docker";
  readonly workspaceRoot: string;
  private readonly image: string;
  private readonly network: string | boolean;
  private readonly memoryLimit: string | undefined;
  private readonly cpus: string | number | undefined;
  private readonly pidsLimit: number | undefined;
  private readonly dockerBinary: string;
  private readonly extraArgs: readonly string[];
  private readonly baseEnv: Record<string, string> | undefined;
  private readonly policy: PermissionPolicy;
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxOutputBytes: number;
  private readonly executor: DockerCommandExecutor;

  constructor(options: DockerSandboxOptions) {
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.image = options.image ?? DEFAULT_DOCKER_IMAGE;
    this.network = options.network ?? "none";
    this.memoryLimit = options.memoryLimit;
    this.cpus = options.cpus;
    this.pidsLimit = options.pidsLimit;
    this.dockerBinary = options.dockerBinary ?? "docker";
    this.extraArgs = options.extraArgs ?? [];
    this.baseEnv = options.env;
    this.policy = options.policy ?? new DefaultPermissionPolicy();
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
    this.defaultMaxOutputBytes =
      options.defaultMaxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.executor =
      options.executor ??
      ((binary, args, execOptions) =>
        runChildProcess({
          command: binary,
          args,
          shell: false,
          cwd: this.workspaceRoot,
          ...(execOptions.timeoutMs !== undefined
            ? { timeoutMs: execOptions.timeoutMs }
            : {}),
          ...(execOptions.signal !== undefined
            ? { signal: execOptions.signal }
            : {}),
          ...(execOptions.stdin !== undefined
            ? { stdin: execOptions.stdin }
            : {}),
          ...(execOptions.maxOutputBytes !== undefined
            ? { maxOutputBytes: execOptions.maxOutputBytes }
            : {}),
        }));
  }

  /** Builds the `docker run` argument vector for a sandboxed command. */
  buildRunArgs(command: string, options: SandboxExecOptions = {}): string[] {
    const realRoot = this.policy.resolvePath(".", this.workspaceRoot);
    let containerCwd = "/workspace";
    if (options.cwd !== undefined) {
      const resolvedCwd = this.policy.resolvePath(
        options.cwd,
        this.workspaceRoot,
      );
      const rel = path.relative(realRoot, resolvedCwd).split(path.sep).join("/");
      if (rel.length > 0) {
        containerCwd = `/workspace/${rel}`;
      }
    }

    const args: string[] = ["run", "--rm", "--init"];

    if (this.network === false) {
      args.push("--network", "none");
    } else if (typeof this.network === "string" && this.network.length > 0) {
      args.push("--network", this.network);
    }

    if (this.memoryLimit !== undefined) {
      args.push("--memory", this.memoryLimit);
    }
    if (this.cpus !== undefined) {
      args.push("--cpus", String(this.cpus));
    }
    if (this.pidsLimit !== undefined) {
      args.push("--pids-limit", String(this.pidsLimit));
    }

    args.push("-v", `${realRoot}:/workspace`, "--workdir", containerCwd);

    const mergedEnv = { ...this.baseEnv, ...options.env };
    for (const [key, value] of Object.entries(mergedEnv)) {
      args.push("-e", `${key}=${value}`);
    }

    if (this.extraArgs.length > 0) {
      args.push(...this.extraArgs);
    }

    args.push(this.image, "sh", "-c", command);
    return args;
  }

  /** Executes a command inside an ephemeral Docker container mounting the workspace at `/workspace`. */
  async exec(
    command: string,
    options: SandboxExecOptions = {},
  ): Promise<SandboxExecResult> {
    const args = this.buildRunArgs(command, options);
    return this.executor(this.dockerBinary, args, {
      ...options,
      timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs,
      maxOutputBytes: options.maxOutputBytes ?? this.defaultMaxOutputBytes,
    });
  }

  /** Reads a UTF-8 file from the workspace mounted into the container. */
  async readFile(targetPath: string): Promise<string> {
    const resolved = this.policy.resolvePath(targetPath, this.workspaceRoot);
    return fs.readFile(resolved, "utf8");
  }

  /** Writes a UTF-8 file in the workspace mounted into the container. */
  async writeFile(targetPath: string, content: string): Promise<void> {
    const resolved = this.policy.resolvePath(targetPath, this.workspaceRoot);
    await fs.mkdir(path.dirname(resolved), { recursive: true });
    await fs.writeFile(resolved, content, "utf8");
  }

  /** Checks whether a path exists in the workspace mounted into the container. */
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
