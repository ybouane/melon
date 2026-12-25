/**
 * The Melon Server network front (docs/REMOTE-PROTOCOL.md): one HTTP listener, normally on loopback (Cloudflare Quick
 * Tunnels and SSH forwards reach it there), optionally on all interfaces for direct LAN access.
 *
 *   GET  /v2/hello              public: server id + protocol versions (no secrets; lets a client confirm it found Melon)
 *   GET  /v1/health, /v1/ready  liveness / readiness for supervisors (no secrets)
 *   WS   /v2/connect            subprotocol `melon.v2`: Noise XX secure session → device admission → app messages
 *
 * Reaching the port authorizes nothing. Every session is mutually authenticated by Noise against the server's and the
 * device's long-term keys, then admitted by the DeviceAuthority (the server is the only authority; Melon Cloud never takes
 * part). Every RPC is checked against the device's CURRENT row, so revocation and permission changes apply to the next
 * frame, and revoking a device closes its live sessions immediately. Transport TLS (Cloudflare) is never relied on: frames
 * are end-to-end encrypted between the client and this process.
 *
 * Inside the session, channel 0 carries the app messages (unchanged JSON shapes: hello/welcome resume, req/res, evt,
 * stream.*); `stream-open` channels carry TCP port forwards.
 */
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect as tcpConnect, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import {
  CORE_CAPABILITIES,
  REMOTE_MIN_PROTOCOL_VERSION,
  REMOTE_PROTOCOL_VERSION,
  RpcError,
  type EnvironmentIdentity,
  type Scope,
  type StreamFrame,
} from "@melon/rpc-protocol";
import type { CoreContext } from "../ctx.js";
import type { Router } from "../router.js";
import type { AuditLog } from "./audit.js";
import { authorize, isSensitive, type Principal } from "./authz.js";
import type { AuthorizedDevice, DeviceAuthority } from "./authority.js";
import type { EnvironmentIdentityStore } from "./identity.js";
import { runtimeFacts } from "./identity.js";
import { RateLimiter } from "./ratelimit.js";
import { authorizeAppHostCall, heldToThisComputer } from "./appHost.js";
import { authorizeSpaceCall, eventSpace, filterSpaceResult } from "./spaceScope.js";
import { authorizeNoShellCall, withoutShell } from "./noShell.js";
import { THREAD_EVENTS } from "../agents/subscriptions.js";
import { logWarn } from "../log.js";
import { selfUpdateEnabled } from "./selfUpdate.js";
import { DenialThrottle, privacyDenial } from "./privacy.js";
import { homedir } from "node:os";
import { NOTES_V2_METHOD } from "../notes/ids.js";
import {
  FrameType,
  PROTOCOL_VERSION,
  SessionError,
  WS_PATH,
  WS_SUBPROTOCOL,
  serverHandshake,
  type Frame,
  type SecureChannel,
} from "../secure/session.js";

export interface RemoteServerOptions {
  ctx: CoreContext;
  router: Router;
  authority: DeviceAuthority;
  identity: EnvironmentIdentityStore;
  audit: AuditLog;
  coreVersion: string;
  host?: string;
  port?: number;
  /** Peers this listener talks to (the direct listener's network policy); others are dropped on connect. Default: all. */
  acceptPeer?: (remoteAddress: string | undefined) => boolean;
  /** Browser Origins allowed to open the WebSocket (native clients send none). Default: none. */
  allowedOrigins?: string[];
  managedBy?: EnvironmentIdentity["managedBy"];
  capabilities?: string[];
}

export interface RemoteServer {
  host: string;
  port: number;
  isReady(): boolean;
  setReady(): void;
  /** Live authenticated sessions (incl. port forwards): lets an ephemeral Core know when it is idle. */
  connectionCount(): number;
  /** Live sessions per device row id. */
  onlineCounts(): Map<string, number>;
  identity(): EnvironmentIdentity;
  close(): Promise<void>;
}

const isLoopback = (h: string): boolean => h === "127.0.0.1" || h === "::1" || h === "localhost" || h === "::ffff:127.0.0.1";
/**
 * The only events that leave this machine, each with the permission a device needs for it (null: any paired device).
 * An event that isn't listed is never sent or kept for replay: most describe this computer's own side, and some carry
 * its secrets (`cloud.remote` holds synced passwords, opened for the shell).
 */
const EVENT_SCOPE: ReadonlyMap<string, Scope | null> = new Map<string, Scope | null>([
  ["agent.event", "agents"],
  ["agent.updated", "agents"],
  ["agent.thread", "agents"],
  ["agent.live", "agents"],
  ["agent.commandOutput", "agents"],
  ["agent.shell", "agents"],
  ["agent.resync", "agents"],
  ["agent.draft", "agents"],
  ["agent.defaults", "agents"],
  ["agent.sessionsChanged", "agents"],
  ["fs.changed", "fs"],
  ["git.changed", "git"],
  ["lsp.diagnostics", "lsp"],
  ["lsp.status", "lsp"],
  ["pty.status", "pty"],
  ["pty.exited", "pty"],
  ["pty.resized", "pty"],
  ["notes.changed", "notes"],
  ["task.updated", "tasks"],
  ["pairing.request", "devices"],
  ["pairing.resolved", "devices"],
  ["space.updated", null],
  ["space.removed", null],
  ["notify", null],
  ["remote.server", null],
]);
/** Events that belong to no Space and are fine for a Space-restricted device. */
const SPACELESS_EVENTS: ReadonlySet<string> = new Set(["agent.defaults"]);
const RING = 20_000;
/** Terminal output to one session pauses above this many unsent bytes; the client re-attaches from scrollback after. */
const PTY_HIGH_WATER = 1024 * 1024;
/** The largest app message sent: under the 16 MB a peer reassembles (secure/session.ts MAX_ASSEMBLED). */
const MAX_APP_MESSAGE = 15 * 1024 * 1024;
const PTY_LOW_WATER = 256 * 1024;
/** Sockets the listener holds at once, and handshakes in progress: all together and from one address. */
const MAX_SOCKETS = 512;
const MAX_HANDSHAKES = 64;
const MAX_HANDSHAKES_PER_SOURCE = 8;
/** Calls one session may have unanswered. */
const MAX_PENDING_CALLS = 256;
/** A resume that would replay more than this is answered `gap`: the client reads afresh instead of being flooded. */
const MAX_REPLAY_BYTES = 8 * 1024 * 1024;

/** A request's path, or null when its target isn't one (`//`). Whoever reaches the port picks it, before signing in. */
function pathOf(url: string | undefined): string | null {
  try {
    return new URL(url ?? "/", "http://x").pathname;
  } catch {
    return null;
  }
}

/** Normalize anything thrown by a module into a typed RpcError (no stack traces leak to remote peers). */
export function toRpcError(err: unknown): RpcError {
  if (err instanceof RpcError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  if (/^no handler for method/.test(msg)) return new RpcError("not_found", msg);
  if (/not found/i.test(msg)) return new RpcError("not_found", msg);
  if (/escapes Space folder/.test(msg)) return new RpcError("permission_denied", msg);
  return new RpcError("internal", msg);
}

interface Conn {
  ch: SecureChannel;
  device: AuthorizedDevice;
  source: string;
  /** Terminals whose output was skipped for this session (flow control): they get `stream.gap` once it drains. */
  behind: Set<string>;
  forwards: Map<number, Socket>;
}

export async function startRemoteServer(o: RemoteServerOptions): Promise<RemoteServer> {
  // `MELON_SELF_UPDATE=0`: clients may not update this server over a session (it is updated over SSH or by hand).
  const advertised = (): string[] => o.capabilities ?? CORE_CAPABILITIES.filter((c) => c !== "service.update" || selfUpdateEnabled());
  const host = o.host ?? "127.0.0.1";
  const wantPort = o.port ?? 0;
  const started = Date.now();
  const epoch = randomUUID();
  let ready = false;
  let seq = 0;
  let ownPort = 0;
  const ring: { seq: number; event: string; payload: unknown }[] = [];
  const rpcLimiter = new RateLimiter(3000, 60_000);
  const conns = new Set<Conn>();
  /** Every admitted session, from before its hello: a revocation reaches one that only forwards ports too. */
  const sessions = new Set<Conn>();
  const pendingSockets = new Set<SecureChannel>();
  const denialNotices = new DenialThrottle();

  const identityDoc = (): EnvironmentIdentity & { serverId: string; epoch: string } => ({
    environmentId: o.identity.file.environmentId,
    serverId: o.identity.serverId,
    publicKey: o.identity.file.publicKey,
    fingerprint: o.identity.fingerprint,
    name: o.identity.file.name,
    ...runtimeFacts(),
    coreVersion: o.coreVersion,
    protocol: { version: REMOTE_PROTOCOL_VERSION, min: REMOTE_MIN_PROTOCOL_VERSION },
    capabilities: advertised(),
    managedBy: o.managedBy ?? "foreground",
    epoch,
  });

  const principalOf = (c: Conn): Principal => ({
    kind: "device",
    deviceId: c.device.rowId,
    sessionId: c.ch.id,
    scopes: c.device.scopes,
    ...(c.device.spaces ? { spaces: c.device.spaces } : {}),
  });
  const hasScope = (c: Conn, s: Scope) => c.device.scopes.includes("*") || c.device.scopes.includes(s);
  /** The subscriber id of a session's own downlink (whatever the client sends as `subscriberId`). */
  const subId = (c: Conn): string => `dev:${c.ch.id}`;
  const sendApp = (c: Conn, msg: unknown): void => {
    if (c.ch.isOpen) c.ch.send(FrameType.Rpc, 0, JSON.stringify(msg));
  };
  /** A reply, or an error in its place when it's too big for one message: the peer closes the whole session on a
   *  message past its limit (4413), and the client asked again after reconnecting, dropping every few seconds. */
  const sendResult = (c: Conn, id: unknown, method: string, result: unknown): void => {
    if (!c.ch.isOpen) return;
    const json = JSON.stringify({ t: "res", id, ok: true, result: result ?? null });
    if (Buffer.byteLength(json) <= MAX_APP_MESSAGE) return c.ch.send(FrameType.Rpc, 0, json);
    logWarn("remote", `the answer to ${method} is too big to send (${Math.round(Buffer.byteLength(json) / 1e6)} MB): sent an error instead`);
    sendApp(c, { t: "res", id, ok: false, error: { message: `The answer to ${method} was too big to send.`, code: "too_large", retryable: false } });
  };

  // ── sequenced event fan-out ─────────────────────────────────────────────────────────────────────
  const allowedFor = (c: Conn, event: string, space: () => string | null): boolean => {
    const need = EVENT_SCOPE.get(event);
    if (need === undefined) return false;
    if (need && !hasScope(c, need)) return false;
    if (!c.device.spaces) return true;
    // Space-less but harmless for any device that may use agents (model ids and effort levels).
    if (SPACELESS_EVENTS.has(event)) return true;
    const sp = space();
    return sp !== null && c.device.spaces.includes(sp);
  };
  const lazySpace = (event: string, payload: unknown): (() => string | null) => {
    let done = false;
    let v: string | null = null;
    return () => {
      if (!done) {
        v = eventSpace(o.ctx, event, payload);
        done = true;
      }
      return v;
    };
  };
  const unsubBus = o.ctx.bus.subscribe((event, payload) => {
    if (!EVENT_SCOPE.has(event)) return; // stays on this machine: no sequence number, nothing to replay
    // An event too big for one message would close every session it goes to (4413): it's left out (before it takes a
    // sequence number, so no replay resends it), and said.
    const body = JSON.stringify(payload ?? null);
    if (Buffer.byteLength(body) > MAX_APP_MESSAGE) {
      logWarn("remote", `event ${event} is too big to send (${Math.round(Buffer.byteLength(body) / 1e6)} MB): left out`);
      return;
    }
    const s = ++seq;
    ring.push({ seq: s, event, payload });
    if (ring.length > RING) ring.splice(0, ring.length - RING);
    const frame = JSON.stringify({ t: "evt", event, payload, seq: s });
    const space = lazySpace(event, payload);
    const scoped = THREAD_EVENTS.has(event);
    for (const c of conns) {
      // Agent thread frames go only to the sessions subscribed to that thread (docs/AGENT-SESSIONS.md §11.1).
      if (scoped && !o.ctx.runtime.agentSubs.wants(subId(c), event, payload)) continue;
      if (allowedFor(c, event, space) && c.ch.isOpen) c.ch.send(FrameType.Rpc, 0, frame);
    }
  });

  // Terminal bytes go only to sessions that may see that terminal's Space, with per-session flow control.
  const streamAllowed = (c: Conn, streamId: string): boolean => {
    if (!hasScope(c, "pty")) return false;
    if (!c.device.spaces) return true;
    const sp = o.ctx.runtime.ptySpaces.get(streamId);
    return !!sp && c.device.spaces.includes(sp);
  };
  const prevStream = o.ctx.streamOut;
  let streamClosed = false;
  const ourStream = (frame: StreamFrame): void => {
    prevStream(frame);
    if (streamClosed) return;
    const json = JSON.stringify(frame);
    for (const c of conns) {
      if (!c.ch.isOpen || !streamAllowed(c, frame.streamId)) continue;
      if (frame.t === "stream.data") {
        if (c.behind.has(frame.streamId)) {
          if (c.ch.buffered > PTY_LOW_WATER) continue;
          // Drained: tell the client it missed output; it re-attaches (scrollback) and carries on.
          c.behind.delete(frame.streamId);
          sendApp(c, { t: "stream.gap", streamId: frame.streamId });
          continue;
        }
        if (c.ch.buffered > PTY_HIGH_WATER) {
          c.behind.add(frame.streamId);
          continue;
        }
      }
      c.ch.send(FrameType.Rpc, 0, json);
    }
  };
  o.ctx.streamOut = ourStream;

  // ── RPC invocation ──────────────────────────────────────────────────────────────────────────────
  async function invoke(c: Conn, method: string, params: unknown, deadlineMs?: number, signal?: AbortSignal): Promise<unknown> {
    if (typeof method !== "string") throw new RpcError("invalid_params", "method required");
    if (!ready) throw new RpcError("unavailable", "environment is still starting");
    if (!rpcLimiter.take(c.device.rowId)) throw new RpcError("rate_limited", "rate limit exceeded");
    // Permissions as they are NOW (a revocation or narrowing applies to this very call).
    const now = o.authority.current(c.device.rowId);
    if (!now) {
      dropConn(c, "revoked");
      throw new RpcError("unauthenticated", "this device was revoked");
    }
    c.device = now;
    authorize(principalOf(c), method);
    if (!o.router.has(method)) throw new RpcError("not_found", `no handler for method: ${method}`);
    // Notes v2 are this Mac's own (its notes tool, synced end-to-end encrypted through Melon Cloud): not served to devices.
    if (NOTES_V2_METHOD.test(method)) throw new RpcError("permission_denied", `${method} is only available on this Mac`);
    const restricted = c.device.spaces;
    if (restricted) await authorizeSpaceCall(o.ctx, restricted, method, params ?? {}, c.device.scopes);
    const held = heldToThisComputer(o.ctx, c.device);
    if (held) await authorizeAppHostCall(o.ctx, method, params ?? {}, c.device.scopes);
    const shell = hasScope(c, "pty");
    if (!shell) await authorizeNoShellCall(o.ctx, method, params, !!restricted || held);
    if (isSensitive(method)) o.audit.write({ event: "rpc", method, deviceId: c.device.rowId, sessionId: c.ch.id, ip: c.source });
    // Remote-only handlers (device management, pairing) get the calling device: always, since a call without one is this
    // computer's own. A `__caller` the device sends itself is never kept.
    const { __caller: _claimed, ...sent } = (params && typeof params === "object" && !Array.isArray(params) ? params : {}) as Record<string, unknown>;
    let p: unknown = /^(devices|pairing|account|remote)\./.test(method)
      ? { ...sent, __caller: { rowId: c.device.rowId, scopes: c.device.scopes, basis: c.device.basis } }
      : (params ?? {});
    if (method.startsWith("agents.") && p && typeof p === "object") {
      // Agents: who sent it (receipts), and this session's own downlink for the subscribe calls.
      p = { ...(p as object), __client: `dev:${c.device.rowId}`, subscriberId: subId(c), ...(held ? { __held: true } : {}) };
      o.ctx.runtime.agentSubs.noteCall(subId(c), method, p as Record<string, unknown>);
    }
    const dispatch = (): Promise<unknown> => Promise.resolve().then(() => o.router.dispatch(method as never, p as never));
    const work = shell ? dispatch() : withoutShell(dispatch);
    work.catch(() => {});
    const racers: Promise<unknown>[] = [work];
    let timer: NodeJS.Timeout | undefined;
    if (deadlineMs && deadlineMs > 0)
      racers.push(
        new Promise((_, rej) => (timer = setTimeout(() => rej(new RpcError("deadline_exceeded", `deadline of ${deadlineMs}ms exceeded`)), Math.min(deadlineMs, 3_600_000)))),
      );
    if (signal)
      racers.push(
        new Promise((_, rej) => {
          if (signal.aborted) rej(new RpcError("cancelled", "cancelled"));
          signal.addEventListener("abort", () => rej(new RpcError("cancelled", "cancelled")), { once: true });
        }),
      );
    try {
      const out = await Promise.race(racers);
      return restricted ? filterSpaceResult(o.ctx, restricted, method, out) : out;
    } catch (e) {
      throw await privacyError(c, method, params, e) ?? toRpcError(e);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** macOS refused a protected folder (TCC) for this call: say what to do, and tell the Mac (remote/privacy.ts; the shell notifies the person). */
  async function privacyError(c: Conn, method: string, params: unknown, e: unknown): Promise<RpcError | null> {
    if (process.platform !== "darwin" || e instanceof RpcError) return null;
    let fallbackPath: string | null = null;
    try {
      const p = (params ?? {}) as { spaceId?: unknown; path?: unknown; dir?: unknown; cwd?: unknown };
      if (typeof p.spaceId === "string") {
        const space = await o.ctx.requireSpace(p.spaceId as never);
        if (!space.folder?.ssh) {
          const rel = [p.path, p.dir].find((x): x is string => typeof x === "string" && x.length > 0);
          fallbackPath = rel ? o.ctx.resolveInSpace(space, rel) : o.ctx.spaceRoot(space);
        }
      } else if (typeof p.cwd === "string" && p.cwd.startsWith("/")) fallbackPath = p.cwd;
    } catch {
      /* no Space to name: the error's own path, if any */
    }
    const d = privacyDenial(e, {
      home: homedir(),
      macName: o.identity.file.name,
      app: o.managedBy === "service" ? "Melon Server" : "Melon",
      fallbackPath,
    });
    if (!d) return null;
    if (denialNotices.take(d.hit.location))
      o.ctx.bus.emit("privacy.denied", {
        location: d.hit.location,
        label: d.hit.label,
        path: d.hit.path,
        method,
        device: c.device.name,
        app: o.managedBy === "service" ? "service" : "app",
        at: Date.now(),
      });
    return d.error;
  }

  function dropConn(c: Conn, reason: "revoked" | "access changed" | "shutdown"): void {
    conns.delete(c);
    sessions.delete(c);
    if (reason === "revoked") sendApp(c, { t: "revoked", reason: "device revoked" });
    c.ch.close(reason === "revoked" ? 4401 : reason === "shutdown" ? 1001 : 4012, reason);
  }

  // Revocation and permission changes reach live sessions at once — after the current tick, so a device that changed
  // its own access (narrowing account access) still gets the answer to that call. Every later call re-reads the row.
  const onRevoked = (rowId: string) =>
    setImmediate(() => {
      for (const c of sessions) if (c.device.rowId === rowId) dropConn(c, "revoked");
    });
  const onChanged = (rowId: string) => setImmediate(() => changedNow(rowId));
  const changedNow = (rowId: string) => {
    for (const c of sessions) {
      if (c.device.rowId !== rowId) continue;
      const now = o.authority.current(rowId);
      if (!now) dropConn(c, "revoked");
      else if (JSON.stringify(now.spaces ?? null) !== JSON.stringify(c.device.spaces ?? null)) dropConn(c, "access changed");
      else {
        c.device = now;
        // Port forwards already open end with the permission for them.
        if (!hasScope(c, "ports")) for (const s of c.forwards.values()) s.destroy();
      }
    }
  };
  // Account access was re-keyed (a device left the account): account devices reconnect and prove the new key.
  const onReauth = (rowId: string) =>
    setImmediate(() => {
      for (const c of sessions) if (c.device.rowId === rowId) dropConn(c, "access changed");
    });
  o.authority.on("revoked", onRevoked);
  o.authority.on("changed", onChanged);
  o.authority.on("reauth", onReauth);
  // Belt and braces: a periodic re-check catches changes made by another process (the CLI) on the same database.
  const recheck = setInterval(() => {
    for (const rowId of new Set([...sessions].map((c) => c.device.rowId))) changedNow(rowId);
  }, 5_000);
  recheck.unref();

  // ── HTTP ────────────────────────────────────────────────────────────────────────────────────────
  const send = (res: ServerResponse, status: number, body: unknown): void => {
    const b = Buffer.from(JSON.stringify(body));
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "content-length": b.length, "x-content-type-options": "nosniff" });
    res.end(b);
  };
  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    const path = pathOf(req.url);
    if (path === null) return send(res, 400, { ok: false, error: { code: "invalid_params", message: "bad request" } });
    if (req.method === "GET" && path === "/v2/hello")
      // The public key too (it's public): lets a client that reached its server's HOST over SSH tell "this host now has a
      // different Melon Server identity" from "wrong address". Never trusted: the Noise handshake is what authenticates.
      // Not this computer's name: anyone who reaches the port can ask.
      return send(res, 200, { melon: true, serverId: o.identity.serverId, edPub: o.identity.file.publicKey, protocol: [PROTOCOL_VERSION] });
    if (req.method === "GET" && path === "/v1/health")
      return send(res, 200, { ok: true, ready, uptimeSec: Math.round((Date.now() - started) / 1000), environmentId: o.identity.file.environmentId, serverId: o.identity.serverId });
    if (req.method === "GET" && path === "/v1/ready")
      return send(res, ready ? 200 : 503, { ok: ready, ready, environmentId: o.identity.file.environmentId, serverId: o.identity.serverId });
    send(res, 404, { ok: false, error: { code: "not_found", message: "no such endpoint" } });
  };
  const server: Server = createHttpServer(handler);
  // Before a byte is read: a peer outside the listener's networks gets nothing at all.
  if (o.acceptPeer) server.on("connection", (sock) => {
    if (!o.acceptPeer!(sock.remoteAddress)) sock.destroy();
  });
  server.headersTimeout = 15_000;
  server.requestTimeout = 60_000;
  server.maxConnections = MAX_SOCKETS;
  /** Handshakes in progress, by where they come from. */
  const handshaking = new Map<string, number>();
  const handshakes = (): number => [...handshaking.values()].reduce((a, b) => a + b, 0);

  /** Behind a Cloudflare Quick Tunnel every request comes from loopback; the real client is in CF-Connecting-IP. */
  const sourceOf = (req: IncomingMessage): string => {
    const addr = req.socket.remoteAddress ?? "unknown";
    const cf = req.headers["cf-connecting-ip"];
    return isLoopback(addr) && typeof cf === "string" && cf ? `cf:${cf}` : addr;
  };
  const upgradeLimiter = new RateLimiter(120, 60_000);

  // ── WebSocket ───────────────────────────────────────────────────────────────────────────────────
  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => (protocols.has(WS_SUBPROTOCOL) ? WS_SUBPROTOCOL : false),
    // One Noise message per WebSocket message.
    maxPayload: 65_535,
  });

  server.on("upgrade", (req, socket, head) => {
    // Node leaves the socket to us from here: a peer that resets it mid-reply must not end the server.
    socket.on("error", () => socket.destroy());
    const reject = (code: number, msg: string): void => {
      socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    // Browsers always send Origin; native Melon clients do not. A present Origin must be explicitly allowed. (No Host
    // check: a Quick Tunnel's host name changes, and authentication never depends on reachability.)
    const origin = req.headers.origin;
    if (origin && !(o.allowedOrigins ?? []).includes(origin)) return reject(403, "Forbidden");
    if (pathOf(req.url) !== WS_PATH) return reject(404, "Not Found");
    const source = sourceOf(req);
    if (!upgradeLimiter.take(source)) return reject(429, "Too Many Requests");
    if ((handshaking.get(source) ?? 0) >= MAX_HANDSHAKES_PER_SOURCE || handshakes() >= MAX_HANDSHAKES) return reject(429, "Too Many Requests");
    wss.handleUpgrade(req, socket, head, (ws) => void onSocket(ws, source));
  });

  async function onSocket(ws: WebSocket, source: string): Promise<void> {
    // From the first byte: an oversized or malformed frame is an `error` event, and one nobody listens for ends the
    // process. `close` follows it, which the handshake and the session act on.
    ws.on("error", () => {});
    let hs;
    handshaking.set(source, (handshaking.get(source) ?? 0) + 1);
    try {
      hs = await serverHandshake(ws, {
        identity: o.identity.session(),
        app: o.coreVersion,
        features: advertised(),
      }).finally(() => {
        const left = (handshaking.get(source) ?? 1) - 1;
        if (left > 0) handshaking.set(source, left);
        else handshaking.delete(source);
      });
    } catch (e) {
      if (!(e instanceof SessionError) || (e.code !== "closed" && e.code !== "timeout")) logWarn("remote", `handshake from ${source} failed: ${(e as Error).message}`);
      try {
        ws.close(4400, "handshake");
      } catch {
        /* closed */
      }
      return;
    }
    const { client, channel } = hs;
    pendingSockets.add(channel);
    channel.on("close", () => pendingSockets.delete(channel));
    const admission = o.authority.admit(client, source);
    if (admission.kind === "denied") {
      channel.control({ t: "denied", reason: admission.reason });
      channel.close(4403, "denied");
      return;
    }
    let device: AuthorizedDevice;
    if (admission.kind === "pending") {
      channel.control({ t: "pending", requestId: admission.request.requestId, expiresAt: admission.request.expiresAt, fingerprint: admission.request.fingerprint });
      try {
        device = await admission.decision;
      } catch (e) {
        channel.control({ t: "denied", reason: (e as RpcError).code === "deadline_exceeded" ? "expired" : "declined" });
        channel.close(4403, "denied");
        return;
      }
      if (!channel.isOpen) return;
    } else device = admission.device;
    pendingSockets.delete(channel);
    channel.control({ t: "welcome", deviceId: device.rowId, scopes: device.scopes, ...(device.spaces ? { spaces: device.spaces } : {}) });
    attach({ ch: channel, device, source, behind: new Set(), forwards: new Map() });
  }

  function attach(c: Conn): void {
    sessions.add(c);
    let welcomed = false;
    const pending = new Map<number, AbortController>();
    c.ch.on("close", ({ code, reason }: { code?: number; reason?: string } = {}) => {
      // Why it ended, so a device that keeps reconnecting can be explained (the client only sees the socket drop when
      // the close couldn't be sent, e.g. a full send queue).
      o.audit.write({ event: "session.closed", deviceId: c.device.rowId, sessionId: c.ch.id, ip: c.source, detail: `${code ?? ""} ${reason ?? ""}`.trim() });
      conns.delete(c);
      sessions.delete(c);
      o.ctx.runtime.agentSubs.drop(subId(c));
      for (const a of pending.values()) a.abort();
      for (const s of c.forwards.values()) s.destroy();
    });
    // Whatever a device sends, at most its own message is lost: a throw here would end the server for everyone.
    c.ch.on("frame", (f: Frame) => {
      try {
        onFrame(f);
      } catch (e) {
        logWarn("remote", `a message from ${c.device.name} couldn't be handled: ${(e as Error).message}`);
      }
    });
    const onFrame = (f: Frame): void => {
      if (f.type === FrameType.StreamOpen) return openForward(c, f);
      if (f.type === FrameType.StreamData) return void c.forwards.get(f.channel)?.write(f.body);
      if (f.type === FrameType.StreamCtl) {
        try {
          if (JSON.parse(f.body.toString()).closed) c.forwards.get(f.channel)?.destroy();
        } catch {
          /* ignore */
        }
        return;
      }
      if (f.type !== FrameType.Rpc) return;
      let m: any;
      try {
        m = JSON.parse(f.body.toString("utf8"));
      } catch {
        return;
      }
      if (!m || typeof m !== "object") return;
      if (!welcomed) {
        if (m.t !== "hello") return c.ch.close(4400, "hello required");
        welcomed = true;
        const resume = typeof m.resumeFromSeq === "number" ? m.resumeFromSeq : undefined;
        const sameEpoch = !m.epoch || m.epoch === epoch;
        const oldest = ring.length ? ring[0]!.seq : seq + 1;
        let gap = resume !== undefined && (!sameEpoch || resume < oldest - 1);
        const replay: string[] = [];
        if (resume !== undefined && !gap) {
          let bytes = 0;
          for (const e of ring) {
            if (e.seq <= resume || !allowedFor(c, e.event, lazySpace(e.event, e.payload))) continue;
            const json = JSON.stringify({ t: "evt", event: e.event, payload: e.payload, seq: e.seq });
            if ((bytes += Buffer.byteLength(json)) > MAX_REPLAY_BYTES) {
              gap = true;
              replay.length = 0;
              break;
            }
            replay.push(json);
          }
        }
        sendApp(c, {
          t: "welcome",
          protocol: REMOTE_PROTOCOL_VERSION,
          environmentId: o.identity.file.environmentId,
          serverId: o.identity.serverId,
          capabilities: advertised(),
          headSeq: seq,
          gap,
          epoch,
          managedBy: o.managedBy ?? "foreground",
          platform: `${runtimeFacts().platform}/${runtimeFacts().arch}`,
        });
        conns.add(c);
        for (const json of replay) if (c.ch.isOpen) c.ch.send(FrameType.Rpc, 0, json);
        return;
      }
      switch (m.t) {
        case "ping":
          return sendApp(c, { t: "pong" });
        case "cancel":
          return void pending.get(m.id)?.abort();
        case "stream.data": {
          // Typing into a terminal needs `pty` and that terminal's Space.
          if (!hasScope(c, "pty") || !streamAllowed(c, String(m.streamId))) return;
          return o.router.routeStreamData(String(m.streamId), String(m.data));
        }
        case "stream.close":
          if (!streamAllowed(c, String(m.streamId))) return;
          return o.router.routeStreamClose(String(m.streamId));
        case "req": {
          if (pending.size >= MAX_PENDING_CALLS)
            return sendApp(c, { t: "res", id: m.id, ok: false, error: { message: "Too many calls are waiting for an answer.", code: "rate_limited", retryable: true } });
          const ac = new AbortController();
          pending.set(m.id, ac);
          invoke(c, m.method, m.params, typeof m.dl === "number" ? m.dl : undefined, ac.signal)
            .then((result) => sendResult(c, m.id, String(m.method), result))
            .catch((e) => {
              const err = toRpcError(e);
              sendApp(c, {
                t: "res",
                id: m.id,
                ok: false,
                error: { message: err.message, code: err.code, retryable: err.retryable, ...(err.details ? { details: err.details } : {}) },
              });
            })
            .finally(() => pending.delete(m.id));
        }
      }
    };
  }

  /** A TCP port forward (remote dev-server preview) as a stream channel: `ports` scope, unrestricted devices only. */
  function openForward(c: Conn, f: Frame): void {
    let spec: { kind?: string; port?: number };
    try {
      spec = JSON.parse(f.body.toString());
    } catch {
      return;
    }
    const fail = (why: string) => c.ch.send(FrameType.StreamCtl, f.channel, JSON.stringify({ closed: { code: why } }));
    if (spec?.kind !== "tcp") return fail("unsupported");
    const port = Number(spec.port);
    // As the device stands now: a permission taken away since the session began opens nothing.
    const now = o.authority.current(c.device.rowId);
    if (!now || now.spaces || !(now.scopes.includes("*") || now.scopes.includes("ports"))) return fail("permission_denied");
    if (!Number.isInteger(port) || port < 1 || port > 65535) return fail("invalid_params");
    // Never bridge back into this very server (a `ports` device must not reach anything trusting loopback through us).
    if (port === ownPort) return fail("permission_denied");
    if (c.forwards.has(f.channel)) return fail("conflict");
    o.audit.write({ event: "tcp.open", deviceId: c.device.rowId, ip: c.source, detail: String(port) });
    const sock = tcpConnect({ host: "127.0.0.1", port });
    c.forwards.set(f.channel, sock);
    sock.on("connect", () => c.ch.send(FrameType.StreamCtl, f.channel, JSON.stringify({ opened: true })));
    sock.on("data", (d) => {
      c.ch.send(FrameType.StreamData, f.channel, d);
      // Backpressure: stop reading the local socket while the session's queue is full.
      if (c.ch.buffered > PTY_HIGH_WATER && !sock.isPaused()) {
        sock.pause();
        const t = setInterval(() => {
          if (!c.ch.isOpen || c.ch.buffered < PTY_LOW_WATER) {
            clearInterval(t);
            sock.resume();
          }
        }, 50);
      }
    });
    sock.on("close", () => {
      c.forwards.delete(f.channel);
      c.ch.send(FrameType.StreamCtl, f.channel, JSON.stringify({ closed: { code: "eof" } }));
    });
    sock.on("error", () => sock.destroy());
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(wantPort, host, () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : wantPort;
  ownPort = port;

  return {
    host,
    port,
    isReady: () => ready,
    setReady: () => {
      ready = true;
    },
    connectionCount: () => sessions.size + pendingSockets.size,
    onlineCounts: () => {
      const m = new Map<string, number>();
      for (const c of conns) m.set(c.device.rowId, (m.get(c.device.rowId) ?? 0) + 1);
      return m;
    },
    identity: identityDoc,
    async close() {
      unsubBus();
      clearInterval(recheck);
      o.authority.off("revoked", onRevoked);
      o.authority.off("changed", onChanged);
      o.authority.off("reauth", onReauth);
      streamClosed = true;
      if (o.ctx.streamOut === ourStream) o.ctx.streamOut = prevStream;
      for (const c of sessions) dropConn(c, "shutdown");
      for (const p of pendingSockets) p.close(1001, "shutdown");
      await new Promise<void>((res) => {
        wss.close();
        server.close(() => res());
        setTimeout(res, 1500).unref();
        server.closeAllConnections?.();
      });
    },
  };
}
