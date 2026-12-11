import { spawn, type ChildProcess } from "node:child_process";
import { SandboxError, type SandboxExecResult } from "@harness/contracts";

/** Default command timeout in milliseconds (60 seconds). */
export const DEFAULT_EXEC_TIMEOUT_MS = 60_000;

/** Default combined stdout/stderr capture limit in bytes (1 MiB). */
export const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;

/** Options for spawning a child process with timeout, abort, and output caps. */
export interface ProcessRunOptions {
  command: string;
  args?: string[];
  shell?: boolean;
  cwd: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  stdin?: string;
  maxOutputBytes?: number;
}

function terminateChild(child: ChildProcess): ReturnType<typeof setTimeout> {
  try {
    child.kill("SIGTERM");
  } catch {
    // Ignore errors when the process has already exited.
  }
  const forceKillTimer = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // Ignore errors when the process has already exited.
    }
    child.stdout?.destroy();
    child.stderr?.destroy();
  }, 150);
  forceKillTimer.unref();
  return forceKillTimer;
}

/** Spawns a command and captures bounded stdout/stderr with timeout and abort handling. */
export function runChildProcess(
  options: ProcessRunOptions,
): Promise<SandboxExecResult> {
  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

  if (options.signal?.aborted) {
    return Promise.resolve({
      exitCode: 1,
      stdout: "",
      stderr: "Command aborted before execution",
      durationMs: 0,
      aborted: true,
    });
  }

  return new Promise<SandboxExecResult>((resolve, reject) => {
    const child = spawn(options.command, options.args ?? [], {
      cwd: options.cwd,
      shell: options.shell ?? false,
      env: options.env ? { ...process.env, ...options.env } : process.env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

    const appendChunk = (target: Buffer[], chunk: Buffer | string): void => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      if (totalBytes >= maxOutputBytes) {
        truncated = true;
        return;
      }
      const remaining = maxOutputBytes - totalBytes;
      if (buf.length <= remaining) {
        target.push(buf);
        totalBytes += buf.length;
      } else {
        target.push(buf.subarray(0, remaining));
        totalBytes = maxOutputBytes;
        truncated = true;
      }
    };

    const cleanupListeners = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (forceKillTimer !== undefined) {
        clearTimeout(forceKillTimer);
        forceKillTimer = undefined;
      }
      if (options.signal !== undefined) {
        options.signal.removeEventListener("abort", onAbort);
      }
    };

    const triggerTerminate = (): void => {
      if (forceKillTimer === undefined) {
        forceKillTimer = terminateChild(child);
      }
    };

    const onAbort = (): void => {
      aborted = true;
      triggerTerminate();
    };

    if (options.signal !== undefined) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        triggerTerminate();
      }, timeoutMs);
      timer.unref();
    }

    child.stdout?.on("data", (chunk: Buffer | string) => {
      appendChunk(stdoutChunks, chunk);
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      appendChunk(stderrChunks, chunk);
    });

    child.on("error", (err) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupListeners();
      reject(
        new SandboxError(`Failed to execute command: ${options.command}`, {
          cause: err,
          details: { command: options.command, cwd: options.cwd },
        }),
      );
    });

    child.on("close", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupListeners();
      const durationMs = Date.now() - startedAt;
      const exitCode = code ?? (timedOut || aborted ? 1 : 0);
      resolve({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        durationMs,
        ...(timedOut ? { timedOut: true } : {}),
        ...(aborted ? { aborted: true } : {}),
        ...(truncated ? { truncated: true } : {}),
      });
    });

    if (child.stdin !== null) {
      if (options.stdin !== undefined) {
        child.stdin.write(options.stdin);
      }
      child.stdin.end();
    }
  });
}
