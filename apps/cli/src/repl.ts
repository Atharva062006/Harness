import { homedir } from "node:os";
import path from "node:path";
import * as readline from "node:readline";
import { parseArgs } from "node:util";
import {
  SandboxModeSchema,
  ValidationError,
  type PermissionPromptRequest,
  type SandboxMode,
  type SessionId,
} from "@harness/contracts";
import { FileConfigStore } from "@harness/providers";
import {
  createHarnessServer,
  type HarnessRuntime,
  type HarnessRuntimeOptions,
  type HarnessServer,
} from "@harness/server";
import { WsHarnessClient } from "./client.js";
import {
  executeSlashCommand,
  parseSlashCommand,
} from "./commands.js";
import { TerminalRenderer } from "./renderer.js";

/** Parsed CLI flags and options produced by {@link parseCliArgs}. */
export interface CliOptions {
  readonly workspace?: string;
  readonly attach?: string;
  readonly serve: boolean;
  readonly port?: number;
  readonly host?: string;
  readonly dataDir?: string;
  readonly sandbox?: SandboxMode;
  readonly prompt?: string;
  readonly verify?: string | boolean;
  readonly noColor: boolean;
  readonly help: boolean;
}

/** Injectable streams and runtime overrides accepted by {@link runCliRepl}. */
export interface RunCliOptions extends Partial<CliOptions> {
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
  readonly errorOutput?: NodeJS.WritableStream;
  readonly runtimeOptions?: HarnessRuntimeOptions;
  readonly client?: WsHarnessClient;
  readonly signal?: AbortSignal;
  readonly onReady?: (info: {
    readonly serverUrl?: string;
    readonly wsUrl: string;
    readonly sessionId?: SessionId;
  }) => void;
}

/** Returns CLI usage text describing supported flags and modes. */
export function formatCliHelp(): string {
  return [
    "Usage: harness [options]",
    "",
    "Options:",
    "  -w, --workspace <dir>   Workspace root directory (default: cwd)",
    "      --attach <wsUrl>    Attach to an existing harness WebSocket server",
    "      --serve             Run headless HTTP/SSE/WebSocket daemon",
    "  -p, --port <port>       Server listen port (default: 0 for REPL, 3100 for --serve)",
    "      --host <host>       Server listen host (default: 127.0.0.1)",
    "      --data-dir <dir>    Harness data directory (default: ~/.harness)",
    "      --sandbox <mode>    Sandbox mode: local | docker",
    "      --prompt <text>     Run a single prompt non-interactively and exit",
    "      --verify [args]     Run verification loop (e.g. --verify quick) and exit",
    "      --no-color          Disable ANSI terminal colors",
    "  -h, --help              Show this help message",
  ].join("\n");
}

function normalizeArgvForVerify(argv: readonly string[]): {
  readonly normalized: string[];
  readonly bareVerify: boolean;
} {
  const normalized: string[] = [];
  let bareVerify = false;
  let stopParsing = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) {
      continue;
    }
    if (stopParsing) {
      normalized.push(token);
      continue;
    }
    if (token === "--") {
      stopParsing = true;
      normalized.push(token);
      continue;
    }
    if (token === "--verify") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        bareVerify = true;
        continue;
      }
    }
    normalized.push(token);
  }

  return { normalized, bareVerify };
}

/** Parses CLI arguments into validated {@link CliOptions} using `node:util` `parseArgs`. */
export function parseCliArgs(argv: readonly string[]): CliOptions {
  const { normalized, bareVerify } = normalizeArgvForVerify(argv);
  const { values } = parseArgs({
    args: normalized,
    allowPositionals: true,
    strict: true,
    options: {
      workspace: { type: "string", short: "w" },
      attach: { type: "string" },
      serve: { type: "boolean", default: false },
      port: { type: "string", short: "p" },
      host: { type: "string" },
      "data-dir": { type: "string" },
      sandbox: { type: "string" },
      prompt: { type: "string" },
      verify: { type: "string" },
      "no-color": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.attach !== undefined && values.serve === true) {
    throw new ValidationError("Cannot combine --attach and --serve");
  }

  let port: number | undefined;
  if (values.port !== undefined) {
    const parsedPort = Number(values.port);
    if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
      throw new ValidationError(`Invalid --port "${values.port}". Expected 0-65535.`);
    }
    port = parsedPort;
  }

  let sandbox: SandboxMode | undefined;
  if (values.sandbox !== undefined) {
    const parsedSandbox = SandboxModeSchema.safeParse(values.sandbox);
    if (!parsedSandbox.success) {
      throw new ValidationError(
        `Invalid --sandbox "${values.sandbox}". Expected "local" or "docker".`,
      );
    }
    sandbox = parsedSandbox.data;
  }

  let verify: string | boolean | undefined;
  if (values.verify !== undefined) {
    verify = values.verify.trim().length > 0 ? values.verify : true;
  } else if (bareVerify) {
    verify = true;
  }

  return {
    ...(values.workspace !== undefined ? { workspace: values.workspace } : {}),
    ...(values.attach !== undefined ? { attach: values.attach } : {}),
    serve: values.serve ?? false,
    ...(port !== undefined ? { port } : {}),
    ...(values.host !== undefined ? { host: values.host } : {}),
    ...(values["data-dir"] !== undefined ? { dataDir: values["data-dir"] } : {}),
    ...(sandbox !== undefined ? { sandbox } : {}),
    ...(values.prompt !== undefined ? { prompt: values.prompt } : {}),
    ...(verify !== undefined ? { verify } : {}),
    noColor: values["no-color"] ?? false,
    help: values.help ?? false,
  };
}

interface LinePrompter {
  readonly ask: (promptText: string) => Promise<string | null>;
  readonly close: () => void;
}

function isTtyStream(stream: unknown): boolean {
  return (
    typeof stream === "object" &&
    stream !== null &&
    "isTTY" in stream &&
    (stream as { isTTY?: unknown }).isTTY === true
  );
}

function createLinePrompter(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
): LinePrompter {
  const rl = readline.createInterface({
    input,
    output,
    terminal: isTtyStream(input) && isTtyStream(output),
    crlfDelay: Infinity,
  });

  const bufferedLines: string[] = [];
  const waiters: Array<(line: string | null) => void> = [];
  let closed = false;
  let queue: Promise<void> = Promise.resolve();

  rl.on("line", (line) => {
    const waiter = waiters.shift();
    if (waiter !== undefined) {
      waiter(line);
    } else {
      bufferedLines.push(line);
    }
  });

  rl.once("close", () => {
    closed = true;
    while (waiters.length > 0) {
      waiters.shift()?.(null);
    }
  });

  const readNext = (promptText: string): Promise<string | null> => {
    const buffered = bufferedLines.shift();
    if (buffered !== undefined) {
      output.write(promptText);
      return Promise.resolve(buffered);
    }
    if (closed) {
      return Promise.resolve(null);
    }
    output.write(promptText);
    return new Promise<string | null>((resolve) => {
      waiters.push(resolve);
    });
  };

  return {
    ask: (promptText: string): Promise<string | null> => {
      const next = queue.then(() => readNext(promptText));
      queue = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
    close: (): void => {
      rl.close();
    },
  };
}

function waitForShutdownSignal(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const onDone = (): void => {
      process.off("SIGINT", onDone);
      process.off("SIGTERM", onDone);
      signal?.removeEventListener("abort", onDone);
      resolve();
    };
    process.once("SIGINT", onDone);
    process.once("SIGTERM", onDone);
    signal?.addEventListener("abort", onDone, { once: true });
  });
}

function summarizeInputForPrompt(input: Record<string, unknown>): string {
  for (const key of ["path", "command", "pattern"]) {
    const val = input[key];
    if (typeof val === "string" && val.length > 0) {
      return ` (${key}=${val})`;
    }
  }
  return "";
}

async function promptForPermissionDecision(
  request: PermissionPromptRequest,
  ask: (promptText: string) => Promise<string | null>,
  renderer: TerminalRenderer,
): Promise<{ approved: boolean; rememberForSession?: boolean; reason?: string }> {
  renderer.flush();
  const detail = summarizeInputForPrompt(request.input);
  const promptText = `Approve tool "${request.toolName}"${detail} [${request.riskLevel}]? [y] allow once / [s] allow session / [n] deny: `;

  while (true) {
    const answer = await ask(promptText);
    if (answer === null) {
      return { approved: false, reason: "Input closed before permission approval" };
    }
    const normalized = answer.trim().toLowerCase();
    if (normalized === "y" || normalized === "yes") {
      return { approved: true };
    }
    if (normalized === "s" || normalized === "session") {
      return { approved: true, rememberForSession: true };
    }
    if (normalized === "n" || normalized === "no") {
      return { approved: false, reason: "Denied by user" };
    }
  }
}

/** Runs the CLI in `--serve` daemon, one-shot (`--prompt`/`--verify`), or interactive REPL mode. */
export async function runCliRepl(options: RunCliOptions = {}): Promise<number> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const errorOutput = options.errorOutput ?? process.stderr;
  const writeOut = (text: string): void => {
    output.write(text);
  };
  const writeErr = (text: string): void => {
    errorOutput.write(text);
  };

  if (options.help === true) {
    writeOut(`${formatCliHelp()}\n`);
    return 0;
  }

  const workspaceRoot = path.resolve(
    options.workspace ?? options.runtimeOptions?.defaultWorkspaceRoot ?? process.cwd(),
  );
  const resolvedDataDir = path.resolve(
    options.dataDir ??
      options.runtimeOptions?.dataDir ??
      path.join(homedir(), ".harness"),
  );

  let server: HarnessServer | undefined;
  let runtime: HarnessRuntime | undefined;
  let client: WsHarnessClient | undefined;
  let prompter: LinePrompter | undefined;
  let unsubEvents: (() => void) | undefined;
  let unsubPrompts: (() => void) | undefined;

  try {
    if (options.serve === true) {
      server = await createHarnessServer({
        permissionMode: "accept-edits",
        ...options.runtimeOptions,
        host: options.host ?? "127.0.0.1",
        port: options.port ?? 3100,
        dataDir: resolvedDataDir,
        defaultWorkspaceRoot: workspaceRoot,
        ...(options.sandbox !== undefined ? { sandboxMode: options.sandbox } : {}),
      });
      const addr = await server.start();
      writeOut(`Harness server listening at ${addr.url} (ws: ${addr.wsUrl})\n`);
      options.onReady?.({ serverUrl: addr.url, wsUrl: addr.wsUrl });
      await waitForShutdownSignal(options.signal);
      return 0;
    }

    let serverUrl: string | undefined;
    let wsUrl: string;

    if (options.attach !== undefined) {
      wsUrl = options.attach;
      client = options.client ?? new WsHarnessClient({ wsUrl });
    } else {
      server = await createHarnessServer({
        ...options.runtimeOptions,
        host: options.host ?? "127.0.0.1",
        port: options.port ?? 0,
        dataDir: resolvedDataDir,
        defaultWorkspaceRoot: workspaceRoot,
        ...(options.sandbox !== undefined ? { sandboxMode: options.sandbox } : {}),
      });
      const addr = await server.start();
      runtime = server.runtime;
      serverUrl = addr.url;
      wsUrl = addr.wsUrl;
      client =
        options.client ??
        new WsHarnessClient({ wsUrl: addr.wsUrl, httpUrl: addr.url });
    }

    await client.connect();

    const configStore =
      runtime?.getConfigStore() ??
      new FileConfigStore(
        options.runtimeOptions?.configFilePath ??
          path.join(resolvedDataDir, "config.json"),
      );
    const dataDir = runtime?.getDataDir() ?? resolvedDataDir;

    const useColor =
      options.noColor !== true &&
      process.env["NO_COLOR"] === undefined &&
      isTtyStream(output);
    const renderer = new TerminalRenderer({ write: writeOut, color: useColor });
    prompter = createLinePrompter(input, output);

    let activeSessionId: SessionId | undefined;
    let lastVerifyPassed: boolean | undefined;
    let permissionQueue: Promise<void> = Promise.resolve();

    unsubEvents = client.onCanonicalEvent((event) => {
      if (activeSessionId === undefined || event.sessionId !== activeSessionId) {
        return;
      }
      if (event.type === "verify.loop_iteration") {
        lastVerifyPassed = event.passed;
      }
      renderer.render(event);
    });

    const activeClient = client;
    const activePrompter = prompter;
    unsubPrompts = client.onPermissionPrompt((request) => {
      if (activeSessionId !== undefined && request.sessionId !== activeSessionId) {
        return;
      }
      permissionQueue = permissionQueue
        .then(async () => {
          const decision = await promptForPermissionDecision(
            request,
            activePrompter.ask,
            renderer,
          );
          await activeClient.respondPermission(request.sessionId, {
            requestId: request.requestId,
            ...decision,
          });
        })
        .catch((err) => {
          const message = err instanceof Error ? err.message : String(err);
          writeErr(`Permission prompt error: ${message}\n`);
        });
    });

    const createAck = await client.sendCommand({
      type: "session.create",
      workspaceRoot,
    });
    if (createAck.type !== "ack" || createAck.sessionId === undefined) {
      throw new Error("Server did not return a sessionId for session.create");
    }
    activeSessionId = createAck.sessionId;
    options.onReady?.({
      ...(serverUrl !== undefined ? { serverUrl } : {}),
      wsUrl,
      sessionId: activeSessionId,
    });

    if (options.prompt !== undefined) {
      await client.sendCommand({
        type: "turn.send",
        sessionId: activeSessionId,
        content: options.prompt,
      });
      await permissionQueue;
      renderer.flush();
      if (options.verify === undefined) {
        return 0;
      }
    }

    if (options.verify !== undefined) {
      const verifyInput =
        typeof options.verify === "string" ? `/verify ${options.verify}` : "/verify";
      const parsedVerify = parseSlashCommand(verifyInput);
      const goalFallback = options.prompt;
      const mode =
        parsedVerify !== null && parsedVerify.type === "verify"
          ? parsedVerify.mode
          : undefined;
      const goal =
        parsedVerify !== null &&
        parsedVerify.type === "verify" &&
        parsedVerify.goal !== undefined
          ? parsedVerify.goal
          : goalFallback;

      lastVerifyPassed = undefined;
      const ack = await client.sendCommand({
        type: "verify.run",
        sessionId: activeSessionId,
        ...(mode !== undefined ? { mode } : {}),
        ...(goal !== undefined ? { goal } : {}),
      });
      await permissionQueue;
      renderer.flush();
      if (ack.type === "ack" && ack.message !== undefined) {
        writeOut(`${ack.message}\n`);
      }
      return lastVerifyPassed === false ? 1 : 0;
    }

    writeOut(`Session ${activeSessionId} ready (${workspaceRoot}). Type /help for commands.\n`);

    const onSignalAbort = (): void => {
      activePrompter.close();
    };
    options.signal?.addEventListener("abort", onSignalAbort, { once: true });

    try {
      while (!options.signal?.aborted) {
        const line = await prompter.ask("> ");
        if (line === null) {
          break;
        }
        const trimmed = line.trim();
        if (trimmed.length === 0) {
          continue;
        }

        const slash = parseSlashCommand(trimmed);
        if (slash !== null) {
          try {
            const result = await executeSlashCommand(slash, {
              client,
              configStore,
              sessionId: activeSessionId,
              setSessionId: (nextId) => {
                activeSessionId = nextId;
              },
              workspaceRoot,
              dataDir,
              ...(runtime !== undefined ? { runtime } : {}),
              prompt: prompter.ask,
            });
            await permissionQueue;
            renderer.flush();
            if (result.output.length > 0) {
              writeOut(`${result.output}\n`);
            }
            if (result.exit === true) {
              break;
            }
          } catch (err) {
            await permissionQueue;
            renderer.flush();
            const message = err instanceof Error ? err.message : String(err);
            writeErr(`Command failed: ${message}\n`);
          }
          continue;
        }

        try {
          await client.sendCommand({
            type: "turn.send",
            sessionId: activeSessionId,
            content: trimmed,
          });
          await permissionQueue;
          renderer.flush();
        } catch (err) {
          await permissionQueue;
          renderer.flush();
          const message = err instanceof Error ? err.message : String(err);
          writeErr(`Turn failed: ${message}\n`);
        }
      }
    } finally {
      options.signal?.removeEventListener("abort", onSignalAbort);
    }

    return 0;
  } finally {
    unsubEvents?.();
    unsubPrompts?.();
    prompter?.close();
    if (client !== undefined) {
      await client.close();
    }
    if (server !== undefined) {
      await server.stop();
    }
  }
}
