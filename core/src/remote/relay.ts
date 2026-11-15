/**
 * Melon Connect through the Melon Cloud relay — reach an environment that has no
 * inbound port and no SSH. The relay only splices bytes: what crosses it is the environment Core's OWN TLS session,
 * and clients pin that Core's certificate + environment key, so the relay never sees plaintext and can't impersonate.
 *
 *   CloudAccount : a Melon Cloud sign-in (device-code flow on headless hosts), rotating refresh token in the secret store.
 *   RelayHost    : environment side. Registers this environment (Ed25519 proof over a single-use nonce), holds the
 *                  `listen` socket with reconnect/backoff, and pipes each accepted stream to the local Core TLS port.
 *   RelayDialer  : client side. A loopback TCP listener; every accepted socket is piped over `dial/<environmentId>`, so
 *                  the unchanged, pinned-TLS EnvironmentClient simply connects to `https://127.0.0.1:<port>`.
 *
 * A relay route is a RouteConfig `{ kind: "relay", url: "wss://<cloud>/v1/connect/dial/<environmentId>",
 * tlsFingerprint }` — the ws(s) scheme distinguishes it from a public-CA tunnel hostname (https://).
 *
 * Melon Cloud only serves official builds: every request and upgrade carries the browser version's build proof.
 * The shell of an official build passes MELON_CLOUD_VERSION + MELON_CLOUD_BUILD_KEY to
 * its Core; a headless host needs them exported. Without them (a self-build) nothing here touches the network.
 */
import { createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { hostname } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { RpcError } from "@melon/rpc-protocol";
import type { EnvironmentIdentityStore } from "./identity.js";
import { deleteSecret, getSecret, setSecret } from "../secrets-store.js";
import { logDebug } from "../log.js";

/** Pause the producer once this many bytes are queued towards the other side; resume below LOW_WATER. */
const HIGH_WATER = 4 * 1024 * 1024;
const LOW_WATER = 1024 * 1024;
/** The relay caps frames at 1 MB; TCP reads are 64 KB by default, so a chunk is always one frame. */
const MAX_FRAME = 1024 * 1024;

export const isRelayDialUrl = (url: string | undefined): boolean =>
  !!url && /^wss?:\/\/[^/]+\/v1\/connect\/dial\/[^/]+$/.test(url);

export const relayDialUrl = (cloud: string, environmentId: string): string =>
  `${cloud.replace(/\/$/, "").replace(/^http/, "ws")}/v1/connect/dial/${encodeURIComponent(environmentId)}`;

export const registerMessage = (accountId: string, environmentId: string, nonce: string): string =>
  `melon-connect-register\n${accountId}\n${environmentId}\n${nonce}`;

let buildOverride: { version: string; key: string } | null = null;
/** The shell hands its build proof over RPC (`remote.cloudCredentials`) instead of the environment, so it never
 *  lands in process.env (which every terminal and agent inherits). The environment still wins when set. */
export function setCloudBuild(b: { version: string; key: string } | null): void {
  buildOverride = b && b.version && b.key && b.key.length >= 32 ? { version: b.version, key: b.key } : null;
}

/** This Core's build proof for Melon Cloud, or null when it has none (a self-build). Read live from the environment. */
export function cloudBuild(env: NodeJS.ProcessEnv = process.env): { version: string; key: string } | null {
  const version = env.MELON_CLOUD_VERSION?.trim();
  const key = env.MELON_CLOUD_BUILD_KEY?.trim();
  if (version && key && key.length >= 32) return { version, key };
  return env === process.env ? buildOverride : null;
}

const NO_BUILD =
  "Melon Cloud isn't available in this build of Melon (no build key: set MELON_CLOUD_VERSION and MELON_CLOUD_BUILD_KEY)";

/** X-Melon-* headers for `method url`: hex HMAC-SHA256(key, "<version>\n<unix s>\n<METHOD>\n<path>"). Throws without a build. */
export function cloudBuildHeaders(method: string, url: string): Record<string, string> {
  const b = cloudBuild();
  if (!b) throw new RpcError("unavailable", NO_BUILD);
  const ts = String(Math.floor(Date.now() / 1000));
  const path = new URL(url.replace(/^ws/, "http")).pathname;
  const sig = createHmac("sha256", b.key).update(`${b.version}\n${ts}\n${method.toUpperCase()}\n${path}`).digest("hex");
  return { "x-melon-version": b.version, "x-melon-timestamp": ts, "x-melon-signature": sig };
}

const cloudOrigin = (url: string): string => new URL(url.replace(/^ws/, "http")).origin;

const platformName = (): string =>
  process.platform === "darwin" ? "mac" : process.platform === "win32" ? "windows" : process.platform;

const backoff = (attempt: number): number =>
  Math.min(60_000, 1000 * 2 ** Math.min(attempt, 6)) * (0.75 + Math.random() * 0.5);

/**
 * Pipe a TCP socket and a relay WebSocket both ways with backpressure, closing each when the other ends. Socket
 * bytes read before the WebSocket is open are held (the socket is paused, so at most one read is buffered).
 */
export function spliceSocket(sock: Socket, ws: WebSocket, onEnd?: () => void): void {
  let queued = 0;
  let paused = false;
  let ended = false;
  const early: Buffer[] = [];
  const end = (): void => {
    if (ended) return;
    ended = true;
    sock.destroy();
    if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(1000);
    onEnd?.();
  };
  const sendChunk = (chunk: Buffer): void => {
    for (let i = 0; i < chunk.length; i += MAX_FRAME) {
      const part = chunk.subarray(i, i + MAX_FRAME);
      queued += part.length;
      ws.send(part, { binary: true }, () => {
        queued -= part.length;
        if (paused && queued <= LOW_WATER) {
          paused = false;
          sock.resume();
        }
      });
    }
    if (!paused && queued > HIGH_WATER) {
      paused = true;
      sock.pause();
    }
  };
  sock.on("data", (chunk: Buffer) => {
    if (ws.readyState === ws.OPEN) sendChunk(chunk);
    else {
      early.push(chunk);
      sock.pause();
    }
  });
  const onOpen = (): void => {
    for (const c of early.splice(0)) sendChunk(c);
    if (!paused) sock.resume();
  };
  if (ws.readyState === ws.OPEN) onOpen();
  else ws.once("open", onOpen);
  let draining = false;
  ws.on("message", (data: Buffer, isBinary: boolean) => {
    if (!isBinary) return end(); // the relay only carries bytes
    if (!sock.write(data) && !draining) {
      draining = true;
      ws.pause();
      sock.once("drain", () => {
        draining = false;
        ws.resume();
      });
    }
  });
  ws.on("close", end);
  ws.on("error", end);
  sock.on("close", end);
  sock.on("error", end);
}

// ── account ──────────────────────────────────────────────────────────────────────────────────────────

interface StoredSession {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  accountId: string;
  email: string;
  deviceId: string;
}
interface SessionJson {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  account: { id: string; email: string };
  deviceId: string;
}

/** One Melon Cloud account sign-in, persisted (encrypted) in this Core's secret store, keyed by the cloud origin. */
export class CloudAccount {
  readonly base: string;
  private f: typeof fetch;
  private refreshing: Promise<string> | null = null;
  private pending: { userCode: string; verificationUri: string } | null = null;

  constructor(
    private home: string,
    cloud: string,
    f?: typeof fetch,
  ) {
    this.base = cloudOrigin(cloud);
    this.f = f ?? fetch;
  }

  // Secret names are per cloud origin, so a staging and a production cloud never share (and rotate away) a session.
  private get secretName(): string {
    return `melon.cloud.session.${Buffer.from(this.base).toString("base64url")}`;
  }
  private session(): StoredSession | null {
    try {
      const s = getSecret(this.home, this.secretName);
      return s ? (JSON.parse(s) as StoredSession) : null;
    } catch {
      return null;
    }
  }
  private store(j: SessionJson): void {
    const s: StoredSession = {
      accessToken: j.accessToken,
      refreshToken: j.refreshToken,
      expiresAt: Date.now() + j.expiresIn * 1000,
      accountId: j.account.id,
      email: j.account.email,
      deviceId: j.deviceId,
    };
    setSecret(this.home, this.secretName, JSON.stringify(s));
  }

  status(): {
    cloud: string;
    signedIn: boolean;
    account?: string;
    accountId?: string;
    userCode?: string;
    verificationUri?: string;
  } {
    const s = this.session();
    return {
      cloud: this.base,
      signedIn: !!s,
      account: s?.email,
      accountId: s?.accountId,
      userCode: this.pending?.userCode,
      verificationUri: this.pending?.verificationUri,
    };
  }

  get accountId(): string | undefined {
    return this.session()?.accountId;
  }

  /** Raw call; maps HTTP errors onto RpcErrors (the cloud's `{error:{code,message}}` body is surfaced). */
  async request<T>(
    method: string,
    path: string,
    o: { body?: unknown; token?: string } = {},
  ): Promise<{ status: number; json: T }> {
    const headers: Record<string, string> = cloudBuildHeaders(method, `${this.base}${path}`);
    if (o.body !== undefined) headers["content-type"] = "application/json";
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    let r: Response;
    try {
      r = await this.f(`${this.base}${path}`, {
        method,
        headers,
        body: o.body === undefined ? undefined : JSON.stringify(o.body),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      throw new RpcError("unavailable", `Melon Cloud unreachable: ${(e as Error).message}`);
    }
    const json = (r.status === 204 ? {} : await r.json().catch(() => ({}))) as T;
    return { status: r.status, json };
  }

  private fail(status: number, j: unknown, what: string): never {
    const e = (j as { error?: { code?: string; message?: string } }).error;
    throw new RpcError(
      status === 401
        ? "unauthenticated"
        : status === 404
          ? "not_found"
          : status === 429
            ? "rate_limited"
            : status === 403
              ? "permission_denied"
              : status >= 500
                ? "unavailable"
                : "invalid_params",
      e?.message ? `${what}: ${e.message}` : `${what}: HTTP ${status}`,
      e?.code ? { code: e.code } : undefined,
    );
  }

  /** Device-code sign-in (headless hosts). Resolves once a signed-in Melon approved `userCode`. */
  async signInDevice(
    onPrompt?: (p: { userCode: string; verificationUri: string; expiresIn: number }) => void,
    name = hostname(),
  ): Promise<void> {
    const start = await this.request<{
      deviceCode: string;
      userCode: string;
      verificationUri: string;
      interval: number;
      expiresIn: number;
    }>("POST", "/v1/auth/device", { body: { name: name.slice(0, 64), platform: platformName() } });
    if (start.status !== 200) this.fail(start.status, start.json, "sign-in");
    const a = start.json;
    this.pending = { userCode: a.userCode, verificationUri: a.verificationUri };
    onPrompt?.({ ...this.pending, expiresIn: a.expiresIn });
    let interval = Math.max(1, a.interval) * 1000;
    const deadline = Date.now() + a.expiresIn * 1000;
    try {
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, interval));
        const t = await this.request<SessionJson>("POST", "/v1/auth/device/token", {
          body: { deviceCode: a.deviceCode },
        });
        if (t.status === 200) {
          this.store(t.json);
          return;
        }
        if (t.status === 428) continue;
        if (t.status === 429)
          interval += 5000; // slow down
        else if (t.status === 410) throw new RpcError("deadline_exceeded", "the sign-in code expired; try again");
        else this.fail(t.status, t.json, "sign-in");
      }
      throw new RpcError("deadline_exceeded", "the sign-in code expired; try again");
    } finally {
      this.pending = null;
    }
  }

  /** A valid access token, refreshing (single-flight) when it is about to expire. */
  async accessToken(): Promise<string> {
    const s = this.session();
    if (!s)
      throw new RpcError(
        "unauthenticated",
        `not signed in to Melon Cloud (${this.base}); run \`melon-core connect relay login\``,
      );
    if (s.expiresAt - Date.now() > 60_000) return s.accessToken;
    return (this.refreshing ??= this.refresh(s).finally(() => {
      this.refreshing = null;
    }));
  }

  private async refresh(s: StoredSession): Promise<string> {
    const r = await this.request<SessionJson>("POST", "/v1/auth/refresh", { body: { refreshToken: s.refreshToken } });
    if (r.status === 200) {
      this.store(r.json);
      return r.json.accessToken;
    }
    // The refresh token rotated away (or was reused and the device revoked): this sign-in is over.
    if (r.status === 401) deleteSecret(this.home, this.secretName);
    this.fail(r.status, r.json, "session refresh");
  }

  /** Authenticated JSON call (refreshing first when needed). */
  async api<T>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await this.request<T>(method, path, { body, token: await this.accessToken() });
    if (r.status < 200 || r.status >= 300) this.fail(r.status, r.json, `${method} ${path}`);
    return r.json;
  }

  async signOut(): Promise<void> {
    const s = this.session();
    if (s) await this.request("POST", "/v1/auth/logout", { token: s.accessToken }).catch(() => undefined);
    deleteSecret(this.home, this.secretName);
  }
}

/**
 * The desktop app's Melon Cloud session, handed to the Core over RPC (`remote.cloudCredentials`): the shell owns the
 * sign-in and refreshes the token itself, so nothing is persisted here and there is no refresh token.
 */
export class TokenCloudAccount extends CloudAccount {
  private token = "";
  private acct: string | undefined;

  setToken(token: string): void {
    this.token = token;
  }
  override get accountId(): string | undefined {
    return this.acct;
  }
  override async accessToken(): Promise<string> {
    if (!this.token) throw new RpcError("unauthenticated", "no Melon Cloud session from the app yet");
    return this.token;
  }
  /** Which account the current token belongs to (needed to sign the environment registration). */
  async resolveAccountId(): Promise<string> {
    const j = await this.api<{ account: { id: string } }>("GET", "/v1/account");
    this.acct = j.account.id;
    return this.acct;
  }
}

// ── environment (host) side ──────────────────────────────────────────────────────────────────────────

interface HostConfig {
  cloud: string;
  environmentId?: string;
  registered?: boolean;
  /** How it was registered: `host` (CLI, account-wide dial) or `space-host` (desktop app, grant-gated dial). */
  kind?: "host" | "space-host";
  accountId?: string;
}

export type RelayHostState = "stopped" | "connecting" | "online" | "error";

export interface RelayHostDeps {
  home: string;
  identity: EnvironmentIdentityStore;
  account: CloudAccount;
  /** The local Core's TLS port (resolved on every stream, so a restarted Core on a new port is picked up). */
  localPort: () => number | Promise<number>;
  timings?: { minBackoffMs?: number };
  /** Registration kind sent to the cloud. Omitted = the cloud's default (`host`), as the CLI always did. */
  kind?: "space-host";
}

const hostCfgPath = (home: string): string => join(home, "environment", "relay.json");
const ENV_TOKEN = "melon.cloud.envToken";

export class RelayHost extends EventEmitter<{ state: [RelayHostState] }> {
  state: RelayHostState = "stopped";
  lastError?: string;
  private cfg: HostConfig;
  private listener: WebSocket | null = null;
  private streams = new Set<WebSocket>();
  private stopped = true;
  private timer: NodeJS.Timeout | null = null;

  constructor(private d: RelayHostDeps) {
    super();
    let cfg: HostConfig | null = null;
    try {
      if (existsSync(hostCfgPath(d.home))) cfg = JSON.parse(readFileSync(hostCfgPath(d.home), "utf8")) as HostConfig;
    } catch {
      cfg = null;
    }
    this.cfg = cfg?.cloud === d.account.base ? cfg : { cloud: d.account.base };
  }

  private save(): void {
    mkdirSync(join(this.d.home, "environment"), { recursive: true, mode: 0o700 });
    writeFileSync(hostCfgPath(this.d.home), JSON.stringify(this.cfg), { mode: 0o600 });
  }
  private setState(s: RelayHostState, err?: string): void {
    this.lastError = err;
    if (this.state !== s) {
      this.state = s;
      this.emit("state", s);
    }
  }

  get registered(): boolean {
    return (
      !!this.cfg.registered &&
      this.cfg.environmentId === this.d.identity.file.environmentId &&
      (this.cfg.kind ?? "host") === (this.d.kind ?? "host") &&
      (!this.cfg.accountId || !this.d.account.accountId || this.cfg.accountId === this.d.account.accountId) &&
      !!getSecret(this.d.home, ENV_TOKEN)
    );
  }

  get running(): boolean {
    return !this.stopped;
  }

  /** The URL another device dials to reach this environment. */
  get dialUrl(): string {
    return relayDialUrl(this.d.account.base, this.d.identity.file.environmentId);
  }

  status(): {
    cloud: string;
    registered: boolean;
    environmentId: string;
    state: RelayHostState;
    streams: number;
    error?: string;
  } {
    return {
      cloud: this.d.account.base,
      registered: this.registered,
      environmentId: this.d.identity.file.environmentId,
      state: this.state,
      streams: this.streams.size,
      error: this.lastError,
    };
  }

  /** Prove possession of the ENVIRONMENT key over a single-use nonce bound to the signed-in account. */
  async register(): Promise<{ environmentId: string }> {
    const id = this.d.identity.file.environmentId;
    const accountId = this.d.account.accountId;
    if (!accountId)
      throw new RpcError("unauthenticated", "sign in to Melon Cloud first (`melon-core connect relay login`)");
    const { nonce } = await this.d.account.api<{ nonce: string }>("GET", "/v1/connect/nonce");
    const r = await this.d.account.api<{ environmentId: string; envToken: string }>(
      "POST",
      "/v1/connect/environments",
      {
        environmentId: id,
        name: this.d.identity.file.name.slice(0, 100),
        publicKey: this.d.identity.file.publicKey,
        fingerprint: this.d.identity.fingerprint,
        nonce,
        signature: this.d.identity.sign(registerMessage(accountId, id, nonce)),
        ...(this.d.kind ? { kind: this.d.kind } : {}),
      },
    );
    setSecret(this.d.home, ENV_TOKEN, r.envToken);
    this.cfg = {
      cloud: this.d.account.base,
      environmentId: id,
      registered: true,
      accountId,
      ...(this.d.kind ? { kind: this.d.kind } : {}),
    };
    this.save();
    // A live listener used the previous token; the relay just closed it — reconnect with the new one.
    if (!this.stopped) this.reconnect(0);
    return { environmentId: id };
  }

  async unregister(): Promise<void> {
    await this.d.account.api(
      "DELETE",
      `/v1/connect/environments/${encodeURIComponent(this.d.identity.file.environmentId)}`,
    );
    this.stop();
    deleteSecret(this.d.home, ENV_TOKEN);
    this.cfg = { cloud: this.d.account.base };
    this.save();
  }

  start(): void {
    if (!this.registered) throw new RpcError("invalid_params", "register this environment with Melon Cloud first");
    if (!this.stopped) return;
    this.stopped = false;
    this.connect(0);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.listener?.close(1000);
    this.listener = null;
    for (const s of this.streams) s.close(1000);
    this.streams.clear();
    this.setState("stopped");
  }

  private reconnect(attempt: number): void {
    if (this.timer) clearTimeout(this.timer);
    const old = this.listener;
    this.listener = null;
    old?.removeAllListeners("close");
    old?.close(1000);
    this.connect(attempt);
  }

  private later(attempt: number): void {
    if (this.stopped) return;
    const ms = Math.max(this.d.timings?.minBackoffMs ?? 0, backoff(attempt));
    this.timer = setTimeout(() => this.connect(attempt + 1), ms);
    this.timer.unref?.();
  }

  private wsUrl(path: string): string {
    return `${this.d.account.base.replace(/^http/, "ws")}${path}`;
  }

  private connect(attempt: number): void {
    if (this.stopped) return;
    const token = getSecret(this.d.home, ENV_TOKEN);
    if (!token) return this.setState("error", "not registered with Melon Cloud");
    if (!cloudBuild()) return this.setState("error", NO_BUILD);
    this.setState("connecting", this.lastError);
    const url = this.wsUrl("/v1/connect/listen");
    const ws = new WebSocket(url, {
      headers: { ...cloudBuildHeaders("GET", url), authorization: `Bearer ${token}` },
      handshakeTimeout: 15_000,
    });
    this.listener = ws;
    let fatal = false;
    ws.on("unexpected-response", (_req, res) => {
      // 401: the env token was rotated by another registration or the environment was removed — retrying won't help.
      // 426: Melon Cloud no longer supports this version — neither will it.
      fatal = res.statusCode === 401 || res.statusCode === 426;
      this.setState(
        "error",
        res.statusCode === 401
          ? "Melon Cloud refused this environment's token; register again"
          : res.statusCode === 426
            ? "this version of Melon is no longer supported by Melon Cloud; update Melon"
            : `relay HTTP ${res.statusCode}`,
      );
      ws.terminate();
    });
    ws.on("open", () => {
      attempt = 0;
      this.setState("online");
    });
    ws.on("message", (raw, isBinary) => {
      if (isBinary) return;
      let m: { type?: string; streamId?: string };
      try {
        m = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (m.type === "open" && typeof m.streamId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(m.streamId))
        void this.accept(m.streamId, token);
    });
    ws.on("error", (e) => logDebug("relay", "listen socket error", e));
    ws.on("close", (code) => {
      if (this.listener !== ws) return;
      this.listener = null;
      if (this.stopped) return;
      // 4409 = replaced by a newer listener (another process with the same token): back off rather than fight it.
      // 4410 = the environment was removed from the account.
      if (fatal || code === 4410) {
        if (code === 4410) this.setState("error", "this environment was removed from Melon Cloud");
        return;
      }
      this.setState("connecting", code === 4409 ? "another listener took over" : this.lastError);
      this.later(code === 4409 ? Math.max(attempt, 4) : attempt);
    });
  }

  /** One dialed stream: open `accept/<streamId>` and splice it with a fresh TCP connection to the local Core. */
  private async accept(streamId: string, token: string): Promise<void> {
    let port: number;
    try {
      port = await this.d.localPort();
    } catch (e) {
      this.lastError = `local Core not reachable: ${(e as Error).message}`;
      return;
    }
    const url = this.wsUrl(`/v1/connect/accept/${streamId}`);
    let build: Record<string, string>;
    try {
      build = cloudBuildHeaders("GET", url);
    } catch (e) {
      this.lastError = (e as Error).message;
      return;
    }
    const ws = new WebSocket(url, {
      headers: { ...build, authorization: `Bearer ${token}` },
      handshakeTimeout: 10_000,
    });
    this.streams.add(ws);
    const sock = createConnection({ host: "127.0.0.1", port });
    spliceSocket(sock, ws, () => this.streams.delete(ws));
  }
}

// ── client (dialing) side ────────────────────────────────────────────────────────────────────────────

export interface RelayDialerOptions {
  /** `wss://<cloud>/v1/connect/dial/<environmentId>` */
  dialUrl: string;
  /** A Melon Cloud user access token for the account that owns the environment. */
  token: () => Promise<string>;
}

/** Loopback TCP listener → relay `dial`. Bound to 127.0.0.1 only; never reachable from another machine. */
export class RelayDialer {
  private server: Server | null = null;
  private sockets = new Set<Socket>();
  port = 0;
  lastClose?: { code: number; reason: string };

  readonly dialUrl: string;

  constructor(private o: RelayDialerOptions) {
    this.dialUrl = o.dialUrl;
    if (!isRelayDialUrl(o.dialUrl)) throw new RpcError("invalid_params", `not a relay dial URL: ${o.dialUrl}`);
    const u = new URL(o.dialUrl);
    const local = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]";
    // The relay sees only ciphertext either way, but the bearer token must not cross the network in the clear.
    if (u.protocol !== "wss:" && !local)
      throw new RpcError("permission_denied", "refusing a relay over plaintext ws:// (use wss://)");
  }

  async start(): Promise<number> {
    if (this.server) return this.port;
    const server = createServer((sock) => void this.onSocket(sock));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    this.server = server;
    this.port = (server.address() as { port: number }).port;
    return this.port;
  }

  private async onSocket(sock: Socket): Promise<void> {
    this.sockets.add(sock);
    sock.on("close", () => this.sockets.delete(sock));
    sock.pause();
    let token: string;
    let build: Record<string, string>;
    try {
      build = cloudBuildHeaders("GET", this.o.dialUrl);
      token = await this.o.token();
    } catch (e) {
      this.lastClose = { code: 4401, reason: (e as Error).message };
      sock.destroy();
      return;
    }
    if (sock.destroyed) return;
    const ws = new WebSocket(this.o.dialUrl, {
      headers: { ...build, authorization: `Bearer ${token}` },
      handshakeTimeout: 15_000,
    });
    ws.on("close", (code, reason) => {
      if (code !== 1000) this.lastClose = { code, reason: reason.toString() };
    });
    ws.on("unexpected-response", (_req, res) => {
      this.lastClose = { code: res.statusCode ?? 0, reason: `relay HTTP ${res.statusCode}` };
      ws.terminate();
      sock.destroy();
    });
    spliceSocket(sock, ws);
    sock.resume();
  }

  stop(): void {
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    this.server?.close();
    this.server = null;
  }
}
