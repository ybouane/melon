/**
 * Typed event bus for Core → view events (PLAN.md §2.3). Modules emit incremental state
 * events; the sync server forwards them to connected views as EventFrames.
 */
import type { CoreEventName, CoreEventPayload } from "@commander/rpc-protocol";

type Listener = (event: CoreEventName, payload: unknown) => void;

export class EventBus {
  private listeners = new Set<Listener>();

  emit<E extends CoreEventName>(event: E, payload: CoreEventPayload<E>): void {
    for (const l of this.listeners) l(event, payload);
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
