#!/usr/bin/env node
import { parseCliArgs, runCliRepl } from "./repl.js";

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2));
  const exitCode = await runCliRepl(options);
  process.exitCode = exitCode;
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`harness: ${message}\n`);
  process.exitCode = 1;
});
