/**
 * MelonClient — the browser side of the state-sync/intents bridge (PLAN.md §2.3).
 * Typed request/response over the RpcMethods contract, Core→view event subscription, and
 * raw stream helpers (terminal I/O). Auto-reconnects.
 */
import {
  DEFAULT_CORE_PORT,
  type ClientFrame,
  type CoreEventName,
  type CoreEventPayload,
  type RpcMethodName,
  type RpcMethods,
  type ServerFrame,
} from "@melon/rpc-protocol";

type EventHandler<E extends CoreEventName> = (payload: CoreEventPayload<E>) => void;
type StreamHandler = (data: string) => void;

export interface ClientOptions {
  url?: string;
  onStatusChange?: (connected: boolean) => void;
}

export class MelonClient {
  private ws: WebSocket | null = null;
  private url: string;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private eventHandlers = new Map<string, Set<(payload: unknown) => void>>();
  private streamHandlers = new Map<string, Set<StreamHandler>>();
  private streamCloseHandlers = new Map<string, Set<(error?: string) => void>>();
  private queue: ClientFrame[] = [];
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closedByUser = false;
  private onStatusChange?: (connected: boolean) => void;

  constructor(opts: ClientOptions = {}) {
    this.url = opts.url ?? MelonClient.defaultUrl();
    this.onStatusChange = opts.onStatusChange;
  }

  /// When the workspace is SERVED BY the Core (an engine tool tab at http://127.0.0.1:<corePort>/…),
  /// the RPC socket is the same origin upgraded to ws — derive it from the page URL so the port always
  /// matches with no guessing. In Vite dev (5173/4173) the Core runs separately, so fall back to the
  /// default core port on the same host. Non-browser contexts use the localhost default.
  private static defaultUrl(): string {
    const loc = typeof window !== "undefined" ? window.location : undefined;
    if (loc && /^https?:$/.test(loc.protocol)) {
      const proto = loc.protocol === "https:" ? "wss:" : "ws:";
      if (loc.port === "5173" || loc.port === "4173") return `${proto}//${loc.hostname}:${DEFAULT_CORE_PORT}`;
      return `${proto}//${loc.host}`;
    }
    return `ws://127.0.0.1:${DEFAULT_CORE_PORT}`;
  }

  connect(): void {
    this.closedByUser = false;
    this.open();
  }

  private open(): void {
    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.onopen = () => {
      this.onStatusChange?.(true);
      for (const frame of this.queue.splice(0)) this.send(frame);
    };
    ws.onmessage = (ev) => this.onMessage(typeof ev.data === "string" ? ev.data : "");
    ws.onclose = () => {
      this.onStatusChange?.(false);
      if (!this.closedByUser) this.scheduleReconnect();
    };
    ws.onerror = () => ws.close();
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.open();
    }, 1000);
  }

  close(): void {
    this.closedByUser = true;
    this.ws?.close();
  }

  /** Invoke a typed RPC method on the Core. */
  call<M extends RpcMethodName>(method: M, params: RpcMethods[M]["params"]): Promise<RpcMethods[M]["result"]> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.send({ t: "req", id, method, params } as ClientFrame);
    });
  }

  /** Subscribe to a Core→view event. Returns an unsubscribe fn. */
  on<E extends CoreEventName>(event: E, handler: EventHandler<E>): () => void {
    let set = this.eventHandlers.get(event);
    if (!set) {
      set = new Set();
      this.eventHandlers.set(event, set);
    }
    set.add(handler as (p: unknown) => void);
    return () => set!.delete(handler as (p: unknown) => void);
  }

  /** Subscribe to a raw stream (e.g. PTY output). */
  onStream(streamId: string, handler: StreamHandler): () => void {
    let set = this.streamHandlers.get(streamId);
    if (!set) {
      set = new Set();
      this.streamHandlers.set(streamId, set);
    }
    set.add(handler);
    return () => set!.delete(handler);
  }

  onStreamClose(streamId: string, handler: (error?: string) => void): () => void {
    let set = this.streamCloseHandlers.get(streamId);
    if (!set) {
      set = new Set();
      this.streamCloseHandlers.set(streamId, set);
    }
    set.add(handler);
    return () => set!.delete(handler);
  }

  /** Send raw input to a stream (e.g. PTY keystrokes). */
  sendStream(streamId: string, data: string): void {
    this.send({ t: "stream.data", streamId, data });
  }

  private send(frame: ClientFrame): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(frame));
    else this.queue.push(frame);
  }

  private onMessage(text: string): void {
    if (!text) return;
    let frame: ServerFrame;
    try {
      frame = JSON.parse(text) as ServerFrame;
    } catch {
      return;
    }
    switch (frame.t) {
      case "res": {
        const p = this.pending.get(frame.id);
        if (!p) return;
        this.pending.delete(frame.id);
        if (frame.ok) p.resolve(frame.result);
        else p.reject(new Error(frame.error.message));
        break;
      }
      case "evt": {
        for (const h of this.eventHandlers.get(frame.event) ?? []) h(frame.payload);
        break;
      }
      case "stream.data": {
        for (const h of this.streamHandlers.get(frame.streamId) ?? []) h(frame.data);
        break;
      }
      case "stream.close": {
        for (const h of this.streamCloseHandlers.get(frame.streamId) ?? []) h(frame.error);
        break;
      }
      case "stream.open":
        break;
    }
  }
}
