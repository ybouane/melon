/**
 * The state-sync/intents bridge (PLAN.md §2.3). Carries three traffic classes between Core and the
 * views: typed request/response (intents), Core→view events (state patches), and raw streams
 * (terminal bytes).
 *
 * Two transports share ONE request dispatcher (see `dispatchHttp`):
 *   1. A **fetch-streaming** HTTP API — `POST /__melon/rpc` (request/response), `GET /__melon/events`
 *      (a long-lived newline-delimited-JSON downlink for events + stream data), `POST /__melon/stream`
 *      (client→server stream input). This is the transport the web workspace uses; it rides any
 *      origin INCLUDING the portless `melon://` custom scheme (which cannot host a WebSocket), so it
 *      is what lets Melon drop the loopback TCP port entirely.
 *   2. A legacy **WebSocket** carrying the same frames, kept for the native Swift shell's own RPC
 *      client during the no-port transition.
 *
 * `serveHttp` here is transport-agnostic: the TCP listener (dev / current packaged build) and the
 * unix-domain-socket framing server (no-port build) both feed requests through the same code.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, join, normalize, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import type { ClientFrame, ServerFrame } from "@melon/rpc-protocol";
import type { CoreContext } from "../ctx.js";
import type { Router } from "../router.js";

export interface SyncServer {
  port: number;
  close(): Promise<void>;
}

/// Cross-origin headers so the Vite dev host (http://localhost:5173) can reach a Core on :8787.
/// Harmless for the same-origin engine/`melon://` case. No credentials are used.
const CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type",
};

/// Read a request body fully, capped. Rejects (and tears the socket down) past the cap.
function readBody(req: IncomingMessage, cap = 64 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > cap) {
        req.destroy();
        reject(new Error("request body too large"));
      } else {
        chunks.push(c);
      }
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
};

/// Resolve the built web workspace (apps/browser-chrome/dist). MELON_WEBAPP_DIR overrides it (the
/// packaged .app sets it to the bundled copy); otherwise it's found relative to the Core's location
/// in the monorepo. Returns null when no build exists (HTTP serving is then skipped, WS still works).
function resolveWebappDir(): string | null {
  const override = process.env.MELON_WEBAPP_DIR;
  if (override && existsSync(join(override, "index.html"))) return override;
  // core/dist/sync/server.js → up to the repo root, then apps/browser-chrome/dist.
  const here = fileURLToPath(import.meta.url);
  const root = resolvePath(here, "../../../../");
  const candidate = join(root, "apps", "browser-chrome", "dist");
  return existsSync(join(candidate, "index.html")) ? candidate : null;
}

export function startSyncServer(ctx: CoreContext, router: Router, port: number): Promise<SyncServer> {
  const webappDir = resolveWebappDir();

  // Transient capture stash: the native shell POSTs a captured PNG to /shot (or a recorded video to
  // /clip) → id, then opens the studio (?tool=screenshot&shot=<id> / ?tool=videostudio&clip=<id>),
  // which GETs /shot/<id> (or /clip/<id>). In-memory, capped (FIFO).
  const shots = new Map<string, Buffer>();
  const clips = new Map<string, Buffer>();
  const STASH_CAP = 16;

  // Core → view downlink sinks: every open `GET /__melon/events` response (one per tool tab) plus any
  // legacy WebSocket. Bus events and raw stream frames fan out to all of them; the client filters by
  // streamId/event locally (matching the old broadcast model).
  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set<WebSocket>();
  const eventSinks = new Set<ServerResponse>();

  function broadcast(frame: ServerFrame): void {
    const json = JSON.stringify(frame);
    for (const ws of clients) {
      if (ws.readyState === ws.OPEN) ws.send(json);
    }
    const line = json + "\n";
    for (const res of eventSinks) {
      if (res.writableEnded) {
        eventSinks.delete(res);
        continue;
      }
      try {
        res.write(line);
      } catch {
        eventSinks.delete(res);
      }
    }
  }

  // Core → view: events from the bus and raw streams both fan out to every connected sink.
  ctx.bus.subscribe((event, payload) => broadcast({ t: "evt", event, payload } as ServerFrame));
  ctx.streamOut = (frame) => broadcast(frame);

  // ── The fetch-streaming RPC API (the portless transport) ─────────────────────────────────────
  // POST /__melon/rpc      → { method, params } ⇒ { ok, result } | { ok:false, error }
  // GET  /__melon/events   → long-lived newline-delimited-JSON stream of ServerFrames (evt/stream.*)
  // POST /__melon/stream   → { streamId, data } | { streamId, close:true }  (client → Core input)
  async function handleRpc(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const body = await readBody(req);
      const { method, params } = JSON.parse(body.toString("utf8") || "{}");
      try {
        const result = await router.dispatch(method, params);
        res.writeHead(200, { "content-type": "application/json", ...CORS });
        res.end(JSON.stringify({ ok: true, result }));
      } catch (err) {
        const e = err as Error;
        res.writeHead(200, { "content-type": "application/json", ...CORS });
        res.end(JSON.stringify({ ok: false, error: { message: e.message, stack: e.stack } }));
      }
    } catch {
      res.writeHead(400, CORS);
      res.end();
    }
  }

  function handleEvents(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
      ...CORS,
    });
    res.write("\n"); // flush headers and open the stream immediately
    eventSinks.add(res);
    // A periodic newline keeps the connection alive and surfaces a dead peer as a write error.
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) {
        try {
          res.write("\n");
        } catch {
          /* cleanup below */
        }
      }
    }, 25_000);
    const cleanup = (): void => {
      clearInterval(heartbeat);
      eventSinks.delete(res);
    };
    req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
  }

  async function handleStreamIn(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const body = await readBody(req, 16 * 1024 * 1024);
      const msg = JSON.parse(body.toString("utf8") || "{}") as { streamId: string; data?: string; close?: boolean };
      if (msg.close) router.routeStreamClose(msg.streamId);
      else router.routeStreamData(msg.streamId, msg.data ?? "");
      res.writeHead(204, CORS);
      res.end();
    } catch {
      res.writeHead(400, CORS);
      res.end();
    }
  }

  // The Core hosts the web workspace (terminal/agent/editor/screenshot panes) so the engine can open
  // them as normal tabs; the same origin serves the RPC API, so a tool tab talks straight back to its
  // Core with no port/host guessing.
  const httpServer = createServer((req, res) => {
    const url = req.url ?? "/";
    const path = url.split("?")[0] ?? "/";
    if (req.method === "OPTIONS" && path.startsWith("/__melon/")) {
      res.writeHead(204, CORS);
      res.end();
      return;
    }
    if (path === "/__melon/rpc" && req.method === "POST") return void handleRpc(req, res);
    if (path === "/__melon/events" && req.method === "GET") return handleEvents(req, res);
    if (path === "/__melon/stream" && req.method === "POST") return void handleStreamIn(req, res);
    if (path === "/shot" && req.method === "POST") return stash(req, res, shots, STASH_CAP);
    if (path.startsWith("/shot/") && req.method === "GET") return sendStash(req, res, shots, "/shot/", "image/png");
    if (path === "/clip" && req.method === "POST") return stash(req, res, clips, STASH_CAP);
    if (path.startsWith("/clip/") && req.method === "GET") return sendStash(req, res, clips, "/clip/", "video/mp4");
    serveStatic(req, res, webappDir);
  });

  // Legacy WebSocket carrying the SAME frames (native Swift shell client during the no-port transition).
  httpServer.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });
  wss.on("connection", (ws) => {
    clients.add(ws);
    ws.on("message", (raw) => void handleMessage(ws, raw.toString()));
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
    httpServer.listen(port, "127.0.0.1", () => {
      resolve({
        port,
        close: () =>
          new Promise<void>((res) => {
            for (const r of eventSinks) r.end();
            for (const ws of clients) ws.close();
            wss.close(() => httpServer.close(() => res()));
          }),
      });
    });
  });
}

/// Accept a POSTed capture (PNG screenshot or video clip), stash it under a fresh id → { id }. Capped.
function stash(req: IncomingMessage, res: ServerResponse, store: Map<string, Buffer>, cap: number): void {
  const chunks: Buffer[] = [];
  let size = 0;
  req.on("data", (c: Buffer) => {
    size += c.length;
    if (size > 512 * 1024 * 1024) req.destroy();   // 512MB guard (videos)
    else chunks.push(c);
  });
  req.on("end", () => {
    const id = randomUUID();
    store.set(id, Buffer.concat(chunks));
    while (store.size > cap) {
      const oldest = store.keys().next().value;
      if (oldest === undefined) break;
      store.delete(oldest);
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id }));
  });
  req.on("error", () => {
    res.writeHead(400);
    res.end();
  });
}

/// Serve a stashed capture by id (range-aware so <video> can seek).
function sendStash(req: IncomingMessage, res: ServerResponse, store: Map<string, Buffer>, prefix: string, type: string): void {
  const id = (req.url ?? "").slice(prefix.length).split("?")[0] ?? "";
  const buf = store.get(id);
  if (!buf) {
    res.writeHead(404);
    res.end();
    return;
  }
  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    const start = m && m[1] ? parseInt(m[1], 10) : 0;
    const end = m && m[2] ? parseInt(m[2], 10) : buf.length - 1;
    res.writeHead(206, {
      "content-type": type,
      "content-range": `bytes ${start}-${end}/${buf.length}`,
      "accept-ranges": "bytes",
      "content-length": end - start + 1,
    });
    res.end(buf.subarray(start, end + 1));
    return;
  }
  res.writeHead(200, { "content-type": type, "cache-control": "no-cache", "accept-ranges": "bytes" });
  res.end(buf);
}

/// Minimal, traversal-safe static file server for the built web workspace, with SPA fallback to
/// index.html (so `/?tool=terminal` and any client route resolve). No deps — plain node http/fs.
function serveStatic(req: IncomingMessage, res: ServerResponse, webappDir: string | null): void {
  if (!webappDir) {
    res.writeHead(503, { "content-type": "text/plain" });
    res.end("Melon web workspace not built (run pnpm build).");
    return;
  }
  // Strip the query string, decode, and normalize; reject anything that escapes the root.
  let pathname = "/";
  try {
    pathname = decodeURIComponent((req.url ?? "/").split("?")[0] ?? "/");
  } catch {
    pathname = "/";
  }
  const rel = normalize(pathname).replace(/^(\.\.[/\\])+/, "");
  let filePath = join(webappDir, rel);
  if (!resolvePath(filePath).startsWith(resolvePath(webappDir))) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  // Directory or missing file → SPA index.html (client-side routing owns the rest).
  if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
    filePath = join(webappDir, "index.html");
  }
  if (!existsSync(filePath)) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }
  const type = MIME[extname(filePath).toLowerCase()] ?? "application/octet-stream";
  // Hashed build assets are immutable; index.html must never be cached so updates take effect.
  const cache = filePath.endsWith("index.html") ? "no-cache" : "public, max-age=31536000, immutable";
  res.writeHead(200, { "content-type": type, "cache-control": cache });
  createReadStream(filePath).pipe(res);
}
