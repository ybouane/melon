/**
 * RemoteRuntime — this Core as a **Melon Server**: identity, device authority, audit log, the network listener, the
 * Cloudflare Quick Tunnel, the endpoint generation and lease publishing. Every Core has one (a desktop's own Core is a
 * Melon Server for its local Spaces; `melon-service serve` is one on a remote host). It only listens when something needs
 * it: a standalone server always (loopback), a desktop Core once remote access is on.
 *
 * Settings live in `<home>/environment/remote.json` (`tunnel`, `direct`, `directPort`, `publish`) so a server restarted by
 * systemd/launchd comes back exactly as it was.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unwatchFile, watchFile, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RpcError, type EnvironmentIdentity, type Invitation, type Scope } from "@melon/rpc-protocol";
import type { CoreContext } from "../ctx.js";
import type { Router } from "../router.js";
import { AuditLog } from "./audit.js";
import { CloudLeaseSink } from "./cloud.js";
import { deleteSecret, getSecret, setSecret } from "../secrets-store.js";
import { logWarn } from "../log.js";
import { DeviceAuthority, type CreatedInvitation } from "./authority.js";
import type { Db } from "./db.js";
import { LeasePublisher, leaseKeyId, type LeaseSink, type SinkStatus } from "./discovery.js";
import { bumpEndpointGeneration, loadEndpointState, updateEndpoint, type EndpointUrl, type SignedServerEndpoint } from "./endpoint.js";
import type { DiscoveryStatusInfo } from "@melon/rpc-protocol";
import { loadOrCreateIdentity, type EnvironmentIdentityStore } from "./identity.js";
import { removeInstance, writeInstance } from "./instance.js";
import { acceptsPeer, directAddresses, directUrl, probeCloudVm, tailscaleStatus, type DirectAddress } from "./addresses.js";
import { advertise as bonjourAdvertise } from "./bonjour.js";
import { PortMapper, type PortMapState } from "./portmap.js";
import { networkSignature } from "./routes.js";
import { startRemoteServer, type RemoteServer } from "./server.js";
import { QuickTunnel, wsBase, type TunnelStatus } from "./tunnel.js";

export interface ListenOptions {
  host?: string;
  port?: number;
  managedBy?: EnvironmentIdentity["managedBy"];
  launchedBy?: string;
}

export interface RemoteSettings {
  /** Run a Cloudflare Quick Tunnel to this server. */
  tunnel: boolean;
  /** Also listen for direct connections (LAN, tailnet, IPv6); sessions are end-to-end encrypted either way. Effective
   *  value: the person's own choice (`directChoice`) when they made one, else on whenever the tunnel is on — devices
   *  on the same network then connect straight to the server and the tunnel is the fallback. */
  direct: boolean;
  /** The person turned direct access on or off themselves (overrides following the tunnel). */
  directChoice?: boolean;
  directPort?: number;
  /** Ask the router to forward a public port here (NAT-PMP / UPnP). Off unless turned on. */
  portMapping?: boolean;
  /** 2: saved since direct follows the tunnel (its `direct` is computed, not a choice). */
  v?: number;
  /** Publish signed endpoint leases to Melon Cloud (set once a signed-in device linked this server to its account). */
  publish: boolean;
}

/** What a linking device hands the server (`remote.discovery`); kept in the secret store across restarts. */
export interface CloudDiscoveryConfig {
  url: string;
  serverToken: string;
  leaseKey?: string;
  /** The Melon Cloud account it was registered to (so another account's device knows to link it again). */
  account?: string;
  linkedAt?: number;
}

const CLOUD_SECRET = "melon.server.cloudDiscovery";
/** Non-secret publishing status for `melon-service doctor` (which runs in another process). */
export const DISCOVERY_STATUS_FILE = "discovery-status.json";

const DEFAULTS: RemoteSettings = { tunnel: false, direct: false, publish: false };
export const DEFAULT_DIRECT_PORT = 43118;

export class RemoteRuntime {
  readonly db: Db;
  readonly identity: EnvironmentIdentityStore;
  readonly audit: AuditLog;
  readonly authority: DeviceAuthority;
  readonly publisher: LeasePublisher;
  server: RemoteServer | null = null;
  /** A second listener on all interfaces for direct (LAN) access, when enabled. */
  directServer: RemoteServer | null = null;
  readonly tunnel: QuickTunnel;
  private router: Router | null = null;
  private lastListen: ListenOptions | null = null;
  private cloudSink: LeaseSink | null = null;
  private cloudConfig: CloudDiscoveryConfig | null = null;
  private settingsCache: RemoteSettings | null = null;
  private netTimer: NodeJS.Timeout | null = null;
  private netSig = "";
  /** Shutting down: the tunnel stopping isn't an address change worth publishing. */
  private stopping = false;

  constructor(
    readonly ctx: CoreContext,
    readonly coreVersion: string,
  ) {
    const db = ctx.getDb();
    if (!db) throw new Error(`its state database couldn't be opened: ${ctx.dbError ?? "see the Core log"}`);
    this.db = db;
    this.identity = loadOrCreateIdentity(ctx.config.home);
    this.audit = new AuditLog(ctx.config.home);
    this.authority = new DeviceAuthority({ db: this.db, audit: this.audit });
    this.publisher = new LeasePublisher({
      serverId: this.identity.serverId,
      sign: (m) => this.identity.sign(m),
      state: () => loadEndpointState(ctx.config.home),
      wantsAddresses: () => this.settings.tunnel || this.settings.direct,
      bumpGeneration: () => {
        bumpEndpointGeneration(ctx.config.home);
      },
      onStatus: (sink, st) => {
        if (sink === this.cloudSink) this.discoveryChanged(st);
      },
      retryBaseMs: Number(process.env.MELON_LEASE_RETRY_MS) || undefined,
      retryMaxMs: Number(process.env.MELON_LEASE_RETRY_MAX_MS) || undefined,
    });
    const healthMs = process.env.MELON_TUNNEL_HEALTH_MS;
    this.tunnel = new QuickTunnel({
      home: ctx.config.home,
      port: () => this.server?.port ?? 0,
      serverId: this.identity.serverId,
      // Tests with a fake cloudflared turn the public-URL health check off (its host names don't exist).
      ...(healthMs !== undefined && Number.isFinite(Number(healthMs)) ? { healthMs: Number(healthMs) } : {}),
    });
    this.tunnel.on("url", () => this.refreshEndpoint());
    this.tunnel.on("status", (s: TunnelStatus) => {
      ctx.bus.emit("remote.server", { tunnel: s });
      // The tunnel went away (it is restarting with backoff): its host name is dead, so it leaves the URL set now; the
      // new one is published the moment it is up.
      if (s.state !== "running" && !this.stopping) this.refreshEndpoint();
    });
    // Approval prompts reach every authorized device that may approve (and this machine's own shell).
    this.authority.on("request", (r) => ctx.bus.emit("pairing.request", r));
    this.authority.on("resolved", (r) => ctx.bus.emit("pairing.resolved", r));
    // This machine's own device key (when its Core also acts as a client): basis `local` on its own server.
    try {
      const f = join(ctx.config.home, "environment", "device.json");
      if (existsSync(f)) this.authority.markLocal(String(JSON.parse(readFileSync(f, "utf8")).publicKey ?? ""));
    } catch {
      /* no device identity yet */
    }
  }
  attachRouter(r: Router): void {
    this.router = r;
  }

  // ── settings ─────────────────────────────────────────────────────────────────────────────────────
  private settingsFile(): string {
    return join(this.ctx.config.home, "environment", "remote.json");
  }
  get settings(): RemoteSettings {
    if (this.settingsCache) return this.settingsCache;
    let raw: Partial<RemoteSettings> = {};
    try {
      if (existsSync(this.settingsFile())) raw = JSON.parse(readFileSync(this.settingsFile(), "utf8"));
    } catch {
      /* defaults */
    }
    return (this.settingsCache = RemoteRuntime.effective(raw));
  }

  /**
   * Settings as they apply: direct follows the tunnel unless the person chose. Files written before `directChoice`
   * always held `direct: false` (the old default), so only `true` there was a choice.
   */
  static effective(raw: Partial<RemoteSettings>): RemoteSettings {
    const s = { ...DEFAULTS, ...raw };
    // Settings saved since direct follows the tunnel (`v: 2`) hold the computed `direct`: only `directChoice` is a choice.
    const legacy = raw.v !== 2 && raw.direct === true;
    const choice = typeof raw.directChoice === "boolean" ? raw.directChoice : legacy ? true : undefined;
    // MELON_DIRECT_FOLLOWS_TUNNEL=0: tunnel only unless chosen (tests about the tunnel itself).
    const follows = process.env.MELON_DIRECT_FOLLOWS_TUNNEL !== "0";
    const { directChoice: _old, ...base } = s;
    return { ...base, v: 2, ...(choice !== undefined ? { directChoice: choice } : {}), direct: choice ?? (follows && s.tunnel) };
  }
  private saveSettings(s: RemoteSettings): void {
    mkdirSync(join(this.ctx.config.home, "environment"), { recursive: true, mode: 0o700 });
    writeFileSync(`${this.settingsFile()}.tmp`, JSON.stringify(s), { mode: 0o600 });
    renameSync(`${this.settingsFile()}.tmp`, this.settingsFile());
    this.settingsCache = s;
  }

  /** Apply settings (persisted): start/stop the tunnel and the direct listener. Needs a running loopback listener. */
  async configure(patch: Partial<RemoteSettings>): Promise<RemoteSettings> {
    // Asking for direct on or off is the person's choice from now on; otherwise it follows the tunnel.
    const { direct: wantDirect, ...rest } = patch;
    const raw: Partial<RemoteSettings> = { ...this.settings, ...rest };
    if (wantDirect !== undefined) raw.directChoice = wantDirect;
    const next = RemoteRuntime.effective(raw);
    this.saveSettings(next);
    if (next.tunnel || next.direct) await this.ensureListening();
    if (next.tunnel) this.tunnel.start();
    else await this.tunnel.stop();
    await this.setDirect(next.direct, next.directPort);
    this.applyPortMapping();
    if (patch.tunnel !== undefined || patch.direct !== undefined || patch.portMapping !== undefined) {
      this.audit.write({ event: "exposure.changed", detail: `tunnel=${next.tunnel} direct=${next.direct} portMapping=${!!next.portMapping}` });
      this.refreshEndpoint();
    }
    return next;
  }

  // ── listening ────────────────────────────────────────────────────────────────────────────────────
  async listen(o: ListenOptions = {}): Promise<RemoteServer> {
    if (!this.router) throw new Error("router not attached");
    await this.stopListening();
    const server = await startRemoteServer({
      ctx: this.ctx,
      router: this.router,
      authority: this.authority,
      identity: this.identity,
      audit: this.audit,
      coreVersion: this.coreVersion,
      host: o.host ?? "127.0.0.1",
      port: o.port ?? 0,
      managedBy: o.managedBy,
      behindTunnel: () => this.settings.tunnel,
    });
    this.server = server;
    this.lastListen = o;
    writeInstance(this.ctx.config.home, {
      pid: process.pid,
      host: server.host,
      port: server.port,
      tls: false,
      version: this.coreVersion,
      environmentId: this.identity.file.environmentId,
      serverId: this.identity.serverId,
      startedAt: Date.now(),
      managedBy: o.managedBy ?? "foreground",
      launchedBy: o.launchedBy,
    } as never);
    // Bring the persisted transports back (a service restarted after a reboot keeps its tunnel).
    const s = this.settings;
    if (s.tunnel) this.tunnel.start();
    if (s.direct) await this.setDirect(true, s.directPort);
    this.applyPortMapping();
    this.refreshEndpoint();
    this.restoreCloudSink();
    this.watchNetwork();
    // `melon-service tunnel on|off` runs in another process: pick its change up here.
    watchFile(this.settingsFile(), { interval: 2000 }, () => {
      this.settingsCache = null;
      const cur = this.settings;
      void this.configure({}).catch((e) => logWarn("remote", "applying remote settings failed", e));
      void cur;
    });
    return server;
  }

  /** A desktop Core listens on loopback only once remote access is wanted. */
  async ensureListening(): Promise<RemoteServer> {
    if (this.server) return this.server;
    const s = await this.listen({ host: "127.0.0.1", port: 0, managedBy: this.lastListen?.managedBy ?? "foreground" });
    this.setReady(); // the router is already serving: both listeners (loopback + direct) are ready at once
    return s;
  }

  private async setDirect(on: boolean, port?: number): Promise<void> {
    if (!on) {
      const d = this.directServer;
      this.directServer = null;
      this.bonjour?.stop();
      this.bonjour = null;
      await d?.close();
      return;
    }
    if (this.directServer || !this.router) return;
    const start = (host: string, p: number) =>
      startRemoteServer({
        ctx: this.ctx,
        router: this.router!,
        authority: this.authority,
        identity: this.identity,
        audit: this.audit,
        coreVersion: this.coreVersion,
        host,
        port: p,
        managedBy: this.lastListen?.managedBy ?? "foreground",
        // Only peers on this machine's networks (or from anywhere, with a router port mapped on purpose).
        acceptPeer: (a) => acceptsPeer(a, { ipv6: !this.facts.cloudVm, mapped: this.portMapper.status.state === "mapped" }),
      });
    // Both IPv4 and IPv6 ("::" is dual-stack), else IPv4 only; the usual port, else any free one (another server here).
    const want = port ?? DEFAULT_DIRECT_PORT;
    let d: RemoteServer | null = null;
    for (const [host, p] of [["::", want], ["0.0.0.0", want], ["::", 0], ["0.0.0.0", 0]] as const) {
      d = await start(host, p).catch(() => null);
      if (d) break;
    }
    if (!d) {
      logWarn("remote", "direct access couldn't listen on any port");
      return;
    }
    if (this.server?.isReady()) d.setReady();
    this.directServer = d;
    void this.refreshFacts();
  }

  // ── what the direct addresses depend on ─────────────────────────────────────────────────────────────
  /** Learned in the background (a cloud VM check, Tailscale's status): the URL set is recomputed when they change. */
  private facts: { cloudVm: boolean; cloudChecked: boolean; tailscale: string | null } = { cloudVm: false, cloudChecked: false, tailscale: null };
  private bonjour: { stop(): void } | null = null;
  readonly portMapper = new PortMapper((st: PortMapState) => {
    this.ctx.bus.emit("remote.server", { portMapping: st });
    this.refreshEndpoint();
  });

  /** Cloud VM (once), Tailscale's MagicDNS name, and the Bonjour announcement — then the URL set. */
  private async refreshFacts(): Promise<void> {
    if (!this.facts.cloudChecked) {
      this.facts.cloudVm = await probeCloudVm();
      this.facts.cloudChecked = true;
    }
    const ts = await tailscaleStatus().catch(() => null);
    this.facts.tailscale = ts?.running && ts.dnsName ? ts.dnsName : null;
    const d = this.directServer;
    // Announced on the local network only where there is one to share (not a cloud VM's).
    if (d && !this.facts.cloudVm && !this.bonjour) this.bonjour = bonjourAdvertise(this.identity.serverId, d.port);
    this.refreshEndpoint();
  }

  private applyPortMapping(): void {
    const d = this.directServer;
    if (this.settings.portMapping && d) this.portMapper.start(d.port);
    else void this.portMapper.stop();
  }

  /** This machine's direct addresses right now (for the URL set and `remote.access`). */
  directAddresses(): DirectAddress[] {
    return directAddresses({ onCloudVm: this.facts.cloudVm });
  }

  setReady(): void {
    this.server?.setReady();
    this.directServer?.setReady();
  }

  /** LAN addresses come and go (Wi-Fi change, VPN up): with direct access on, a change is a new URL set. */
  private watchNetwork(): void {
    if (this.netTimer) return;
    this.netSig = networkSignature();
    this.netTimer = setInterval(() => {
      const sig = networkSignature();
      if (sig === this.netSig) return;
      this.netSig = sig;
      if (this.directServer) {
        this.refreshEndpoint();
        void this.refreshFacts(); // a tailnet that came up, a new Wi-Fi: its name, the announcement
        this.portMapper.refresh();
      }
    }, Number(process.env.MELON_NET_POLL_MS) || 5000);
    this.netTimer.unref?.();
  }

  async stopListening(): Promise<void> {
    unwatchFile(this.settingsFile());
    if (this.netTimer) clearInterval(this.netTimer);
    this.netTimer = null;
    this.stopping = true;
    await this.tunnel.stop().finally(() => (this.stopping = false));
    this.bonjour?.stop();
    this.bonjour = null;
    await this.portMapper.stop();
    const d = this.directServer;
    this.directServer = null;
    await d?.close();
    const s = this.server;
    this.server = null;
    if (s) {
      await s.close();
      removeInstance(this.ctx.config.home);
    }
  }

  servers(): RemoteServer[] {
    return [this.server, this.directServer].filter((s): s is RemoteServer => !!s);
  }

  // ── endpoint ─────────────────────────────────────────────────────────────────────────────────────
  /** The URLs other devices can use right now (tunnel first, then LAN). */
  currentUrls(): EndpointUrl[] {
    const out: EndpointUrl[] = [];
    const t = this.tunnel.url;
    if (t) out.push({ kind: "tunnel", url: wsBase(t) });
    const d = this.directServer;
    if (d) {
      for (const a of this.directAddresses()) out.push({ kind: "direct", url: directUrl(a.address, d.port), via: a.via });
      // The MagicDNS name reaches this server from any device on the tailnet, whatever its address there.
      if (this.facts.tailscale) out.push({ kind: "direct", url: `ws://${this.facts.tailscale}:${d.port}`, via: "tailnet" });
      const pm = this.portMapper.status;
      if (pm.state === "mapped") out.push({ kind: "direct", url: `ws://${pm.mapping.externalIp}:${pm.mapping.externalPort}`, via: "mapped" });
    }
    return out;
  }

  /** Recompute the URL set; on a change, bump the persisted generation and publish a new lease. */
  refreshEndpoint(): SignedServerEndpoint {
    const { changed } = updateEndpoint(this.ctx.config.home, this.currentUrls());
    if (changed) {
      this.publisher.changed();
      this.ctx.bus.emit("remote.server", { endpoint: this.publisher.current() });
    }
    return this.publisher.current();
  }

  endpoint(): SignedServerEndpoint {
    return this.publisher.current();
  }

  private lastTunnelRestart = 0;
  /**
   * A client reached this server over SSH because the tunnel didn't answer it (docs/MELON-REMOTE.md, tunnel first): get
   * the tunnel working again and hand out its address. Off stays off (that's the person's choice). A stopped tunnel is
   * started, one waiting out a backoff tries again now, and a running one whose public URL doesn't reach this server
   * either is replaced — at most once a minute, and never in its first seconds (a fresh host name can take a moment to
   * resolve). Every case re-publishes the lease (Melon Cloud, and connected clients), so devices pick up the address.
   */
  async repairTunnel(): Promise<"off" | "started" | "retried" | "starting" | "restarted" | "healthy"> {
    if (!this.settings.tunnel) return "off";
    if (!this.server) await this.ensureListening();
    const st = this.tunnel.status;
    let action: "started" | "retried" | "starting" | "restarted" | "healthy";
    if (st.state === "stopped") {
      this.tunnel.start();
      action = "started";
    } else if (st.state === "error" || st.state === "restarting") {
      action = this.tunnel.retryNow() ? "retried" : "starting";
    } else if (st.state === "starting") {
      action = "starting";
    } else {
      const grace = Number(process.env.MELON_TUNNEL_REPAIR_GRACE_MS ?? 20_000);
      const young = Date.now() - (st.since ?? 0) < grace;
      const ok = young || (await this.tunnel.reachable(8000));
      if (!ok && Date.now() - this.lastTunnelRestart >= 60_000) {
        this.lastTunnelRestart = Date.now();
        this.audit.write({ event: "exposure.changed", detail: "tunnel restarted: a client couldn't reach it and neither could this server" });
        this.tunnel.restart("a client couldn't reach it and neither could this server");
        action = "restarted";
      } else action = "healthy";
    }
    this.publisher.republish();
    this.ctx.bus.emit("remote.server", { endpoint: this.publisher.current() });
    return action;
  }

  /** Publish leases through `sink` (Melon Cloud) or stop (`null`). */
  async setCloudSink(sink: LeaseSink | null): Promise<void> {
    if (this.cloudSink) await this.publisher.removeSink(this.cloudSink, !sink);
    this.cloudSink = sink;
    if (sink) this.publisher.addSink(sink);
  }

  /**
   * Publish to Melon Cloud with the server-scoped credential the owner's desktop obtained (or stop and forget it). The
   * credential is kept in the secret store so a restarted service keeps publishing; it can only update this server's
   * endpoint record.
   */
  async setCloudDiscovery(cloud: CloudDiscoveryConfig | null): Promise<string[]> {
    if (cloud) {
      if (typeof cloud.url !== "string" || typeof cloud.serverToken !== "string" || !cloud.serverToken) throw new RpcError("invalid_params", "cloud.url and cloud.serverToken required");
      if (!/^https:\/\//.test(cloud.url) && !/^http:\/\/(127\.0\.0\.1|localhost)/.test(cloud.url)) throw new RpcError("invalid_params", "cloud url must be https");
      const cfg: CloudDiscoveryConfig = {
        url: cloud.url,
        serverToken: cloud.serverToken,
        ...(typeof cloud.leaseKey === "string" && cloud.leaseKey ? { leaseKey: cloud.leaseKey } : {}),
        ...(typeof cloud.account === "string" && cloud.account ? { account: cloud.account } : {}),
        linkedAt: Date.now(),
      };
      setSecret(this.ctx.config.home, CLOUD_SECRET, JSON.stringify(cfg));
      this.cloudConfig = cfg;
      this.saveSettings({ ...this.settings, publish: true });
      await this.setCloudSink(this.sinkFor(cfg));
      this.discoveryChanged(null);
    } else {
      this.cloudConfig = null;
      await this.setCloudSink(null);
      deleteSecret(this.ctx.config.home, CLOUD_SECRET);
      this.saveSettings({ ...this.settings, publish: false });
      this.discoveryChanged(null);
    }
    this.audit.write({ event: "discovery.changed", detail: cloud ? new URL(cloud.url).host : "off" });
    return this.publisher.sinkNames;
  }

  /** With this server's lease key (from the owner's account), addresses and name are published sealed: Melon Cloud never sees them. */
  private sinkFor(c: CloudDiscoveryConfig): CloudLeaseSink {
    const key = c.leaseKey ? Buffer.from(c.leaseKey, "base64url") : null;
    return new CloudLeaseSink(
      c.url,
      c.serverToken,
      fetch,
      // The server's name rides in the sealed box: account devices read it there, Melon Cloud never sees it.
      key && key.length === 32 ? { key, sign: (m) => this.identity.sign(m), name: () => this.identity.file.name } : undefined,
    );
  }

  /** The linked cloud (from memory, else the secret store): a server restarted with no client connected keeps publishing. */
  private storedCloud(): CloudDiscoveryConfig | null {
    if (this.cloudConfig) return this.cloudConfig;
    if (!this.settings.publish) return null;
    try {
      const raw = getSecret(this.ctx.config.home, CLOUD_SECRET);
      const c = raw ? (JSON.parse(raw) as CloudDiscoveryConfig) : null;
      if (c && typeof c.url === "string" && typeof c.serverToken === "string") return (this.cloudConfig = c);
    } catch (e) {
      logWarn("remote", "couldn't read the cloud publishing credential", e);
    }
    return null;
  }

  private restoreCloudSink(): void {
    if (!this.settings.publish || this.cloudSink) return;
    const c = this.storedCloud();
    if (c) void this.setCloudSink(this.sinkFor(c)).then(() => this.discoveryChanged(null));
  }

  /** Is this server linked to a Melon Cloud account, and how is publishing going (no secrets: the key only as an id). */
  discoveryStatus(): DiscoveryStatusInfo {
    const c = this.settings.publish ? this.storedCloud() : null;
    if (!c) return { cloud: null, state: "off" };
    const st: SinkStatus | null = this.cloudSink ? this.publisher.status(this.cloudSink) : null;
    return {
      cloud: {
        url: c.url,
        sealed: !!c.leaseKey,
        ...(c.leaseKey ? { leaseKeyId: leaseKeyId(c.leaseKey) } : {}),
        ...(c.account ? { account: c.account } : {}),
        ...(c.linkedAt ? { linkedAt: c.linkedAt } : {}),
      },
      state: st?.state ?? "idle",
      ...(st?.lastPublished ? { lastPublished: st.lastPublished } : {}),
      ...(st?.lastError ? { lastError: st.lastError } : {}),
      ...(st?.nextRetryAt ? { nextRetryAt: st.nextRetryAt } : {}),
      ...(st?.failures ? { failures: st.failures } : {}),
    };
  }

  private lastDiscoveryState: string | undefined;
  private discoveryChanged(_st: SinkStatus | null): void {
    const info = this.discoveryStatus();
    try {
      mkdirSync(join(this.ctx.config.home, "environment"), { recursive: true, mode: 0o700 });
      const f = join(this.ctx.config.home, "environment", DISCOVERY_STATUS_FILE);
      const { cloud, ...rest } = info;
      writeFileSync(`${f}.tmp`, JSON.stringify({ ...rest, cloud: cloud ? { host: new URL(cloud.url).host, sealed: cloud.sealed, account: cloud.account } : null, updatedAt: Date.now() }), { mode: 0o600 });
      renameSync(`${f}.tmp`, f);
    } catch (e) {
      logWarn("remote", "couldn't save the discovery status", e);
    }
    // Connected devices hear about a rejected credential at once (one of them with credentials links the server again).
    if (info.state !== this.lastDiscoveryState) {
      this.lastDiscoveryState = info.state;
      this.ctx.bus.emit("remote.server", { discovery: info });
    }
  }

  /** What the server signs to prove to Melon Cloud that the desktop registering it really reached it. */
  attest(accountId: string): { serverId: string; edPub: string; issuedAt: number; signature: string } {
    if (typeof accountId !== "string" || !accountId) throw new RpcError("invalid_params", "accountId required");
    const issuedAt = Date.now();
    const signature = this.identity.sign(`melon-register/1\n${accountId}\n${this.identity.serverId}\n${issuedAt}`);
    this.audit.write({ event: "cloud.attest", detail: accountId });
    return { serverId: this.identity.serverId, edPub: this.identity.file.publicKey, issuedAt, signature };
  }

  // ── invitations ──────────────────────────────────────────────────────────────────────────────────
  /** `melon://pair?v=2&…` with every current URL; works with no cloud at all. */
  invitationLink(inv: CreatedInvitation): string {
    const q = new URLSearchParams();
    q.set("v", "2");
    q.set("s", this.identity.serverId);
    q.set("k", this.identity.file.publicKey);
    q.set("i", inv.id);
    q.set("c", inv.secret.toString("base64url"));
    q.set("n", this.identity.file.name);
    for (const u of this.currentUrls()) q.append("u", u.url);
    return `melon://pair?${q.toString()}`;
  }

  invite(opts: { ttlSec?: number; scopes?: Scope[]; spaces?: string[]; label?: string; createdBy: string; preApproved?: boolean; boundKey?: string }): Invitation & { secret: string } {
    const inv = this.authority.createInvitation(opts);
    return {
      id: inv.id,
      link: this.invitationLink(inv),
      expiresAt: inv.expiresAt,
      scopes: inv.scopes,
      ...(inv.spaces ? { spaces: inv.spaces } : {}),
      preApproved: inv.preApproved,
      secret: inv.secret.toString("base64url"),
    };
  }

  /** Remove a Space from devices; their sessions close (they reconnect with what is left, if anything). */
  revokeSpaceAccess(p: { spaceId: string; deviceIds?: string[] }, by: string): { revoked: string[] } {
    if (typeof p?.spaceId !== "string" || !p.spaceId) throw new RpcError("invalid_params", "spaceId required");
    if (p.deviceIds !== undefined && !Array.isArray(p.deviceIds)) throw new RpcError("invalid_params", "deviceIds must be an array");
    const { affected } = this.authority.removeSpace(p.spaceId, by, p.deviceIds);
    return { revoked: affected };
  }

  async dispose(): Promise<void> {
    if (this.netTimer) clearInterval(this.netTimer);
    this.publisher.dispose();
    this.authority.dispose();
    await this.stopListening();
  }

  get listenOptions(): ListenOptions | null {
    return this.lastListen;
  }
}
