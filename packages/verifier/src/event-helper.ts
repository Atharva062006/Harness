import {
  type CanonicalEvent,
  type EventBus,
} from "@harness/contracts";

/** Optional hook for publishing canonical verification events. */
export type VerifyEventEmitter = (event: CanonicalEvent) => void | Promise<void>;

/** Emits a canonical event to the configured emitter hook and/or EventBus. */
export async function emitVerifyEvent(
  event: CanonicalEvent,
  eventBus?: EventBus,
  emitEvent?: VerifyEventEmitter,
): Promise<void> {
  if (emitEvent) {
    await emitEvent(event);
  }
  if (eventBus) {
    await eventBus.emit(event);
  }
}
