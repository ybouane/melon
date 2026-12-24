/**
 * The state-sync/intents bridge. Carries three traffic classes between Core and the
 * views: typed request/response (intents), Core→view events (state patches), and raw streams
 * (terminal bytes).
 *
 * ONE request handler (`serveHttp`) is driven by THREE transports, all rendering through the small
 * `RespWriter` abstraction so there is a single source of truth for routing + static + stash:
 *   1. **fetch-streaming HTTP** — `POST /__melon/rpc` (request/response), `GET /__melon/events`
 *      (a long-lived newline-delimited-JSON downlink for events + stream data), `POST /__melon/stream`
 *      (client→Core stream input). This is the transport the web workspace uses; it rides any origin
 *      INCLUDING the portless `melon://` custom scheme (which cannot host a WebSocket).
 *   2. **unix-domain-socket framing** — the engine's `melon://` URLLoaderFactory speaks a tiny
 *      length-prefixed protocol to this (see `serveFramedConn`) so the packaged app needs NO TCP port.
 *   3. legacy **WebSocket** carrying the same frames, kept for the native Swift shell's RPC client
 *      during the no-port transition.
 */
import { isNamedPipe } from "../platform.js";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createConnection, createServer as createNetServer, type Server as NetServer, type Socket } from "node:net";
import { chmodSync, createReadStream, existsSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { open as openFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, normalize, resolve as resolvePath, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, randomUUID } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import {
  RpcError,
  type ClientFrame,
  type RpcMethods,
  type RpcErrorBody,
  type RpcErrorCode,
  type ServerFrame,
} from "@melon/rpc-protocol";
import { eventAllowed, streamAllowed, toolFromOrigin } from "../capabilities.js";
import { authorize } from "../remote/authz.js";
import type { CoreContext } from "../ctx.js";
import type { Router } from "../router.js";
import { logDebug } from "../log.js";
import { CallBudget } from "./callBudget.js";
import { parseByteRange, tcpDenial, unixOriginDenial } from "./guard.js";
import { SUBSCRIBER_ID, THREAD_EVENTS } from "../agents/subscriptions.js";

export interface SyncServer {
  port: number;
  socketPath?: string;
  close(): Promise<void>;
}

/// A transport-neutral response surface. `serveHttp` calls these; each transport implements them.
interface RespWriter {
  ended: boolean;
  head(status: number, headers: Record<string, string | number>): void;
  write(chunk: Buffer): void;
  end(): void;
  /// Invoked when the peer disconnects (so long-lived responses, e.g. the event downlink, clean up).
  onClose(cb: () => void): void;
  /// Resolves once what was written has been taken by the peer (a big file isn't read ahead of its reader).
  drained?(): Promise<void>;
  /** Bytes written that the peer hasn't taken yet. */
  pending?(): number;
  /** Drop the connection without waiting for them. */
  abort?(): void;
}

/** What the shell says about a page (engine-relayed, so the page can't set it): the Space its tab is in, its theme. */
export interface PageContext {
  spaceId?: string;
  theme?: "light" | "dark";
}

/** The relayed context, kept to what's known and well-formed. */
export function pageContext(raw: string | undefined): PageContext | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    const out: PageContext = {};
    if (typeof o.spaceId === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(o.spaceId)) out.spaceId = o.spaceId;
    if (o.theme === "light" || o.theme === "dark") out.theme = o.theme;
    return out;
  } catch {
    return null;
  }
}

/** The page with its context set before its own scripts run (`window.__melonContext`, and the theme on <html>). */
export function injectPageContext(html: string, ctx: PageContext, nonce?: string): string {
  const json = JSON.stringify(ctx).replace(/</g, "\\u003c");
  const theme = ctx.theme ? `document.documentElement.dataset.theme=${JSON.stringify(ctx.theme)};` : "";
  const tag = `<script${nonce ? ` nonce="${nonce}"` : ""}>window.__melonContext=Object.freeze(${json});${theme}</script>`;
  const at = html.search(/<head[^>]*>/i);
  if (at < 0) return tag + html;
  const end = html.indexOf(">", at) + 1;
  return html.slice(0, end) + tag + html.slice(end);
}

/**
 * The tool pages' Content-Security-Policy: scripts only from the page's own origin (its built bundle), Monaco's
 * workers (blob:), WebAssembly, and the one inline script the Core writes (by nonce). An injection bug in a tool page
 * then can't run script, load a plugin, re-point relative URLs or send a form (to the Core, or to another tool). Styles,
 * images and frames are left alone (tools show remote images, inline styles and sandboxed previews). `melon://` resources bypass a page's CSP in the engine,
 * so this guards against inline and foreign script, which is what an injection would use.
 */
export function toolPageCsp(nonce?: string): string {
  return [`script-src 'self' blob: 'wasm-unsafe-eval'${nonce ? ` 'nonce-${nonce}'` : ""}`, "object-src 'none'", "base-uri 'none'", "form-action 'none'"].join("; ");
}

/**
 * The HTML preview's frame (`html-sandbox.html`, shown in a sandboxed iframe): an untrusted page may draw itself, with
 * its inline scripts and styles and remote images, fonts and media, but can't call out: no fetch / XHR / WebSocket,
 * frames, objects, workers or form posts, and no remote scripts. Its own header, since a frame made from a string
 * would inherit the tool page's policy above (which allows no inline script).
 */
export const HTML_PREVIEW_CSP = [
  "default-src 'none'", "script-src 'unsafe-inline' 'unsafe-eval'", "style-src 'unsafe-inline' https: data:",
  "img-src https: http: data: blob:", "font-src https: http: data:", "media-src https: http: data: blob:",
  "connect-src 'none'", "frame-src 'none'", "object-src 'none'", "worker-src 'none'", "form-action 'none'",
].join("; ");

const isJson = (type: string | undefined): boolean => /^application\/json\s*(;|$)/i.test(type ?? "");

/// Cross-origin headers so the Vite dev host (http://localhost:5173) can reach a Core on :8787.
/// Harmless for the same-origin engine/`melon://` case. No credentials are used.
const CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type",
};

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

/// Limits. RPC/stream bodies are small JSON (64MB is generous); the screenshot/clip stash endpoints carry
/// real media, so they keep the large cap. Read timeouts stop a stalled/slow-loris client from pinning a socket.
export const RPC_BODY_CAP = 64 * 1024 * 1024;
export const MEDIA_BODY_CAP = 512 * 1024 * 1024;
/** A downlink this far behind has stopped reading. */
const STALLED_BYTES = 32 * 1024 * 1024;
const bodyIdleMs = (): number => Number(process.env.MELON_RPC_BODY_IDLE_MS) || 30_000;
const bodyTotalMs = (): number => Number(process.env.MELON_RPC_BODY_TOTAL_MS) || 5 * 60_000;

/** Raised by body reading; `status` is the HTTP status to answer with and `code` the typed RPC error code. */
export class BodyError extends Error {
  constructor(
    readonly status: 408 | 413,
    readonly code: RpcErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/// Read an http.IncomingMessage body fully, capped, with an idle (no bytes) and a total timeout.
/// Rejects with a BodyError past the cap or on timeout (the caller answers, then closes the connection).
export function readBody(
  req: IncomingMessage,
  cap = MEDIA_BODY_CAP,
  idleMs = bodyIdleMs(),
  totalMs = bodyTotalMs(),
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > cap) {
      reject(new BodyError(413, "invalid_params", "request body too large"));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    let idle: ReturnType<typeof setTimeout>;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(idle);
      clearTimeout(total);
      fn();
    };
    // Don't destroy the socket here: the caller needs it to deliver the typed 408/413 before closing.
    const fail = (e: BodyError) => finish(() => reject(e));
    const arm = () => {
      clearTimeout(idle);
      idle = setTimeout(() => fail(new BodyError(408, "deadline_exceeded", "request body read timed out")), idleMs);
    };
    const total = setTimeout(
      () => fail(new BodyError(408, "deadline_exceeded", "request body read timed out")),
      totalMs,
    );
    arm();
    req.on("data", (c: Buffer) => {
      if (settled) return; // rejected: discard the rest while the error response goes out
      size += c.length;
      if (size > cap) fail(new BodyError(413, "invalid_params", "request body too large"));
      else {
        chunks.push(c);
        arm();
      }
    });
    req.on("end", () => finish(() => resolve(Buffer.concat(chunks))));
    req.on("error", (e) => finish(() => reject(e)));
  });
}

/// Map any thrown value to the typed wire error body (RpcError keeps its code; everything else is "internal").
export function toErrorBody(err: unknown): RpcErrorBody {
  if (err instanceof RpcError)
    return { message: err.message, code: err.code, retryable: err.retryable, details: err.details };
  const e = err as Error;
  // Where in the Core it broke is for the log, not for the page that asked.
  logDebug("rpc", "a call failed", e);
  return { message: e?.message ?? String(err), code: "internal", retryable: false };
}

/// Resolve the built web workspace (apps/browser-chrome/dist). MELON_WEBAPP_DIR overrides it (the
/// packaged .app sets it to the bundled copy); otherwise it's found relative to the Core's location
/// in the monorepo. Returns null when no build exists.
function resolveWebappDir(): string | null {
  const override = process.env.MELON_WEBAPP_DIR;
  if (override && existsSync(join(override, "index.html"))) return override;
  // core/dist/sync/server.js → up to the repo root, then apps/browser-chrome/dist.
  const here = fileURLToPath(import.meta.url);
  const root = resolvePath(here, "../../../../");
  const candidate = join(root, "apps", "browser-chrome", "dist");
  return existsSync(join(candidate, "index.html")) ? candidate : null;
}

/** Does a server answer on the unix socket `path`? (A stale file from a crashed run doesn't.) */
function socketAnswers(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createConnection(path);
    const done = (v: boolean) => {
      s.destroy();
      resolve(v);
    };
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
    setTimeout(() => done(false), 1000).unref?.();
  });
}

export async function startSyncServer(
  ctx: CoreContext,
  router: Router,
  port: number,
  socketPath: string | undefined = process.env.MELON_SOCK || undefined,
): Promise<SyncServer> {
  const webappDir = resolveWebappDir();

  // Transient capture stash: the native shell POSTs a captured PNG to /shot (or a recorded video to
  // /clip) → id, then opens the studio (?tool=screenshot&shot=<id> / ?tool=videostudio&clip=<id>),
  // which GETs /shot/<id> (or /clip/<id>). In-memory, capped (FIFO).
  const shots = new Map<string, Buffer>();
  const clips = new Map<string, Buffer>();
  /** Recordings served from their file on this Mac (the shell names the file instead of sending it): a long screen
   *  recording is hundreds of MB, and sending it over the socket into memory never finished. */
  const clipFiles = new Map<string, { path: string; size: number }>();
  const STASH_CAP = 16;
  const STASH_BYTES_CAP = 1024 * 1024 * 1024; // total across both stashes (16 x 512MB would be 8GB of RAM)

  // Core → view downlink sinks: every open `GET /__melon/events` response (one per tool tab). Bus
  // events and raw stream frames fan out to all of them plus any legacy WebSocket; the client filters
  // by streamId/event locally (matching the old broadcast model).
  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set<WebSocket>();
  const eventSinks = new Set<RespWriter>();
  /** Downlink → the subscriber id it opened with (`GET /__melon/events?sub=<id>`): agent thread frames go only to the
   *  downlinks subscribed to that thread (docs/AGENT-SESSIONS.md §11.1). */
  const sinkSub = new Map<RespWriter, string>();
  /** Downlink → the tool page that opened it (null: the trusted shell or chrome UI). What it may see is filtered by
   *  that tool's capabilities (`eventAllowed`, `streamAllowed`). */
  const sinkTool = new Map<RespWriter, string | null>();
  const subs = ctx.runtime.agentSubs;
  const budget = new CallBudget();
  /** Terminal → the downlinks showing it, from their `pty.create` / `pty.attach` calls: its output goes to those, not to
   *  every open tool. One nobody claimed yet (it printed before its call was answered) goes to all, so none is lost. */
  const viewers = new Map<string, Set<string>>();
  const noteViewer = (method: unknown, params: unknown, result: unknown): void => {
    if (method !== "pty.create" && method !== "pty.attach") return;
    const sub = (params as { sub?: unknown } | undefined)?.sub;
    const id = (result as { id?: unknown } | undefined)?.id;
    if (typeof sub !== "string" || !SUBSCRIBER_ID.test(sub) || typeof id !== "string") return;
    const set = viewers.get(id) ?? new Set();
    viewers.set(id, set.add(sub));
  };
  /** Downlinks that take events only (the native shell shows no terminal output). */
  const eventsOnly = new Set<RespWriter>();

  function broadcast(frame: ServerFrame): void {
    const json = JSON.stringify(frame);
    const scoped = frame.t === "evt" && THREAD_EVENTS.has(frame.event);
    if (!scoped)
      for (const ws of clients) {
        if (ws.readyState === ws.OPEN) ws.send(json);
      }
    const line = Buffer.from(json + "\n", "utf8");
    const shown = frame.t === "evt" ? undefined : viewers.get((frame as { streamId: string }).streamId);
    if (frame.t === "stream.close") viewers.delete(frame.streamId);
    for (const sink of eventSinks) {
      if (sink.ended) {
        eventSinks.delete(sink);
        continue;
      }
      if (scoped && !subs.wants(sinkSub.get(sink), frame.event, frame.payload)) continue;
      if (frame.t !== "evt") {
        const sub = sinkSub.get(sink);
        if (eventsOnly.has(sink) || (shown && sub && !shown.has(sub))) continue;
        // A page that stopped reading (it hung) while its terminal prints on would fill the Core's memory. Cut off, it
        // connects again when it can and repaints from the scrollback.
        if ((sink.pending?.() ?? 0) > STALLED_BYTES) {
          sink.abort?.();
          eventSinks.delete(sink);
          continue;
        }
      }
      const tool = sinkTool.get(sink) ?? null;
      if (tool && (frame.t === "evt" ? !eventAllowed(tool, frame.event) : !streamAllowed(tool))) continue;
      try {
        sink.write(line);
      } catch {
        eventSinks.delete(sink);
      }
    }
  }

  // Core → view: events from the bus and raw streams both fan out to every connected sink.
  ctx.bus.subscribe((event, payload) => broadcast({ t: "evt", event, payload } as ServerFrame));
  ctx.streamOut = (frame) => broadcast(frame);

  function stashBuf(body: Buffer, store: Map<string, Buffer>, cap: number): string {
    const id = randomUUID();
    store.set(id, body);
    const total = (): number => {
      let n = 0;
      for (const b of shots.values()) n += b.length;
      for (const b of clips.values()) n += b.length;
      return n;
    };
    while (store.size > cap || (store.size > 1 && total() > STASH_BYTES_CAP)) {
      const oldest = store.keys().next().value;
      if (oldest === undefined) break;
      store.delete(oldest);
    }
    return id;
  }

  /** A recording from its file, in pieces (ranges, as the media stack asks for them), never all in memory. */
  async function serveClipFile(f: { path: string; size: number }, range: string | undefined, w: RespWriter): Promise<void> {
    let start = 0,
      end = f.size - 1;
    if (range) {
      const r = parseByteRange(range, f.size);
      if (!r) {
        w.head(416, { ...CORS, "content-range": `bytes */${f.size}` });
        w.end();
        return;
      }
      start = r.start;
      end = r.end;
    }
    let fh;
    try {
      fh = await openFile(f.path, "r");
    } catch {
      w.head(404, {});
      w.end();
      return;
    }
    let gone = false;
    w.onClose(() => (gone = true));
    try {
      w.head(range ? 206 : 200, {
        ...CORS,
        "content-type": /\.mov$/i.test(f.path) ? "video/quicktime" : /\.webm$/i.test(f.path) ? "video/webm" : "video/mp4",
        "cache-control": "no-cache",
        "accept-ranges": "bytes",
        "content-length": String(end - start + 1),
        ...(range ? { "content-range": `bytes ${start}-${end}/${f.size}` } : {}),
      });
      const chunk = Buffer.alloc(1 << 20);
      for (let pos = start; pos <= end && !gone && !w.ended; ) {
        const { bytesRead } = await fh.read(chunk, 0, Math.min(chunk.length, end - pos + 1), pos);
        if (!bytesRead) break;
        w.write(Buffer.from(chunk.subarray(0, bytesRead)));
        pos += bytesRead;
      }
    } finally {
      await fh.close().catch(() => {});
      if (!w.ended) w.end();
    }
  }

  function serveStash(
    url: string,
    prefix: string,
    store: Map<string, Buffer>,
    type: string,
    range: string | undefined,
    w: RespWriter,
  ): void {
    const id = url.slice(prefix.length).split("?")[0] ?? "";
    const buf = store.get(id);
    if (!buf) {
      w.head(404, {});
      w.end();
      return;
    }
    if (range) {
      const r = parseByteRange(range, buf.length);
      if (!r) {
        w.head(416, { ...CORS, "content-range": `bytes */${buf.length}` });
        w.end();
        return;
      }
      w.head(206, {
        ...CORS,
        "content-type": type,
        "content-range": `bytes ${r.start}-${r.end}/${buf.length}`,
        "accept-ranges": "bytes",
        "content-length": String(r.end - r.start + 1),
      });
      w.write(buf.subarray(r.start, r.end + 1));
      w.end();
      return;
    }
    // Content-Length is REQUIRED so the media stack can size a non-fast-start MP4 (moov at the end) and
    // range-seek to it; CORS so a crossOrigin <video>/<img> (used for canvas thumbnails) isn't blocked.
    w.head(200, {
      ...CORS,
      "content-type": type,
      "cache-control": "no-cache",
      "accept-ranges": "bytes",
      "content-length": String(buf.length),
    });
    w.write(buf);
    w.end();
  }

  /// Stream the built workspace file for `url`, SPA-falling-back to index.html. Traversal-safe.
  function serveStatic(url: string, w: RespWriter, context?: PageContext | null): void {
    if (!webappDir) {
      w.head(503, { "content-type": "text/plain" });
      w.write(Buffer.from("Melon web workspace not built (run pnpm build)."));
      w.end();
      return;
    }
    let pathname = "/";
    try {
      pathname = decodeURIComponent(url.split("?")[0] ?? "/");
    } catch {
      pathname = "/";
    }
    const rel = normalize(pathname).replace(/^(\.\.[/\\])+/, "");
    let filePath = join(webappDir, rel);
    // Inside the web root itself: with a separator, so a sibling folder sharing its name's start ("dist-old") isn't.
    const root = resolvePath(webappDir);
    const target = resolvePath(filePath);
    if (target !== root && !target.startsWith(root.endsWith(sep) ? root : root + sep)) {
      w.head(403, {});
      w.write(Buffer.from("Forbidden"));
      w.end();
      return;
    }
    if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
      filePath = join(webappDir, "index.html");
    }
    if (!existsSync(filePath)) {
      w.head(404, {});
      w.write(Buffer.from("Not found"));
      w.end();
      return;
    }
    // The page's context goes into the page itself, before any of its scripts: a tool page reads its Space from it.
    if (context && filePath.endsWith("index.html")) {
      let html: string;
      try {
        html = readFileSync(filePath, "utf8");
      } catch {
        html = "";
      }
      const nonce = randomBytes(16).toString("base64");
      w.head(200, { "content-type": MIME[".html"]!, "cache-control": "no-store", "content-security-policy": toolPageCsp(nonce) });
      w.write(Buffer.from(injectPageContext(html, context, nonce)));
      w.end();
      return;
    }
    const type = MIME[extname(filePath).toLowerCase()] ?? "application/octet-stream";
    // Hashed build assets are immutable; index.html must never be cached so updates take effect.
    const cache = filePath.endsWith("index.html") ? "no-cache" : "public, max-age=31536000, immutable";
    w.head(200, { "content-type": type, "cache-control": cache, ...(filePath.endsWith("index.html") ? { "content-security-policy": toolPageCsp() } : {}), ...(filePath.endsWith("html-sandbox.html") ? { "content-security-policy": HTML_PREVIEW_CSP, "cache-control": "no-cache" } : {}) });
    const stream = createReadStream(filePath);
    stream.on("data", (c) => w.write(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    stream.on("end", () => w.end());
    stream.on("error", () => w.end());
    w.onClose(() => stream.destroy());
  }

  function deny403(w: RespWriter, why: string): void {
    w.head(403, { "content-type": "application/json" }); // deliberately no CORS headers: a foreign page can't read it
    w.write(
      Buffer.from(JSON.stringify({ ok: false, error: { message: why, code: "permission_denied", retryable: false } })),
    );
    w.end();
  }

  /// The single request handler shared by all transports. `url` includes the query string; `headers`
  /// keys are lowercased; `body` is the fully-read request body (empty for GET).
  async function serveHttp(
    method: string,
    url: string,
    headers: Record<string, string>,
    body: Buffer,
    w: RespWriter,
    via: "tcp" | "unix" = "unix",
  ): Promise<void> {
    const path = url.split("?")[0] ?? "/";

    // Transport guards (guard.ts): the dev TCP port must refuse foreign web pages (CORS/DNS-rebinding);
    // the unix transport must refuse non-melon:// initiators instead of treating them as the trusted shell.
    if (via === "tcp") {
      delete headers["x-melon-origin"]; // identity is only ever relayed out-of-band by the engine
      delete headers["x-melon-context"];
      const denied = tcpDenial(headers);
      if (denied) return deny403(w, denied);
    } else if (/^\/(__melon|shot|clip|models)(\/|$)/.test(path)) {
      const denied = unixOriginDenial(headers["x-melon-origin"]);
      if (denied) return deny403(w, denied);
    }

    if (method === "OPTIONS" && path.startsWith("/__melon/")) {
      w.head(204, CORS);
      w.end();
      return;
    }

    // Melon's MCP server (docs/AGENT-SESSIONS.md §14): for local processes (the melon-mcp bridge), never for a page
    // the engine relays (any origin at all), and identified by its bearer token, not by the trusted-shell rule.
    if (path === "/mcp" || path.startsWith("/mcp/")) {
      const mcp = ctx.runtime.mcp;
      if (!mcp || (via === "unix" && headers["x-melon-origin"])) return deny403(w, "not available");
      if (body.length > 8 * 1024 * 1024) {
        w.head(413, { "content-type": "application/json" });
        w.write(Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "request too large" } })));
        w.end();
        return;
      }
      const r = await mcp.handleHttp(method, url, headers, body);
      w.head(r.status, r.headers);
      w.write(r.body);
      w.end();
      return;
    }

    // Calls and terminal input are JSON and say so. A form can't: its text/plain body can read as JSON, and the engine
    // would vouch for the page it came from.
    if ((path === "/__melon/rpc" || path === "/__melon/stream") && method === "POST" && !isJson(headers["content-type"])) {
      w.head(415, { "content-type": "application/json" });
      w.write(Buffer.from(JSON.stringify({ ok: false, error: { message: "expected application/json", code: "invalid_params", retryable: false } })));
      w.end();
      return;
    }

    if (path === "/__melon/rpc" && method === "POST") {
      try {
        let parsed: { method?: unknown; params?: unknown };
        try {
          parsed = JSON.parse(body.toString("utf8") || "{}");
        } catch {
          w.head(400, { "content-type": "application/json", ...CORS });
          w.write(
            Buffer.from(
              JSON.stringify({
                ok: false,
                error: { message: "malformed JSON request body", code: "invalid_params", retryable: false },
              }),
            ),
          );
          w.end();
          return;
        }
        const { method: rpcMethod, params } = parsed as { method: keyof RpcMethods; params: never };
        // Capability gating: restrict each workspace tool to the methods it needs, derived
        // from the engine-relayed `x-melon-origin` (the requesting page's UNFORGEABLE origin — e.g.
        // melon://terminal). Falls back to the forgeable Referer for the dev/TCP transport, which has no
        // engine relay. Trusted callers (native shell / full chrome UI, no tool identity) are unrestricted.
        const callerTool = toolFromOrigin(headers["x-melon-origin"], headers["referer"] ?? headers["Referer"]);
        try {
          // The SAME authorization layer the remote HTTP/WS transport uses (remote/authz.ts).
          authorize({ kind: "local", tool: callerTool }, rpcMethod);
        } catch (denied) {
          w.head(200, { "content-type": "application/json", ...CORS });
          w.write(
            Buffer.from(
              JSON.stringify({
                ok: false,
                error: { message: (denied as Error).message, code: "permission_denied", retryable: false },
              }),
            ),
          );
          w.end();
          return;
        }
        try {
          if (callerTool && !budget.take(callerTool)) throw new RpcError("rate_limited", "this tool is asking too much at once; try again in a few seconds");
          let p = params as unknown;
          if ((rpcMethod === "pty.create" || rpcMethod === "pty.attach") && p && typeof p === "object" && "sub" in p) {
            const { sub: _sub, ...rest } = p as Record<string, unknown>; // for `noteViewer`, not for the terminal's machine
            p = rest;
          }
          if (typeof rpcMethod === "string" && rpcMethod.startsWith("agents.") && p && typeof p === "object") {
            // Who sent it (receipts, MCP rules): set here, never taken from the client.
            p = { ...(p as object), __client: `pane:${callerTool ?? "app"}` };
            const sub = (p as { subscriberId?: unknown }).subscriberId;
            if (typeof sub === "string" && SUBSCRIBER_ID.test(sub)) {
              subs.noteCall(sub, rpcMethod, p as Record<string, unknown>);
              // Another downlink still follows the thread: nothing to tell the machine that runs it.
              const tid = (p as { threadId?: unknown }).threadId;
              if ((rpcMethod === "agents.unsubscribe" || rpcMethod === "agents.unfollow") && typeof tid === "string" && subs.wanted(tid, sub)) {
                w.head(200, { "content-type": "application/json", ...CORS });
                w.write(Buffer.from(JSON.stringify({ ok: true, result: null })));
                w.end();
                return;
              }
            }
          }
          const result = await router.dispatch(rpcMethod, p as never);
          noteViewer(rpcMethod, params, result);
          w.head(200, { "content-type": "application/json", ...CORS });
          w.write(Buffer.from(JSON.stringify({ ok: true, result })));
        } catch (err) {
          w.head(200, { "content-type": "application/json", ...CORS });
          w.write(Buffer.from(JSON.stringify({ ok: false, error: toErrorBody(err) })));
        }
        w.end();
      } catch {
        w.head(400, CORS);
        w.end();
      }
      return;
    }

    // A Space file as a browser download (fs.downloadLink): streamed in pieces with its name, so Chromium's download
    // manager (and the person's "ask where to save" setting) handles it like any other download.
    if (path.startsWith("/__melon/dl/") && method === "GET") {
      const file = ctx.runtime.fileDownload?.(path.slice("/__melon/dl/".length));
      if (!file) {
        w.head(404, { "content-type": "text/plain", ...CORS });
        w.write(Buffer.from("This download link has expired; start it again."));
        w.end();
        return;
      }
      const ascii = file.name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
      w.head(200, {
        "content-type": "application/octet-stream",
        "content-length": file.size,
        "content-disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
        "cache-control": "no-store",
        ...CORS,
      });
      let closed = false;
      w.onClose(() => (closed = true));
      try {
        for (let off = 0; off < file.size && !closed; ) {
          const chunk = await file.read(off, Math.min(1024 * 1024, file.size - off));
          if (!chunk.length) break;
          w.write(chunk);
          off += chunk.length;
          await w.drained?.();
        }
      } catch (e) {
        logDebug("sync", "file download interrupted", e);
      }
      w.end();
      return;
    }

    if (path === "/__melon/events" && method === "GET") {
      w.head(200, {
        "content-type": "application/x-ndjson; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
        ...CORS,
      });
      w.write(Buffer.from("\n")); // flush headers / open the stream immediately
      sinkTool.set(w, toolFromOrigin(headers["x-melon-origin"], headers["referer"] ?? headers["Referer"]));
      eventSinks.add(w);
      let sub: string | null = null;
      try {
        const q = new URL(url, "http://x").searchParams;
        sub = q.get("sub");
        if (q.get("streams") === "0") eventsOnly.add(w);
      } catch {
        /* no subscriber id */
      }
      if (sub && SUBSCRIBER_ID.test(sub)) sinkSub.set(w, sub);
      // A periodic newline keeps the connection alive and surfaces a dead peer as a write error.
      const heartbeat = setInterval(() => {
        if (!w.ended) {
          try {
            w.write(Buffer.from("\n"));
          } catch {
            /* cleanup below */
          }
        }
      }, 25_000);
      w.onClose(() => {
        clearInterval(heartbeat);
        eventSinks.delete(w);
        sinkTool.delete(w);
        eventsOnly.delete(w);
        const id = sinkSub.get(w);
        sinkSub.delete(w);
        // The tab went away: forget what it followed (unless another downlink reuses the id).
        if (id && ![...sinkSub.values()].includes(id)) subs.drop(id);
      });
      return;
    }

    if (path === "/__melon/stream" && method === "POST") {
      try {
        // Typing into a terminal: only a tool that may run terminals (any page of another tool is refused).
        if (!streamAllowed(toolFromOrigin(headers["x-melon-origin"], headers["referer"] ?? headers["Referer"])))
          return deny403(w, "not allowed for this tool");
        const msg = JSON.parse(body.toString("utf8") || "{}") as { streamId: string; data?: string; close?: boolean };
        if (msg.close) router.routeStreamClose(msg.streamId);
        else router.routeStreamData(msg.streamId, msg.data ?? "");
        w.head(204, CORS);
        w.end();
      } catch {
        w.head(400, CORS);
        w.end();
      }
      return;
    }

    if (path === "/shot" && method === "POST") {
      w.head(200, { "content-type": "application/json" });
      w.write(Buffer.from(JSON.stringify({ id: stashBuf(body, shots, STASH_CAP) })));
      w.end();
      return;
    }
    if (path.startsWith("/shot/") && method === "GET")
      return serveStash(url, "/shot/", shots, "image/png", headers["range"], w);
    if (path === "/clip" && method === "POST" && String(headers["content-type"] ?? "").startsWith("application/json")) {
      // Only the shell names a file (a tool page could otherwise read any video on the Mac), and only a video.
      if (headers["x-melon-origin"]) return deny403(w, "only the app can name a recording file");
      let file = "";
      let pending = false;
      try {
        const o = JSON.parse(body.toString("utf8")) as { path?: unknown; pending?: unknown };
        file = String(o.path ?? "");
        pending = o.pending === true;
      } catch {
        /* not JSON */
      }
      // `pending`: a file the app is still making (the camera without its background). Its address is given out now and
      // answers 404 until the file is there (the app moves it into place complete).
      const video = /\.(mp4|mov|m4v|webm)$/i.test(file) && isAbsolute(file);
      const st = video && existsSync(file) ? statSync(file) : null;
      if (pending && video && !st && existsSync(dirname(file))) {
        const id = randomUUID();
        clipFiles.set(id, { path: file, size: -1 });
        while (clipFiles.size > STASH_CAP) clipFiles.delete(clipFiles.keys().next().value!);
        w.head(200, { "content-type": "application/json" });
        w.write(Buffer.from(JSON.stringify({ id })));
        w.end();
        return;
      }
      if (!st?.isFile()) {
        w.head(400, { "content-type": "application/json" });
        w.write(Buffer.from(JSON.stringify({ error: "no such recording" })));
        w.end();
        return;
      }
      const id = randomUUID();
      clipFiles.set(id, { path: file, size: st.size });
      while (clipFiles.size > STASH_CAP) clipFiles.delete(clipFiles.keys().next().value!);
      w.head(200, { "content-type": "application/json" });
      w.write(Buffer.from(JSON.stringify({ id })));
      w.end();
      return;
    }
    if (path.startsWith("/models/") && method === "GET") {
      // A downloaded model file (speech / text recognition), for the Studio pages: `/models/<id>/<path>`.
      const rest = decodeURIComponent(path.slice("/models/".length));
      const slash = rest.indexOf("/");
      const file = slash > 0 ? ctx.runtime.models?.filePath(rest.slice(0, slash), rest.slice(slash + 1)) : null;
      if (!file) {
        w.head(404, { "content-type": "application/json", "cache-control": "no-store" });
        w.write(Buffer.from(JSON.stringify({ error: "not downloaded" })));
        w.end();
        return;
      }
      const ext = extname(file).toLowerCase();
      const type =
        ext === ".wasm" ? "application/wasm" : ext === ".mjs" || ext === ".js" ? "text/javascript" : ext === ".json" ? "application/json" : ext === ".gz" ? "application/gzip" : "application/octet-stream";
      w.head(200, { "content-type": type, "content-length": String(statSync(file).size), "cache-control": "no-cache" });
      const stream = createReadStream(file);
      stream.on("data", (c) => w.write(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      stream.on("end", () => w.end());
      stream.on("error", () => w.end());
      w.onClose(() => stream.destroy());
      return;
    }
    if (path.startsWith("/clip/") && method === "GET" && clipFiles.has(url.slice(6).split("?")[0] ?? "")) {
      const id = url.slice(6).split("?")[0]!;
      const f = clipFiles.get(id)!;
      if (f.size < 0) {
        // Still being made.
        const st = existsSync(f.path) ? statSync(f.path) : null;
        if (!st?.isFile()) {
          w.head(404, { ...CORS, "content-type": "application/json", "cache-control": "no-store" });
          w.write(Buffer.from(JSON.stringify({ error: "not ready" })));
          w.end();
          return;
        }
        f.size = st.size;
      }
      void serveClipFile(f, headers["range"], w);
      return;
    }
    if (path === "/clip" && method === "POST") {
      w.head(200, { "content-type": "application/json" });
      w.write(Buffer.from(JSON.stringify({ id: stashBuf(body, clips, STASH_CAP) })));
      w.end();
      return;
    }
    if (path.startsWith("/clip/") && method === "GET")
      return serveStash(url, "/clip/", clips, "video/mp4", headers["range"], w);

    serveStatic(url, w, pageContext(headers["x-melon-context"]));
  }

  // ── Transport 1+3: the TCP HTTP listener (also upgrades to the legacy WebSocket) ───────────────
  const httpServer = createServer((req, res) => {
    const method = req.method ?? "GET";
    const url = req.url ?? "/";
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(",") : (v ?? "");
    const w = makeHttpWriter(res);
    if (method === "POST" || method === "PUT") {
      const path = url.split("?")[0] ?? "/";
      const cap = path === "/__melon/rpc" || path === "/__melon/stream" ? RPC_BODY_CAP : MEDIA_BODY_CAP;
      readBody(req, cap)
        .then((body) => serveHttp(method, url, headers, body, w, "tcp"))
        .catch((err) => {
          if (w.ended) return;
          const be = err instanceof BodyError ? err : null;
          w.head(be?.status ?? 400, { "content-type": "application/json", connection: "close", ...CORS });
          w.write(
            Buffer.from(
              JSON.stringify({
                ok: false,
                error: {
                  message: be?.message ?? "bad request",
                  code: be?.code ?? "invalid_params",
                  retryable: be?.code === "deadline_exceeded",
                },
              }),
            ),
          );
          w.end();
          if (be) req.socket.end(); // stop a runaway upload once the typed error is flushed
        });
    } else {
      void serveHttp(method, url, headers, Buffer.alloc(0), w, "tcp");
    }
  });

  httpServer.on("upgrade", (req, socket, head) => {
    // Cross-site WebSocket hijacking / DNS rebinding: the legacy WS carries un-gated RPC (see guard.ts).
    if (tcpDenial(req.headers)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });
  wss.on("connection", (ws) => {
    clients.add(ws);
    ws.on("message", (raw) => void handleWsMessage(ws, raw.toString()));
    ws.on("close", () => clients.delete(ws));
    ws.on("error", () => clients.delete(ws));
  });

  async function handleWsMessage(ws: WebSocket, text: string): Promise<void> {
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
          sendWs(ws, { t: "res", id: frame.id, ok: true, result });
        } catch (err) {
          const e = err as Error;
          sendWs(ws, { t: "res", id: frame.id, ok: false, error: toErrorBody(e) });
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
        break;
    }
  }

  function sendWs(ws: WebSocket, frame: ServerFrame): void {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
  }

  // ── Transport 2: the unix-domain-socket framing server (portless — the engine's melon:// factory) ─
  // Per connection, ONE request: [u32 headLen][head JSON {method,url,headers,bodyLen}][body bytes].
  // Response: [u32 headLen][head JSON {status,headers}] then a sequence of [u32 len][bytes] body
  // chunks; a [u32 0] frame terminates the body (finite responses close the socket; the event
  // downlink streams chunks until the peer disconnects).
  let framingServer: NetServer | null = null;
  /** The socket file this Core made (its inode): only that one is ever removed or replaced by it. */
  let ownInode: number | null = null;
  // A socket another live Melon answers on is never taken over: a second copy (a test build started from a terminal
  // that inherited MELON_SOCK) removed the running Melon's socket and every tool tab of it lost its Core for hours.
  // (An old Core of the same app exiting during a relaunch gets a few seconds to go.)
  const pipe = !!socketPath && isNamedPipe(socketPath);
  const taken = async (path: string): Promise<boolean> => (pipe || existsSync(path)) && (await socketAnswers(path));
  for (let i = 0; socketPath && i < 10 && (await taken(socketPath)); i++) await new Promise((r) => setTimeout(r, 500));
  if (socketPath && (await taken(socketPath)))
    throw new Error(`another Melon is serving ${socketPath}; not taking it over (start with its own MELON_SOCK)`);
  const listenFraming = (): void => {
    if (!socketPath) return;
    try {
      if (!pipe && existsSync(socketPath)) unlinkSync(socketPath);
    } catch (e) {
      logDebug("sync", "could not remove stale socket", e);
    }
    framingServer = createNetServer((sock) =>
      serveFramedConn(sock, (m, u, h, b, w) => serveHttp(m, u, h, b, w, "unix")),
    );
    framingServer.on("error", (e) => console.error("[melon-service] framing server error:", e));
    framingServer.listen(socketPath, () => {
      try {
        if (!pipe) chmodSync(socketPath, 0o600); // owner-only: a local peer with no origin is the trusted native shell
        if (!pipe) ownInode = statSync(socketPath).ino;
      } catch (e) {
        logDebug("sync", "could not chmod socket", e);
      }
      ctx.runtime.mcp?.publishEndpoint(socketPath); // where melon-mcp bridges started outside Melon find this Core
    });
  };
  listenFraming();
  // The socket file removed from under this Core (by anything): listen again, so the app's tabs reach it again.
  const socketWatch = socketPath
    ? setInterval(() => {
        if (ownInode === null || !framingServer) return;
        let ino: number | null = null;
        try {
          ino = statSync(socketPath).ino;
        } catch {
          ino = null;
        }
        if (ino === ownInode) return;
        if (ino !== null) return; // another server's socket now: never removed by this Core
        console.error("[melon-service] the socket file was removed; listening again");
        ownInode = null;
        framingServer.close();
        listenFraming();
      }, 5_000)
    : null;
  socketWatch?.unref?.();

  const close = (tcpUp: boolean) => (): Promise<void> =>
    new Promise<void>((res) => {
      for (const sink of eventSinks) sink.end();
      for (const ws of clients) ws.close();
      if (socketWatch) clearInterval(socketWatch);
      (framingServer as NetServer | null)?.close();
      ctx.runtime.mcp?.clearEndpoint();
      if (socketPath) {
        try {
          // Only its own socket file: one another Core put there since is that Core's.
          if (existsSync(socketPath) && statSync(socketPath).ino === ownInode) unlinkSync(socketPath);
        } catch (e) {
          logDebug("sync", "could not remove socket on close", e);
        }
      }
      wss.close(() => (tcpUp ? httpServer.close(() => res()) : res()));
    });

  return new Promise((resolve) => {
    // When a unix socket is configured (the packaged app), serve ONLY over it — no TCP port at all.
    // Without one (dev / Vite), bind the loopback TCP port as before.
    if (socketPath) {
      console.log(`[melon-service] listening on unix socket ${socketPath} (portless; no TCP)`);
      resolve({ port, socketPath, close: close(false) });
    } else {
      httpServer.listen(port, "127.0.0.1", () => {
        resolve({ port, socketPath, close: close(true) });
      });
    }
  });
}

/// RespWriter over a Node http ServerResponse.
function makeHttpWriter(res: ServerResponse): RespWriter {
  const w: RespWriter = {
    ended: false,
    head(status, headers) {
      res.writeHead(status, headers);
    },
    write(chunk) {
      if (!res.writableEnded) {
        try {
          res.write(chunk);
        } catch {
          /* peer gone */
        }
      }
    },
    end() {
      w.ended = true;
      if (!res.writableEnded) res.end();
    },
    onClose(cb) {
      res.on("close", cb);
    },
    pending: () => res.writableLength,
    abort: () => void res.destroy(),
    drained: () => (res.writableNeedDrain && !res.destroyed ? new Promise<void>((r) => { res.once("drain", r); res.once("close", r); }) : Promise.resolve()),
  };
  return w;
}

/// Decode framed requests on a unix-socket connection and render the response back through the same
/// length-prefixed protocol. One request per connection.
function serveFramedConn(
  sock: Socket,
  serve: (method: string, url: string, headers: Record<string, string>, body: Buffer, w: RespWriter) => Promise<void>,
): void {
  const parts: Buffer[] = []; // received and not used yet
  let held = 0;
  let phase: "headlen" | "head" | "body" | "done" = "headlen";
  let headLen = 0;
  let bodyLen = 0;
  let head: { method?: string; url?: string; origin?: string; context?: string; headers?: Record<string, string>; bodyLen?: number } = {};

  const writer: RespWriter = {
    ended: false,
    head(status, headers) {
      const h = Buffer.from(JSON.stringify({ status, headers }), "utf8");
      const len = Buffer.alloc(4);
      len.writeUInt32BE(h.length, 0);
      try {
        sock.write(Buffer.concat([len, h]));
      } catch {
        /* peer gone */
      }
    },
    write(chunk) {
      if (writer.ended || chunk.length === 0) return; // a 0-length frame is the terminator
      const len = Buffer.alloc(4);
      len.writeUInt32BE(chunk.length, 0);
      try {
        sock.write(Buffer.concat([len, chunk]));
      } catch {
        /* peer gone */
      }
    },
    end() {
      if (writer.ended) return;
      writer.ended = true;
      const term = Buffer.alloc(4);
      term.writeUInt32BE(0, 0);
      try {
        sock.write(term);
      } catch {
        /* peer gone */
      }
      sock.end();
    },
    onClose(cb) {
      sock.on("close", cb);
    },
    pending: () => sock.writableLength,
    abort: () => void sock.destroy(),
    drained: () => (sock.writableNeedDrain && !sock.destroyed ? new Promise<void>((r) => { sock.once("drain", r); sock.once("close", r); }) : Promise.resolve()),
  };

  sock.on("error", (e) => {
    logDebug("sync", "framed connection error (close handler cleans up)", e);
  });
  // A peer that stalls before completing its request (head/body) is cut off with a typed 408; once the
  // request is dispatched ("done") the socket may legitimately idle (event downlink), so the timer is ignored.
  sock.setTimeout(bodyIdleMs(), () => {
    if (phase === "done") return;
    writer.head(408, { "content-type": "application/json", ...CORS });
    writer.write(
      Buffer.from(
        JSON.stringify({
          ok: false,
          error: { message: "request read timed out", code: "deadline_exceeded", retryable: true },
        }),
      ),
    );
    writer.end();
    sock.destroy();
  });
  const reject413 = () => {
    writer.head(413, { "content-type": "application/json", ...CORS });
    writer.write(
      Buffer.from(
        JSON.stringify({
          ok: false,
          error: { message: "request body too large", code: "invalid_params", retryable: false },
        }),
      ),
    );
    writer.end();
    sock.destroy();
  };
  sock.on("data", (chunk: Buffer) => {
    // Joined once there is enough for the next part, not on every chunk: that copied a large upload over and over (16 MB
    // held every terminal and agent up for two seconds).
    parts.push(chunk);
    held += chunk.length;
    const need = phase === "headlen" ? 4 : phase === "head" ? headLen : bodyLen;
    if (phase === "done") {
      parts.length = held = 0; // the request is in: nothing more is expected
      return;
    }
    if (held < need) return;
    let acc = parts.length === 1 ? parts[0]! : Buffer.concat(parts);
    parts.length = 0;
    // Whatever this pass doesn't use waits for the next chunk.
    const keep = () => {
      if (acc.length) parts.push(acc);
      held = acc.length;
    };
    for (;;) {
      if (phase === "headlen") {
        if (acc.length < 4) return keep();
        headLen = acc.readUInt32BE(0);
        if (headLen > 1024 * 1024) {
          sock.destroy();
          return;
        } // a request head is a few hundred bytes
        acc = acc.subarray(4);
        phase = "head";
      } else if (phase === "head") {
        if (acc.length < headLen) return keep();
        try {
          head = JSON.parse(acc.subarray(0, headLen).toString("utf8"));
        } catch {
          sock.destroy();
          return;
        }
        acc = acc.subarray(headLen);
        bodyLen = head.bodyLen ?? 0;
        const p = (head.url ?? "/").split("?")[0];
        if (bodyLen > (p === "/__melon/rpc" || p === "/__melon/stream" ? RPC_BODY_CAP : MEDIA_BODY_CAP)) {
          phase = "done";
          reject413();
          return;
        }
        phase = "body";
      } else if (phase === "body") {
        if (acc.length < bodyLen) return keep();
        const body = Buffer.from(acc.subarray(0, bodyLen));
        acc = acc.subarray(bodyLen);
        phase = "done";
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(head.headers ?? {})) headers[k.toLowerCase()] = String(v);
        // The engine relays the requesting page's origin as a TOP-LEVEL head field (not a request header),
        // so a compromised renderer cannot forge it. Surface it as `x-melon-origin`, OVERWRITING any
        // page-supplied value — this is the unforgeable identity capability gating keys on (capabilities.ts).
        if (head.origin) headers["x-melon-origin"] = head.origin;
        else delete headers["x-melon-origin"];
        // Likewise the page's context (its Space and theme), which the shell gave the engine for that tab.
        if (head.context) headers["x-melon-context"] = head.context;
        else delete headers["x-melon-context"];
        void serve(head.method ?? "GET", head.url ?? "/", headers, body, writer);
        return;
      } else {
        return;
      }
    }
  });
}
