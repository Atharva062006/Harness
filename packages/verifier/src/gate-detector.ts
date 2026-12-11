import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  ConfigError,
  GateIdSchema,
  VerifyGateKindSchema,
  VerifyModeSchema,
  createGateId,
  parseGateId,
  type VerifyConfig,
  type VerifyGateConfig,
  type VerifyGateKind,
} from "@harness/contracts";

const VerifyFileGateSchema = z.object({
  id: GateIdSchema.optional(),
  name: z.string().min(1),
  kind: VerifyGateKindSchema,
  command: z.string().min(1),
  cwd: z.string().min(1).optional(),
  timeoutMs: z.number().int().positive().optional(),
  required: z.boolean().optional(),
  enabled: z.boolean().optional(),
});

/** Zod schema validating `.harness/verify.json` workspace verification configuration. */
export const VerifyFileConfigSchema = z.object({
  mode: VerifyModeSchema.optional(),
  maxIterations: z.number().int().positive().optional(),
  gates: z.array(VerifyFileGateSchema).optional(),
  runIndependentReview: z.boolean().optional(),
  reviewModelProfileId: z.string().min(1).optional(),
  autoDetectGates: z.boolean().optional(),
});

/** Parsed shape of `.harness/verify.json`. */
export type VerifyFileConfig = z.infer<typeof VerifyFileConfigSchema>;

const GATE_KIND_ORDER: Record<VerifyGateKind, number> = {
  lint: 0,
  typecheck: 1,
  build: 2,
  test: 3,
  coverage: 4,
  custom: 5,
};

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readTextIfExists(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw err;
  }
}

function sortGatesByDepth(gates: VerifyGateConfig[]): VerifyGateConfig[] {
  return [...gates].sort(
    (a, b) => GATE_KIND_ORDER[a.kind] - GATE_KIND_ORDER[b.kind],
  );
}

/** Loads and validates `.harness/verify.json` if present, throwing `ConfigError` on invalid JSON or schema. */
export async function loadVerifyConfig(
  workspaceRoot: string,
): Promise<Partial<VerifyConfig> | undefined> {
  const configPath = path.join(workspaceRoot, ".harness", "verify.json");
  let rawText: string;
  try {
    rawText = await readFile(configPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw new ConfigError(`Failed to read ${configPath}`, {
      cause: err,
      details: { configPath },
    });
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (err) {
    throw new ConfigError(`Invalid JSON in ${configPath}`, {
      cause: err,
      details: { configPath },
    });
  }

  const result = VerifyFileConfigSchema.safeParse(parsedJson);
  if (!result.success) {
    throw new ConfigError(`Invalid verification config in ${configPath}`, {
      details: {
        configPath,
        issues: result.error.issues,
      },
    });
  }

  const data = result.data;
  const gates: VerifyGateConfig[] | undefined = data.gates?.map((gate) => ({
    ...gate,
    id: gate.id ?? createGateId(),
  }));

  return {
    ...(data.mode !== undefined ? { mode: data.mode } : {}),
    ...(data.maxIterations !== undefined
      ? { maxIterations: data.maxIterations }
      : {}),
    ...(gates !== undefined ? { gates } : {}),
    ...(data.runIndependentReview !== undefined
      ? { runIndependentReview: data.runIndependentReview }
      : {}),
    ...(data.reviewModelProfileId !== undefined
      ? { reviewModelProfileId: data.reviewModelProfileId }
      : {}),
    ...(data.autoDetectGates !== undefined
      ? { autoDetectGates: data.autoDetectGates }
      : {}),
  };
}

/** Inspects workspace manifests to auto-detect Tier 1 verification gates ordered cheapest to deepest. */
export async function detectVerificationGates(
  workspaceRoot: string,
): Promise<VerifyGateConfig[]> {
  const gates: VerifyGateConfig[] = [];

  await detectNodeGates(workspaceRoot, gates);
  await detectPythonGates(workspaceRoot, gates);
  await detectRustGates(workspaceRoot, gates);
  await detectGoGates(workspaceRoot, gates);

  return sortGatesByDepth(gates);
}

async function detectNodeGates(
  workspaceRoot: string,
  gates: VerifyGateConfig[],
): Promise<void> {
  const pkgRaw = await readTextIfExists(path.join(workspaceRoot, "package.json"));
  const hasTsconfig = await fileExists(path.join(workspaceRoot, "tsconfig.json"));
  const hasPnpmLock = await fileExists(
    path.join(workspaceRoot, "pnpm-lock.yaml"),
  );
  const runner = hasPnpmLock ? "pnpm run" : "npm run";

  let scripts: Record<string, string> = {};
  if (pkgRaw !== undefined) {
    try {
      const parsed: unknown = JSON.parse(pkgRaw);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "scripts" in parsed &&
        typeof parsed.scripts === "object" &&
        parsed.scripts !== null
      ) {
        const record: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed.scripts)) {
          if (typeof v === "string" && v.trim().length > 0) {
            record[k] = v;
          }
        }
        scripts = record;
      }
    } catch {
      // Ignore malformed package.json during heuristic detection.
    }
  }

  if (scripts["lint"] !== undefined) {
    gates.push({
      id: parseGateId("gate_node_lint"),
      name: "Lint",
      kind: "lint",
      command: `${runner} lint`,
      required: true,
      enabled: true,
    });
  }

  if (scripts["typecheck"] !== undefined) {
    gates.push({
      id: parseGateId("gate_node_typecheck"),
      name: "Typecheck",
      kind: "typecheck",
      command: `${runner} typecheck`,
      required: true,
      enabled: true,
    });
  } else if (hasTsconfig) {
    gates.push({
      id: parseGateId("gate_node_typecheck"),
      name: "TypeScript Check",
      kind: "typecheck",
      command: "npx tsc --noEmit",
      required: true,
      enabled: true,
    });
  }

  if (scripts["build"] !== undefined) {
    gates.push({
      id: parseGateId("gate_node_build"),
      name: "Build",
      kind: "build",
      command: `${runner} build`,
      required: true,
      enabled: true,
    });
  }

  if (scripts["test"] !== undefined) {
    gates.push({
      id: parseGateId("gate_node_test"),
      name: "Test",
      kind: "test",
      command: `${runner} test`,
      required: true,
      enabled: true,
    });
  }
}

async function detectPythonGates(
  workspaceRoot: string,
  gates: VerifyGateConfig[],
): Promise<void> {
  const pyproject = await readTextIfExists(
    path.join(workspaceRoot, "pyproject.toml"),
  );
  const hasPytestIni = await fileExists(path.join(workspaceRoot, "pytest.ini"));

  if (pyproject === undefined && !hasPytestIni) {
    return;
  }

  if (pyproject !== undefined && /\bruff\b/i.test(pyproject)) {
    gates.push({
      id: parseGateId("gate_python_lint"),
      name: "Ruff Lint",
      kind: "lint",
      command: "ruff check .",
      required: true,
      enabled: true,
    });
  }

  if (pyproject !== undefined && /\bmypy\b/i.test(pyproject)) {
    gates.push({
      id: parseGateId("gate_python_typecheck"),
      name: "Mypy Typecheck",
      kind: "typecheck",
      command: "mypy .",
      required: true,
      enabled: true,
    });
  } else if (pyproject !== undefined && /\bpyright\b/i.test(pyproject)) {
    gates.push({
      id: parseGateId("gate_python_typecheck"),
      name: "Pyright Typecheck",
      kind: "typecheck",
      command: "pyright",
      required: true,
      enabled: true,
    });
  }

  gates.push({
    id: parseGateId("gate_python_test"),
    name: "Pytest",
    kind: "test",
    command: "pytest",
    required: true,
    enabled: true,
  });
}

async function detectRustGates(
  workspaceRoot: string,
  gates: VerifyGateConfig[],
): Promise<void> {
  if (!(await fileExists(path.join(workspaceRoot, "Cargo.toml")))) {
    return;
  }

  gates.push(
    {
      id: parseGateId("gate_rust_lint"),
      name: "Cargo Clippy",
      kind: "lint",
      command: "cargo clippy",
      required: true,
      enabled: true,
    },
    {
      id: parseGateId("gate_rust_typecheck"),
      name: "Cargo Check",
      kind: "typecheck",
      command: "cargo check",
      required: true,
      enabled: true,
    },
    {
      id: parseGateId("gate_rust_build"),
      name: "Cargo Build",
      kind: "build",
      command: "cargo build",
      required: true,
      enabled: true,
    },
    {
      id: parseGateId("gate_rust_test"),
      name: "Cargo Test",
      kind: "test",
      command: "cargo test",
      required: true,
      enabled: true,
    },
  );
}

async function detectGoGates(
  workspaceRoot: string,
  gates: VerifyGateConfig[],
): Promise<void> {
  if (!(await fileExists(path.join(workspaceRoot, "go.mod")))) {
    return;
  }

  gates.push(
    {
      id: parseGateId("gate_go_lint"),
      name: "Go Vet",
      kind: "lint",
      command: "go vet ./...",
      required: true,
      enabled: true,
    },
    {
      id: parseGateId("gate_go_build"),
      name: "Go Build",
      kind: "build",
      command: "go build ./...",
      required: true,
      enabled: true,
    },
    {
      id: parseGateId("gate_go_test"),
      name: "Go Test",
      kind: "test",
      command: "go test ./...",
      required: true,
      enabled: true,
    },
  );
}
