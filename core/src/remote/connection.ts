/**
 * EnvironmentClient — ONE authenticated link from this machine to ONE environment over ONE base URL (a route).
 * It verifies the environment's cryptographic identity (never trusting the route), authenticates as a paired
 * device (key-possession challenge — no SSH credentials or pairing token needed once authorized), keeps the
 * session renewed, speaks the typed RPC protocol over a WebSocket with deadlines + cancellation, tracks event
 * sequence numbers for replay after reconnect, and heartbeats so dead links surface quickly.
 */
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import {
  REMOTE_MIN_PROTOCOL_VERSION,
  REMOTE_PROTOCOL_VERSION,
  RpcError,
  type EnvironmentIdentity,
  type PairRequest,
  type RpcErrorCode,
  type SessionInfo,
  type StreamFrame,
} from "@melon/rpc-protocol";
import { fingerprintOf } from "./crypto.js";
import type { DeviceIdentity } from "./device.js";
import { httpJson, pinnedAgent, unwrap } from "./http.js";
import { verifyRotation, type RotationLink } from "./identity.js";
import { pairProofMessage, sessionProofMessage } from "./auth.js";

export interface EnvironmentPin {
  environmentId: string;
  /** Pinned environment key fingerprint (follows legitimate signed rotations). */
  fingerprint: string;
}

export interface LinkTarget {
  baseUrl: string;
  /** TLS certificate pin for https routes that are not publicly trusted (LAN/VPN). */
  tlsFingerprint?: string;
  publicCa?: boolean;
  /** Plain http is only ever accepted for loopback (SSH tunnel / local) unless explicitly allowed. */
  allowInsecure?: boolean;
}

export interface ClientEvents {
  event: [event: string, payload: unknown, seq: number];
  stream: [frame: StreamFrame];
  close: [reason: string];
  gap: [];
  renewed: [session: SessionInfo];
}

type IdentityDoc = EnvironmentIdentity & { rotation?: RotationLink; epoch?: string };

const isLoopbackUrl = (u: URL): boolean => ["127.0.0.1", "localhost", "[::1]", "::1"].includes(u.hostname);

/** Refuse silent security downgrades: plaintext http only on loopback (or an explicit opt-in). */
export function assertTransportAllowed(t: LinkTarget): void {
  const u = new URL(t.baseUrl);
  if (u.protocol === "http:" && !isLoopbackUrl(u) && !t.allowInsecure) {
    throw new RpcError(
      "permission_denied",
      `refusing plaintext http to ${u.host}; use https (pinned) or enable the insecure option explicitly`,
    );
  }
  if (u.protocol === "https:" && !t.publicCa && !t.tlsFingerprint) {
    throw new RpcError("permission_denied", `https route to ${u.host} has no pinned certificate fingerprint`);
  }
}

export async function fetchIdentity(t: LinkTarget, timeoutMs = 4000): Promise<IdentityDoc> {
  assertTransportAllowed(t);
  const r = await httpJson(new URL("/v1/identity", t.baseUrl).toString(), {
    pinSha256: t.tlsFingerprint,
    publicCa: t.publicCa,
    timeoutMs,
  });
  if (r.status !== 200 || !r.json?.environmentId)
    throw new RpcError("unavailable", `not a Melon Core (HTTP ${r.status})`);
  return r.json as IdentityDoc;
}

/** Check an announced identity against a pin. Returns the (possibly rotated) fingerprint to store. */
export function checkIdentity(doc: IdentityDoc, pin: EnvironmentPin): string {
  if (doc.environmentId !== pin.environmentId)
    throw new RpcError(
      "environment_mismatch",
      `route reached environment ${doc.environmentId}, expected ${pin.environmentId}`,
    );
  if (!verifyRotation(pin.fingerprint, doc))
    throw new RpcError("environment_mismatch", "environment key does not match the pinned identity");
  if (fingerprintOf(doc.publicKey) !== doc.fingerprint)
    throw new RpcError("environment_mismatch", "identity fingerprint is inconsistent");
  const p = doc.protocol;
  if (REMOTE_PROTOCOL_VERSION < p.min || p.version < REMOTE_MIN_PROTOCOL_VERSION) {
    throw new RpcError(
      "version_mismatch",
      `incompatible protocol (server ${p.version}, min ${p.min}; client ${REMOTE_PROTOCOL_VERSION})`,
    );
  }
  return doc.fingerprint;
}

/** First contact: pair with a one-time token. The identity is verified against the fingerprint in the pairing URL. */
export async function pairDevice(
  t: LinkTarget,
  expect: { environmentId: string; fingerprint: string },
  token: string,
  device: DeviceIdentity,
): Promise<{ identity: IdentityDoc; deviceId: string; session: SessionInfo }> {
  const doc = await fetchIdentity(t);
  checkIdentity(doc, expect);
  const req: PairRequest = {
    token,
    devicePublicKey: device.publicKey,
    deviceName: device.name,
    environmentId: doc.environmentId,
    proof: device.sign(pairProofMessage(doc.environmentId, token, device.publicKey)),
  };
  const r = await httpJson(new URL("/v1/pair", t.baseUrl).toString(), {
    method: "POST",
    body: req,
    pinSha256: t.tlsFingerprint,
    publicCa: t.publicCa,
  });
  const out = unwrap<{ device: { deviceId: string }; session: SessionInfo; identity: IdentityDoc }>(r);
  checkIdentity(out.identity, expect);
  return { identity: out.identity, deviceId: out.device.deviceId, session: out.session };
}

export async function openSession(
  t: LinkTarget,
  deviceId: string,
  environmentId: string,
  device: DeviceIdentity,
): Promise<SessionInfo> {
  const ch = unwrap<{ nonce: string }>(
    await httpJson(new URL("/v1/session/challenge", t.baseUrl).toString(), {
      method: "POST",
      body: { deviceId },
      pinSha256: t.tlsFingerprint,
      publicCa: t.publicCa,
    }),
  );
  return unwrap<SessionInfo>(
    await httpJson(new URL("/v1/session", t.baseUrl).toString(), {
      method: "POST",
      pinSha256: t.tlsFingerprint,
      publicCa: t.publicCa,
      body: {
        deviceId,
        nonce: ch.nonce,
        signature: device.sign(sessionProofMessage(environmentId, deviceId, ch.nonce)),
      },
    }),
  );
}

export interface ConnectOptions {
  target: LinkTarget;
  pin: EnvironmentPin;
  deviceId: string;
  device: DeviceIdentity;
  resumeFromSeq?: number;
  epoch?: string;
  heartbeatMs?: number;
  connectTimeoutMs?: number;
  clientName?: string;
  /** A session just issued by pairing: used instead of a fresh key challenge. */
  session?: SessionInfo;
}

export class EnvironmentClient extends EventEmitter<ClientEvents> {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer?: NodeJS.Timeout }
  >();
  private session: SessionInfo | null = null;
  private renewTimer: NodeJS.Timeout | null = null;
  private hbTimer: NodeJS.Timeout | null = null;
  private lastPong = 0;
  closed = false;
  identity!: IdentityDoc;
  fingerprint!: string;
  lastSeq = 0;
  epoch?: string;
  capabilities: string[] = [];
  readonly id = randomUUID();

  constructor(private o: ConnectOptions) {
    super();
    this.lastSeq = o.resumeFromSeq ?? 0;
    this.epoch = o.epoch;
  }

  get sessionInfo(): SessionInfo | null {
    return this.session;
  }
  get baseUrl(): string {
    return this.o.target.baseUrl;
  }
  has(cap: string): boolean {
    return this.capabilities.includes(cap);
  }

  async connect(): Promise<void> {
    const t = this.o.target;
    this.identity = await fetchIdentity(t, this.o.connectTimeoutMs ?? 4000);
    this.fingerprint = checkIdentity(this.identity, this.o.pin);
    this.capabilities = this.identity.capabilities;
    if (t.tlsFingerprint && this.identity.tlsFingerprint && this.identity.tlsFingerprint !== t.tlsFingerprint) {
      throw new RpcError("environment_mismatch", "TLS certificate differs from the one announced by the environment");
    }
    this.session =
      this.o.session && this.o.session.expiresAt > Date.now()
        ? this.o.session
        : await openSession(t, this.o.deviceId, this.identity.environmentId, this.o.device);
    await this.openSocket();
    this.scheduleRenew();
  }

  private openSocket(): Promise<void> {
    const t = this.o.target;
    const u = new URL(t.baseUrl);
    u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
    u.pathname = "/v1/ws";
    const wsOpts: any = { handshakeTimeout: this.o.connectTimeoutMs ?? 6000, perMessageDeflate: false };
    if (u.protocol === "wss:" && !t.publicCa) wsOpts.agent = pinnedAgent(t.tlsFingerprint ?? "");
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(u.toString(), ["melon.v1", `bearer.${this.session!.token}`], wsOpts);
      this.ws = ws;
      let settled = false;
      const done = (e?: Error): void => {
        if (settled) return;
        settled = true;
        e ? reject(e) : resolve();
      };
      ws.on("open", () =>
        ws.send(
          JSON.stringify({
            t: "hello",
            protocol: REMOTE_PROTOCOL_VERSION,
            clientName: this.o.clientName ?? "melon",
            resumeFromSeq: this.lastSeq || undefined,
            epoch: this.epoch,
          }),
        ),
      );
      ws.on("message", (raw, isBin) => {
        if (isBin) return;
        let f: any;
        try {
          f = JSON.parse(raw.toString());
        } catch {
          return;
        }
        switch (f.t) {
          case "welcome":
            if (f.environmentId !== this.o.pin.environmentId) {
              done(new RpcError("environment_mismatch", "welcome from a different environment"));
              ws.close();
              return;
            }
            if (f.gap) this.emit("gap");
            if (this.epoch && f.epoch && f.epoch !== this.epoch) {
              this.lastSeq = 0;
              if (!f.gap) this.emit("gap");
            }
            this.epoch = f.epoch;
            if (!f.gap && f.headSeq < this.lastSeq) this.lastSeq = f.headSeq;
            this.lastPong = Date.now();
            this.startHeartbeat();
            done();
            return;
          case "res": {
            const p = this.pending.get(f.id);
            if (!p) return;
            this.pending.delete(f.id);
            if (p.timer) clearTimeout(p.timer);
            if (f.ok) p.resolve(f.result);
            else p.reject(new RpcError((f.error.code as RpcErrorCode) ?? "internal", f.error.message));
            return;
          }
          case "evt":
            this.lastSeq = Math.max(this.lastSeq, f.seq ?? 0);
            this.emit("event", f.event, f.payload, f.seq ?? 0);
            return;
          case "stream.open":
          case "stream.data":
          case "stream.close":
            this.emit("stream", f as StreamFrame);
            return;
          case "pong":
            this.lastPong = Date.now();
            return;
          case "revoked":
            this.closeWith("revoked");
            return;
          case "error":
            done(new RpcError((f.error?.code as RpcErrorCode) ?? "internal", f.error?.message ?? "error"));
            return;
        }
      });
      ws.on("pong", () => {
        this.lastPong = Date.now();
      });
      ws.on("close", (code, reason) => {
        done(new RpcError("unavailable", `socket closed (${code})`));
        this.teardown(`closed ${code} ${reason}`.trim());
      });
      ws.on("error", (e) => done(new RpcError("unavailable", e.message)));
    });
  }

  private startHeartbeat(): void {
    const every = this.o.heartbeatMs ?? 10_000;
    this.hbTimer = setInterval(() => {
      if (Date.now() - this.lastPong > every * 3) {
        this.ws?.terminate();
        return;
      }
      try {
        this.ws?.send(JSON.stringify({ t: "ping" }));
      } catch {
        /* closing */
      }
    }, every);
    this.hbTimer.unref?.();
  }

  private scheduleRenew(): void {
    if (this.renewTimer) clearTimeout(this.renewTimer);
    if (!this.session) return;
    const wait = Math.max(5_000, this.session.expiresAt - Date.now() - 120_000);
    this.renewTimer = setTimeout(async () => {
      try {
        const next = unwrap<SessionInfo>(
          await httpJson(new URL("/v1/session/renew", this.o.target.baseUrl).toString(), {
            method: "POST",
            token: this.session!.token,
            pinSha256: this.o.target.tlsFingerprint,
            publicCa: this.o.target.publicCa,
          }),
        );
        this.session = next;
        this.ws?.send(JSON.stringify({ t: "auth", token: next.token }));
        this.emit("renewed", next);
        this.scheduleRenew();
      } catch {
        // Renewal failed (revoked / network): the socket check will close us and the supervisor re-authenticates.
        this.renewTimer = setTimeout(() => this.scheduleRenew(), 10_000);
      }
    }, wait);
    this.renewTimer.unref?.();
  }

  /** Typed RPC with a deadline (default 60s) and cancellation. */
  call<T = unknown>(
    method: string,
    params: unknown,
    opts: { deadlineMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    const ws = this.ws;
    if (!ws || ws.readyState !== ws.OPEN) return Promise.reject(new RpcError("unavailable", "not connected"));
    const id = this.nextId++;
    const dl = opts.deadlineMs ?? 60_000;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        try {
          ws.send(JSON.stringify({ t: "cancel", id }));
        } catch {
          /* gone */
        }
        reject(new RpcError("deadline_exceeded", `${method} exceeded ${dl}ms`));
      }, dl + 1500); // server enforces `dl`; the local timer is a backstop for a dead link
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      opts.signal?.addEventListener(
        "abort",
        () => {
          if (!this.pending.delete(id)) return;
          clearTimeout(timer);
          try {
            ws.send(JSON.stringify({ t: "cancel", id }));
          } catch {
            /* gone */
          }
          reject(new RpcError("cancelled", "cancelled"));
        },
        { once: true },
      );
      ws.send(JSON.stringify({ t: "req", id, method, params, dl }));
    });
  }

  sendStream(frame: StreamFrame): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(frame));
  }

  /** Open a raw TCP bridge to 127.0.0.1:port on the environment (remote dev-server preview). */
  openTcp(port: number): Promise<WebSocket> {
    const t = this.o.target;
    const u = new URL(t.baseUrl);
    u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
    u.pathname = "/v1/tcp";
    u.searchParams.set("port", String(port));
    const wsOpts: any = { handshakeTimeout: 6000, perMessageDeflate: false };
    if (u.protocol === "wss:" && !t.publicCa) wsOpts.agent = pinnedAgent(t.tlsFingerprint ?? "");
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(u.toString(), ["melon.v1", `bearer.${this.session!.token}`], wsOpts);
      ws.once("open", () => resolve(ws));
      ws.once("error", (e) => reject(new RpcError("unavailable", e.message)));
    });
  }

  private teardown(reason: string): void {
    if (this.hbTimer) clearInterval(this.hbTimer);
    if (this.renewTimer) clearTimeout(this.renewTimer);
    this.hbTimer = this.renewTimer = null;
    for (const [id, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new RpcError("unavailable", `connection lost (${reason})`));
      this.pending.delete(id);
    }
    if (!this.closed) {
      this.closed = true;
      this.emit("close", reason);
    }
  }

  private closeWith(reason: string): void {
    try {
      this.ws?.close();
    } catch {
      /* */
    }
    this.teardown(reason);
  }

  close(): void {
    this.closeWith("client closed");
  }
}
