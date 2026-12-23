/**
 * MelonClient — the browser side of the state-sync/intents bridge.
 *
 * Transport: **fetch streaming** (no WebSocket), so it rides any origin including the portless
 * `melon://` custom scheme served by the engine, which cannot host a WebSocket:
 *   • `call()`        → `POST /__melon/rpc`   request/response
 *   • events+streams  → `GET  /__melon/events` one long-lived newline-delimited-JSON downlink
 *   • `sendStream()`  → `POST /__melon/stream` client→Core input (serialized to preserve order)
 * The downlink auto-reconnects. The public surface (call/on/onStream/onStreamClose/sendStream/
 * connect/close) is unchanged so panes don't care which transport is underneath.
 */
import {
  DEFAULT_CORE_PORT,
  type CoreEventName,
  type CoreEventPayload,
  type RpcMethodName,
  type RpcMethods,
  type ServerFrame,
} from "@melon/rpc-protocol";

/** The downlink counts as dead after this long without a byte (the Core's heartbeat is every 25 s). */
const STALL_MS = 70_000;
/** Input sent to a terminal in one request, at most (characters): a big paste still goes in pieces. */
const SEND_MAX = 64 * 1024;
const STALL_TICK_MS = 5_000;

type EventHandler<E extends CoreEventName> = (payload: CoreEventPayload<E>) => void;
type StreamHandler = (data: string) => void;

export interface ClientOptions {
  /// Base URL of the Core (no trailing slash). Defaults to same-origin (the engine/`melon://` case)
  /// or the localhost Core in Vite dev. Empty string means same-origin relative requests.
  url?: string;
  onStatusChange?: (connected: boolean) => void;
  /** Tests: how long the downlink may stay silent before it's treated as dead (default 70 s). */
  stallMs?: number;
}

export class MelonClient {
  /**
   * This client's event downlink, by name: it opens `GET /__melon/events?sub=<id>`, and agent-thread calls
   * (`agents.subscribe`, `agents.commandOutput`, …) pass the same id so the Core sends that thread's frames to this
   * downlink only (docs/AGENT-SESSIONS.md §11.1). A Core that predates it ignores the query.
   */
  readonly subscriberId: string = `pane-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
  private base: string;
  private eventHandlers = new Map<string, Set<(payload: unknown) => void>>();
  private streamHandlers = new Map<string, Set<StreamHandler>>();
  private streamCloseHandlers = new Map<string, Set<(error?: string) => void>>();
  private onStatusChange?: (connected: boolean) => void;
  private stallMs: number;
  private statusListeners = new Set<(connected: boolean) => void>();
  private closedByUser = false;
  private downlink: AbortController | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  // Stream input (PTY keystrokes) must arrive in order; chain the POSTs so they never race/reorder.
  /** Input not sent yet, oldest first; the next send takes the first. */
  private toSend: { streamId: string; data: string }[] = [];
  private sendChain: Promise<unknown> = Promise.resolve();

  constructor(opts: ClientOptions = {}) {
    this.base = opts.url ?? MelonClient.defaultBase();
    this.onStatusChange = opts.onStatusChange;
    this.stallMs = opts.stallMs ?? STALL_MS;
  }

  /// When the workspace is served BY the Core (an engine tool tab — same origin, http or `melon://`),
  /// use relative requests so the host always matches with no guessing. In Vite dev (5173/4173) the
  /// Core runs separately, so target the default core port on the same host. Non-browser → localhost.
  private static defaultBase(): string {
    const loc = typeof window !== "undefined" ? window.location : undefined;
    if (loc && /^https?:$/.test(loc.protocol)) {
      if (loc.port === "5173" || loc.port === "4173") return `http://${loc.hostname}:${DEFAULT_CORE_PORT}`;
      return ""; // same-origin
    }
    if (loc && loc.protocol === "melon:") return ""; // same-origin (portless engine scheme)
    return `http://127.0.0.1:${DEFAULT_CORE_PORT}`;
  }

  connect(): void {
    this.closedByUser = false;
    void this.runDownlink();
  }

  close(): void {
    this.closedByUser = true;
    this.downlink?.abort();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  /** Follow the downlink's state (true once it's open, false when it dropped). Returns an unsubscribe fn. */
  onStatus(cb: (connected: boolean) => void): () => void {
    this.statusListeners.add(cb);
    return () => this.statusListeners.delete(cb);
  }

  private setStatus(connected: boolean): void {
    this.onStatusChange?.(connected);
    for (const cb of this.statusListeners) cb(connected);
  }

  /** Invoke a typed RPC method on the Core. */
  async call<M extends RpcMethodName>(method: M, params: RpcMethods[M]["params"]): Promise<RpcMethods[M]["result"]> {
    const r = await fetch(this.base + "/__melon/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params }),
    });
    const data = (await r.json()) as
      { ok: true; result: RpcMethods[M]["result"] } | { ok: false; error: { message: string; code?: string } };
    if (data.ok) return data.result;
    // Typed code (when the Core sends one) rides on the Error so callers can branch without string-matching.
    throw Object.assign(new Error(data.error?.message ?? "rpc error"), { code: data.error?.code });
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

  /** Send raw input to a stream (e.g. PTY keystrokes). Ordered. */
  sendStream(streamId: string, data: string): void {
    // What is typed while a send is under way goes with the next one, together: fast typing, a paste or a mouse program
    // made one request per key, each waiting for the one before.
    const last = this.toSend.at(-1);
    if (last?.streamId === streamId && last.data.length + data.length <= SEND_MAX) {
      last.data += data;
      return;
    }
    const next = { streamId, data };
    this.toSend.push(next);
    this.sendChain = this.sendChain.then(() => {
      this.toSend.shift();
      return fetch(this.base + "/__melon/stream", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(next),
      }).catch(() => {});
    });
  }

  /// The long-lived downlink: read newline-delimited-JSON ServerFrames until it drops, then reconnect.
  /// The Core writes a heartbeat newline every 25 s, so a downlink silent for much longer is dead even though nothing
  /// errored (a stalled relay would otherwise freeze every view without a trace): it is cut and opened again, and the
  /// views catch up on reconnect. A page that was suspended (timers late) gets a fresh grace period instead.
  private async runDownlink(): Promise<void> {
    while (!this.closedByUser) {
      const ac = new AbortController();
      this.downlink = ac;
      let lastByte = Date.now();
      let lastTick = Date.now();
      const tick = Math.min(STALL_TICK_MS, Math.max(50, this.stallMs / 4));
      const watchdog = setInterval(() => {
        const now = Date.now();
        if (now - lastTick > tick * 3) lastByte = now; // this page was suspended: not the downlink's fault
        lastTick = now;
        if (now - lastByte > this.stallMs) ac.abort();
      }, tick);
      try {
        const r = await fetch(`${this.base}/__melon/events?sub=${encodeURIComponent(this.subscriberId)}`, {
          signal: this.downlink.signal,
          headers: { accept: "application/x-ndjson" },
        });
        if (!r.ok || !r.body) throw new Error(`event stream ${r.status}`);
        lastByte = Date.now();
        this.setStatus(true);
        const reader = r.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          lastByte = Date.now();
          buf += dec.decode(value, { stream: true });
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (line) this.dispatchFrame(line);
          }
        }
      } catch {
        /* fall through to reconnect */
      } finally {
        clearInterval(watchdog);
      }
      if (this.closedByUser) return;
      this.setStatus(false);
      await new Promise<void>((res) => {
        this.reconnectTimer = setTimeout(res, 1000);
      });
    }
  }

  private dispatchFrame(text: string): void {
    let frame: ServerFrame;
    try {
      frame = JSON.parse(text) as ServerFrame;
    } catch {
      return;
    }
    switch (frame.t) {
      case "evt":
        for (const h of this.eventHandlers.get(frame.event) ?? []) h(frame.payload);
        break;
      case "stream.data":
        for (const h of this.streamHandlers.get(frame.streamId) ?? []) h(frame.data);
        break;
      case "stream.close":
        for (const h of this.streamCloseHandlers.get(frame.streamId) ?? []) h(frame.error);
        break;
      // "res" / "stream.open" never arrive on the fetch downlink.
      default:
        break;
    }
  }
}
