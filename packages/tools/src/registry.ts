import type {
  ModelToolSpec,
  ToolDefinition,
  ToolRegistry,
  ToolRiskLevel,
  ToolSource,
} from "@harness/contracts";
import { ValidationError } from "@harness/contracts";
import type { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

function convertInputSchema(
  schema: z.ZodType<Record<string, unknown>>,
): Record<string, unknown> {
  return zodToJsonSchema(schema, { $refStrategy: "none" }) as Record<
    string,
    unknown
  >;
}

/** Default in-memory {@link ToolRegistry} converting Zod input schemas to JSON Schema specs. */
export class DefaultToolRegistry implements ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  /** Registers or replaces a tool definition by name. */
  register<TInput>(tool: ToolDefinition<TInput>): void {
    if (tool.name.trim().length === 0) {
      throw new ValidationError("Tool name must be a non-empty string.");
    }
    this.tools.set(tool.name, tool as unknown as ToolDefinition);
  }

  /** Removes a registered tool by name, returning `true` if it existed. */
  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  /** Looks up a registered tool by name. */
  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  /** Lists registered tools, optionally filtered by source and/or risk level. */
  list(filter?: {
    source?: ToolSource;
    riskLevel?: ToolRiskLevel;
  }): ToolDefinition[] {
    const results: ToolDefinition[] = [];
    for (const tool of this.tools.values()) {
      if (filter?.source !== undefined && tool.source !== filter.source) {
        continue;
      }
      if (
        filter?.riskLevel !== undefined &&
        tool.riskLevel !== filter.riskLevel
      ) {
        continue;
      }
      results.push(tool);
    }
    return results;
  }

  /** Converts all registered tools into provider-facing {@link ModelToolSpec}s. */
  toModelToolSpecs(): ModelToolSpec[] {
    const specs: ModelToolSpec[] = [];
    for (const tool of this.tools.values()) {
      const inputJsonSchema =
        tool.inputJsonSchema ?? convertInputSchema(tool.inputSchema);
      specs.push({
        name: tool.name,
        description: tool.description,
        inputJsonSchema,
        ...(tool.cacheHint !== undefined ? { cacheHint: tool.cacheHint } : {}),
      });
    }
    return specs;
  }
}
