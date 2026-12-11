import type { ToolDefinition, ToolRegistry } from "@harness/contracts";
import { editFileTool } from "./builtin/edit-file.js";
import { globTool } from "./builtin/glob.js";
import { grepTool } from "./builtin/grep.js";
import { listDirTool } from "./builtin/list-dir.js";
import { readFileTool } from "./builtin/read-file.js";
import { runCommandTool } from "./builtin/run-command.js";
import { writeFileTool } from "./builtin/write-file.js";

/** Creates the standard set of built-in workspace and command tools. */
export function createBuiltinTools(): ToolDefinition[] {
  return [
    readFileTool as unknown as ToolDefinition,
    writeFileTool as unknown as ToolDefinition,
    editFileTool as unknown as ToolDefinition,
    listDirTool as unknown as ToolDefinition,
    globTool as unknown as ToolDefinition,
    grepTool as unknown as ToolDefinition,
    runCommandTool as unknown as ToolDefinition,
  ];
}

/** Registers all built-in tools onto the provided {@link ToolRegistry}. */
export function registerBuiltinTools(registry: ToolRegistry): void {
  registry.register(readFileTool);
  registry.register(writeFileTool);
  registry.register(editFileTool);
  registry.register(listDirTool);
  registry.register(globTool);
  registry.register(grepTool);
  registry.register(runCommandTool);
}
