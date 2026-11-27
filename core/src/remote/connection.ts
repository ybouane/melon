/**
 * EnvironmentClient — ONE secure session from this machine to ONE Melon Server over ONE route (direct LAN, a Cloudflare
 * Quick Tunnel, or an SSH forward). The route is never trusted: the Noise handshake authenticates the server against its
 * PINNED identity key (a different key is a key change, never accepted silently) and this device against the server's
 * authorization table. Over the encrypted session it speaks the app messages (hello/welcome with event resume, req/res
 * with deadlines and cancellation, evt with sequence numbers, PTY stream frames) plus TCP port-forward channels.
 */
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { REMOTE_PROTOCOL_VERSION, RpcError, type RpcErrorCode, type StreamFrame } from "@melon/rpc-protocol";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { DeviceIdentity } from "./device.js";
import { tunnelAwareLookup } from "./dnsfallback.js";
import {
  FrameType,
  SessionError,
  WS_PATH,
  WS_SUBPROTOCOL,
  clientHandshake,
  type Frame,
  type SecureChannel,
  type ServerHello,
} from "../secure/session.js";

export interface EnvironmentPin {
  /** `ms2_…` — derived from the key; what the Noise prologue binds. */
  serverId: string;
  /** The pinned Ed25519 identity key (raw, base64url). */
  edPub: string;
}

export interface LinkTarget {
  /** `ws(s)://host[:port]` (the client appends `/v2/connect`). */
  baseUrl: string;
}

export interface ClientEvents {
  event: [event: string, payload: unknown, seq: number];
  stream: [frame: StreamFrame];
  /** A terminal's output was skipped (flow control): re-attach it to get its scrollback. */
  streamGap: [streamId: string];
  close: [reason: string];
  gap: [];
  /** Waiting for an authorized device to approve this one (first pairing). */
  pending: [info: { requestId: string; fingerprint: string; expiresAt: number }];
}

/** `wss://x.trycloudflare.com` → `wss://x.trycloudflare.com/v2/connect`. */
export const connectUrl = (base: string): string => {
  const u = new URL(base);
  if (u.protocol === "https:") u.protocol = "wss:";
  if (u.protocol === "http:") u.protocol = "ws:";
  u.pathname = WS_PATH;
  u.search = "";
  return u.toString();
};

/** Cheap reachability check: is a Melon Server answering at `base`, and is it the one we mean? (Unauthenticated: a
 *  hint for route ordering only; the session handshake is what proves identity.) */
export async function probeHello(base: string, serverId: string, timeoutMs = 3500): Promise<number> {
  const u = new URL(base);
  u.protocol = u.protocol === "wss:" ? "https:" : u.protocol === "ws:" ? "http:" : u.protocol;
  u.pathname = "/v2/hello";
  const t0 = Date.now();
  const j = await new Promise<{ status: number; body: { melon?: boolean; serverId?: string; edPub?: string } | null }>((resolve, reject) => {
    const req = (u.protocol === "https:" ? httpsRequest : httpRequest)(u, { lookup: tunnelAwareLookup as never, timeout: timeoutMs }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (data.length < 4096 ? (data += c) : undefined));
      res.on("end", () => {
        let body = null;
        try {
          body = JSON.parse(data);
        } catch {
          /* not JSON */
        }
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on("timeout", () => req.destroy(new Error("no answer")));
    req.on("error", (e) => reject(new RpcError("unavailable", `${u.host}: ${e.message}`)));
    req.end();
  });
  if (j.status !== 200 || !j.body?.melon) throw new RpcError("unavailable", `${u.host} is not a Melon Server (HTTP ${j.status})`);
  if (j.body.serverId !== serverId)
    throw new RpcError("environment_mismatch", `${u.host} is a different Melon Server`, { kind: "wrong-server", presented: j.body.edPub, presentedServerId: j.body.serverId });
  return Date.now() - t0;
}

export interface ConnectOptions {
  target: LinkTarget;
  pin: EnvironmentPin;
  device: DeviceIdentity;
  /** First contact through an invitation (QR / link / SSH bootstrap). */
  invite?: { id: string; secret: Buffer };
  /** The account's access key for this server (docs/ACCOUNT-ACCESS.md): proven in the handshake. */
  account?: { epoch: number; sign(message: Buffer): string };
  resumeFromSeq?: number;
  epoch?: string;
  connectTimeoutMs?: number;
  clientName?: string;
  app?: string;
}

/** Maps a session failure to the RPC error the link/supervisor reason about. */
export function sessionToRpc(e: unknown): RpcError {
  if (e instanceof RpcError) return e;
  if (e instanceof SessionError) {
    switch (e.code) {
      case "key-changed":
        return new RpcError("environment_mismatch", "this server's identity key changed — it must be verified again before Melon trusts it", { kind: "key-changed", presented: e.detail?.presented });
      case "wrong-server":
      case "bad-certificate":
        return new RpcError("environment_mismatch", e.message, { kind: e.code });
      case "denied":
        return new RpcError(e.message === "rate-limited" ? "rate_limited" : "unauthenticated", e.message === "revoked" ? "this device's access was revoked" : e.message === "unknown-device" ? "this device isn't authorized on the server" : `access denied (${e.message})`, { kind: "denied", reason: e.message });
      case "version":
        return new RpcError("version_mismatch", e.message);
      default:
        return new RpcError("unavailable", e.message);
    }
  }
  return new RpcError("unavailable", (e as Error)?.message ?? String(e));
}

export class EnvironmentClient extends EventEmitter<ClientEvents> {
  private ch: SecureChannel | null = null;
  private nextId = 1;
  private nextChannel = 2;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer?: NodeJS.Timeout }>();
  private forwards = new Map<number, { onData: (b: Buffer) => void; onClose: () => void; onOpen?: () => void }>();
  closed = false;
  private welcomed: ((err?: Error) => void) | null = null;
  server!: ServerHello;
  /** The server's row id for this device (from `welcome`). */
  deviceRowId?: string;
  environmentId?: string;
  managedBy?: "service" | "ephemeral" | "foreground";
  platform?: string;
  lastSeq = 0;
  epoch?: string;
  capabilities: string[] = [];
  readonly id = randomUUID();

  constructor(private o: ConnectOptions) {
    super();
    this.lastSeq = o.resumeFromSeq ?? 0;
    this.epoch = o.epoch;
  }

  get baseUrl(): string {
    return this.o.target.baseUrl;
  }
  /** Round trip over the session (the channel's pings), once measured. */
  get rttMs(): number | undefined {
    return this.ch?.rttMs;
  }
  has(cap: string): boolean {
    return this.capabilities.includes(cap);
  }

  async connect(): Promise<void> {
    const timeout = this.o.connectTimeoutMs ?? 8000;
    const ws = new WebSocket(connectUrl(this.o.target.baseUrl), [WS_SUBPROTOCOL], { handshakeTimeout: timeout, perMessageDeflate: false, maxPayload: 65_535, lookup: tunnelAwareLookup as never });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", (e) => reject(new RpcError("unavailable", e.message)));
      ws.once("unexpected-response", (_req, res) => reject(new RpcError("unavailable", `HTTP ${res.statusCode}`)));
    });
    let s;
    try {
      s = await clientHandshake(ws, {
        identity: this.o.device.session(),
        serverId: this.o.pin.serverId,
        pinnedEdPub: this.o.pin.edPub || undefined,
        app: this.o.app ?? "melon-service",
        invite: this.o.invite,
        account: this.o.account,
        timeoutMs: timeout,
      });
      let welcome: Record<string, unknown> = s.status;
      if (s.status.t === "pending") {
        this.emit("pending", s.status as never);
        welcome = (await s.approval) ?? {};
      }
      if (typeof welcome.deviceId === "string") this.deviceRowId = welcome.deviceId;
    } catch (e) {
      throw sessionToRpc(e);
    }
    this.server = s.server;
    this.capabilities = s.server.features;
    this.ch = s.channel;
    this.ch.on("frame", (f: Frame) => this.onFrame(f));
    this.ch.on("close", ({ code, reason }: { code: number; reason: string }) => this.teardown(`closed ${code} ${reason}`.trim()));
    await this.hello(timeout);
  }

  private hello(timeout: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new RpcError("unavailable", "the server didn't answer")), timeout);
      this.welcomed = (err?: Error) => {
        clearTimeout(t);
        this.welcomed = null;
        err ? reject(err) : resolve();
      };
      this.sendApp({ t: "hello", protocol: REMOTE_PROTOCOL_VERSION, clientName: this.o.clientName ?? "melon", resumeFromSeq: this.lastSeq || undefined, epoch: this.epoch });
    });
  }

  private sendApp(m: unknown): void {
    if (this.ch?.isOpen) this.ch.send(FrameType.Rpc, 0, JSON.stringify(m));
  }

  private onFrame(fr: Frame): void {
    if (fr.type === FrameType.StreamData) return void this.forwards.get(fr.channel)?.onData(fr.body);
    if (fr.type === FrameType.StreamCtl) {
      const fw = this.forwards.get(fr.channel);
      try {
        const m = JSON.parse(fr.body.toString());
        if (m.opened) fw?.onOpen?.();
        if (m.closed) {
          this.forwards.delete(fr.channel);
          fw?.onClose();
        }
      } catch {
        /* ignore */
      }
      return;
    }
    if (fr.type !== FrameType.Rpc) return;
    let f: any;
    try {
      f = JSON.parse(fr.body.toString("utf8"));
    } catch {
      return;
    }
    switch (f.t) {
      case "welcome": {
        if (f.serverId && f.serverId !== this.o.pin.serverId) {
          this.welcomed?.(new RpcError("environment_mismatch", "welcome from a different server"));
          return this.close();
        }
        this.environmentId = f.environmentId;
        this.managedBy = f.managedBy;
        this.platform = f.platform;
        if (f.gap) this.emit("gap");
        if (this.epoch && f.epoch && f.epoch !== this.epoch) {
          this.lastSeq = 0;
          if (!f.gap) this.emit("gap");
        }
        this.epoch = f.epoch;
        if (!f.gap && f.headSeq < this.lastSeq) this.lastSeq = f.headSeq;
        this.welcomed?.();
        return;
      }
      case "res": {
        const p = this.pending.get(f.id);
        if (!p) return;
        this.pending.delete(f.id);
        if (p.timer) clearTimeout(p.timer);
        if (f.ok) p.resolve(f.result);
        else p.reject(new RpcError((f.error.code as RpcErrorCode) ?? "internal", f.error.message, f.error.details));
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
      case "stream.gap":
        this.emit("streamGap", String(f.streamId));
        return;
      case "revoked":
        this.closeWith("revoked");
        return;
    }
  }

  /** Typed RPC with a deadline (default 60s) and cancellation. */
  call<T = unknown>(method: string, params: unknown, opts: { deadlineMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    if (!this.ch?.isOpen) return Promise.reject(new RpcError("unavailable", "not connected"));
    const id = this.nextId++;
    const dl = opts.deadlineMs ?? 60_000;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.sendApp({ t: "cancel", id });
        reject(new RpcError("deadline_exceeded", `${method} exceeded ${dl}ms`));
      }, dl + 1500); // the server enforces `dl`; this is a backstop for a dead link
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      opts.signal?.addEventListener(
        "abort",
        () => {
          if (!this.pending.delete(id)) return;
          clearTimeout(timer);
          this.sendApp({ t: "cancel", id });
          reject(new RpcError("cancelled", "cancelled"));
        },
        { once: true },
      );
      this.sendApp({ t: "req", id, method, params, dl });
    });
  }

  sendStream(frame: StreamFrame): void {
    this.sendApp(frame);
  }

  /** A TCP connection to 127.0.0.1:port on the server (remote dev-server preview), as a stream channel. */
  openForward(port: number, h: { onData: (b: Buffer) => void; onClose: () => void }): Promise<{ write(b: Buffer): void; close(): void }> {
    if (!this.ch?.isOpen) return Promise.reject(new RpcError("unavailable", "not connected"));
    const ch = this.nextChannel++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.forwards.delete(ch);
        reject(new RpcError("unavailable", `port ${port} didn't open`));
      }, 10_000);
      this.forwards.set(ch, {
        onData: h.onData,
        onOpen: () => {
          clearTimeout(t);
          resolve({
            write: (b) => this.ch?.send(FrameType.StreamData, ch, b),
            close: () => {
              this.forwards.delete(ch);
              this.ch?.send(FrameType.StreamCtl, ch, JSON.stringify({ closed: { code: "client" } }));
            },
          });
        },
        onClose: () => {
          clearTimeout(t);
          reject(new RpcError("unavailable", `port ${port} refused`));
          h.onClose();
        },
      });
      this.ch!.send(FrameType.StreamOpen, ch, JSON.stringify({ kind: "tcp", port }));
    });
  }

  private teardown(reason: string): void {
    for (const [id, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new RpcError("unavailable", `connection lost (${reason})`));
      this.pending.delete(id);
    }
    for (const f of this.forwards.values()) f.onClose();
    this.forwards.clear();
    if (!this.closed) {
      this.closed = true;
      this.emit("close", reason);
    }
  }

  private closeWith(reason: string): void {
    try {
      this.ch?.close(1000, reason);
    } catch {
      /* */
    }
    this.teardown(reason);
  }

  close(): void {
    this.closeWith("client closed");
  }
}
