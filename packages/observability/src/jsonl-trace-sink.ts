import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import {
  type CanonicalEvent,
  type SessionId,
  type TraceRecord,
  type TraceSink,
} from "@harness/contracts";

/** Function resolving the JSONL trace file path for a given trace directory and session ID. */
export type TraceFilePathResolver = (
  traceDir: string,
  sessionId: SessionId,
) => string;

/** Configuration options for {@link JsonlTraceSink}. */
export interface JsonlTraceSinkOptions {
  readonly traceDir: string;
  readonly resolveFilePath?: TraceFilePathResolver;
}

/** Resolves the default `<traceDir>/<sessionId>.jsonl` trace file path. */
export function resolveTraceFilePath(
  traceDir: string,
  sessionId: SessionId,
): string {
  const safeSessionId = path
    .basename(sessionId)
    .replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(traceDir, `${safeSessionId}.jsonl`);
}

/** Append-only JSONL trace sink that serializes concurrent writes so lines never interleave. */
export class JsonlTraceSink implements TraceSink {
  private readonly traceDir: string;
  private readonly resolveFilePath: TraceFilePathResolver;
  private readonly ensuredDirs = new Set<string>();
  private writeQueue: Promise<void> = Promise.resolve();
  private closed = false;

  /** Creates a JSONL trace sink writing into `traceDir` or custom resolved file paths. */
  constructor(options: string | JsonlTraceSinkOptions) {
    if (typeof options === "string") {
      this.traceDir = options;
      this.resolveFilePath = resolveTraceFilePath;
    } else {
      this.traceDir = options.traceDir;
      this.resolveFilePath = options.resolveFilePath ?? resolveTraceFilePath;
    }
  }

  /** Queues a canonical event to be appended as a serialized {@link TraceRecord} JSON line. */
  write(event: CanonicalEvent): Promise<void> {
    if (this.closed) {
      return Promise.reject(new Error("JsonlTraceSink is closed"));
    }

    const record: TraceRecord = {
      recordedAt: new Date().toISOString(),
      event,
    };
    const line = `${JSON.stringify(record)}\n`;
    const filePath = this.resolveFilePath(this.traceDir, event.sessionId);

    const task = this.writeQueue.then(async () => {
      const dir = path.dirname(filePath);
      if (!this.ensuredDirs.has(dir)) {
        await mkdir(dir, { recursive: true });
        this.ensuredDirs.add(dir);
      }
      await appendFile(filePath, line, "utf8");
    });

    this.writeQueue = task.catch(() => undefined);
    return task;
  }

  /** Waits for all queued trace writes to finish flushing to disk. */
  async flush(): Promise<void> {
    await this.writeQueue;
  }

  /** Marks the sink closed and flushes all pending trace writes. */
  async close(): Promise<void> {
    this.closed = true;
    await this.flush();
  }
}
