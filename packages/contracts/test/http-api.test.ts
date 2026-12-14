import { describe, expect, it } from "vitest";
import {
  createEventId,
  createSessionId,
  createToolCallId,
  PendingPermissionsResponseSchema,
  ProvidersConfigResponseSchema,
  SessionTracesResponseSchema,
  UpdateSandboxModeRequestSchema,
  WorkspaceDiffResponseSchema,
} from "../src/index.js";

describe("http-api contracts", () => {
  it("validates redacted provider config and sandbox update schemas", () => {
    const cfg = ProvidersConfigResponseSchema.parse({
      profiles: [
        {
          id: "default",
          provider: "openai",
          model: "gpt-4o",
          apiKeySource: "inline",
          apiKeyPreview: "sk-...1234",
          hasApiKey: true,
        },
      ],
      routing: { defaultProfileId: "default", roles: { reviewer: "default" } },
      detectedEnvVars: ["OPENAI_API_KEY"],
    });
    expect(cfg.profiles[0]?.hasApiKey).toBe(true);
    expect(UpdateSandboxModeRequestSchema.parse({ mode: "docker" }).mode).toBe("docker");
  });

  it("validates workspace diff, traces, and pending permissions schemas", () => {
    const sessionId = createSessionId();
    const diff = WorkspaceDiffResponseSchema.parse({
      sessionId,
      isGitRepo: true,
      diff: "--- a/a.ts\n+++ b/a.ts",
      files: [{ path: "a.ts", status: "M" }],
    });
    expect(diff.files).toHaveLength(1);

    const traces = SessionTracesResponseSchema.parse({
      sessionId,
      total: 1,
      offset: 0,
      limit: 100,
      traces: [
        {
          recordedAt: "2026-12-11T10:00:00.000Z",
          event: {
            eventId: createEventId(),
            seq: 0,
            sessionId,
            timestamp: "2026-12-11T10:00:00.000Z",
            type: "session.created",
            workspaceRoot: "/workspace",
          },
        },
      ],
    });
    expect(traces.traces).toHaveLength(1);

    const pending = PendingPermissionsResponseSchema.parse({
      sessionId,
      pending: [
        {
          requestId: "perm_1",
          sessionId,
          toolCallId: createToolCallId(),
          toolName: "write_file",
          riskLevel: "write",
          input: { path: "a.ts" },
        },
      ],
    });
    expect(pending.pending).toHaveLength(1);
  });
});
