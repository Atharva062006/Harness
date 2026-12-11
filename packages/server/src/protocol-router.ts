import {
  ClientCommandSchema,
  serializeError,
  SessionIdSchema,
  ValidationError,
  type ClientCommand,
  type ErrorServerEvent,
  type ServerEvent,
  type SessionId,
} from "@harness/contracts";
import type { HarnessRuntime } from "./composition.js";

function extractRawMetadata(raw: unknown): {
  requestId?: string;
  sessionId?: SessionId;
} {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {};
  }
  const record = raw as Record<string, unknown>;
  const requestId =
    typeof record["requestId"] === "string" && record["requestId"].length > 0
      ? record["requestId"]
      : undefined;
  const parsedSessionId = SessionIdSchema.safeParse(record["sessionId"]);
  return {
    ...(requestId !== undefined ? { requestId } : {}),
    ...(parsedSessionId.success ? { sessionId: parsedSessionId.data } : {}),
  };
}

function buildErrorEvent(
  err: unknown,
  metadata: { requestId?: string; sessionId?: SessionId },
): ErrorServerEvent {
  return {
    type: "server.error",
    ...(metadata.requestId !== undefined
      ? { requestId: metadata.requestId }
      : {}),
    ...(metadata.sessionId !== undefined
      ? { sessionId: metadata.sessionId }
      : {}),
    error: serializeError(err),
  };
}

/** Validates and dispatches {@link ClientCommand} payloads against {@link HarnessRuntime}. */
export class HarnessCommandRouter {
  private readonly runtime: HarnessRuntime;

  /** Creates a command router bound to a harness runtime instance. */
  constructor(runtime: HarnessRuntime) {
    this.runtime = runtime;
  }

  /** Parses and executes an unknown command payload, returning a protocol {@link ServerEvent}. */
  async handle(rawCommand: unknown): Promise<ServerEvent> {
    const parsed = ClientCommandSchema.safeParse(rawCommand);
    if (!parsed.success) {
      const metadata = extractRawMetadata(rawCommand);
      return buildErrorEvent(
        new ValidationError("Invalid client command", {
          details: { issues: parsed.error.issues },
        }),
        metadata,
      );
    }

    const command = parsed.data;
    const metadata: { requestId?: string; sessionId?: SessionId } = {
      ...(command.requestId !== undefined
        ? { requestId: command.requestId }
        : {}),
      ...("sessionId" in command ? { sessionId: command.sessionId } : {}),
    };

    try {
      return await this.execute(command);
    } catch (err) {
      return buildErrorEvent(err, metadata);
    }
  }

  private async execute(command: ClientCommand): Promise<ServerEvent> {
    switch (command.type) {
      case "session.create": {
        const summary = await this.runtime.sessionManager.createSession({
          workspaceRoot: command.workspaceRoot,
          ...(command.title !== undefined ? { title: command.title } : {}),
          ...(command.metadata !== undefined
            ? { metadata: command.metadata }
            : {}),
        });
        return {
          type: "ack",
          ...(command.requestId !== undefined
            ? { requestId: command.requestId }
            : {}),
          commandType: command.type,
          sessionId: summary.sessionId,
          message: "Session created",
        };
      }

      case "session.list": {
        const sessions = await this.runtime.sessionManager.listSessions();
        return {
          type: "session.list.result",
          ...(command.requestId !== undefined
            ? { requestId: command.requestId }
            : {}),
          sessions,
        };
      }

      case "session.history": {
        const events = await this.runtime.sessionManager.getHistory(
          command.sessionId,
          {
            ...(command.fromSeq !== undefined
              ? { fromSeq: command.fromSeq }
              : {}),
            ...(command.includeEphemeral !== undefined
              ? { includeEphemeral: command.includeEphemeral }
              : {}),
          },
        );
        return {
          type: "session.history.result",
          ...(command.requestId !== undefined
            ? { requestId: command.requestId }
            : {}),
          sessionId: command.sessionId,
          events,
        };
      }

      case "turn.send": {
        const result = await this.runtime.sessionManager.sendTurn({
          sessionId: command.sessionId,
          content: command.content,
          ...(command.role !== undefined ? { role: command.role } : {}),
          ...(command.modelProfileId !== undefined
            ? { modelProfileId: command.modelProfileId }
            : {}),
        });
        return {
          type: "ack",
          ...(command.requestId !== undefined
            ? { requestId: command.requestId }
            : {}),
          commandType: command.type,
          sessionId: command.sessionId,
          message: `Turn ${result.turnId} finished (${result.finishReason})`,
        };
      }

      case "verify.run": {
        const result = await this.runtime.sessionManager.runVerify({
          sessionId: command.sessionId,
          ...(command.goal !== undefined ? { goal: command.goal } : {}),
          ...(command.mode !== undefined ? { mode: command.mode } : {}),
          ...(command.config !== undefined ? { config: command.config } : {}),
        });
        return {
          type: "ack",
          ...(command.requestId !== undefined
            ? { requestId: command.requestId }
            : {}),
          commandType: command.type,
          sessionId: command.sessionId,
          message: `Verification ${result.passed ? "passed" : "failed"} (${result.iterations}/${result.maxIterations} iterations)`,
        };
      }

      case "permission.respond": {
        const resolved = this.runtime.permissionBroker.resolve(
          command.response,
          command.sessionId,
        );
        if (!resolved) {
          return buildErrorEvent(
            new ValidationError(
              `Pending permission prompt not found: ${command.response.requestId}`,
            ),
            {
              ...(command.requestId !== undefined
                ? { requestId: command.requestId }
                : {}),
              sessionId: command.sessionId,
            },
          );
        }
        return {
          type: "ack",
          ...(command.requestId !== undefined
            ? { requestId: command.requestId }
            : {}),
          commandType: command.type,
          sessionId: command.sessionId,
          message: command.response.approved
            ? "Permission approved"
            : "Permission denied",
        };
      }

      case "turn.abort": {
        const aborted = this.runtime.sessionManager.abortRun(
          command.sessionId,
          command.reason,
        );
        const cancelledPrompts = this.runtime.permissionBroker.cancelSession(
          command.sessionId,
          command.reason ?? "Run aborted",
        );
        return {
          type: "ack",
          ...(command.requestId !== undefined
            ? { requestId: command.requestId }
            : {}),
          commandType: command.type,
          sessionId: command.sessionId,
          message:
            aborted || cancelledPrompts > 0
              ? "Active run aborted"
              : "No active run to abort",
        };
      }

      case "context.compact": {
        const compacted = await this.runtime.sessionManager.compactSession(
          command.sessionId,
        );
        return {
          type: "ack",
          ...(command.requestId !== undefined
            ? { requestId: command.requestId }
            : {}),
          commandType: command.type,
          sessionId: command.sessionId,
          message: `Compacted ${compacted.droppedMessageCount} message(s)`,
        };
      }
    }
  }
}
