import {
  type CanonicalEvent,
  type CanonicalEventType,
  type EventBus,
  type EventListener,
} from "@harness/contracts";

/** In-memory publish/subscribe event bus for canonical harness events. */
export class InMemoryEventBus implements EventBus {
  private readonly listeners = new Set<EventListener>();
  private readonly typedListeners = new Map<
    CanonicalEventType,
    Set<EventListener>
  >();

  /** Publishes a canonical event to all matching subscribers in registration order. */
  async emit(event: CanonicalEvent): Promise<void> {
    const globalSnapshot = [...this.listeners];
    const typedSnapshot = [...(this.typedListeners.get(event.type) ?? [])];

    for (const listener of globalSnapshot) {
      await listener(event);
    }
    for (const listener of typedSnapshot) {
      await listener(event);
    }
  }

  /** Registers a listener receiving every canonical event emitted on the bus. */
  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Registers a strongly typed listener filtered to a single canonical event type. */
  subscribeType<T extends CanonicalEventType>(
    type: T,
    listener: (
      event: Extract<CanonicalEvent, { type: T }>,
    ) => void | Promise<void>,
  ): () => void {
    const wrapped: EventListener = (event) =>
      listener(event as Extract<CanonicalEvent, { type: T }>);

    let set = this.typedListeners.get(type);
    if (!set) {
      set = new Set<EventListener>();
      this.typedListeners.set(type, set);
    }
    set.add(wrapped);

    return () => {
      const current = this.typedListeners.get(type);
      if (!current) {
        return;
      }
      current.delete(wrapped);
      if (current.size === 0) {
        this.typedListeners.delete(type);
      }
    };
  }
}
