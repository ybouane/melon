/**
 * RemoteRuntime — owns the environment's identity, auth, audit log and (optionally) the network listener.
 * It always exists (so this Core can mint pairing URLs / list devices) but only LISTENS on a TCP port when
 * explicitly started: a desktop-managed Core stays unix-socket-only until the user enables exposure, while a
 * standalone `melon-core serve` listens on loopback by default.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ALL_REMOTE_SCOPES,
  RpcError,
  type EnvironmentIdentity,
  type GrantPairing,
  type GrantRoute,
  type Scope,
} from "@melon/rpc-protocol";
import type { SpaceId } from "@melon/types";
import type { CoreContext } from "../ctx.js";
import type { Router } from "../router.js";
import { AuditLog } from "./audit.js";
import { AuthManager, RESTRICTED_FORBIDDEN_SCOPES } from "./auth.js";
import { fromB64u } from "./crypto.js";
import { RelayHost, TokenCloudAccount, setCloudBuild } from "./relay.js";
import type { Db } from "./db.js";
import { loadOrCreateIdentity, type EnvironmentIdentityStore } from "./identity.js";
import { removeInstance, writeInstance } from "./instance.js";
import { startRemoteServer, type RemoteServer } from "./server.js";
import { lanAddresses, loadOrCreateTls } from "./tls.js";

export interface ListenOptions {
  host?: string;
  port?: number;
  /** Terminate TLS ourselves with a pinned self-signed cert (required when exposing beyond loopback). */
  tls?: boolean;
  allowInsecureHttp?: boolean;
  extraHosts?: string[];
  managedBy?: EnvironmentIdentity["managedBy"];
  launchedBy?: string;
}

export interface Exposure {
  enabled: boolean;
  host: string;
  port: number;
}

/** 100.64.0.0/10 (CGNAT) is what Tailscale hands out. */
export const isTailscaleIp = (ip: string): boolean => {
  const m = /^100\.(\d+)\./.exec(ip);
  return !!m && Number(m[1]) >= 64 && Number(m[1]) <= 127;
};

/** Scopes a Space grant carries: the default remote scopes minus anything environment-wide. */
export const GRANT_SCOPES: Scope[] = ALL_REMOTE_SCOPES.filter((s) => !RESTRICTED_FORBIDDEN_SCOPES.has(s));

export interface CloudCredentialsStatus {
  registered: boolean;
  state: string;
  environmentId: string;
  dialUrl?: string;
  error?: string;
}

export class RemoteRuntime {
  readonly db: Db;
  readonly identity: EnvironmentIdentityStore;
  readonly audit: AuditLog;
  readonly auth: AuthManager;
  server: RemoteServer | null = null;
  /** A loopback-only TLS listener the in-app relay host splices to, when the main listener isn't TLS (or is off). */
  loopbackServer: RemoteServer | null = null;
  relayHost: RelayHost | null = null;
  private cloud: TokenCloudAccount | null = null;
  private cloudChain: Promise<unknown> = Promise.resolve();
  private loopbackStarting: Promise<RemoteServer> | null = null;
  private router: Router | null = null;
  private lastListen: ListenOptions | null = null;

  constructor(
    readonly ctx: CoreContext,
    readonly coreVersion: string,
  ) {
    const db = ctx.getDb();
    if (!db) throw new Error("SQLite state is unavailable (better-sqlite3 failed to load)");
    this.db = db;
    this.identity = loadOrCreateIdentity(ctx.config.home);
    this.audit = new AuditLog(ctx.config.home);
    this.auth = new AuthManager({ db: this.db, identity: this.identity, audit: this.audit, home: ctx.config.home });
  }

  attachRouter(r: Router): void {
    this.router = r;
  }

  private exposureFile(): string {
    return join(this.ctx.config.home, "environment", "exposure.json");
  }
  loadExposure(): (Exposure & { tls: boolean }) | null {
    try {
      return existsSync(this.exposureFile()) ? JSON.parse(readFileSync(this.exposureFile(), "utf8")) : null;
    } catch {
      return null;
    }
  }
  saveExposure(e: Exposure & { tls: boolean }): void {
    mkdirSync(join(this.ctx.config.home, "environment"), { recursive: true, mode: 0o700 });
    writeFileSync(this.exposureFile(), JSON.stringify(e), { mode: 0o600 });
  }

  async listen(o: ListenOptions = {}): Promise<RemoteServer> {
    if (!this.router) throw new Error("router not attached");
    await this.stopListening();
    const host = o.host ?? "127.0.0.1";
    const loop = host === "127.0.0.1" || host === "::1" || host === "localhost";
    const wantTls = o.tls ?? !loop;
    const tls = wantTls ? await loadOrCreateTls(this.ctx.config.home, o.extraHosts ?? []) : undefined;
    const server = await startRemoteServer({
      ctx: this.ctx,
      router: this.router,
      auth: this.auth,
      identity: this.identity,
      audit: this.audit,
      coreVersion: this.coreVersion,
      host,
      port: o.port ?? 0,
      tls,
      allowInsecureHttp: o.allowInsecureHttp,
      extraHosts: o.extraHosts,
      managedBy: o.managedBy,
    });
    this.server = server;
    this.lastListen = o;
    writeInstance(this.ctx.config.home, {
      pid: process.pid,
      host: server.host,
      port: server.port,
      tls: server.tls,
      version: this.coreVersion,
      environmentId: this.identity.file.environmentId,
      startedAt: Date.now(),
      managedBy: o.managedBy ?? "foreground",
      launchedBy: o.launchedBy,
    });
    return server;
  }

  async stopListening(): Promise<void> {
    const s = this.server;
    this.server = null;
    if (s) {
      await s.close();
      removeInstance(this.ctx.config.home);
    }
  }

  /** Base URLs another device can use to reach this Core directly (LAN addresses when exposed). */
  urls(): string[] {
    const s = this.server;
    if (!s) return [];
    const scheme = s.tls ? "https" : "http";
    if (s.host === "0.0.0.0" || s.host === "::") return lanAddresses().map((a) => `${scheme}://${a}:${s.port}`);
    return [`${scheme}://${s.host}:${s.port}`];
  }

  /** A pairing URL: `melon-pair://<host:port>?e=<envId>&t=<token>&fp=<pubkey fp>&tls=<cert fp>&n=<name>&s=https|http`. */
  pairingUrl(base: string, token: string): string {
    const u = new URL("melon-pair://" + base.replace(/^https?:\/\//, ""));
    u.searchParams.set("e", this.identity.file.environmentId);
    u.searchParams.set("t", token);
    u.searchParams.set("fp", this.identity.fingerprint);
    u.searchParams.set("s", base.startsWith("https") ? "https" : "http");
    if (this.server?.tls) u.searchParams.set("tls", this.server.identity().tlsFingerprint ?? "");
    u.searchParams.set("n", this.identity.file.name);
    return u.toString();
  }

  /** Every live listener (main + the relay's loopback TLS one). */
  servers(): RemoteServer[] {
    return [this.server, this.loopbackServer].filter((s): s is RemoteServer => !!s);
  }

  rotateKeys(): string {
    this.identity.rotate();
    this.auth.invalidateAllSessions();
    for (const d of this.auth.listDevices()) for (const s of this.servers()) s.dropDevice(d.deviceId);
    return this.identity.fingerprint;
  }

  revokeDevice(id: string): void {
    this.auth.revokeDevice(id);
    for (const s of this.servers()) s.dropDevice(id);
  }

  // ── Melon Mobile: Space grants ─────────────────────────────────────────────────────────────────────

  /** The port of a TLS listener reachable on 127.0.0.1 (the main one when it serves TLS there, else our own). */
  async ensureLoopbackTls(): Promise<number> {
    const s = this.server;
    if (s?.tls && ["127.0.0.1", "0.0.0.0", "::", "localhost"].includes(s.host)) return s.port;
    if (this.loopbackServer) return this.loopbackServer.port;
    if (!this.router) throw new Error("router not attached");
    this.loopbackStarting ??= (async () => {
      const server = await startRemoteServer({
        ctx: this.ctx,
        router: this.router!,
        auth: this.auth,
        identity: this.identity,
        audit: this.audit,
        coreVersion: this.coreVersion,
        host: "127.0.0.1",
        port: 0,
        tls: await loadOrCreateTls(this.ctx.config.home),
        managedBy: this.lastListen?.managedBy ?? "foreground",
      });
      // Only ever created by an RPC, i.e. after the router is serving: ready at once.
      server.setReady();
      this.loopbackServer = server;
      return server;
    })().finally(() => {
      this.loopbackStarting = null;
    });
    return (await this.loopbackStarting).port;
  }

  /** Direct routes to this environment for a granted device: LAN / Tailscale when exposure is on (TLS only). */
  directRoutes(tlsFingerprint: string): GrantRoute[] {
    const s = this.server;
    if (!s || !s.tls) return [];
    const ips =
      s.host === "0.0.0.0" || s.host === "::"
        ? lanAddresses()
        : ["127.0.0.1", "::1", "localhost"].includes(s.host)
          ? []
          : [s.host];
    return ips.map((ip) => ({
      kind: isTailscaleIp(ip) ? "tailscale" : "lan",
      url: `https://${ip.includes(":") ? `[${ip}]` : ip}:${s.port}`,
      tlsFingerprint,
    }));
  }

  async grantSpaceAccess(p: {
    spaceId: string;
    devicePublicKey: string;
    deviceName: string;
  }): Promise<{ paired: true; deviceId: string } | { pairing: GrantPairing }> {
    if (typeof p?.spaceId !== "string" || !p.spaceId) throw new RpcError("invalid_params", "spaceId required");
    let keyOk = false;
    try {
      keyOk = typeof p.devicePublicKey === "string" && fromB64u(p.devicePublicKey).length === 32;
    } catch {
      keyOk = false;
    }
    if (!keyOk) throw new RpcError("invalid_params", "devicePublicKey must be a raw 32-byte Ed25519 key (base64url)");
    if (!(await this.ctx.store.getSpace(p.spaceId as SpaceId)))
      throw new RpcError("not_found", `space not found: ${p.spaceId}`);
    const known = this.auth.deviceByKey(p.devicePublicKey);
    if (known) {
      if (known.spaces) this.auth.addDeviceSpace(known.deviceId, p.spaceId);
      for (const s of this.servers()) s.refreshDevice(known.deviceId, "reverify");
      this.audit.write({ event: "grant.space.added", deviceId: known.deviceId, detail: p.spaceId });
      return { paired: true, deviceId: known.deviceId };
    }
    await this.ensureLoopbackTls();
    const tls = await loadOrCreateTls(this.ctx.config.home);
    const { token, expiresAt } = this.auth.createPairingToken({
      ttlSec: 15 * 60,
      scopes: GRANT_SCOPES,
      bindDevicePublicKey: p.devicePublicKey,
      spaces: [p.spaceId],
      label: `space-grant:${String(p.deviceName ?? "").slice(0, 40)}`,
    });
    const routes = this.directRoutes(tls.fingerprint);
    const relay = this.relayHost;
    if (relay && relay.registered && relay.running)
      routes.push({ kind: "relay", url: relay.dialUrl, tlsFingerprint: tls.fingerprint });
    const first = routes.find((r) => r.kind !== "relay");
    const u = new URL("melon-pair://" + (first ? first.url.replace(/^https:\/\//, "") : "relay"));
    u.searchParams.set("e", this.identity.file.environmentId);
    u.searchParams.set("t", token);
    u.searchParams.set("fp", this.identity.fingerprint);
    u.searchParams.set("s", "https");
    u.searchParams.set("tls", tls.fingerprint);
    const r = routes.find((x) => x.kind === "relay");
    if (r) u.searchParams.set("r", r.url);
    u.searchParams.set("n", this.identity.file.name);
    return {
      pairing: {
        url: u.toString(),
        environmentId: this.identity.file.environmentId,
        fingerprint: this.identity.fingerprint,
        tlsFingerprint: tls.fingerprint,
        expiresAt,
        routes,
      },
    };
  }

  /** Remove a Space from devices; closes their sockets now (they reconnect with what is left, if anything). */
  revokeSpaceAccess(p: { spaceId: string; deviceIds?: string[] }): { revoked: string[] } {
    if (typeof p?.spaceId !== "string" || !p.spaceId) throw new RpcError("invalid_params", "spaceId required");
    if (p.deviceIds !== undefined && !Array.isArray(p.deviceIds))
      throw new RpcError("invalid_params", "deviceIds must be an array");
    const { affected, revoked } = this.auth.removeDeviceSpace(p.spaceId, p.deviceIds);
    for (const id of affected)
      for (const s of this.servers()) {
        if (revoked.includes(id)) s.dropDevice(id);
        else s.refreshDevice(id, "close");
      }
    return { revoked: affected };
  }

  /**
   * The shell's Melon Cloud session for the in-app relay host: register this environment as a `space-host` (once
   * per account / cloud) and keep its listen socket up, splicing streams to the loopback TLS listener. Serialized and
   * idempotent; the shell calls it on every token refresh.
   */
  cloudCredentials(p: { url: string; accessToken: string; version: string; buildKey?: string }): Promise<CloudCredentialsStatus> {
    const run = async (): Promise<CloudCredentialsStatus> => {
      if (typeof p?.url !== "string" || !/^https?:\/\//.test(p.url)) throw new RpcError("invalid_params", "url required");
      if (typeof p.accessToken !== "string" || !p.accessToken) throw new RpcError("invalid_params", "accessToken required");
      if (p.buildKey) setCloudBuild({ version: String(p.version ?? ""), key: p.buildKey });
      const base = new URL(p.url).origin;
      if (!this.cloud || this.cloud.base !== base) {
        this.relayHost?.stop();
        this.relayHost = null;
        this.cloud = new TokenCloudAccount(this.ctx.config.home, base);
      }
      const account = this.cloud;
      account.setToken(p.accessToken);
      this.relayHost ??= new RelayHost({
        home: this.ctx.config.home,
        identity: this.identity,
        account,
        kind: "space-host",
        localPort: () => this.ensureLoopbackTls(),
      });
      const host = this.relayHost;
      try {
        await this.ensureLoopbackTls();
        await account.resolveAccountId();
        if (!host.registered) await host.register();
        host.start();
      } catch (e) {
        return { ...this.relayStatus(), error: (e as Error).message };
      }
      return this.relayStatus();
    };
    const next = this.cloudChain.then(run, run);
    this.cloudChain = next.catch(() => undefined);
    return next;
  }

  relayStatus(): CloudCredentialsStatus {
    const h = this.relayHost;
    return {
      registered: !!h?.registered,
      state: h?.state ?? "stopped",
      environmentId: this.identity.file.environmentId,
      ...(h ? { dialUrl: h.dialUrl } : {}),
      ...(h?.lastError ? { error: h.lastError } : {}),
    };
  }

  scopesOrDefault(s?: string[]): Scope[] | undefined {
    return s as Scope[] | undefined;
  }

  async dispose(): Promise<void> {
    this.relayHost?.stop();
    this.relayHost = null;
    const lb = this.loopbackServer;
    this.loopbackServer = null;
    await lb?.close();
    await this.stopListening();
  }

  get listenOptions(): ListenOptions | null {
    return this.lastListen;
  }
}
