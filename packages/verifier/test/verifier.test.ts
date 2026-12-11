import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CanonicalEventSchema,
  ConfigError,
  PermissionDeniedError,
  VerifyRunResultSchema,
  createSessionId,
  createWorkspaceId,
  parseGateId,
  type CanonicalEvent,
  type CanonicalMessage,
  type EventBus,
  type EventListener,
  type ExecutionSandbox,
  type ModelAdapter,
  type ModelConfig,
  type ModelRequest,
  type ModelResponse,
  type ProviderRegistry,
  type SandboxExecOptions,
  type SandboxExecResult,
  type StreamChunk,
  type VerifyGateConfig,
  type WorkspaceHandle,
  type WorkspaceProvider,
} from "@harness/contracts";
import {
  DefaultVerifier,
  DeterministicGateRunner,
  IndependentReviewer,
  detectVerificationGates,
  extractGateIssues,
  filterGatesForMode,
  loadVerifyConfig,
  parseReviewResponse,
} from "../src/index.js";

const tempDirs: string[] = [];

async function createTempWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "harness-verifier-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function createFakeSandbox(
  execImpl: (
    command: string,
    options?: SandboxExecOptions,
  ) => Promise<SandboxExecResult>,
): ExecutionSandbox {
  return {
    mode: "local",
    exec: execImpl,
    readFile: async () => "",
    writeFile: async () => undefined,
    exists: async () => false,
  };
}

function createFakeEventBus(): {
  bus: EventBus;
  events: CanonicalEvent[];
} {
  const events: CanonicalEvent[] = [];
  const listeners = new Set<EventListener>();
  const bus: EventBus = {
    emit: async (event) => {
      events.push(event);
      for (const listener of listeners) {
        await listener(event);
      }
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeType: (type, listener) => {
      const wrapped: EventListener = async (event) => {
        if (event.type === type) {
          await listener(
            event as Extract<CanonicalEvent, { type: typeof type }>,
          );
        }
      };
      listeners.add(wrapped);
      return () => {
        listeners.delete(wrapped);
      };
    },
  };
  return { bus, events };
}

function createFakeAdapter(
  generateImpl: (request: ModelRequest) => Promise<string>,
  id = "reviewer-profile",
): { adapter: ModelAdapter; requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  const adapter: ModelAdapter = {
    id,
    provider: "openai",
    model: "gpt-4o-mini",
    capabilities: {
      streaming: false,
      tools: false,
      reasoning: false,
      promptCaching: false,
    },
    generate: async (request): Promise<ModelResponse> => {
      requests.push(request);
      const text = await generateImpl(request);
      const message: CanonicalMessage = {
        id: "msg_review_1",
        role: "assistant",
        parts: [{ type: "text", text }],
        createdAt: new Date().toISOString(),
      };
      return {
        message,
        finishReason: "stop",
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      };
    },
    async *stream(): AsyncIterable<StreamChunk> {
      yield { type: "finish", finishReason: "stop" };
    },
  };
  return { adapter, requests };
}

function createFakeProviderRegistry(
  adapters: Record<string, ModelAdapter>,
  roleDefaultId = "reviewer-profile",
): ProviderRegistry {
  const profiles: ModelConfig[] = Object.keys(adapters).map((id) => ({
    id,
    provider: "openai",
    model: "gpt-4o-mini",
  }));

  return {
    getAdapter: async (profileId) => {
      const found = adapters[profileId];
      if (!found) {
        throw new Error(`Missing adapter ${profileId}`);
      }
      return found;
    },
    getAdapterForRole: async () => {
      const found = adapters[roleDefaultId];
      if (!found) {
        throw new Error(`Missing role adapter ${roleDefaultId}`);
      }
      return found;
    },
    listProfiles: () => profiles,
    resolveModelConfig: () => ({
      id: roleDefaultId,
      provider: "openai",
      model: "gpt-4o-mini",
    }),
  };
}

describe("gate-detector", () => {
  it("returns undefined when .harness/verify.json does not exist", async () => {
    const dir = await createTempWorkspace();
    const config = await loadVerifyConfig(dir);
    expect(config).toBeUndefined();
  });

  it("loads valid .harness/verify.json and assigns GateIds when omitted", async () => {
    const dir = await createTempWorkspace();
    await mkdir(path.join(dir, ".harness"), { recursive: true });
    await writeFile(
      path.join(dir, ".harness", "verify.json"),
      JSON.stringify({
        mode: "deep",
        maxIterations: 4,
        runIndependentReview: true,
        gates: [
          {
            name: "Custom Lint",
            kind: "lint",
            command: "pnpm lint",
          },
        ],
      }),
      "utf8",
    );

    const config = await loadVerifyConfig(dir);
    expect(config?.mode).toBe("deep");
    expect(config?.maxIterations).toBe(4);
    expect(config?.runIndependentReview).toBe(true);
    expect(config?.gates).toHaveLength(1);
    expect(config?.gates?.[0]?.id).toMatch(/^gate_/);
    expect(config?.gates?.[0]?.command).toBe("pnpm lint");
  });

  it("throws ConfigError on invalid JSON or invalid schema in .harness/verify.json", async () => {
    const dir = await createTempWorkspace();
    await mkdir(path.join(dir, ".harness"), { recursive: true });
    await writeFile(
      path.join(dir, ".harness", "verify.json"),
      "{ invalid json",
      "utf8",
    );
    await expect(loadVerifyConfig(dir)).rejects.toBeInstanceOf(ConfigError);

    await writeFile(
      path.join(dir, ".harness", "verify.json"),
      JSON.stringify({ maxIterations: 0, gates: [{ name: "x", kind: "unknown", command: "y" }] }),
      "utf8",
    );
    await expect(loadVerifyConfig(dir)).rejects.toBeInstanceOf(ConfigError);
  });

  it("detects Node/pnpm scripts ordered cheapest to deepest", async () => {
    const dir = await createTempWorkspace();
    await writeFile(path.join(dir, "pnpm-lock.yaml"), "lockfileVersion: 9\n", "utf8");
    await writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({
        scripts: {
          test: "vitest run",
          build: "tsc -b",
          typecheck: "tsc --noEmit",
          lint: "eslint .",
        },
      }),
      "utf8",
    );

    const gates = await detectVerificationGates(dir);
    expect(gates.map((g) => g.kind)).toEqual(["lint", "typecheck", "build", "test"]);
    expect(gates.map((g) => g.command)).toEqual([
      "pnpm run lint",
      "pnpm run typecheck",
      "pnpm run build",
      "pnpm run test",
    ]);
  });

  it("falls back to npx tsc --noEmit for npm Node workspaces with tsconfig.json", async () => {
    const dir = await createTempWorkspace();
    await writeFile(path.join(dir, "tsconfig.json"), "{}", "utf8");
    await writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({
        scripts: {
          test: "node --test",
        },
      }),
      "utf8",
    );

    const gates = await detectVerificationGates(dir);
    expect(gates.map((g) => g.kind)).toEqual(["typecheck", "test"]);
    expect(gates[0]?.command).toBe("npx tsc --noEmit");
    expect(gates[1]?.command).toBe("npm run test");
  });

  it("detects Python, Rust, and Go stacks", async () => {
    const pyDir = await createTempWorkspace();
    await writeFile(
      path.join(pyDir, "pyproject.toml"),
      "[tool.ruff]\n[tool.mypy]\n",
      "utf8",
    );
    await writeFile(path.join(pyDir, "pytest.ini"), "[pytest]\n", "utf8");
    const pyGates = await detectVerificationGates(pyDir);
    expect(pyGates.map((g) => [g.kind, g.command])).toEqual([
      ["lint", "ruff check ."],
      ["typecheck", "mypy ."],
      ["test", "pytest"],
    ]);

    const rustDir = await createTempWorkspace();
    await writeFile(path.join(rustDir, "Cargo.toml"), "[package]\nname = 'app'\n", "utf8");
    const rustGates = await detectVerificationGates(rustDir);
    expect(rustGates.map((g) => [g.kind, g.command])).toEqual([
      ["lint", "cargo clippy"],
      ["typecheck", "cargo check"],
      ["build", "cargo build"],
      ["test", "cargo test"],
    ]);

    const goDir = await createTempWorkspace();
    await writeFile(path.join(goDir, "go.mod"), "module example.com/app\n", "utf8");
    const goGates = await detectVerificationGates(goDir);
    expect(goGates.map((g) => [g.kind, g.command])).toEqual([
      ["lint", "go vet ./..."],
      ["build", "go build ./..."],
      ["test", "go test ./..."],
    ]);
  });
});

describe("gate-runner", () => {
  const sampleGates: VerifyGateConfig[] = [
    {
      id: parseGateId("g_lint"),
      name: "Lint",
      kind: "lint",
      command: "pnpm lint",
    },
    {
      id: parseGateId("g_type"),
      name: "Typecheck",
      kind: "typecheck",
      command: "pnpm typecheck",
    },
    {
      id: parseGateId("g_disabled"),
      name: "Disabled",
      kind: "build",
      command: "pnpm build",
      enabled: false,
    },
    {
      id: parseGateId("g_test"),
      name: "Test",
      kind: "test",
      command: "pnpm test",
    },
  ];

  it("filters gates by enabled flag and VerifyMode", () => {
    expect(filterGatesForMode(sampleGates, "quick").map((g) => g.id)).toEqual([
      "g_lint",
      "g_type",
    ]);
    expect(filterGatesForMode(sampleGates, "standard").map((g) => g.id)).toEqual([
      "g_lint",
      "g_type",
      "g_test",
    ]);
    expect(filterGatesForMode(sampleGates, "deep").map((g) => g.id)).toEqual([
      "g_lint",
      "g_type",
      "g_test",
    ]);
  });

  it("extracts TypeScript, ESLint, and generic failure issues", () => {
    const tsGate: VerifyGateConfig = {
      id: parseGateId("g_tsc"),
      name: "Typecheck",
      kind: "typecheck",
      command: "tsc --noEmit",
    };
    const tsIssues = extractGateIssues(
      tsGate,
      { exitCode: 2, stdout: "", stderr: "", durationMs: 10 },
      [
        "src/app.ts(14,9): error TS2322: Type 'string' is not assignable to type 'number'.",
        "src/util.ts:3:1 - warning TS6133: 'unused' is declared but its value is never read.",
      ].join("\n"),
    );
    expect(tsIssues).toHaveLength(2);
    expect(tsIssues[0]).toMatchObject({
      source: "gate",
      severity: "error",
      title: "TypeScript TS2322",
      file: "src/app.ts",
      line: 14,
      gateId: "g_tsc",
    });
    expect(tsIssues[1]).toMatchObject({
      severity: "warning",
      file: "src/util.ts",
      line: 3,
    });

    const lintGate: VerifyGateConfig = {
      id: parseGateId("g_eslint"),
      name: "ESLint",
      kind: "lint",
      command: "eslint .",
    };
    const eslintIssues = extractGateIssues(
      lintGate,
      { exitCode: 1, stdout: "", stderr: "", durationMs: 12 },
      [
        "src/index.ts",
        "  22:7  error  Unexpected any  @typescript-eslint/no-explicit-any",
        "  30:1  warning  Missing return type  explicit-function-return-type",
      ].join("\n"),
    );
    expect(eslintIssues).toHaveLength(2);
    expect(eslintIssues[0]).toMatchObject({
      severity: "error",
      title: "ESLint @typescript-eslint/no-explicit-any",
      file: "src/index.ts",
      line: 22,
    });
    expect(eslintIssues[1]).toMatchObject({
      severity: "warning",
      file: "src/index.ts",
      line: 30,
    });

    const testGate: VerifyGateConfig = {
      id: parseGateId("g_vitest"),
      name: "Vitest",
      kind: "test",
      command: "vitest run",
    };
    const genericIssues = extractGateIssues(
      testGate,
      { exitCode: 1, stdout: "FAIL 1 test failed", stderr: "", durationMs: 25 },
      "FAIL 1 test failed",
    );
    expect(genericIssues).toHaveLength(1);
    expect(genericIssues[0]).toMatchObject({
      severity: "error",
      title: "Vitest failed (exit code 1)",
      detail: "FAIL 1 test failed",
    });
  });

  it("executes gates with confined cwd, timeoutMs, signal, and emits verify.gate_completed", async () => {
    const dir = await createTempWorkspace();
    const { bus, events } = createFakeEventBus();
    const calls: Array<{ command: string; options?: SandboxExecOptions }> = [];

    const sandbox = createFakeSandbox(async (command, options) => {
      calls.push({ command, options });
      return { exitCode: 0, stdout: "ok", stderr: "", durationMs: 15 };
    });

    const runner = new DeterministicGateRunner({ sandbox, eventBus: bus });
    const sessionId = createSessionId();
    const controller = new AbortController();

    const results = await runner.runGates(
      dir,
      [
        {
          id: parseGateId("g_sub"),
          name: "Sub Lint",
          kind: "lint",
          command: "pnpm lint",
          cwd: "packages/sub",
          timeoutMs: 5000,
        },
      ],
      {
        mode: "quick",
        signal: controller.signal,
        sessionId,
      },
    );

    expect(results).toHaveLength(1);
    expect(results[0]?.passed).toBe(true);
    expect(calls[0]?.options?.cwd).toBe(path.resolve(dir, "packages/sub"));
    expect(calls[0]?.options?.timeoutMs).toBe(5000);
    expect(calls[0]?.options?.signal).toBe(controller.signal);

    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe("verify.gate_completed");
    expect(() => CanonicalEventSchema.parse(events[0])).not.toThrow();

    await expect(
      runner.runGates(dir, [
        {
          id: parseGateId("g_escape"),
          name: "Escape",
          kind: "lint",
          command: "ls",
          cwd: "../outside",
        },
      ]),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
  });
});

describe("reviewer", () => {
  it("parses raw JSON, fenced JSON, and handles malformed output gracefully", () => {
    const plain = parseReviewResponse(
      JSON.stringify({
        passed: true,
        summary: "Looks solid",
        findings: [{ severity: "info", message: "Clean diff", file: "src/a.ts", line: 10 }],
      }),
    );
    expect(plain.passed).toBe(true);
    expect(plain.findings).toHaveLength(1);

    const fenced = parseReviewResponse(
      "Here is my review:\n```json\n{\"passed\":false,\"summary\":\"Bug\",\"findings\":[{\"severity\":\"error\",\"message\":\"Null deref\"}]}\n```",
    );
    expect(fenced.passed).toBe(false);
    expect(fenced.findings[0]?.severity).toBe("error");

    const malformedJson = parseReviewResponse("Sorry, I cannot review this right now.");
    expect(malformedJson.passed).toBe(false);
    expect(malformedJson.findings[0]?.severity).toBe("error");

    const invalidSchema = parseReviewResponse(JSON.stringify({ passed: "yes", findings: [] }));
    expect(invalidSchema.passed).toBe(false);
    expect(invalidSchema.findings[0]?.severity).toBe("error");
  });

  it("collects diff via WorkspaceProvider or sandbox fallback, sends fresh single-turn prompt, and emits verify.review_completed", async () => {
    const dir = await createTempWorkspace();
    const { bus, events } = createFakeEventBus();
    const { adapter, requests } = createFakeAdapter(async () =>
      JSON.stringify({
        passed: true,
        summary: "All checks verified.",
        findings: [],
      }),
    );
    const { adapter: overrideAdapter, requests: overrideRequests } = createFakeAdapter(
      async () =>
        "```json\n{\"passed\":false,\"summary\":\"Missing test\",\"findings\":[{\"severity\":\"error\",\"message\":\"Add edge case test\",\"file\":\"src/foo.ts\",\"line\":5}]}\n```",
      "custom-reviewer",
    );

    const registry = createFakeProviderRegistry({
      "reviewer-profile": adapter,
      "custom-reviewer": overrideAdapter,
    });

    const handle: WorkspaceHandle = {
      id: createWorkspaceId(),
      mode: "direct",
      rootDir: dir,
      baseRootDir: dir,
      cleanup: async () => undefined,
    };
    const workspaceProvider: WorkspaceProvider = {
      acquire: async () => handle,
      diff: async () => "diff --git a/src/foo.ts b/src/foo.ts\n+export const x = 1;",
      cleanupAll: async () => undefined,
    };

    const reviewer = new IndependentReviewer({
      providerRegistry: registry,
      workspaceProvider,
      workspaceHandle: handle,
      eventBus: bus,
    });

    const sessionId = createSessionId();
    const report = await reviewer.review({
      sessionId,
      workspaceRoot: dir,
      goal: "Add x constant",
      gateResults: [
        {
          gateId: parseGateId("g1"),
          gateName: "Typecheck",
          kind: "typecheck",
          passed: true,
          exitCode: 0,
          durationMs: 10,
          output: "",
          issues: [],
        },
      ],
    });

    expect(report.passed).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.messages).toHaveLength(1);
    expect(requests[0]?.messages[0]?.parts[0]).toMatchObject({
      type: "text",
    });
    expect(events[0]?.type).toBe("verify.review_completed");
    expect(() => CanonicalEventSchema.parse(events[0])).not.toThrow();

    // Sandbox fallback to git diff HEAD -> git status --short + reviewModelProfileId override
    const sandboxCalls: string[] = [];
    const fallbackSandbox = createFakeSandbox(async (cmd) => {
      sandboxCalls.push(cmd);
      if (cmd === "git diff HEAD") {
        return { exitCode: 0, stdout: "", stderr: "", durationMs: 5 };
      }
      return { exitCode: 0, stdout: "?? src/new.ts", stderr: "", durationMs: 5 };
    });

    const fallbackReviewer = new IndependentReviewer({
      providerRegistry: registry,
      sandbox: fallbackSandbox,
      eventBus: bus,
    });
    const report2 = await fallbackReviewer.review({
      sessionId,
      workspaceRoot: dir,
      goal: "Add new file",
      gateResults: [],
      reviewModelProfileId: "custom-reviewer",
    });

    expect(sandboxCalls).toEqual(["git diff HEAD", "git status --short"]);
    expect(overrideRequests).toHaveLength(1);
    expect(report2.passed).toBe(false);
    expect(report2.findings[0]?.file).toBe("src/foo.ts");
  });
});

describe("DefaultVerifier verification loop", () => {
  it("runs Write -> Verify -> Issues Found -> Fix -> Pass multi-iteration loop", async () => {
    const dir = await createTempWorkspace();
    const { bus, events } = createFakeEventBus();
    let gateAttempt = 0;

    const sandbox = createFakeSandbox(async (command) => {
      if (command === "git diff HEAD") {
        return {
          exitCode: 0,
          stdout: "diff --git a/src/a.ts b/src/a.ts\n+export const ok = true;",
          stderr: "",
          durationMs: 5,
        };
      }
      gateAttempt += 1;
      if (gateAttempt === 1) {
        return {
          exitCode: 1,
          stdout: "src/a.ts(2,10): error TS2322: Bad type",
          stderr: "",
          durationMs: 10,
        };
      }
      return { exitCode: 0, stdout: "Clean", stderr: "", durationMs: 10 };
    });

    const { adapter } = createFakeAdapter(async () =>
      JSON.stringify({
        passed: true,
        summary: "Fix looks complete and tested.",
        findings: [],
      }),
    );
    const registry = createFakeProviderRegistry({ "reviewer-profile": adapter });
    const fixSpy = vi.fn(async () => undefined);

    const verifier = new DefaultVerifier({
      sandboxFactory: () => sandbox,
      providerRegistry: registry,
      eventBus: bus,
      fixHandler: fixSpy,
    });

    const result = await verifier.verify({
      sessionId: createSessionId(),
      workspaceRoot: dir,
      goal: "Fix type error",
      config: {
        mode: "deep",
        maxIterations: 3,
        runIndependentReview: true,
        gates: [
          {
            id: parseGateId("g_type"),
            name: "Typecheck",
            kind: "typecheck",
            command: "tsc --noEmit",
          },
        ],
      },
    });

    expect(() => VerifyRunResultSchema.parse(result)).not.toThrow();
    expect(result.passed).toBe(true);
    expect(result.iterations).toBe(2);
    expect(result.phase).toBe("passed");
    expect(result.reviewReport?.passed).toBe(true);
    expect(fixSpy).toHaveBeenCalledTimes(1);
    expect(fixSpy.mock.calls[0]?.[0].issues[0]?.file).toBe("src/a.ts");

    expect(events.map((e) => e.type)).toEqual([
      "verify.started",
      "verify.gate_completed",
      "verify.loop_iteration",
      "verify.gate_completed",
      "verify.review_completed",
      "verify.loop_iteration",
    ]);
    for (const event of events) {
      expect(() => CanonicalEventSchema.parse(event)).not.toThrow();
    }
    const loopEvents = events.filter((e) => e.type === "verify.loop_iteration");
    expect(loopEvents[0]?.phase).toBe("fix");
    expect(loopEvents[1]?.phase).toBe("passed");
  });

  it("fails after exhausting maxIterations or when no fixHandler is provided", async () => {
    const dir = await createTempWorkspace();
    const { bus, events } = createFakeEventBus();
    const sandbox = createFakeSandbox(async () => ({
      exitCode: 1,
      stdout: "Test suite failed",
      stderr: "",
      durationMs: 10,
    }));

    const fixSpy = vi.fn(async () => undefined);
    const verifier = new DefaultVerifier({
      sandbox,
      eventBus: bus,
      fixHandler: fixSpy,
    });

    const exhausted = await verifier.verify({
      sessionId: createSessionId(),
      workspaceRoot: dir,
      goal: "Fix tests",
      config: {
        mode: "standard",
        maxIterations: 2,
        runIndependentReview: false,
        gates: [
          {
            id: parseGateId("g_test"),
            name: "Test",
            kind: "test",
            command: "vitest run",
          },
        ],
      },
    });

    expect(exhausted.passed).toBe(false);
    expect(exhausted.iterations).toBe(2);
    expect(exhausted.phase).toBe("failed");
    expect(fixSpy).toHaveBeenCalledTimes(1);
    expect(
      events.filter((e) => e.type === "verify.loop_iteration").map((e) => e.phase),
    ).toEqual(["fix", "failed"]);

    const noFixVerifier = new DefaultVerifier({ sandbox });
    const noFixResult = await noFixVerifier.verify({
      sessionId: createSessionId(),
      workspaceRoot: dir,
      goal: "Fix tests",
      config: {
        maxIterations: 3,
        runIndependentReview: false,
        gates: [
          {
            id: parseGateId("g_test"),
            name: "Test",
            kind: "test",
            command: "vitest run",
          },
        ],
      },
    });
    expect(noFixResult.passed).toBe(false);
    expect(noFixResult.iterations).toBe(1);
    expect(noFixResult.phase).toBe("failed");
  });

  it("triggers fix loop when Tier 2 IndependentReviewer rejects after Tier 1 passes", async () => {
    const dir = await createTempWorkspace();
    let reviewCalls = 0;

    const sandbox = createFakeSandbox(async (cmd) => {
      if (cmd === "git diff HEAD") {
        return { exitCode: 0, stdout: "+const a = 1;", stderr: "", durationMs: 3 };
      }
      return { exitCode: 0, stdout: "ok", stderr: "", durationMs: 5 };
    });

    const { adapter } = createFakeAdapter(async () => {
      reviewCalls += 1;
      if (reviewCalls === 1) {
        return JSON.stringify({
          passed: false,
          summary: "Missing edge-case validation",
          findings: [{ severity: "error", message: "Validate empty input", file: "src/a.ts", line: 1 }],
        });
      }
      return JSON.stringify({
        passed: true,
        summary: "Validation added",
        findings: [],
      });
    });

    const fixSpy = vi.fn(async () => undefined);
    const verifier = new DefaultVerifier({
      sandbox,
      providerRegistry: createFakeProviderRegistry({ "reviewer-profile": adapter }),
      fixHandler: fixSpy,
    });

    const result = await verifier.verify({
      sessionId: createSessionId(),
      workspaceRoot: dir,
      goal: "Validate input",
      config: {
        mode: "standard",
        maxIterations: 3,
        runIndependentReview: true,
        gates: [
          {
            id: parseGateId("g_lint"),
            name: "Lint",
            kind: "lint",
            command: "eslint .",
          },
        ],
      },
    });

    expect(result.passed).toBe(true);
    expect(result.iterations).toBe(2);
    expect(fixSpy).toHaveBeenCalledTimes(1);
    expect(fixSpy.mock.calls[0]?.[0].reviewReport?.passed).toBe(false);
  });
});
