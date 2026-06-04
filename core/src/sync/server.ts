/**
 * The state-sync/intents bridge (PLAN.md §2.3). A WebSocket server that carries three traffic
 * classes on one connection: typed request/response (intents), Core→view events (state
 * patches), and raw streams (terminal bytes). The shell injects the client side into the
 * privileged web views; in dev the apps connect directly.
 */
import { WebSocketServer, type WebSocket } from "ws";
import type { ClientFrame, ServerFrame } from "@commander/rpc-protocol";
import type { CoreContext } from "../ctx.js";
import type { Router } from "../router.js";

export interface SyncServer {
  port: number;
  close(): Promise<void>;
}

export function startSyncServer(ctx: CoreContext, router: Router, port: number): Promise<SyncServer> {
  const wss = new WebSocketServer({ port });
  const clients = new Set<WebSocket>();

  function broadcast(frame: ServerFrame): void {
    const json = JSON.stringify(frame);
    for (const ws of clients) {
      if (ws.readyState === ws.OPEN) ws.send(json);
    }
  }

  // Core → view: events from the bus and raw streams both go out over the same socket.
  ctx.bus.subscribe((event, payload) => broadcast({ t: "evt", event, payload } as ServerFrame));
  ctx.streamOut = (frame) => broadcast(frame);

  wss.on("connection", (ws) => {
    clients.add(ws);
    ws.on("message", (raw) => {
      void handleMessage(ws, raw.toString());
    });
    ws.on("close", () => clients.delete(ws));
    ws.on("error", () => clients.delete(ws));
  });

  async function handleMessage(ws: WebSocket, text: string): Promise<void> {
    let frame: ClientFrame;
    try {
      frame = JSON.parse(text) as ClientFrame;
    } catch {
      return;
    }
    switch (frame.t) {
      case "req": {
        try {
          const result = await router.dispatch(frame.method, frame.params);
          send(ws, { t: "res", id: frame.id, ok: true, result });
        } catch (err) {
          const e = err as Error;
          send(ws, { t: "res", id: frame.id, ok: false, error: { message: e.message, stack: e.stack } });
        }
        break;
      }
      case "stream.data":
        router.routeStreamData(frame.streamId, frame.data);
        break;
      case "stream.close":
        router.routeStreamClose(frame.streamId);
        break;
      case "stream.open":
        // Client-initiated stream opens are not used yet (server opens PTY streams).
        break;
    }
  }

  function send(ws: WebSocket, frame: ServerFrame): void {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
  }

  return new Promise((resolve) => {
    wss.on("listening", () => {
      resolve({
        port,
        close: () =>
          new Promise<void>((res) => {
            for (const ws of clients) ws.close();
            wss.close(() => res());
          }),
      });
    });
  });
}
