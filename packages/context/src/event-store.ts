import { appendFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  CanonicalEventSchema,
  ValidationError,
  parseSessionId,
  type CanonicalEvent,
  type EventStore,
  type SessionId,
} from "@harness/contracts";

function isEnoentError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

/** Append-only JSONL event store persisting canonical session logs to disk. */
export class JsonlEventStore implements EventStore {
  private readonly writeQueues = new Map<SessionId, Promise<void>>();

  /** Creates a JSONL event store rooted at `baseDir`. */
  constructor(private readonly baseDir: string) {}

  /** Appends a non-ephemeral canonical event to its session JSONL file. */
  async append(event: CanonicalEvent): Promise<void> {
    const parsed = CanonicalEventSchema.safeParse(event);
    if (!parsed.success) {
      throw new ValidationError("Invalid canonical event", {
        details: { issues: parsed.error.issues },
      });
    }
    const validEvent = parsed.data;
    if (validEvent.ephemeral === true) {
      return;
    }

    const filePath = this.sessionFilePath(validEvent.sessionId);
    const prev = this.writeQueues.get(validEvent.sessionId) ?? Promise.resolve();
    const next = prev.then(async () => {
      await mkdir(this.baseDir, { recursive: true });
      await appendFile(filePath, `${JSON.stringify(validEvent)}\n`, "utf8");
    });

    const queueTail = next
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (this.writeQueues.get(validEvent.sessionId) === queueTail) {
          this.writeQueues.delete(validEvent.sessionId);
        }
      });

    this.writeQueues.set(validEvent.sessionId, queueTail);
    return next;
  }

  /** Reads and validates persisted events for a session in sequence order. */
  async readSession(
    sessionId: SessionId,
    options?: {
      fromSeq?: number;
      includeEphemeral?: boolean;
    },
  ): Promise<CanonicalEvent[]> {
    const pending = this.writeQueues.get(sessionId);
    if (pending) {
      await pending;
    }

    const filePath = this.sessionFilePath(sessionId);
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (err) {
      if (isEnoentError(err)) {
        return [];
      }
      throw err;
    }

    const fromSeq = options?.fromSeq;
    const includeEphemeral = options?.includeEphemeral ?? false;
    const events: CanonicalEvent[] = [];
    const lines = raw.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]?.trim() ?? "";
      if (line.length === 0) {
        continue;
      }

      let decoded: unknown;
      try {
        decoded = JSON.parse(line);
      } catch (err) {
        throw new ValidationError(
          `Corrupt JSONL line ${i + 1} in session ${sessionId}`,
          { cause: err, details: { sessionId, line: i + 1 } },
        );
      }

      const validated = CanonicalEventSchema.safeParse(decoded);
      if (!validated.success) {
        throw new ValidationError(
          `Invalid canonical event at line ${i + 1} in session ${sessionId}`,
          {
            details: {
              sessionId,
              line: i + 1,
              issues: validated.error.issues,
            },
          },
        );
      }

      const evt = validated.data;
      if (!includeEphemeral && evt.ephemeral === true) {
        continue;
      }
      if (fromSeq !== undefined && evt.seq < fromSeq) {
        continue;
      }
      events.push(evt);
    }

    events.sort((a, b) => a.seq - b.seq);
    return events;
  }

  /** Lists all persisted session identifiers found in `baseDir`. */
  async listSessions(): Promise<SessionId[]> {
    let entries;
    try {
      entries = await readdir(this.baseDir, { withFileTypes: true });
    } catch (err) {
      if (isEnoentError(err)) {
        return [];
      }
      throw err;
    }

    const sessions: SessionId[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) {
        continue;
      }
      const stem = entry.name.slice(0, -".jsonl".length);
      if (stem.length === 0) {
        continue;
      }
      sessions.push(parseSessionId(stem));
    }

    sessions.sort();
    return sessions;
  }

  /** Deletes the persisted JSONL log for a session if it exists. */
  async deleteSession(sessionId: SessionId): Promise<void> {
    await rm(this.sessionFilePath(sessionId), { force: true });
  }

  /** Updates the title on the persisted `session.created` event for a session. */
  async updateSessionTitle(sessionId: SessionId, title: string): Promise<void> {
    const filePath = this.sessionFilePath(sessionId);
    const events = await this.readSession(sessionId, { includeEphemeral: true });
    if (events.length === 0) {
      return;
    }
    const updated = events.map((evt) =>
      evt.type === "session.created" ? { ...evt, title } : evt,
    );
    const body = updated.map((evt) => JSON.stringify(evt)).join("\n") + "\n";
    await writeFile(filePath, body, "utf8");
  }

  /** Returns the highest persisted sequence number for a session, or `-1`. */
  async getLastSeq(sessionId: SessionId): Promise<number> {
    const events = await this.readSession(sessionId, { includeEphemeral: true });
    const last = events[events.length - 1];
    return last ? last.seq : -1;
  }

  private sessionFilePath(sessionId: SessionId): string {
    if (
      sessionId.length === 0 ||
      sessionId.includes("/") ||
      sessionId.includes("\\") ||
      sessionId.includes("\0") ||
      sessionId === "." ||
      sessionId === ".."
    ) {
      throw new ValidationError(`Invalid session identifier: ${sessionId}`);
    }
    return path.join(this.baseDir, `${sessionId}.jsonl`);
  }
}
