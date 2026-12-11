import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ValidationError,
  createSessionId,
  type ExecutionSandbox,
  type SandboxExecOptions,
  type SandboxExecResult,
  type ToolContext,
  type ToolDefinition,
} from "@harness/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  DefaultToolRegistry,
  createBuiltinTools,
  editFileTool,
  globTool,
  grepTool,
  listDirTool,
  readFileTool,
  registerBuiltinTools,
  runCommandTool,
  writeFileTool,
} from "../src/index.js";

class FakeSandbox implements ExecutionSandbox {
  readonly mode = "local" as const;
  readonly execCalls: Array<{
    command: string;
    options: SandboxExecOptions | undefined;
  }> = [];
  nextExecResult: SandboxExecResult = {
    exitCode: 0,
    stdout: "ok",
    stderr: "",
    durationMs: 12,
  };
  execError: Error | undefined;

  constructor(private readonly rootDir: string) {}

  async exec(
    command: string,
    options?: SandboxExecOptions,
  ): Promise<SandboxExecResult> {
    this.execCalls.push({ command, options });
    if (this.execError !== undefined) {
      throw this.execError;
    }
    return this.nextExecResult;
  }

  async readFile(targetPath: string): Promise<string> {
    const resolved = path.resolve(this.rootDir, targetPath);
    return readFile(resolved, "utf8");
  }

  async writeFile(targetPath: string, content: string): Promise<void> {
    const resolved = path.resolve(this.rootDir, targetPath);
    await mkdir(path.dirname(resolved), { recursive: true });
    await writeFile(resolved, content, "utf8");
  }

  async exists(targetPath: string): Promise<boolean> {
    try {
      await readFile(path.resolve(this.rootDir, targetPath), "utf8");
      return true;
    } catch {
      return false;
    }
  }
}

describe("DefaultToolRegistry", () => {
  it("registers, gets, lists with filters, unregisters, and exports ModelToolSpecs", () => {
    const registry = new DefaultToolRegistry();

    const customRead: ToolDefinition<{ query: string }> = {
      name: "custom_search",
      description: "Search external docs",
      source: "mcp",
      riskLevel: "network",
      inputSchema: z.object({
        query: z.string().min(1),
        limit: z.number().int().optional(),
      }),
      cacheHint: { scope: "tools", ttl: "5m" },
      async execute() {
        return { content: "done" };
      },
    };

    const precomputedSchema: ToolDefinition<{ flag: boolean }> = {
      name: "precomputed_tool",
      description: "Uses explicit JSON schema",
      source: "builtin",
      riskLevel: "read",
      inputSchema: z.object({ flag: z.boolean() }),
      inputJsonSchema: {
        type: "object",
        properties: { flag: { type: "boolean", description: "explicit" } },
        required: ["flag"],
      },
      async execute() {
        return { content: "ok" };
      },
    };

    registry.register(customRead);
    registry.register(precomputedSchema);

    expect(registry.get("custom_search")?.name).toBe("custom_search");
    expect(registry.get("missing")).toBeUndefined();
    expect(registry.list()).toHaveLength(2);
    expect(registry.list({ source: "mcp" })).toHaveLength(1);
    expect(registry.list({ riskLevel: "read" })).toHaveLength(1);
    expect(
      registry.list({ source: "mcp", riskLevel: "read" }),
    ).toHaveLength(0);

    const specs = registry.toModelToolSpecs();
    expect(specs).toHaveLength(2);

    const customSpec = specs.find((s) => s.name === "custom_search");
    expect(customSpec).toBeDefined();
    expect(customSpec?.cacheHint).toEqual({ scope: "tools", ttl: "5m" });
    expect(customSpec?.inputJsonSchema).toMatchObject({
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer" },
      },
      required: ["query"],
    });

    const explicitSpec = specs.find((s) => s.name === "precomputed_tool");
    expect(explicitSpec?.inputJsonSchema).toEqual(
      precomputedSchema.inputJsonSchema,
    );
    expect(explicitSpec?.cacheHint).toBeUndefined();

    expect(registry.unregister("custom_search")).toBe(true);
    expect(registry.unregister("custom_search")).toBe(false);
    expect(registry.list()).toHaveLength(1);
  });

  it("rejects registering a tool with an empty name", () => {
    const registry = new DefaultToolRegistry();
    expect(() =>
      registry.register({
        name: "   ",
        description: "Invalid",
        source: "builtin",
        riskLevel: "read",
        inputSchema: z.object({}),
        async execute() {
          return { content: "" };
        },
      }),
    ).toThrow(ValidationError);
  });

  it("creates and registers all 7 built-in tools", () => {
    const tools = createBuiltinTools();
    expect(tools.map((t) => t.name)).toEqual([
      "read_file",
      "write_file",
      "edit_file",
      "list_dir",
      "glob",
      "grep",
      "run_command",
    ]);

    const registry = new DefaultToolRegistry();
    registerBuiltinTools(registry);
    expect(registry.list({ source: "builtin" })).toHaveLength(7);
    expect(registry.list({ riskLevel: "read" })).toHaveLength(4);
    expect(registry.list({ riskLevel: "write" })).toHaveLength(2);
    expect(registry.list({ riskLevel: "execute" })).toHaveLength(1);
    expect(registry.toModelToolSpecs()).toHaveLength(7);
  });
});

describe("built-in tools", () => {
  let workspaceRoot: string;
  let sandbox: FakeSandbox;
  let ctx: ToolContext;

  beforeEach(async () => {
    workspaceRoot = await mkdtemp(path.join(tmpdir(), "harness-tools-test-"));
    sandbox = new FakeSandbox(workspaceRoot);
    ctx = {
      sessionId: createSessionId(),
      workspaceRoot,
      sandbox,
    };

    await mkdir(path.join(workspaceRoot, "src", "nested"), { recursive: true });
    await mkdir(path.join(workspaceRoot, ".git"), { recursive: true });
    await mkdir(path.join(workspaceRoot, "node_modules", "pkg"), {
      recursive: true,
    });

    await writeFile(
      path.join(workspaceRoot, "src", "app.ts"),
      "const alpha = 1;\nconst beta = 2;\nconst gamma = alpha + beta;\n",
      "utf8",
    );
    await writeFile(
      path.join(workspaceRoot, "src", "nested", "util.ts"),
      "export function greet(name: string): string {\n  return `Hello, ${name}`;\n}\n",
      "utf8",
    );
    await writeFile(
      path.join(workspaceRoot, "README.md"),
      "# Project\nAlpha Beta\n",
      "utf8",
    );
    await writeFile(path.join(workspaceRoot, "empty.txt"), "", "utf8");
    await writeFile(
      path.join(workspaceRoot, ".git", "HEAD"),
      "ref: refs/heads/main\n",
      "utf8",
    );
    await writeFile(
      path.join(workspaceRoot, "node_modules", "pkg", "index.js"),
      "const alpha = 'ignored';\n",
      "utf8",
    );
  });

  afterEach(async () => {
    await rm(workspaceRoot, { recursive: true, force: true });
  });

  describe("read_file", () => {
    it("reads line-numbered content and supports startLine/endLine", async () => {
      const full = await readFileTool.execute({ path: "src/app.ts" }, ctx);
      expect(full.isError).toBeUndefined();
      expect(full.truncated).toBe(false);
      expect(full.content).toBe(
        "1: const alpha = 1;\n2: const beta = 2;\n3: const gamma = alpha + beta;\n4: ",
      );

      const sliced = await readFileTool.execute(
        { path: "src/app.ts", startLine: 2, endLine: 3 },
        ctx,
      );
      expect(sliced.isError).toBeUndefined();
      expect(sliced.content).toBe(
        "2: const beta = 2;\n3: const gamma = alpha + beta;",
      );
    });

    it("handles empty files, size caps, and error cases", async () => {
      const empty = await readFileTool.execute({ path: "empty.txt" }, ctx);
      expect(empty.isError).toBeUndefined();
      expect(empty.content).toBe("");

      const capped = await readFileTool.execute(
        { path: "src/app.ts", maxChars: 20 },
        ctx,
      );
      expect(capped.truncated).toBe(true);
      expect(capped.content).toContain("...[truncated at 20 chars]");

      const badRange = await readFileTool.execute(
        { path: "src/app.ts", startLine: 3, endLine: 1 },
        ctx,
      );
      expect(badRange.isError).toBe(true);

      const pastEof = await readFileTool.execute(
        { path: "src/app.ts", startLine: 99 },
        ctx,
      );
      expect(pastEof.isError).toBe(true);

      const escaped = await readFileTool.execute(
        { path: "../outside.txt" },
        ctx,
      );
      expect(escaped.isError).toBe(true);

      const missing = await readFileTool.execute(
        { path: "does-not-exist.txt" },
        ctx,
      );
      expect(missing.isError).toBe(true);
    });
  });

  describe("write_file", () => {
    it("writes files through ctx.sandbox.writeFile and rejects escapes", async () => {
      const res = await writeFileTool.execute(
        { path: "out/new.txt", content: "hello world" },
        ctx,
      );
      expect(res.isError).toBeUndefined();
      expect(
        await readFile(path.join(workspaceRoot, "out", "new.txt"), "utf8"),
      ).toBe("hello world");

      const escaped = await writeFileTool.execute(
        { path: "../escape.txt", content: "nope" },
        ctx,
      );
      expect(escaped.isError).toBe(true);

      const rootTarget = await writeFileTool.execute(
        { path: ".", content: "nope" },
        ctx,
      );
      expect(rootTarget.isError).toBe(true);
    });
  });

  describe("edit_file", () => {
    it("replaces an exact single match and handles replaceAll and ambiguity errors", async () => {
      await writeFile(
        path.join(workspaceRoot, "dup.txt"),
        "foo bar foo baz foo",
        "utf8",
      );

      const missingTarget = await editFileTool.execute(
        { path: "dup.txt", target: "qux", replacement: "z" },
        ctx,
      );
      expect(missingTarget.isError).toBe(true);
      expect(missingTarget.content).toContain("0 matches");

      const ambiguous = await editFileTool.execute(
        { path: "dup.txt", target: "foo", replacement: "qux" },
        ctx,
      );
      expect(ambiguous.isError).toBe(true);
      expect(ambiguous.content).toContain("3 times");

      const replacedAll = await editFileTool.execute(
        {
          path: "dup.txt",
          target: "foo",
          replacement: "$1",
          replaceAll: true,
        },
        ctx,
      );
      expect(replacedAll.isError).toBeUndefined();
      expect(await readFile(path.join(workspaceRoot, "dup.txt"), "utf8")).toBe(
        "$1 bar $1 baz $1",
      );

      const single = await editFileTool.execute(
        { path: "README.md", target: "Alpha Beta", replacement: "Updated" },
        ctx,
      );
      expect(single.isError).toBeUndefined();
      expect(single.content).toContain("-Alpha Beta");
      expect(single.content).toContain("+Updated");
      expect(
        await readFile(path.join(workspaceRoot, "README.md"), "utf8"),
      ).toBe("# Project\nUpdated\n");
    });
  });

  describe("list_dir", () => {
    it("skips ignored directories by default, supports recursive/includeIgnored/maxEntries, and confines paths", async () => {
      const top = await listDirTool.execute({}, ctx);
      expect(top.isError).toBeUndefined();
      expect(top.content).toBe("empty.txt\nREADME.md\nsrc/");

      const withIgnored = await listDirTool.execute(
        { includeIgnored: true },
        ctx,
      );
      expect(withIgnored.content).toContain(".git/");
      expect(withIgnored.content).toContain("node_modules/");

      const recursive = await listDirTool.execute({ recursive: true }, ctx);
      expect(recursive.content).toContain("src/nested/util.ts");

      const capped = await listDirTool.execute(
        { recursive: true, maxEntries: 2 },
        ctx,
      );
      expect(capped.truncated).toBe(true);
      expect(capped.content).toContain("...[truncated at 2 entries]");

      const escaped = await listDirTool.execute({ path: "../../" }, ctx);
      expect(escaped.isError).toBe(true);
    });
  });

  describe("glob", () => {
    it("matches relative files, ignores .git/node_modules by default, and supports caps", async () => {
      const tsFiles = await globTool.execute({ pattern: "**/*.ts" }, ctx);
      expect(tsFiles.isError).toBeUndefined();
      expect(tsFiles.content).toBe("src/app.ts\nsrc/nested/util.ts");

      const braceFiles = await globTool.execute(
        { pattern: "{README.md,src/**/*.ts}" },
        ctx,
      );
      expect(braceFiles.content).toBe(
        "README.md\nsrc/app.ts\nsrc/nested/util.ts",
      );

      const subDir = await globTool.execute(
        { path: "src", pattern: "*.ts" },
        ctx,
      );
      expect(subDir.content).toBe("src/app.ts");

      const withIgnored = await globTool.execute(
        { pattern: "**/*.js", includeIgnored: true },
        ctx,
      );
      expect(withIgnored.content).toBe("node_modules/pkg/index.js");

      const capped = await globTool.execute(
        { pattern: "**/*", maxResults: 2 },
        ctx,
      );
      expect(capped.truncated).toBe(true);

      const escaped = await globTool.execute(
        { path: "../", pattern: "*" },
        ctx,
      );
      expect(escaped.isError).toBe(true);
    });
  });

  describe("grep", () => {
    it("searches literal and regex patterns with filePattern, caseSensitive, and match caps", async () => {
      const literal = await grepTool.execute({ pattern: "alpha" }, ctx);
      expect(literal.isError).toBeUndefined();
      expect(literal.content).toBe(
        "src/app.ts:1:const alpha = 1;\nsrc/app.ts:3:const gamma = alpha + beta;",
      );

      const insensitive = await grepTool.execute(
        { pattern: "alpha", caseSensitive: false },
        ctx,
      );
      expect(insensitive.content).toContain("README.md:2:Alpha Beta");

      const filtered = await grepTool.execute(
        { pattern: "alpha", caseSensitive: false, filePattern: "*.md" },
        ctx,
      );
      expect(filtered.content).toBe("README.md:2:Alpha Beta");

      const regex = await grepTool.execute(
        { pattern: "const\\s+\\w+\\s*=\\s*\\d+", isRegex: true },
        ctx,
      );
      expect(regex.content).toBe(
        "src/app.ts:1:const alpha = 1;\nsrc/app.ts:2:const beta = 2;",
      );

      const badRegex = await grepTool.execute(
        { pattern: "[unclosed", isRegex: true },
        ctx,
      );
      expect(badRegex.isError).toBe(true);

      await writeFile(
        path.join(workspaceRoot, "bin.dat"),
        "alpha\0binary",
        "utf8",
      );
      const withoutBinary = await grepTool.execute({ pattern: "alpha" }, ctx);
      expect(withoutBinary.content).not.toContain("bin.dat");

      const singleFile = await grepTool.execute(
        { path: "src/nested/util.ts", pattern: "Hello" },
        ctx,
      );
      expect(singleFile.content).toBe(
        "src/nested/util.ts:2:  return `Hello, ${name}`;",
      );

      const capped = await grepTool.execute(
        { pattern: "const", maxMatches: 1 },
        ctx,
      );
      expect(capped.truncated).toBe(true);
      expect(capped.content).toContain("...[truncated at 1 matches]");

      const escaped = await grepTool.execute(
        { path: "../", pattern: "x" },
        ctx,
      );
      expect(escaped.isError).toBe(true);
    });
  });

  describe("run_command", () => {
    it("executes commands via ctx.sandbox.exec and formats status flags", async () => {
      sandbox.nextExecResult = {
        exitCode: 0,
        stdout: "hello\n",
        stderr: "",
        durationMs: 25,
      };
      const controller = new AbortController();
      const ok = await runCommandTool.execute(
        { command: "echo hello", cwd: "src", timeoutMs: 5000 },
        { ...ctx, signal: controller.signal },
      );

      expect(ok.isError).toBe(false);
      expect(ok.content).toContain("exitCode: 0 | durationMs: 25");
      expect(ok.content).toContain("stdout:\nhello\n");
      expect(sandbox.execCalls[0]?.command).toBe("echo hello");
      expect(sandbox.execCalls[0]?.options?.cwd).toBe(
        path.resolve(workspaceRoot, "src"),
      );
      expect(sandbox.execCalls[0]?.options?.timeoutMs).toBe(5000);
      expect(sandbox.execCalls[0]?.options?.signal).toBe(controller.signal);

      sandbox.nextExecResult = {
        exitCode: 124,
        stdout: "partial",
        stderr: "timed out",
        durationMs: 1000,
        timedOut: true,
        truncated: true,
      };
      const timedOut = await runCommandTool.execute(
        { command: "sleep 10" },
        ctx,
      );
      expect(timedOut.isError).toBe(true);
      expect(timedOut.truncated).toBe(true);
      expect(timedOut.content).toContain("timedOut: true");
      expect(timedOut.content).toContain("truncated: true");
      expect(timedOut.content).toContain("stderr:\ntimed out");

      const escapedCwd = await runCommandTool.execute(
        { command: "pwd", cwd: "../" },
        ctx,
      );
      expect(escapedCwd.isError).toBe(true);

      sandbox.execError = new Error("spawn failed");
      const threw = await runCommandTool.execute({ command: "bad" }, ctx);
      expect(threw.isError).toBe(true);
      expect(threw.content).toContain("spawn failed");
    });
  });

  describe("symlink confinement", () => {
    it("blocks directory/file traversal through links pointing outside workspaceRoot", async () => {
      const outsideDir = await mkdtemp(path.join(tmpdir(), "tools-outside-"));
      try {
        await writeFile(path.join(outsideDir, "secret.txt"), "top-secret", "utf8");
        await symlink(
          outsideDir,
          path.join(workspaceRoot, "escape-link"),
          process.platform === "win32" ? "junction" : "dir",
        );

        const listed = await listDirTool.execute({ path: "escape-link" }, ctx);
        expect(listed.isError).toBe(true);

        const globbed = await globTool.execute(
          { path: "escape-link", pattern: "**/*" },
          ctx,
        );
        expect(globbed.isError).toBe(true);

        const grepped = await grepTool.execute(
          { path: "escape-link/secret.txt", pattern: "top-secret" },
          ctx,
        );
        expect(grepped.isError).toBe(true);
      } finally {
        await rm(outsideDir, { recursive: true, force: true });
      }
    });
  });
});
