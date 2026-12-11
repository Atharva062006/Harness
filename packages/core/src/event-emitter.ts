import {
  createEventId,
  type CanonicalEvent,
  type EventBus,
  type EventId,
  type EventStore,
  type MetricsCollector,
  type SessionId,
  type TraceSink,
} from "@harness/contracts";

/** Distributive draft payload for emitting a canonical event without `seq`. */
export type EventDraft<E extends CanonicalEvent = CanonicalEvent> =
  E extends CanonicalEvent
    ? Omit<E, "eventId" | "seq" | "timestamp"> & {
        eventId?: EventId;
        timestamp?: string;
      }
    : never;

/** Dependencies injected into {@link SessionEventEmitter}. */
export interface SessionEventEmitterOptions {
  readonly eventStore: EventStore;
  readonly eventBus: EventBus;
  readonly traceSink?: TraceSink;
  readonly metricsCollector?: MetricsCollector;
}

/** Emits canonical events with monotonic per-session sequence numbers and serialized persistence. */
export class SessionEventEmitter {
  private readonly eventStore: EventStore;
  private readonly eventBus: EventBus;
  private readonly traceSink?: TraceSink;
  private readonly metricsCollector?: MetricsCollector;
  private readonly nextSeqBySession = new Map<SessionId, number>();
  private readonly queuesBySession = new Map<SessionId, Promise<void>>();

  /** Creates a session event emitter backed by store, bus, trace sink, and metrics collector. */
  constructor(options: SessionEventEmitterOptions) {
    this.eventStore = options.eventStore;
    this.eventBus = options.eventBus;
    this.traceSink = options.traceSink;
    this.metricsCollector = options.metricsCollector;
  }

  /** Assigns a monotonic sequence number and dispatches the event through the session queue. */
  async emit<E extends CanonicalEvent>(draft: EventDraft<E>): Promise<E> {
    const sessionId = draft.sessionId;
    const prev = this.queuesBySession.get(sessionId) ?? Promise.resolve();

    const task = prev.then(async () => {
      const seq = await this.allocateSeq(sessionId);
      const event = {
        ...draft,
        eventId: draft.eventId ?? createEventId(),
        seq,
        timestamp: draft.timestamp ?? new Date().toISOString(),
      } as unknown as E;

      if (event.ephemeral === true) {
        await this.eventBus.emit(event);
        return event;
      }

      await this.eventStore.append(event);
      this.metricsCollector?.record(event);
      if (this.traceSink) {
        await this.traceSink.write(event);
      }
      await this.eventBus.emit(event);
      return event;
    });

    const tail = task
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (this.queuesBySession.get(sessionId) === tail) {
          this.queuesBySession.delete(sessionId);
        }
      });

    this.queuesBySession.set(sessionId, tail);
    return task;
  }

  private async allocateSeq(sessionId: SessionId): Promise<number> {
    let nextSeq = this.nextSeqBySession.get(sessionId);
    if (nextSeq === undefined) {
      nextSeq = (await this.eventStore.getLastSeq(sessionId)) + 1;
    }
    this.nextSeqBySession.set(sessionId, nextSeq + 1);
    return nextSeq;
  }
}
