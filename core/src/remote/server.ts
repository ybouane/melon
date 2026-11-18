/**
 * The remote RPC server: an authenticated HTTP + WebSocket front for the SAME Router the local transports use.
 *
 *   GET  /v1/identity            public: environmentId, public key, versions, capabilities
 *   GET  /v1/health, /v1/ready   liveness / readiness (ready = every module finished init)
 *   POST /v1/pair                one-time token + device key proof  -> device + session
 *   POST /v1/session/challenge   device id -> nonce
 *   POST /v1/session             signed nonce -> session            (reconnect over ANY route, no pairing token)
 *   POST /v1/session/renew|revoke   Bearer
 *   POST /v1/rpc                 Bearer: {method, params, deadlineMs}
 *   WS   /v1/ws                  Bearer (subprotocol `bearer.<token>`): RPC + sequenced events + PTY streams
 *   WS   /v1/tcp?port=N          Bearer + `ports` scope: raw TCP bridge to 127.0.0.1:N (remote dev-server preview)
 *
 * Reaching the port authorizes nothing: every RPC needs a signed, unexpired, unrevoked session whose scopes
 * cover the method. Binds to loopback unless the operator explicitly exposes it (and then requires TLS).
 */
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect as tcpConnect } from "node:net";
import { randomUUID } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import {
  CORE_CAPABILITIES,
  REMOTE_MIN_PROTOCOL_VERSION,
  REMOTE_PROTOCOL_VERSION,
  RpcError,
  type EnvironmentIdentity,
  type PairRequest,
  type Scope,
  type ServerFrame,
  type StreamFrame,
  type WsWelcome,
} from "@melon/rpc-protocol";
import type { CoreContext } from "../ctx.js";
import type { Router } from "../router.js";
import type { AuditLog } from "./audit.js";
import { authorize, isSensitive, type Principal } from "./authz.js";
import type { AuthManager, VerifiedSession } from "./auth.js";
import type { EnvironmentIdentityStore } from "./identity.js";
import { runtimeFacts } from "./identity.js";
import { RateLimiter } from "./ratelimit.js";
import { authorizeSpaceCall, eventSpace, filterSpaceResult } from "./spaceScope.js";

export interface RemoteServerOptions {
  ctx: CoreContext;
  router: Router;
  auth: AuthManager;
  identity: EnvironmentIdentityStore;
  audit: AuditLog;
  coreVersion: string;
  host?: string;
  port?: number;
  tls?: { key: string; cert: string; fingerprint: string };
  /** Refuse non-loopback plaintext unless this is set (explicit operator opt-in). */
  allowInsecureHttp?: boolean;
  /** Extra Host names accepted when bound to loopback (e.g. a tunnel hostname). */
  extraHosts?: string[];
  /** Browser Origins allowed to open the WebSocket (native clients send none). Default: none. */
  allowedOrigins?: string[];
  managedBy?: EnvironmentIdentity["managedBy"];
  capabilities?: string[];
}

export interface RemoteServer {
  host: string;
  port: number;
  tls: boolean;
  isReady(): boolean;
  setReady(): void;
  /** Live authenticated sockets (RPC + TCP bridges): lets an ephemeral Core know when it is idle. */
  connectionCount(): number;
  identity(): EnvironmentIdentity;
  /** Close every socket belonging to `deviceId` (called on revocation). */
  dropDevice(deviceId: string): void;
  /** `deviceId`'s Space access changed. `close`: drop its sockets now (it reconnects and sees its new Space list);
   *  otherwise re-verify them in place (a Space was added). */
  refreshDevice(deviceId: string, mode: "close" | "reverify"): void;
  close(): Promise<void>;
}

const isLoopback = (h: string): boolean => h === "127.0.0.1" || h === "::1" || h === "localhost";
const EVENT_SCOPE: Record<string, Scope | null> = {
  "agent.event": "agents",
  "agent.updated": "agents",
  "fs.changed": "fs",
  "git.changed": "git",
  "lsp.diagnostics": "lsp",
  "lsp.status": "lsp",
  "pty.status": "pty",
  "pty.exited": "pty",
  "pty.resized": "pty",
  "notes.changed": "notes",
  "task.updated": "tasks",
};
const RING = 20_000;

function httpStatus(code: RpcError["code"]): number {
  switch (code) {
    case "unauthenticated":
      return 401;
    case "permission_denied":
      return 403;
    case "not_found":
      return 404;
    case "invalid_params":
    case "version_mismatch":
      return 400;
    case "environment_mismatch":
    case "conflict":
      return 409;
    case "rate_limited":
      return 429;
    case "deadline_exceeded":
      return 504;
    case "cancelled":
      return 499;
    case "unavailable":
      return 503;
    default:
      return 500;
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

export async function startRemoteServer(o: RemoteServerOptions): Promise<RemoteServer> {
  const host = o.host ?? "127.0.0.1";
  const wantPort = o.port ?? 0;
  const loop = isLoopback(host);
  if (!loop && !o.tls && !o.allowInsecureHttp) {
    throw new Error(
      `refusing to expose Melon Core on ${host} without TLS (pass allowInsecureHttp to override explicitly)`,
    );
  }
  const started = Date.now();
  const epoch = randomUUID();
  let ready = false;
  let seq = 0;
  const ring: { seq: number; event: string; payload: unknown }[] = [];
  const rpcLimiter = new RateLimiter(3000, 60_000);

  interface Conn {
    ws: WebSocket;
    session: VerifiedSession;
    ip: string;
    /** The bearer the socket authenticated with (swapped on `auth`); re-verified to pick up access changes. */
    token: string;
  }
  const conns = new Set<Conn>();
  const tunnels = new Set<WebSocket>();

  const identityDoc = (): EnvironmentIdentity & { rotation?: unknown; epoch: string } => ({
    environmentId: o.identity.file.environmentId,
    publicKey: o.identity.file.publicKey,
    fingerprint: o.identity.fingerprint,
    name: o.identity.file.name,
    ...runtimeFacts(),
    coreVersion: o.coreVersion,
    protocol: { version: REMOTE_PROTOCOL_VERSION, min: REMOTE_MIN_PROTOCOL_VERSION },
    capabilities: o.capabilities ?? [...CORE_CAPABILITIES],
    ...(o.tls ? { tlsFingerprint: o.tls.fingerprint } : {}),
    managedBy: o.managedBy ?? "foreground",
    ...(o.identity.file.rotation ? { rotation: o.identity.file.rotation } : {}),
    epoch,
  });

  // ── sequenced event fan-out ─────────────────────────────────────────────────────────────────────
  // A Space-restricted device only receives events that belong to one of its Spaces (resolved once per event).
  const allowedFor = (c: Conn, event: string, space: () => string | null): boolean => {
    const need = EVENT_SCOPE[event];
    if (need && !c.session.scopes.includes("*") && !c.session.scopes.includes(need)) return false;
    if (!c.session.spaces) return true;
    const sp = space();
    return sp !== null && c.session.spaces.includes(sp);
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
    const s = ++seq;
    ring.push({ seq: s, event, payload });
    if (ring.length > RING) ring.splice(0, ring.length - RING);
    const frame = JSON.stringify({ t: "evt", event, payload, seq: s });
    const space = lazySpace(event, payload);
    for (const c of conns) if (allowedFor(c, event, space) && c.ws.readyState === c.ws.OPEN) c.ws.send(frame);
  });
  // Terminal bytes go only to sockets that may see that terminal's Space (restricted devices: its own Spaces).
  const streamAllowed = (c: Conn, streamId: string): boolean => {
    if (!c.session.scopes.includes("*") && !c.session.scopes.includes("pty")) return false;
    if (!c.session.spaces) return true;
    const sp = o.ctx.runtime.ptySpaces.get(streamId);
    return !!sp && c.session.spaces.includes(sp);
  };
  const prevStream = o.ctx.streamOut;
  let streamClosed = false;
  const ourStream = (frame: StreamFrame): void => {
    prevStream(frame);
    if (streamClosed) return;
    const json = JSON.stringify(frame);
    for (const c of conns) {
      if (c.ws.readyState !== c.ws.OPEN) continue;
      if (streamAllowed(c, frame.streamId)) c.ws.send(json);
    }
  };
  o.ctx.streamOut = ourStream;

  // ── RPC invocation shared by HTTP + WS ──────────────────────────────────────────────────────────
  async function invoke(
    session: VerifiedSession,
    ip: string,
    method: string,
    params: unknown,
    deadlineMs?: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (typeof method !== "string") throw new RpcError("invalid_params", "method required");
    if (!ready) throw new RpcError("unavailable", "environment is still starting");
    if (!rpcLimiter.take(session.sessionId)) throw new RpcError("rate_limited", "rate limit exceeded");
    const principal: Principal = {
      kind: "device",
      deviceId: session.deviceId,
      sessionId: session.sessionId,
      scopes: session.scopes,
      ...(session.spaces ? { spaces: session.spaces } : {}),
    };
    authorize(principal, method);
    if (!o.router.has(method)) throw new RpcError("not_found", `no handler for method: ${method}`);
    const restricted = session.spaces;
    if (restricted) await authorizeSpaceCall(o.ctx, restricted, method, params ?? {});
    if (isSensitive(method))
      o.audit.write({ event: "rpc", method, deviceId: session.deviceId, sessionId: session.sessionId, ip });
    const work = Promise.resolve().then(() => o.router.dispatch(method as never, (params ?? {}) as never));
    work.catch(() => {}); // a late rejection after a deadline must not become unhandled
    const racers: Promise<unknown>[] = [work];
    let timer: NodeJS.Timeout | undefined;
    if (deadlineMs && deadlineMs > 0) {
      racers.push(
        new Promise(
          (_, rej) =>
            (timer = setTimeout(
              () => rej(new RpcError("deadline_exceeded", `deadline of ${deadlineMs}ms exceeded`)),
              Math.min(deadlineMs, 3_600_000),
            )),
        ),
      );
    }
    if (signal) {
      racers.push(
        new Promise((_, rej) => {
          if (signal.aborted) rej(new RpcError("cancelled", "cancelled"));
          signal.addEventListener("abort", () => rej(new RpcError("cancelled", "cancelled")), { once: true });
        }),
      );
    }
    try {
      const out = await Promise.race(racers);
      return restricted ? filterSpaceResult(o.ctx, restricted, method, out) : out;
    } catch (e) {
      throw toRpcError(e);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // ── HTTP ────────────────────────────────────────────────────────────────────────────────────────
  const hostAllowed = (req: IncomingMessage): boolean => {
    if (!loop) return true;
    const h = (req.headers.host ?? "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
    return isLoopback(h) || (o.extraHosts ?? []).includes(h);
  };
  const clientIp = (req: IncomingMessage): string => req.socket.remoteAddress ?? "unknown";

  const send = (res: ServerResponse, status: number, body: unknown): void => {
    const b = Buffer.from(JSON.stringify(body));
    res.writeHead(status, {
      "content-type": "application/json",
      "cache-control": "no-store",
      "content-length": b.length,
      "x-content-type-options": "nosniff",
    });
    res.end(b);
  };
  const fail = (res: ServerResponse, e: unknown): void => {
    const err = toRpcError(e);
    send(res, httpStatus(err.code), { ok: false, error: err.toJSON() });
  };
  const readJson = (req: IncomingMessage, cap: number): Promise<any> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let n = 0;
      req.on("data", (c: Buffer) => {
        n += c.length;
        if (n > cap) {
          req.destroy();
          reject(new RpcError("invalid_params", "request body too large"));
        } else chunks.push(c);
      });
      req.on("end", () => {
        try {
          resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
        } catch {
          reject(new RpcError("invalid_params", "invalid JSON"));
        }
      });
      req.on("error", reject);
    });
  const bearer = (req: IncomingMessage): string | undefined => {
    const a = req.headers.authorization;
    return a && /^Bearer /i.test(a) ? a.slice(7).trim() : undefined;
  };
  const wsBearer = (req: IncomingMessage): string | undefined => {
    const fromHeader = bearer(req);
    if (fromHeader) return fromHeader;
    const protos = String(req.headers["sec-websocket-protocol"] ?? "")
      .split(",")
      .map((s) => s.trim());
    const p = protos.find((x) => x.startsWith("bearer."));
    return p ? p.slice(7) : undefined;
  };

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      if (!hostAllowed(req)) throw new RpcError("permission_denied", "host not allowed");
      const url = new URL(req.url ?? "/", "http://x");
      const path = url.pathname;
      const method = req.method ?? "GET";
      const ip = clientIp(req);

      if (method === "GET" && path === "/v1/identity") return send(res, 200, identityDoc());
      if (method === "GET" && path === "/v1/health")
        return send(res, 200, {
          ok: true,
          ready,
          uptimeSec: Math.round((Date.now() - started) / 1000),
          environmentId: o.identity.file.environmentId,
        });
      if (method === "GET" && path === "/v1/ready")
        return send(res, ready ? 200 : 503, { ok: ready, ready, environmentId: o.identity.file.environmentId });

      if (method === "POST" && path === "/v1/pair") {
        const r = o.auth.pair((await readJson(req, 16 * 1024)) as PairRequest, ip);
        return send(res, 200, { ok: true, result: { ...r, identity: identityDoc() } });
      }
      if (method === "POST" && path === "/v1/session/challenge") {
        const b = await readJson(req, 4096);
        return send(res, 200, { ok: true, result: o.auth.challenge(String(b.deviceId ?? ""), ip) });
      }
      if (method === "POST" && path === "/v1/session") {
        const b = await readJson(req, 4096);
        return send(res, 200, {
          ok: true,
          result: o.auth.createSession(String(b.deviceId ?? ""), String(b.nonce ?? ""), String(b.signature ?? ""), ip),
        });
      }
      if (method === "POST" && path === "/v1/session/renew")
        return send(res, 200, { ok: true, result: o.auth.renew(bearer(req) ?? "") });
      if (method === "POST" && path === "/v1/session/revoke") {
        const v = o.auth.verify(bearer(req));
        o.auth.revokeSession(v.sessionId);
        for (const c of conns) if (c.session.sessionId === v.sessionId) c.ws.close(4401, "revoked");
        return send(res, 200, { ok: true });
      }
      if (method === "POST" && path === "/v1/rpc") {
        const session = o.auth.verify(bearer(req));
        const b = await readJson(req, 64 * 1024 * 1024);
        const ac = new AbortController();
        res.on("close", () => {
          if (!res.writableEnded) ac.abort();
        });
        const result = await invoke(
          session,
          ip,
          b.method,
          b.params,
          typeof b.deadlineMs === "number" ? b.deadlineMs : undefined,
          ac.signal,
        );
        return send(res, 200, { ok: true, result: result ?? null });
      }
      throw new RpcError("not_found", "no such endpoint");
    } catch (e) {
      if (!res.headersSent) fail(res, e);
    }
  };

  const server: Server = o.tls
    ? createHttpsServer({ key: o.tls.key, cert: o.tls.cert }, handler)
    : createHttpServer(handler);
  server.headersTimeout = 15_000;
  server.requestTimeout = 120_000;

  // ── WebSocket ───────────────────────────────────────────────────────────────────────────────────
  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => (protocols.has("melon.v1") ? "melon.v1" : false),
    maxPayload: 64 * 1024 * 1024,
  });

  server.on("upgrade", (req, socket, head) => {
    const reject = (code: number, msg: string): void => {
      socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    try {
      if (!hostAllowed(req)) return reject(421, "Misdirected Request");
      const origin = req.headers.origin;
      // Browsers always send Origin; native Melon clients do not. A present Origin must be explicitly allowed
      // (never trusted as an identity — it only blocks cross-site browser pages from opening sockets).
      if (origin && !(o.allowedOrigins ?? []).includes(origin)) return reject(403, "Forbidden");
      const url = new URL(req.url ?? "/", "http://x");
      const ip = clientIp(req);
      const session = o.auth.verify(wsBearer(req));
      if (url.pathname === "/v1/ws") {
        const token = wsBearer(req) ?? "";
        wss.handleUpgrade(req, socket, head, (ws) => onWs(ws, session, ip, token));
      } else if (url.pathname === "/v1/tcp") {
        if (session.spaces || (!session.scopes.includes("*") && !session.scopes.includes("ports")))
          return reject(403, "Forbidden");
        const port = Number(url.searchParams.get("port"));
        if (!Number.isInteger(port) || port < 1 || port > 65535) return reject(400, "Bad Request");
        // Never bridge back into this very server: a `ports`-scoped device must not reach the authenticated surface
        // (or anything else trusting loopback) through its own tunnel.
        if (port === (server.address() as { port?: number } | null)?.port) return reject(403, "Forbidden");
        o.audit.write({ event: "tcp.open", deviceId: session.deviceId, ip, detail: String(port) });
        wss.handleUpgrade(req, socket, head, (ws) => onTcp(ws, port));
      } else reject(404, "Not Found");
    } catch (e) {
      const err = toRpcError(e);
      reject(err.code === "rate_limited" ? 429 : err.code === "permission_denied" ? 403 : 401, "Unauthorized");
    }
  });

  function onTcp(ws: WebSocket, port: number): void {
    const sock = tcpConnect({ host: "127.0.0.1", port });
    tunnels.add(ws);
    sock.on("data", (d) => ws.readyState === ws.OPEN && ws.send(d, { binary: true }));
    sock.on("close", () => ws.close());
    sock.on("error", () => ws.close(1011, "connect failed"));
    ws.on("message", (d, isBin) => sock.write(isBin ? (d as Buffer) : Buffer.from(String(d))));
    ws.on("close", () => {
      tunnels.delete(ws);
      sock.destroy();
    });
    ws.on("error", () => sock.destroy());
  }

  function onWs(ws: WebSocket, initial: VerifiedSession, ip: string, initialToken: string): void {
    const conn: Conn = { ws, session: initial, ip, token: initialToken };
    let welcomed = false;
    const pending = new Map<number, AbortController>();
    const sendF = (f: unknown): void => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(f));
    };

    // Re-validate the session periodically so revocation/expiry closes a long-lived socket promptly.
    const recheck = setInterval(() => {
      try {
        conn.session = o.auth.verify(conn.token);
      } catch (e) {
        sendF({ t: "revoked", reason: toRpcError(e).code });
        ws.close(4401, "unauthenticated");
      }
    }, 5_000);
    const hb = setInterval(() => {
      if (ws.readyState === ws.OPEN) ws.ping();
    }, 20_000);
    ws.on("close", () => {
      clearInterval(recheck);
      clearInterval(hb);
      conns.delete(conn);
      for (const a of pending.values()) a.abort();
    });
    ws.on("error", () => ws.close());

    ws.on("message", async (raw) => {
      let f: any;
      try {
        f = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!welcomed) {
        if (f.t !== "hello") return ws.close(4400, "hello required");
        if (typeof f.protocol !== "number" || f.protocol < REMOTE_MIN_PROTOCOL_VERSION) {
          sendF({
            t: "error",
            error: new RpcError(
              "version_mismatch",
              `server speaks protocol ${REMOTE_PROTOCOL_VERSION} (min ${REMOTE_MIN_PROTOCOL_VERSION})`,
            ).toJSON(),
          });
          return ws.close(4426, "version");
        }
        welcomed = true;
        const resume = typeof f.resumeFromSeq === "number" ? f.resumeFromSeq : undefined;
        const sameEpoch = !f.epoch || f.epoch === epoch;
        const oldest = ring.length ? ring[0]!.seq : seq + 1;
        const gap = resume !== undefined && (!sameEpoch || resume < oldest - 1);
        const w: WsWelcome & { epoch: string } = {
          t: "welcome",
          protocol: REMOTE_PROTOCOL_VERSION,
          environmentId: o.identity.file.environmentId,
          capabilities: o.capabilities ?? [...CORE_CAPABILITIES],
          headSeq: seq,
          gap,
          epoch,
        };
        sendF(w);
        conns.add(conn);
        if (resume !== undefined && !gap)
          for (const e of ring)
            if (e.seq > resume && allowedFor(conn, e.event, lazySpace(e.event, e.payload)))
              sendF({ t: "evt", event: e.event, payload: e.payload, seq: e.seq });
        return;
      }
      switch (f.t) {
        case "ping":
          return sendF({ t: "pong" });
        case "auth": {
          // swap in a renewed token without reconnecting
          try {
            conn.session = o.auth.verify(String(f.token));
            conn.token = String(f.token);
            sendF({ t: "auth.ok", expiresAt: conn.session.expiresAt });
          } catch (e) {
            sendF({ t: "error", error: toRpcError(e).toJSON() });
          }
          return;
        }
        case "cancel":
          return void pending.get(f.id)?.abort();
        case "stream.data": {
          try {
            authorize(
              {
                kind: "device",
                deviceId: conn.session.deviceId,
                sessionId: conn.session.sessionId,
                scopes: conn.session.scopes,
              },
              "pty.create",
            );
          } catch {
            return;
          }
          if (!streamAllowed(conn, String(f.streamId))) return;
          return o.router.routeStreamData(String(f.streamId), String(f.data));
        }
        case "stream.close":
          if (!streamAllowed(conn, String(f.streamId))) return;
          return o.router.routeStreamClose(String(f.streamId));
        case "req": {
          const ac = new AbortController();
          pending.set(f.id, ac);
          try {
            const result = await invoke(
              conn.session,
              ip,
              f.method,
              f.params,
              typeof f.dl === "number" ? f.dl : undefined,
              ac.signal,
            );
            sendF({ t: "res", id: f.id, ok: true, result: result ?? null } satisfies ServerFrame);
          } catch (e) {
            const err = toRpcError(e);
            sendF({
              t: "res",
              id: f.id,
              ok: false,
              error: { message: err.message, code: err.code, retryable: err.retryable },
            });
          } finally {
            pending.delete(f.id);
          }
        }
      }
    });
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(wantPort, host, () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : wantPort;

  return {
    host,
    port,
    tls: !!o.tls,
    isReady: () => ready,
    connectionCount: () => conns.size + tunnels.size,
    setReady: () => {
      ready = true;
    },
    identity: identityDoc,
    dropDevice(deviceId) {
      for (const c of conns)
        if (c.session.deviceId === deviceId) {
          conns.delete(c);
          if (c.ws.readyState === c.ws.OPEN) c.ws.send(JSON.stringify({ t: "revoked", reason: "device revoked" }));
          c.ws.close(4401, "revoked");
        }
    },
    refreshDevice(deviceId, mode) {
      for (const c of conns) {
        if (c.session.deviceId !== deviceId) continue;
        if (mode === "reverify") {
          try {
            c.session = o.auth.verify(c.token);
            continue;
          } catch {
            /* fall through: close */
          }
        }
        conns.delete(c); // stop delivering at once, before the close handshake finishes
        c.ws.close(1012, "access changed");
      }
    },
    async close() {
      unsubBus();
      // Restore the stream chain only if nothing wrapped it after us; otherwise just go inert.
      streamClosed = true;
      if (o.ctx.streamOut === ourStream) o.ctx.streamOut = prevStream;
      for (const c of conns) c.ws.close(1001, "shutdown");
      for (const t of tunnels) t.close(1001, "shutdown");
      await new Promise<void>((res) => {
        wss.close();
        server.close(() => res());
        setTimeout(res, 1500).unref();
        server.closeAllConnections?.();
      });
    },
  };
}
