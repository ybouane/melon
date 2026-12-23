/**
 * The Melon secure session (docs/REMOTE-PROTOCOL.md §3–4): a Noise XX handshake over one WebSocket that binds both sides'
 * long-term Ed25519 identities, then an encrypted frame stream (control / rpc / event / stream-*) with fragmentation,
 * rekeying, heartbeats and a bounded send queue. Transport-agnostic: the same code runs over LAN, a Cloudflare Quick Tunnel or an
 * SSH forward, so none of them is trusted.
 */
import { EventEmitter } from "node:events";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { b64u, fromB64u, verifyMessage } from "../remote/crypto.js";
import { MAX_MESSAGE, NoiseError, XXHandshake, type CipherState, type KeyPair } from "./noise.js";

/** What an account device signs in ClientHello (docs/ACCOUNT-ACCESS.md §3). Kept here (not vault.ts) so the session
 *  layer doesn't import the vault; vault.ts re-exports it. */
export const accountProofMessage = (h2: Buffer, edPub: string): Buffer => Buffer.concat([Buffer.from("melon-account-access/1\n"), h2, Buffer.from(edPub)]);

export const PROTOCOL_VERSION = 2;
export const WS_PATH = "/v2/connect";
export const WS_SUBPROTOCOL = "melon.v2";

// --- identities ------------------------------------------------------------------------------------------------------------

/** `ms2_` + 32 base32 chars of SHA-256("melon-server-id/v1" ‖ edPub). Always recomputed from the key, never trusted as given. */
export function serverIdOf(edPubB64u: string): string {
  const digest = createHash("sha256").update("melon-server-id/v1").update(fromB64u(edPubB64u)).digest();
  return "ms2_" + base32(digest).slice(0, 32);
}

const B32 = "abcdefghijklmnopqrstuvwxyz234567";
export function base32(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

/** Human-comparable fingerprint: 8 groups of 4 base32 chars of SHA-256(edPub). */
export function displayFingerprint(edPubB64u: string): string {
  const s = base32(createHash("sha256").update(fromB64u(edPubB64u)).digest()).slice(0, 32);
  return s.match(/.{4}/g)!.join("-");
}

export type Role = "server" | "device";

export const staticCertMessage = (role: Role, id: string, staticPub: Buffer): Buffer =>
  Buffer.concat([Buffer.from(`melon-static/1\n${role}\n${id}\n`), staticPub]);

/** A long-term identity able to take part in a session. */
export interface SessionIdentity {
  role: Role;
  /** Server ID or device ID. */
  id: string;
  /** Ed25519 public key, raw, base64url. */
  edPub: string;
  /** Noise static key pair (X25519). */
  static: KeyPair;
  /** Ed25519 signature (b64u) over `message`. */
  sign(message: Buffer): string;
}

export const certify = (who: SessionIdentity): string => who.sign(staticCertMessage(who.role, who.id, who.static.publicKey));

// --- canonical JSON (keys sorted) --------------------------------------------------------------------------------------------

export function canon(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canon).join(",")}]`;
  const o = value as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canon(o[k])}`)
    .join(",")}}`;
}

// --- frames ---------------------------------------------------------------------------------------------------------------

export const enum FrameType {
  Control = 0x01,
  Rpc = 0x02,
  Event = 0x03,
  StreamOpen = 0x04,
  StreamData = 0x05,
  StreamCtl = 0x06,
}
const FIN = 0x01;
const HEADER = 6;
const TAG = 16;
/** Largest frame body that fits one Noise message. */
export const MAX_BODY = MAX_MESSAGE - TAG - HEADER;
/** Largest reassembled message (fragments) we accept. */
const MAX_ASSEMBLED = 16 * 1024 * 1024;
/** Unfinished messages a peer may hold open, and their bytes together (`send` finishes one before it starts the next). */
const MAX_PARTIALS = 8;
const MAX_PARTIAL_TOTAL = 2 * MAX_ASSEMBLED;

export interface Frame {
  type: FrameType;
  channel: number;
  body: Buffer;
}

// --- the minimal WebSocket surface we need (the `ws` package on Node satisfies it) -----------------------------------------

export interface WireSocket {
  send(data: Buffer, cb?: (err?: Error) => void): void;
  close(code?: number, reason?: string): void;
  on(event: "message", fn: (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => void): unknown;
  on(event: "close", fn: (code: number, reason: Buffer) => void): unknown;
  on(event: "error", fn: (err: Error) => void): unknown;
  off?(event: string, fn: (...a: never[]) => void): unknown;
  readonly bufferedAmount: number;
  readonly readyState: number;
}

const toBuf = (d: Buffer | ArrayBuffer | Buffer[]): Buffer =>
  Buffer.isBuffer(d) ? d : Array.isArray(d) ? Buffer.concat(d) : Buffer.from(d as ArrayBuffer);

/** Reads the next WebSocket message (handshake only). */
function nextMessage(ws: WireSocket, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const done = (fn: () => void) => {
      clearTimeout(timer);
      ws.off?.("message", onMsg as never);
      ws.off?.("close", onClose as never);
      fn();
    };
    const onMsg = (d: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) =>
      done(() => (isBinary ? resolve(toBuf(d)) : reject(new NoiseError("text frame during handshake"))));
    // 4426: the server speaks none of our protocol versions (an older/newer Melon Server) — a version mismatch the
    // caller can act on (upgrade it), not a network blip to retry.
    const onClose = (code?: number) =>
      done(() =>
        reject(
          code === 4426
            ? new SessionError("version", "the server speaks a different Melon protocol version")
            : new SessionError("closed", "connection closed during handshake"),
        ),
      );
    const timer = setTimeout(() => done(() => reject(new SessionError("timeout", "handshake timed out"))), timeoutMs);
    ws.on("message", onMsg);
    ws.on("close", onClose);
  });
}

export class SessionError extends Error {
  constructor(
    readonly code:
      | "timeout"
      | "closed"
      | "version"
      | "wrong-server"
      | "key-changed"
      | "bad-certificate"
      | "denied"
      | "protocol",
    message: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "SessionError";
  }
}

// --- the encrypted channel -------------------------------------------------------------------------------------------------

export interface ChannelOptions {
  /** Rekey after this many messages per direction (default 2^20). */
  rekeyMessages?: number;
  /** …or after this long (default 30 min). */
  rekeyMs?: number;
  /** Send a ping this often (client side; 0 = never). */
  pingMs?: number;
  /** Close when nothing has arrived for this long (default 45 s). */
  idleMs?: number;
  /** Close when the socket's unsent bytes exceed this (default 8 MiB). */
  maxBuffered?: number;
}

/**
 * Events: `frame` (Frame), `close` ({code, reason}). Control frames `rekey`/`ping`/`pong` are handled here; other control
 * frames are delivered as `frame` too.
 */
export class SecureChannel extends EventEmitter {
  private sentSinceRekey = 0;
  private lastRekey = Date.now();
  private lastRx = Date.now();
  private timers: NodeJS.Timeout[] = [];
  private partial = new Map<string, Buffer[]>();
  private partialBytes = new Map<string, number>();
  private closed = false;
  /** Since when the send queue has been over `maxBuffered` (unset while under it). */
  private overSince: number | undefined;
  private closing = false;
  readonly opts: Required<ChannelOptions>;
  /** Round trip of this side's pings (ms), smoothed; undefined until the first pong. */
  rttMs: number | undefined;

  constructor(
    private readonly ws: WireSocket,
    private readonly tx: CipherState,
    private readonly rx: CipherState,
    /** Unique per session (the Noise handshake hash): a channel-binding value safe to log as an id after hashing. */
    readonly sessionHash: Buffer,
    opts: ChannelOptions = {},
  ) {
    super();
    this.opts = {
      rekeyMessages: opts.rekeyMessages ?? 1 << 20,
      rekeyMs: opts.rekeyMs ?? 30 * 60_000,
      pingMs: opts.pingMs ?? 0,
      idleMs: opts.idleMs ?? 45_000,
      maxBuffered: opts.maxBuffered ?? 8 * 1024 * 1024,
    };
    ws.on("message", (d, isBinary) => this.onWire(toBuf(d), isBinary));
    ws.on("close", (code, reason) => this.finish(code, reason.toString()));
    ws.on("error", () => this.finish(1006, "socket error"));
    if (this.opts.pingMs > 0) this.timers.push(setInterval(() => this.control({ t: "ping", at: Date.now() }), this.opts.pingMs));
    this.timers.push(
      setInterval(() => {
        if (Date.now() - this.lastRx > this.opts.idleMs) this.close(4408, "idle");
      }, Math.min(5000, this.opts.idleMs)),
    );
    for (const t of this.timers) t.unref?.();
  }

  /** A short, non-secret id for logs: first 12 hex chars of SHA-256(handshake hash). */
  get id(): string {
    return createHash("sha256").update(this.sessionHash).digest("hex").slice(0, 12);
  }

  get isOpen(): boolean {
    return !this.closed;
  }

  /** Bytes queued in the socket and not yet sent. */
  get buffered(): number {
    return this.ws.bufferedAmount;
  }

  send(type: FrameType, channel: number, body: Buffer | string): void {
    if (this.closed) return;
    const data = typeof body === "string" ? Buffer.from(body) : body;
    if (this.ws.bufferedAmount > this.opts.maxBuffered) {
      // A peer that stopped reading must not grow our memory: drop the session; it reconnects and resumes by sequence.
      // A burst over a slow link (a few big replies through a quick tunnel) isn't that: it drains in seconds. Closing
      // on it made the client reconnect, ask for the same again and be dropped again, every few seconds.
      // So: only a queue that stays over the limit for 20 s, or grows past four times it.
      const now = Date.now();
      this.overSince ??= now;
      if (now - this.overSince > 20_000 || this.ws.bufferedAmount > this.opts.maxBuffered * 4) {
        this.close(4409, "send queue full");
        return;
      }
    } else {
      this.overSince = undefined;
    }
    let off = 0;
    do {
      const chunk = data.subarray(off, off + MAX_BODY);
      off += chunk.length;
      this.write(type, off >= data.length ? FIN : 0, channel, chunk);
    } while (off < data.length);
  }

  control(msg: Record<string, unknown>): void {
    this.send(FrameType.Control, 0, JSON.stringify(msg));
  }

  close(code = 1000, reason = ""): void {
    if (this.closed || this.closing) return;
    this.closing = true;
    try {
      // Skip the farewell when the queue is what we're closing over: it would only add to it.
      if (this.ws.bufferedAmount <= this.opts.maxBuffered) this.control({ t: "close", code, reason });
    } catch {
      /* best effort */
    }
    try {
      this.ws.close(code < 1000 || code > 4999 ? 1000 : code, reason.slice(0, 120));
    } catch {
      /* already closing */
    }
    this.finish(code, reason);
  }

  private write(type: FrameType, flags: number, channel: number, body: Buffer): void {
    const header = Buffer.alloc(HEADER);
    header.writeUInt8(type, 0);
    header.writeUInt8(flags, 1);
    header.writeUInt32BE(channel >>> 0, 2);
    const ct = this.tx.encryptWithAd(Buffer.alloc(0), Buffer.concat([header, body]));
    this.ws.send(ct);
    this.sentSinceRekey++;
    if (this.sentSinceRekey >= this.opts.rekeyMessages || Date.now() - this.lastRekey > this.opts.rekeyMs) {
      // Tell the peer first (under the old key), then switch. Only control frames are written without this check.
      const marker = Buffer.concat([Buffer.from([FrameType.Control, FIN, 0, 0, 0, 0]), Buffer.from(JSON.stringify({ t: "rekey" }))]);
      this.ws.send(this.tx.encryptWithAd(Buffer.alloc(0), marker));
      this.tx.rekey();
      this.sentSinceRekey = 0;
      this.lastRekey = Date.now();
    }
  }

  private onWire(data: Buffer, isBinary: boolean): void {
    if (this.closed) return;
    if (!isBinary) return this.close(4400, "text frame");
    let plain: Buffer;
    try {
      plain = this.rx.decryptWithAd(Buffer.alloc(0), data);
    } catch {
      // Forged, replayed, reordered or corrupted: the session can't continue (nonces are strictly sequential).
      return this.close(4400, "bad frame");
    }
    this.lastRx = Date.now();
    if (plain.length < HEADER) return this.close(4400, "short frame");
    const type = plain.readUInt8(0) as FrameType;
    const flags = plain.readUInt8(1);
    const channel = plain.readUInt32BE(2);
    let body = plain.subarray(HEADER);
    const key = `${type}:${channel}`;
    if (!(flags & FIN)) {
      const size = (this.partialBytes.get(key) ?? 0) + body.length;
      let total = body.length;
      for (const n of this.partialBytes.values()) total += n;
      if (size > MAX_ASSEMBLED || total > MAX_PARTIAL_TOTAL || (!this.partialBytes.has(key) && this.partialBytes.size >= MAX_PARTIALS))
        return this.close(4413, "message too large");
      this.partialBytes.set(key, size);
      (this.partial.get(key) ?? this.partial.set(key, []).get(key)!).push(Buffer.from(body));
      return;
    }
    const parts = this.partial.get(key);
    if (parts) {
      body = Buffer.concat([...parts, body]);
      this.partial.delete(key);
      this.partialBytes.delete(key);
    }
    if (type === FrameType.Control) {
      let msg: { t?: string; at?: number; code?: number; reason?: string };
      try {
        msg = JSON.parse(body.toString("utf8"));
      } catch {
        return this.close(4400, "bad control frame");
      }
      if (msg.t === "rekey") return this.rx.rekey();
      if (msg.t === "ping") return this.control({ t: "pong", at: msg.at });
      if (msg.t === "pong") {
        // Our own ping, timed by our clock: smoothed so one slow answer doesn't swing what the person sees.
        if (typeof msg.at === "number") {
          const rtt = Math.max(0, Date.now() - msg.at);
          if (rtt < 120_000) this.rttMs = this.rttMs === undefined ? rtt : Math.round(this.rttMs * 0.7 + rtt * 0.3);
        }
        return;
      }
      if (msg.t === "close") {
        // The socket goes too: a peer that only said so would otherwise leave it open with nothing watching it.
        this.closing = true;
        this.finish(typeof msg.code === "number" ? msg.code : 1000, typeof msg.reason === "string" ? msg.reason : "");
        try {
          this.ws.close(1000);
        } catch {
          /* already closing */
        }
        return;
      }
    }
    this.emit("frame", { type, channel, body } satisfies Frame);
  }

  private finish(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const t of this.timers) clearInterval(t);
    this.tx.destroy();
    this.rx.destroy();
    this.partial.clear();
    this.emit("close", { code, reason });
  }
}

// --- hellos ---------------------------------------------------------------------------------------------------------------

export interface ServerHello {
  v: number;
  serverId: string;
  edPub: string;
  cert: string;
  app: string;
  name?: string;
  features: string[];
}

export interface ClientHello {
  deviceId: string;
  edPub: string;
  cert: string;
  encPub?: string;
  name: string;
  platform: string;
  app: string;
  resume?: { connectionId?: string };
  invite?: { id: string; proof: string };
  /** Account access (docs/ACCOUNT-ACCESS.md): Ed25519(accessPriv[epoch], "melon-account-access/1\n" ‖ h2 ‖ edPub). */
  account?: { epoch: number; proof: string };
}

export const inviteProof = (secret: Buffer, h2: Buffer, edPub: string): string =>
  b64u(createHmac("sha256", secret).update(Buffer.concat([Buffer.from("melon-invite/1\n"), h2, Buffer.from(edPub)])).digest());

export function inviteProofValid(secret: Buffer, h2: Buffer, edPub: string, proof: string): boolean {
  const want = fromB64u(inviteProof(secret, h2, edPub));
  const got = fromB64u(proof);
  return want.length === got.length && timingSafeEqual(want, got);
}

const prologueFor = (serverId: string) => Buffer.from(`melon-secure/2\n${serverId}`);

function parseJson<T>(b: Buffer): T {
  try {
    return JSON.parse(b.toString("utf8")) as T;
  } catch {
    throw new SessionError("protocol", "malformed handshake payload");
  }
}

// --- client side ------------------------------------------------------------------------------------------------------------

export interface ClientHandshakeOptions {
  identity: SessionIdentity & { encPub?: string; name: string; platform: string };
  /** The server we mean (pinned, or from a QR code / signed lease). */
  serverId: string;
  /** The pinned Ed25519 key, when we have one. A different key is a key change, never accepted silently. */
  pinnedEdPub?: string;
  app: string;
  invite?: { id: string; secret: Buffer };
  /** This device holds the account's access key for this server: prove it (bound to this handshake and device key). */
  account?: { epoch: number; sign(message: Buffer): string };
  resume?: ClientHello["resume"];
  timeoutMs?: number;
  channel?: ChannelOptions;
}

export interface ClientSession {
  channel: SecureChannel;
  server: ServerHello;
  /** The first control frame after the handshake: welcome / pending (invitations). */
  status: { t: "welcome" | "pending"; [k: string]: unknown };
  /** Resolves with the welcome when an invitation is approved later (rejects on denial/expiry). */
  approval?: Promise<Record<string, unknown>>;
}

export async function clientHandshake(ws: WireSocket, o: ClientHandshakeOptions): Promise<ClientSession> {
  try {
    return await clientHandshakeInner(ws, o);
  } catch (e) {
    // Never leave a half-open socket behind a refused server: close it so neither side waits out a timeout.
    try {
      ws.close(4400, e instanceof SessionError ? e.code : "handshake");
    } catch {
      /* already closed */
    }
    throw e;
  }
}

async function clientHandshakeInner(ws: WireSocket, o: ClientHandshakeOptions): Promise<ClientSession> {
  const timeout = o.timeoutMs ?? 15_000;
  const hs = new XXHandshake(true, o.identity.static, prologueFor(o.serverId));
  ws.send(hs.writeMessage(Buffer.from(canon({ v: [PROTOCOL_VERSION], app: o.app }))));
  let shPayload: Buffer;
  try {
    shPayload = hs.readMessage(await nextMessage(ws, timeout));
  } catch (e) {
    if (e instanceof NoiseError) throw new SessionError("wrong-server", "the server did not prove it is " + o.serverId);
    throw e;
  }
  const sh = parseJson<ServerHello>(shPayload);
  if (sh.v !== PROTOCOL_VERSION) throw new SessionError("version", `server speaks protocol ${sh.v}`);
  if (serverIdOf(sh.edPub) !== o.serverId || sh.serverId !== o.serverId)
    throw new SessionError("wrong-server", "reached a different server");
  if (o.pinnedEdPub && sh.edPub !== o.pinnedEdPub)
    throw new SessionError("key-changed", "the server's identity key changed", { presented: sh.edPub });
  if (!verifyMessage(sh.edPub, staticCertMessage("server", sh.serverId, hs.remoteStatic!), sh.cert))
    throw new SessionError("bad-certificate", "the server's key certificate is invalid");
  const h2 = hs.hash;
  const hello: ClientHello = {
    deviceId: o.identity.id,
    edPub: o.identity.edPub,
    cert: certify(o.identity),
    encPub: o.identity.encPub,
    name: o.identity.name,
    platform: o.identity.platform,
    app: o.app,
    resume: o.resume,
    invite: o.invite ? { id: o.invite.id, proof: inviteProof(o.invite.secret, h2, o.identity.edPub) } : undefined,
    account: o.account ? { epoch: o.account.epoch, proof: o.account.sign(accountProofMessage(h2, o.identity.edPub)) } : undefined,
  };
  ws.send(hs.writeMessage(Buffer.from(canon(hello))));
  const r = hs.finish();
  const channel = new SecureChannel(ws, r.send, r.recv, r.handshakeHash, { pingMs: 15_000, ...o.channel });
  // Control frames are queued from the first byte: `pending` and `welcome` can arrive back to back.
  const controls = controlReader(channel);
  const first = await controls.next(timeout);
  if (first.t === "denied") {
    channel.close(1000, "denied");
    throw new SessionError("denied", String(first.reason ?? "denied"), first);
  }
  if (first.t !== "welcome" && first.t !== "pending") throw new SessionError("protocol", "unexpected first frame");
  const out: ClientSession = { channel, server: sh, status: first as ClientSession["status"] };
  if (first.t === "pending")
    out.approval = controls
      .next(30 * 60_000)
      .then((m) => {
        if (m.t === "welcome") return m;
        channel.close(1000, "denied");
        throw new SessionError("denied", String(m.reason ?? "denied"), m);
      })
      .finally(() => controls.stop());
  else controls.stop();
  return out;
}

/** Reads control frames in order without losing any that arrive before the next read. */
function controlReader(ch: SecureChannel): { next(timeoutMs: number): Promise<Record<string, unknown> & { t: string }>; stop(): void } {
  const queue: (Record<string, unknown> & { t: string })[] = [];
  let waiter: { resolve: (m: Record<string, unknown> & { t: string }) => void; reject: (e: Error) => void } | null = null;
  let closed: { code: number; reason: string } | null = null;
  const onFrame = (f: Frame) => {
    if (f.type !== FrameType.Control) return;
    let m: Record<string, unknown> & { t: string };
    try {
      m = JSON.parse(f.body.toString("utf8"));
    } catch {
      return;
    }
    if (waiter) {
      const w = waiter;
      waiter = null;
      w.resolve(m);
    } else queue.push(m);
  };
  const onClose = (c: { code: number; reason: string }) => {
    closed = c;
    if (waiter) {
      const w = waiter;
      waiter = null;
      w.reject(new SessionError(c.reason === "denied" ? "denied" : "closed", c.reason || "connection closed", c));
    }
  };
  ch.on("frame", onFrame);
  ch.on("close", onClose);
  return {
    next(timeoutMs) {
      if (queue.length) return Promise.resolve(queue.shift()!);
      if (closed) return Promise.reject(new SessionError(closed.reason === "denied" ? "denied" : "closed", closed.reason || "connection closed", closed));
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => {
          waiter = null;
          reject(new SessionError("timeout", "no answer from the server"));
        }, timeoutMs);
        t.unref?.();
        waiter = {
          resolve: (m) => {
            clearTimeout(t);
            resolve(m);
          },
          reject: (e) => {
            clearTimeout(t);
            reject(e);
          },
        };
      });
    },
    stop() {
      ch.off("frame", onFrame);
      ch.off("close", onClose);
    },
  };
}

// --- server side ------------------------------------------------------------------------------------------------------------

export interface VerifiedClient {
  hello: ClientHello;
  /** Handshake hash after message 2 (what invitation proofs are bound to). */
  h2: Buffer;
  staticPub: Buffer;
}

export interface ServerHandshakeOptions {
  identity: SessionIdentity & { name?: string };
  app: string;
  features?: string[];
  timeoutMs?: number;
  channel?: ChannelOptions;
}

/**
 * Runs the responder side. Returns the authenticated client hello and the channel; the caller decides (authorization layer)
 * and sends `welcome` / `pending` / `denied` itself.
 */
export async function serverHandshake(
  ws: WireSocket,
  o: ServerHandshakeOptions,
): Promise<{ client: VerifiedClient; channel: SecureChannel }> {
  const timeout = o.timeoutMs ?? 15_000;
  const hs = new XXHandshake(false, o.identity.static, prologueFor(o.identity.id));
  const m1 = parseJson<{ v?: number[] }>(hs.readMessage(await nextMessage(ws, timeout)));
  if (!Array.isArray(m1.v) || !m1.v.includes(PROTOCOL_VERSION)) {
    ws.close(4426, "version");
    throw new SessionError("version", "client does not speak protocol 2");
  }
  const sh: ServerHello = {
    v: PROTOCOL_VERSION,
    serverId: o.identity.id,
    edPub: o.identity.edPub,
    cert: certify(o.identity),
    app: o.app,
    name: o.identity.name,
    features: o.features ?? [],
  };
  ws.send(hs.writeMessage(Buffer.from(canon(sh))));
  const h2 = hs.hash;
  let helloBuf: Buffer;
  try {
    helloBuf = hs.readMessage(await nextMessage(ws, timeout));
  } catch (e) {
    // A client that expected another server (prologue mismatch) or a broken peer.
    ws.close(4400, "handshake");
    throw e instanceof SessionError ? e : new SessionError("protocol", "handshake failed");
  }
  const hello = parseJson<ClientHello>(helloBuf);
  const r = hs.finish();
  if (
    typeof hello.deviceId !== "string" ||
    typeof hello.edPub !== "string" ||
    !verifyMessage(hello.edPub, staticCertMessage("device", hello.deviceId, r.remoteStatic), hello.cert)
  ) {
    ws.close(4400, "certificate");
    throw new SessionError("bad-certificate", "the device's key certificate is invalid");
  }
  const channel = new SecureChannel(ws, r.send, r.recv, r.handshakeHash, o.channel);
  return { client: { hello, h2, staticPub: r.remoteStatic }, channel };
}
