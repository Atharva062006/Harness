import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PermissionDeniedError,
  SandboxError,
  createSessionId,
  createToolCallId,
  type PermissionRequest,
} from "@harness/contracts";
import {
  DEFAULT_DOCKER_IMAGE,
  DefaultPermissionPolicy,
  DefaultWorkspaceProvider,
  DockerSandbox,
  LocalSandbox,
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRequest(
  workspaceRoot: string,
  overrides: Partial<PermissionRequest> = {},
): PermissionRequest {
  return {
    sessionId: createSessionId(),
    toolCallId: createToolCallId(),
    toolName: "read_file",
    riskLevel: "read",
    source: "builtin",
    input: {},
    workspaceRoot,
    ...overrides,
  };
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) =>
      fsp.rm(dir, { recursive: true, force: true }),
    ),
  );
});

describe("DefaultPermissionPolicy", () => {
  it("resolves workspace paths and blocks traversal, prefix collision, and symlink escapes", async () => {
    const base = await makeTempDir("harness-policy-");
    const ws = path.join(base, "ws");
    const evilSibling = path.join(base, "ws-evil");
    const outside = path.join(base, "outside");
    await fsp.mkdir(path.join(ws, "src"), { recursive: true });
    await fsp.mkdir(evilSibling, { recursive: true });
    await fsp.mkdir(outside, { recursive: true });
    await fsp.writeFile(path.join(ws, "src", "index.ts"), "export {};\n");
    await fsp.writeFile(path.join(outside, "secret.txt"), "secret\n");

    const policy = new DefaultPermissionPolicy();
    const realWs = fs.realpathSync(ws);

    expect(policy.resolvePath("src/index.ts", ws)).toBe(
      path.join(realWs, "src", "index.ts"),
    );
    expect(policy.resolvePath("nested/new/file.ts", ws)).toBe(
      path.join(realWs, "nested", "new", "file.ts"),
    );

    expect(() => policy.resolvePath("../outside/secret.txt", ws)).toThrow(
      PermissionDeniedError,
    );
    expect(() => policy.resolvePath("src/../../outside/secret.txt", ws)).toThrow(
      PermissionDeniedError,
    );
    expect(() => policy.resolvePath(evilSibling, ws)).toThrow(
      PermissionDeniedError,
    );
    expect(() => policy.resolvePath("", ws)).toThrow(PermissionDeniedError);
    expect(() => policy.resolvePath("foo\0bar", ws)).toThrow(
      PermissionDeniedError,
    );

    const escapeLink = path.join(ws, "escape-dir");
    const symlinkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(outside, escapeLink, symlinkType);

    expect(() => policy.resolvePath("escape-dir/secret.txt", ws)).toThrow(
      PermissionDeniedError,
    );
    expect(() => policy.resolvePath("escape-dir/nonexistent.txt", ws)).toThrow(
      PermissionDeniedError,
    );
  });

  it("blocks sensitive files by default even for read requests or broad allow rules", async () => {
    const ws = await makeTempDir("harness-sensitive-");
    const policy = new DefaultPermissionPolicy({
      rules: [
        {
          id: "allow-reads",
          toolPattern: "read_*",
          action: "allow",
        },
      ],
    });

    const sensitiveTargets = [
      ".env",
      ".env.local",
      "apps/api/.env.production",
      ".git/config",
      ".git/hooks",
      ".git/hooks/pre-commit",
      "certs/server.pem",
      "keys/private.key",
      ".ssh/id_rsa",
    ];

    for (const target of sensitiveTargets) {
      const res = await policy.evaluate(
        makeRequest(ws, {
          toolName: "read_file",
          riskLevel: "read",
          targetPaths: [target],
        }),
      );
      expect(res.decision).toBe("deny");
      expect(res.approved).toBe(false);
    }

    const safeRes = await policy.evaluate(
      makeRequest(ws, {
        toolName: "read_file",
        riskLevel: "read",
        targetPaths: ["src/app.ts"],
      }),
    );
    expect(safeRes.decision).toBe("allow");
    expect(safeRes.approved).toBe(true);
  });

  it("enforces default verdicts, rule matching, destructive command denials, and interactive remembering", async () => {
    const ws = await makeTempDir("harness-rules-");
    const promptHandler = vi.fn(async () => ({
      approved: true,
      rememberForSession: true,
      reason: "Approved in test",
    }));

    const policy = new DefaultPermissionPolicy({
      rules: [
        {
          id: "allow-test-cmd",
          toolPattern: "run_command",
          riskLevels: ["execute"],
          commandPatterns: ["npm test*"],
          action: "allow",
          reason: "Tests allowed",
        },
        {
          id: "allow-src-write",
          toolPattern: "write_*",
          riskLevels: ["write"],
          pathPatterns: ["src/**/*.ts"],
          action: "allow",
        },
      ],
      promptHandler,
    });

    const destructive = await policy.evaluate(
      makeRequest(ws, {
        toolName: "run_command",
        riskLevel: "execute",
        command: "rm -rf /",
      }),
    );
    expect(destructive.decision).toBe("deny");
    expect(destructive.approved).toBe(false);

    const forcePush = await policy.evaluate(
      makeRequest(ws, {
        toolName: "run_command",
        riskLevel: "execute",
        command: "git push --force origin main",
      }),
    );
    expect(forcePush.decision).toBe("deny");
    expect(forcePush.approved).toBe(false);

    const allowedCmd = await policy.evaluate(
      makeRequest(ws, {
        toolName: "run_command",
        riskLevel: "execute",
        command: "npm test -- --run",
      }),
    );
    expect(allowedCmd.decision).toBe("allow");
    expect(allowedCmd.ruleId).toBe("allow-test-cmd");

    const allowedWrite = await policy.evaluate(
      makeRequest(ws, {
        toolName: "write_file",
        riskLevel: "write",
        targetPaths: ["src/core/engine.ts"],
      }),
    );
    expect(allowedWrite.decision).toBe("allow");
    expect(allowedWrite.ruleId).toBe("allow-src-write");

    const firstAsk = await policy.evaluate(
      makeRequest(ws, {
        toolName: "write_file",
        riskLevel: "write",
        targetPaths: ["docs/readme.md"],
      }),
    );
    expect(firstAsk.decision).toBe("ask");
    expect(firstAsk.approved).toBe(true);
    expect(firstAsk.rememberForSession).toBe(true);
    expect(promptHandler).toHaveBeenCalledTimes(1);

    const remembered = await policy.evaluate(
      makeRequest(ws, {
        toolName: "write_file",
        riskLevel: "write",
        targetPaths: ["docs/other.md"],
      }),
    );
    expect(remembered.decision).toBe("allow");
    expect(remembered.approved).toBe(true);
    expect(promptHandler).toHaveBeenCalledTimes(1);

    policy.addSessionRule({
      id: "deny-network",
      toolPattern: "fetch_*",
      riskLevels: ["network"],
      action: "deny",
      reason: "Offline mode",
    });
    const deniedNet = await policy.evaluate(
      makeRequest(ws, {
        toolName: "fetch_url",
        riskLevel: "network",
      }),
    );
    expect(deniedNet.decision).toBe("deny");
    expect(deniedNet.approved).toBe(false);
    expect(deniedNet.ruleId).toBe("deny-network");
  });
});

describe("LocalSandbox", () => {
  it("confines file operations and executes commands with stdin, timeout, abort, and output truncation", async () => {
    const ws = await makeTempDir("harness-local-");
    const sandbox = new LocalSandbox({ workspaceRoot: ws });

    expect(sandbox.mode).toBe("local");
    expect(await sandbox.exists("nested/hello.txt")).toBe(false);

    await sandbox.writeFile("nested/hello.txt", "hello sandbox");
    expect(await sandbox.exists("nested/hello.txt")).toBe(true);
    expect(await sandbox.readFile("nested/hello.txt")).toBe("hello sandbox");

    await expect(sandbox.readFile("../outside.txt")).rejects.toThrow(
      PermissionDeniedError,
    );
    await expect(sandbox.writeFile("../outside.txt", "bad")).rejects.toThrow(
      PermissionDeniedError,
    );
    await expect(sandbox.exists("../outside.txt")).rejects.toThrow(
      PermissionDeniedError,
    );
    await expect(
      sandbox.exec("echo hi", { cwd: "../outside" }),
    ).rejects.toThrow(PermissionDeniedError);

    const okResult = await sandbox.exec(
      `node -e "const fs = require('fs'); process.stdout.write(fs.readFileSync(0, 'utf8').toUpperCase())"`,
      { stdin: "ping" },
    );
    expect(okResult.exitCode).toBe(0);
    expect(okResult.stdout).toBe("PING");
    expect(okResult.timedOut).toBeUndefined();

    const truncatedResult = await sandbox.exec(
      `node -e "process.stdout.write('a'.repeat(500))"`,
      { maxOutputBytes: 64 },
    );
    expect(truncatedResult.truncated).toBe(true);
    expect(Buffer.byteLength(truncatedResult.stdout, "utf8")).toBe(64);

    const timedOutResult = await sandbox.exec(
      `node -e "setTimeout(() => {}, 5000)"`,
      { timeoutMs: 80 },
    );
    expect(timedOutResult.timedOut).toBe(true);

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const abortedResult = await sandbox.exec(
      `node -e "setTimeout(() => {}, 5000)"`,
      { signal: controller.signal },
    );
    expect(abortedResult.aborted).toBe(true);
  });
});

describe("DockerSandbox", () => {
  it("constructs docker run arguments with workspace mount, network, limits, env, and subdir cwd", async () => {
    const ws = await makeTempDir("harness-docker-");
    await fsp.mkdir(path.join(ws, "packages", "app"), { recursive: true });
    const realWs = fs.realpathSync(ws);

    const executor = vi.fn(async () => ({
      exitCode: 0,
      stdout: "ok\n",
      stderr: "",
      durationMs: 12,
    }));

    const sandbox = new DockerSandbox({
      workspaceRoot: ws,
      image: "node:22-bookworm",
      network: "none",
      memoryLimit: "512m",
      cpus: 2,
      pidsLimit: 64,
      env: { NODE_ENV: "test" },
      executor,
    });

    expect(sandbox.mode).toBe("docker");

    const res = await sandbox.exec("pnpm test", {
      cwd: "packages/app",
      env: { CI: "true" },
    });

    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe("ok\n");
    expect(executor).toHaveBeenCalledTimes(1);

    const [binary, args] = executor.mock.calls[0]!;
    expect(binary).toBe("docker");
    expect(args).toEqual([
      "run",
      "--rm",
      "--init",
      "--network",
      "none",
      "--memory",
      "512m",
      "--cpus",
      "2",
      "--pids-limit",
      "64",
      "-v",
      `${realWs}:/workspace`,
      "--workdir",
      "/workspace/packages/app",
      "-e",
      "NODE_ENV=test",
      "-e",
      "CI=true",
      "node:22-bookworm",
      "sh",
      "-c",
      "pnpm test",
    ]);

    const defaultImageSandbox = new DockerSandbox({
      workspaceRoot: ws,
      executor,
    });
    expect(defaultImageSandbox.buildRunArgs("ls")).toContain(
      DEFAULT_DOCKER_IMAGE,
    );

    await expect(
      sandbox.exec("ls", { cwd: "../../outside" }),
    ).rejects.toThrow(PermissionDeniedError);
  });
});

describe("DefaultWorkspaceProvider", () => {
  it("handles direct mode acquisition and cleanup", async () => {
    const ws = await makeTempDir("harness-ws-direct-");
    const provider = new DefaultWorkspaceProvider();
    const handle = await provider.acquire({ baseRootDir: ws });

    expect(handle.mode).toBe("direct");
    expect(handle.rootDir).toBe(path.resolve(ws));
    expect(handle.baseRootDir).toBe(path.resolve(ws));

    await handle.cleanup();
    await provider.cleanupAll();
  });

  it("manages git-worktree lifecycle, diff, and error handling via mocked git executor", async () => {
    const baseRoot = path.resolve("/fake/repo");
    const calls: Array<{ args: string[]; cwd: string }> = [];

    const provider = new DefaultWorkspaceProvider({
      defaultMode: "git-worktree",
      gitExecutor: async (args, cwd) => {
        calls.push({ args, cwd });
        if (args[0] === "diff") {
          return { exitCode: 0, stdout: "diff --git a/a.ts b/a.ts\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    const handle = await provider.acquire({
      baseRootDir: baseRoot,
      branchName: "feat/test-branch",
      baseRef: "main",
      worktreeDir: path.join(baseRoot, ".worktrees", "wt1"),
    });

    expect(handle.mode).toBe("git-worktree");
    expect(handle.branchName).toBe("feat/test-branch");
    expect(handle.rootDir).toBe(path.join(baseRoot, ".worktrees", "wt1"));
    expect(calls[0]).toEqual({
      args: [
        "worktree",
        "add",
        "-b",
        "feat/test-branch",
        path.join(baseRoot, ".worktrees", "wt1"),
        "main",
      ],
      cwd: baseRoot,
    });

    const diffText = await provider.diff(handle);
    expect(diffText).toBe("diff --git a/a.ts b/a.ts\n");
    expect(calls[1]).toEqual({
      args: ["diff"],
      cwd: handle.rootDir,
    });

    await handle.cleanup();
    await handle.cleanup();
    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual({
      args: [
        "worktree",
        "remove",
        "--force",
        path.join(baseRoot, ".worktrees", "wt1"),
      ],
      cwd: baseRoot,
    });

    const h2 = await provider.acquire({ baseRootDir: baseRoot });
    await provider.cleanupAll();
    expect(calls[3]?.args[0]).toBe("worktree");
    expect(calls[3]?.args[1]).toBe("add");
    expect(calls[4]).toEqual({
      args: ["worktree", "remove", "--force", h2.rootDir],
      cwd: baseRoot,
    });

    const failingProvider = new DefaultWorkspaceProvider({
      gitExecutor: async () => ({
        exitCode: 128,
        stdout: "",
        stderr: "fatal: not a git repository",
      }),
    });

    await expect(
      failingProvider.acquire({
        baseRootDir: baseRoot,
        mode: "git-worktree",
      }),
    ).rejects.toThrow(SandboxError);
  });
});
