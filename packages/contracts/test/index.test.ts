import { describe, expect, it } from "vitest";
import {
  CanonicalEventSchema,
  ClientCommandSchema,
  ContextBudgetSchema,
  HarnessError,
  ModelConfigSchema,
  PermissionRuleSchema,
  ServerEventSchema,
  ToolRiskLevelSchema,
  VerifyConfigSchema,
  createEventId,
  createGateId,
  createSessionId,
  serializeError,
} from "@harness/contracts";

describe("@harness/contracts barrel exports", () => {
  it("exports all core primitives, schemas, and helpers via package entry", () => {
    const sessionId = createSessionId();
    const eventId = createEventId();
    const gateId = createGateId();

    expect(sessionId.startsWith("sess_")).toBe(true);
    expect(eventId.startsWith("evt_")).toBe(true);
    expect(gateId.startsWith("gate_")).toBe(true);

    expect(ToolRiskLevelSchema.parse("write")).toBe("write");
    expect(
      ModelConfigSchema.parse({
        id: "openrouter-default",
        provider: "openai-compatible",
        model: "anthropic/claude-sonnet-4",
        baseUrl: "https://openrouter.ai/api/v1",
      }).provider,
    ).toBe("openai-compatible");

    expect(
      PermissionRuleSchema.parse({
        id: "allow-read",
        toolPattern: "read_*",
        action: "allow",
      }).action,
    ).toBe("allow");

    expect(
      ContextBudgetSchema.parse({
        maxContextTokens: 200_000,
        reservedOutputTokens: 8192,
      }).maxContextTokens,
    ).toBe(200_000);

    expect(
      VerifyConfigSchema.parse({
        maxIterations: 3,
        gates: [],
        runIndependentReview: true,
      }).runIndependentReview,
    ).toBe(true);

    const err = serializeError(
      new HarnessError("boom", { code: "INTERNAL_ERROR" }),
    );
    expect(err.code).toBe("INTERNAL_ERROR");

    const cmd = ClientCommandSchema.parse({
      type: "verify.run",
      sessionId,
      mode: "standard",
    });
    expect(cmd.type).toBe("verify.run");

    const event = CanonicalEventSchema.parse({
      eventId,
      seq: 0,
      sessionId,
      timestamp: "2026-12-10T12:00:00.000Z",
      type: "session.created",
      workspaceRoot: "/workspace",
    });
    const serverEvt = ServerEventSchema.parse({
      type: "canonical.event",
      event,
    });
    expect(serverEvt.type).toBe("canonical.event");
  });
});
