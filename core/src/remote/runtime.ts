/**
 * RemoteRuntime — owns the environment's identity, auth, audit log and (optionally) the network listener.
 * It always exists (so this Core can mint pairing URLs / list devices) but only LISTENS on a TCP port when
 * explicitly started: a desktop-managed Core stays unix-socket-only until the user enables exposure, while a
 * standalone `melon-core serve` listens on loopback by default.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EnvironmentIdentity, Scope } from "@melon/rpc-protocol";
import type { CoreContext } from "../ctx.js";
import type { Router } from "../router.js";
import { AuditLog } from "./audit.js";
import { AuthManager } from "./auth.js";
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

export class RemoteRuntime {
  readonly db: Db;
  readonly identity: EnvironmentIdentityStore;
  readonly audit: AuditLog;
  readonly auth: AuthManager;
  server: RemoteServer | null = null;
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

  rotateKeys(): string {
    this.identity.rotate();
    this.auth.invalidateAllSessions();
    for (const d of this.auth.listDevices()) this.server?.dropDevice(d.deviceId);
    return this.identity.fingerprint;
  }

  revokeDevice(id: string): void {
    this.auth.revokeDevice(id);
    this.server?.dropDevice(id);
  }

  scopesOrDefault(s?: string[]): Scope[] | undefined {
    return s as Scope[] | undefined;
  }

  async dispose(): Promise<void> {
    await this.stopListening();
  }

  get listenOptions(): ListenOptions | null {
    return this.lastListen;
  }
}
