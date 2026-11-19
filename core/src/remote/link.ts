/**
 * EnvironmentLink — the single, shared connection to ONE Melon Server. Every workspace tool for every Space on that server
 * goes through this object. It owns discovery (cached + Melon Cloud signed leases, verified against the pinned key), route
 * selection (direct LAN, the Cloudflare Quick Tunnel, an SSH forward — probed in parallel, preferred in that order), the
 * SSH tunnel and bootstrap, the authenticated session on every connect (same server identity and device key over every
 * route), reconnect with exponential backoff, fail-back to preferred routes, and event-sequence resync. Transport changes
 * are invisible to the tools: a reconnect resumes the same server-owned terminals and agents.
 */
import { EventEmitter } from "node:events";
import {
  RpcError,
  type EnvironmentConnectionState,
  type RouteConfig,
  type RouteStatus,
  type StreamFrame,
} from "@melon/rpc-protocol";
import type { DeviceIdentity } from "./device.js";
import { EnvironmentClient, probeHello, type LinkTarget } from "./connection.js";
import type { CacheDiscovery, DiscoveryProvider } from "./discovery.js";
import type { SignedServerEndpoint } from "./endpoint.js";
import { NetworkWatcher, classifyUrl, defaultPriority, normalizeRoute, sortRoutes } from "./routes.js";
import {
  Tunnel,
  detectPlatform,
  findArtifact,
  installRuntime,
  isCompatible,
  remoteCli,
  remoteStatus,
  startEphemeral,
  stopEphemeral,
  type RemotePlatform,
  type RemoteStatus,
  type RuntimeArtifact,
  type SshOptions,
} from "./ssh.js";
import { compareVersions, isReleaseVersion, type ReleasedRuntime } from "./releases.js";

export interface EnvRecord {
  /** The record's key (the server's legacy environment id; Spaces refer to it). */
  environmentId: string;
  name: string;
  /** `ms2_…` and the pinned Ed25519 key (protocol v2). Never re-pinned silently. */
  serverId?: string;
  edPub?: string;
  /** Human-comparable fingerprint of the pinned key. */
  fingerprint: string;
  /** Set when a server answered with a different key: the link stops until the person re-verifies it. */
  keyChanged?: { presented?: string; at: number };
  /** The server's row id for this device. */
  deviceId: string;
  /** The Melon Cloud this server publishes its addresses to (set while a synced Space uses it). */
  cloudPublishing?: string;
  /** Its addresses are published sealed (it holds its lease key). */
  cloudSealed?: boolean;
  /** Revocations decided while the server was unreachable; applied on the next connect. */
  pendingRevocations?: { spaceId: string; edPub?: string; at: number }[];
  /** The device key `deviceId` was paired with; a different current key means this Mac must pair again. */
  devicePublicKey?: string;
  routes: RouteConfig[];
  sshHost?: string;
  remoteHome?: string;
  lastSeq?: number;
  epoch?: string;
  createdAt: number;
  /** True when Melon started the remote process as a temporary (ephemeral) Core. */
  launchedByUs?: boolean;
  managedBy?: "service" | "ephemeral" | "foreground";
  coreVersion?: string;
  platform?: string;
}

export interface LinkTimings {
  probeTimeoutMs: number;
  failbackMs: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
}
export const DEFAULT_TIMINGS: LinkTimings = {
  probeTimeoutMs: 3500,
  failbackMs: 15_000,
  backoffBaseMs: 1000,
  backoffMaxMs: 30_000,
};

export interface LinkEvents {
  state: [state: EnvironmentConnectionState];
  event: [event: string, payload: unknown];
  stream: [frame: StreamFrame];
  connected: [client: EnvironmentClient, resync: boolean];
  persist: [];
  /** What the link is doing while it connects ("Installing Melon on the server"), or undefined when idle. */
  step: [step: string | undefined];
  streamGap: [streamId: string];
}

export interface LinkContext {
  device: DeviceIdentity;
  artifactDirs: string[];
  sshOptions: () => SshOptions;
  timings: LinkTimings;
  net: NetworkWatcher | null;
  /** Where servers are: this client's lease cache, plus optional resolvers (Melon Cloud in official builds). */
  discovery?: { cache: CacheDiscovery; resolvers: () => DiscoveryProvider[] };
  /** The runtime version hosts are pinned to: this Core's own (= the app's) version. */
  coreVersion: string;
  /** The released runtime of exactly `version` for a platform (Melon Cloud), or null when none is published. */
  releasedRuntime?: (version: string, os: string, arch: string) => Promise<ReleasedRuntime | null>;
  /** Download a released runtime to a local cache (for hosts that can't fetch it themselves). */
  downloadRuntime?: (r: ReleasedRuntime) => Promise<string>;
}

export class EnvironmentLink extends EventEmitter<LinkEvents> {
  state: EnvironmentConnectionState = "disconnected";
  client: EnvironmentClient | null = null;
  active: RouteConfig | null = null;
  routeStatus = new Map<string, RouteStatus>();
  lastError?: string;
  /** The connection step under way (shown next to "Connecting…" in the sidebar); undefined once connected or failed. */
  step?: string;
  diag: { at: number; level: string; message: string }[] = [];
  private tunnel: Tunnel | null = null;
  /** A single-use invitation for the first connection (QR link or SSH enrollment); dropped once used. */
  pendingInvite?: { id: string; secret: Buffer };
  private unsubDiscovery: (() => void) | null = null;
  private plat: RemotePlatform | null = null;
  private running = false;
  private wake: (() => void) | null = null;
  private failures = 0;
  private wasConnected = false;
  private failbackTimer: NodeJS.Timeout | null = null;
  private onNet = (): void => {
    this.log("info", "network changed; re-probing routes");
    this.wake?.();
    void this.maybeFailback();
  };

  constructor(
    readonly rec: EnvRecord,
    private lc: LinkContext,
  ) {
    super();
  }

  log(level: string, message: string): void {
    this.diag.push({ at: Date.now(), level, message });
    if (this.diag.length > 200) this.diag.shift();
  }

  setStep(step: string | undefined): void {
    if (this.step !== step) {
      this.step = step;
      this.emit("step", step);
    }
  }

  private setState(s: EnvironmentConnectionState): void {
    if (this.state !== s) {
      this.state = s;
      this.emit("state", s);
    }
  }

  // ── lifecycle ────────────────────────────────────────────────────────────────────────────────────
  start(): void {
    if (this.running) return;
    this.running = true;
    this.lc.net?.on("change", this.onNet);
    // A new signed lease (from any provider) re-points the tunnel/direct routes and wakes a waiting loop.
    if (this.rec.serverId && this.lc.discovery && !this.unsubDiscovery)
      void this.lc.discovery.cache.subscribe(this.rec.serverId, (l) => {
        if (this.applyLease(l)) {
          this.wake?.();
          void this.maybeFailback();
        }
      }).then((u) => (this.unsubDiscovery = u));
    void this.loop();
  }

  async stop(opts: { stopEphemeral?: boolean } = {}): Promise<void> {
    this.running = false;
    this.wasConnected = false;
    this.lc.net?.off("change", this.onNet);
    if (this.failbackTimer) clearTimeout(this.failbackTimer);
    this.wake?.();
    this.client?.close();
    this.client = null;
    this.tunnel?.stop();
    this.tunnel = null;
    this.unsubDiscovery?.();
    this.unsubDiscovery = null;
    this.active = null;
    this.setStep(undefined);
    this.setState("disconnected");
    // Never terminate an installed service or a foreground process. Only a TEMPORARY Core that THIS device
    // launched is eligible, and only when the caller explicitly asks.
    if (opts.stopEphemeral && this.rec.launchedByUs && this.rec.sshHost && this.plat) {
      const ok = await stopEphemeral(
        this.rec.sshHost,
        this.plat,
        this.lc.device.publicKey.slice(0, 16),
        this.lc.sshOptions(),
      ).catch(() => false);
      this.log("info", ok ? "stopped the temporary remote Core Melon launched" : "left the remote Core running");
    }
  }

  /** Resolve once connected (or reject after `ms`). */
  async ready(ms = 20_000): Promise<EnvironmentClient> {
    if (this.client && !this.client.closed && this.state === "connected") return this.client;
    this.start();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        cleanup();
        reject(new RpcError("unavailable", `${this.rec.name}: ${this.lastError ?? "not connected"}`));
      }, ms);
      const onS = (): void => {
        if (this.state === "connected" && this.client) {
          cleanup();
          resolve(this.client);
        }
      };
      const cleanup = (): void => {
        clearTimeout(t);
        this.off("state", onS);
      };
      this.on("state", onS);
      onS();
    });
  }

  // ── the connection loop ──────────────────────────────────────────────────────────────────────────
  private async loop(): Promise<void> {
    while (this.running) {
      try {
        this.setState(this.client || this.failures || this.wasConnected ? "reconnecting" : "connecting");
        this.setStep("Looking for the server");
        const picked = await this.pickRoute();
        this.setStep("Signing in");
        let client: EnvironmentClient;
        try {
          client = await this.connectVia(picked.route, picked.target, this.pendingInvite);
        } catch (e) {
          // A refused invitation never becomes valid again; a network failure before the handshake leaves it usable.
          if ((e as RpcError).details?.reason === "invite-invalid" || (e as RpcError).details?.reason === "declined" || (e as RpcError).details?.reason === "expired") this.pendingInvite = undefined;
          throw e;
        }
        this.pendingInvite = undefined;
        this.failures = 0;
        this.lastError = undefined;
        await this.runClient(client, picked.route);
      } catch (e) {
        this.lastError = (e as Error).message;
        this.log("warn", this.lastError);
        this.setStep(undefined);
        if ((e as RpcError).details?.kind === "key-changed") {
          // Never trust a replacement key silently: stop until the person re-verifies this server.
          this.rec.keyChanged = { presented: (e as RpcError).details?.presented as string | undefined, at: Date.now() };
          this.emit("persist");
          this.running = false;
          this.setState("error");
          return;
        }
        // A link that worked before is "reconnecting" (it heals by itself); one that never connected is an error.
        this.setState(this.failures === 0 && !this.client && !this.wasConnected ? "error" : "reconnecting");
        const delay =
          Math.min(this.lc.timings.backoffMaxMs, this.lc.timings.backoffBaseMs * 2 ** Math.min(this.failures++, 6)) *
          (0.75 + Math.random() * 0.5);
        await new Promise<void>((r) => {
          const t = setTimeout(r, delay);
          t.unref?.();
          this.wake = () => {
            clearTimeout(t);
            r();
          };
        });
        this.wake = null;
      }
    }
  }

  private async runClient(client: EnvironmentClient, route: RouteConfig): Promise<void> {
    this.client = client;
    this.active = route;
    this.wasConnected = true;
    this.setStep(undefined);
    this.setState("connected");
    this.log("info", `connected via ${route.kind}`);
    this.armFailback();
    await new Promise<void>((resolve) => client.once("close", () => resolve()));
    if (this.client === client) {
      this.client = null;
      this.active = null;
      this.log("warn", "connection lost");
      if (this.running) this.setState("reconnecting");
    }
  }

  private async connectVia(route: RouteConfig, target: LinkTarget, invite?: { id: string; secret: Buffer }): Promise<EnvironmentClient> {
    // This device's key changed since it was authorized (its private key couldn't be read back, so a new one was made):
    // the server would refuse it. Over SSH, enroll the new key right away instead of failing forever.
    const keyChanged = !!this.rec.devicePublicKey && this.rec.devicePublicKey !== this.lc.device.publicKey;
    if (!invite && keyChanged && this.canRepairOverSsh(route)) invite = await this.repairOverSsh("this device's key changed");
    const c = this.newClient(target, invite);
    let gap = false;
    c.on("gap", () => (gap = true));
    c.on("pending", () => this.setStep("Waiting for approval on another device"));
    try {
      await c.connect();
    } catch (e) {
      // Not (or no longer) authorized, and we can prove ourselves over SSH: enroll this key, retry once.
      if (invite || (e as RpcError).code !== "unauthenticated" || !this.canRepairOverSsh(route)) throw e;
      c.close();
      return this.connectVia(route, target, await this.repairOverSsh("the server doesn't know this device"));
    }
    return this.adopt(c, route, () => gap);
  }

  private newClient(target: LinkTarget, invite?: { id: string; secret: Buffer }): EnvironmentClient {
    if (!this.rec.serverId) throw new RpcError("unavailable", `${this.rec.name} was paired with an older Melon; connect it again over SSH`);
    return new EnvironmentClient({
      target,
      pin: { serverId: this.rec.serverId, edPub: this.rec.edPub ?? "" },
      device: this.lc.device,
      invite,
      resumeFromSeq: this.rec.lastSeq,
      epoch: this.rec.epoch,
      clientName: "melon-service",
      app: this.lc.coreVersion,
      connectTimeoutMs: Math.max(8000, this.lc.timings.probeTimeoutMs * 2),
    });
  }

  private canRepairOverSsh(route: RouteConfig): boolean {
    return route.kind === "ssh" && !!this.rec.sshHost && !this.rec.environmentId.startsWith("pending:");
  }

  /**
   * Administrative enrollment over SSH: `melon-service pair --new-device --bind <this device's key>` on the host returns a
   * pre-approved, single-use invitation bound to this key, plus the server's identity (read over the same SSH channel —
   * SSH is the trust root for first contact and recovery).
   */
  async sshInvitation(): Promise<{ environmentId: string; serverId: string; edPub: string; fingerprint: string; name?: string; id: string; secret: string }> {
    const out = await this.remote(["pair", "--new-device", "--json", "--ttl", "120", "--bind", this.lc.device.publicKey, "--label", `ssh:${this.lc.device.name}`]);
    if (out.code !== 0)
      throw new RpcError("unavailable", `could not enroll this device on ${this.rec.sshHost}: ${out.stderr.trim().slice(-200)}`);
    const j = JSON.parse(out.stdout.trim().split("\n").filter((x) => x.startsWith("{")).pop() ?? "{}");
    if (!j.serverId || !j.edPub || !j.id || !j.secret) throw new RpcError("unavailable", `${this.rec.sshHost} runs a Melon too old for this app`);
    return j;
  }

  private async repairOverSsh(why: string): Promise<{ id: string; secret: Buffer }> {
    this.log("warn", `${why}; enrolling it again over SSH`);
    this.setStep("Pairing this device with the server");
    const inv = await this.sshInvitation();
    if (this.rec.serverId && inv.serverId !== this.rec.serverId) {
      // The host now has another identity: never follow it on our own.
      throw new RpcError("environment_mismatch", `${this.rec.sshHost} now has a different Melon Server identity — it must be verified again`, { kind: "key-changed", presented: inv.edPub });
    }
    this.rec.devicePublicKey = this.lc.device.publicKey;
    this.emit("persist");
    return { id: inv.id, secret: Buffer.from(inv.secret, "base64url") };
  }

  private adopt(c: EnvironmentClient, route: RouteConfig, gapped: () => boolean): EnvironmentClient {
    this.rec.coreVersion = c.server.app;
    if (c.managedBy) this.rec.managedBy = c.managedBy;
    if (c.platform) this.rec.platform = c.platform;
    this.rec.keyChanged = undefined;
    if (c.deviceRowId) this.rec.deviceId = c.deviceRowId;
    c.on("event", (ev, payload, seq) => {
      this.rec.lastSeq = seq;
      this.rec.epoch = c.epoch;
      this.emit("event", ev, payload);
    });
    c.on("stream", (f) => this.emit("stream", f));
    c.on("streamGap", (id) => this.emit("streamGap", id));
    this.rec.epoch = c.epoch;
    this.rec.devicePublicKey ??= this.lc.device.publicKey;
    this.emit("persist");
    this.emit("connected", c, gapped());
    // Peer discovery: whichever route we came in on, learn the server's current addresses (a new tunnel name).
    if (this.rec.edPub && this.lc.discovery)
      void c.call<SignedServerEndpoint>("remote.endpoint", {}, { deadlineMs: 10_000 }).then(
        (l) => this.lc.discovery!.cache.offer(this.rec.edPub!, l),
        () => undefined,
      );
    void route;
    return c;
  }

  /** Replace the lease-sourced routes with `lease`'s URLs. True when anything changed. */
  applyLease(lease: SignedServerEndpoint): boolean {
    const keep = this.rec.routes.filter((r) => r.source !== "lease");
    const fromLease: RouteConfig[] = lease.urls.map((u, i) => {
      const kind = u.kind === "tunnel" ? "tunnel" : classifyUrl(u.url) === "local" ? "direct" : "direct";
      return { id: `lease-${u.kind}-${i}`, kind, priority: defaultPriority[kind] + i * 0.01, enabled: true, url: u.url, source: "lease" as const };
    });
    const before = JSON.stringify(this.rec.routes.filter((r) => r.source === "lease").map((r) => r.url));
    const after = JSON.stringify(fromLease.map((r) => r.url));
    if (before === after) return false;
    // A route the person switched off stays off when its address changes.
    const off = new Set(this.rec.routes.filter((r) => r.source === "lease" && !r.enabled).map((r) => r.kind));
    this.rec.routes = [...keep, ...fromLease.map((r) => (off.has(r.kind) ? { ...r, enabled: false } : r))];
    this.log("info", `new address from the server (generation ${lease.generation})`);
    this.emit("persist");
    return true;
  }

  /** Ask every discovery provider for the newest lease (verified against the pinned key) and apply it. */
  private async discover(): Promise<void> {
    const d = this.lc.discovery;
    const sid = this.rec.serverId;
    if (!d || !sid || !this.rec.edPub) return;
    const cached = d.cache.newest(sid);
    if (cached) this.applyLease(cached);
    for (const p of d.resolvers()) {
      try {
        const l = await p.resolve(sid);
        if (l && d.cache.offer(this.rec.edPub, l) === null) this.applyLease(l);
      } catch (e) {
        this.log("info", `discovery via ${p.name} failed: ${(e as Error).message}`);
      }
    }
  }

  // ── route probing / selection ────────────────────────────────────────────────────────────────────
  private routes(): RouteConfig[] {
    return sortRoutes(this.rec.routes.map(normalizeRoute).filter((r): r is RouteConfig => !!r && r.enabled));
  }

  private async probe(route: RouteConfig, allowSshBootstrap: boolean): Promise<LinkTarget> {
    const t0 = Date.now();
    const status: RouteStatus = { ...route, state: "probing" };
    this.routeStatus.set(route.id, status);
    try {
      const target = await this.targetFor(route, allowSshBootstrap);
      if (this.rec.serverId)
        await probeHello(target.baseUrl, this.rec.serverId, this.lc.timings.probeTimeoutMs).catch((e: RpcError) => {
          // Reached over OUR SSH to the same host, a different Melon Server means that host's identity changed (reset,
          // reinstall — or tampering). Report it as such; it is never re-pinned without the person's explicit trust.
          if (route.kind === "ssh" && e.details?.kind === "wrong-server" && typeof e.details.presented === "string")
            throw new RpcError("environment_mismatch", `${this.rec.sshHost} now runs a Melon Server with a different identity`, { kind: "key-changed", presented: e.details.presented });
          throw e;
        });
      this.routeStatus.set(route.id, { ...route, state: "healthy", latencyMs: Date.now() - t0, checkedAt: Date.now() });
      return target;
    } catch (e) {
      const code = (e as RpcError).code;
      this.routeStatus.set(route.id, {
        ...route,
        state: code === "environment_mismatch" || code === "permission_denied" ? "denied" : "unhealthy",
        error: (e as Error).message,
        checkedAt: Date.now(),
      });
      // An ssh -L process outlives a dead remote Core (it just forwards to a closed port). If the SSH route stopped
      // answering, drop the tunnel so the next attempt re-resolves the remote port (and restarts the Core if needed).
      if (route.kind === "ssh" && allowSshBootstrap) {
        this.tunnel?.stop();
        this.tunnel = null;
      }
      throw e;
    }
  }

  private async targetFor(route: RouteConfig, allowSshBootstrap: boolean): Promise<LinkTarget> {
    if (route.kind === "ssh") {
      if (!allowSshBootstrap && !this.tunnel?.isUp) throw new RpcError("unavailable", "ssh tunnel not established");
      return this.openSshTarget();
    }
    if (!route.url) throw new RpcError("invalid_params", "route has no url");
    return { baseUrl: route.url };
  }

  private async pickRoute(): Promise<{ route: RouteConfig; target: LinkTarget }> {
    await this.discover();
    const list = this.routes();
    if (!list.length) throw new RpcError("unavailable", "no enabled routes");
    // Probe the direct routes in parallel (short timeout); walk priority order, only bootstrapping SSH when it is
    // the best route still standing.
    const direct = list.filter((r) => r.kind !== "ssh");
    const results = new Map<string, LinkTarget | Error>();
    await Promise.all(
      direct.map((r) =>
        this.probe(r, false).then(
          (t) => results.set(r.id, t),
          (e) => results.set(r.id, e as Error),
        ),
      ),
    );
    let lastErr: Error | null = null;
    for (const r of list) {
      if (r.kind === "ssh") {
        try {
          return { route: r, target: await this.probe(r, true) };
        } catch (e) {
          lastErr = e as Error;
          continue;
        }
      }
      const res = results.get(r.id);
      if (res && !(res instanceof Error)) return { route: r, target: res };
      if (res instanceof Error) lastErr = res;
    }
    throw lastErr ?? new RpcError("unavailable", "no route is reachable");
  }

  private armFailback(): void {
    if (this.failbackTimer) clearTimeout(this.failbackTimer);
    this.failbackTimer = setTimeout(() => {
      void this.maybeFailback().finally(() => this.running && this.client && this.armFailback());
    }, this.lc.timings.failbackMs);
    this.failbackTimer.unref?.();
  }

  /** While on a less-preferred route, return to a better one as soon as it is healthy (new link first, then swap). */
  async maybeFailback(): Promise<void> {
    const cur = this.active;
    const live = this.client;
    if (!cur || !live || live.closed) return;
    const better = this.routes().filter((r) => r.priority < cur.priority && r.kind !== "ssh");
    for (const r of better) {
      try {
        const target = await this.probe(r, false);
        const next = await this.connectVia(r, target);
        this.client = next;
        this.active = r;
        this.log("info", `returned to preferred route ${r.kind}`);
        live.close();
        void new Promise<void>((resolve) => next.once("close", () => resolve())).then(() => {
          if (this.client === next) {
            this.client = null;
            this.active = null;
            if (this.running) this.setState("reconnecting");
          }
        });
        this.emit("state", this.state);
        return;
      } catch {
        /* try the next preferred route */
      }
    }
  }

  // ── SSH route: bootstrap + tunnel ────────────────────────────────────────────────────────────────
  async openSshTarget(): Promise<LinkTarget> {
    const host = this.rec.sshHost;
    if (!host) throw new RpcError("invalid_params", "ssh route without a host");
    if (this.tunnel?.isUp) return { baseUrl: `ws://127.0.0.1:${this.tunnel.localPort}` };
    const o = this.lc.sshOptions();
    if (!this.plat) this.setStep("Reaching the server over SSH");
    const plat = (this.plat ??= await detectPlatform(host, o));
    this.rec.remoteHome = plat.home;
    const port = await this.resolveRemotePort(host, plat, o, true);
    this.tunnel?.stop();
    const t = new Tunnel(host, () => this.resolveRemotePort(host, plat, o, false), o);
    t.on("down", (why) => this.log("warn", `ssh tunnel down: ${why}`));
    t.on("up", (p) => this.log("info", `ssh tunnel up on 127.0.0.1:${p}`));
    this.tunnel = t;
    void port;
    this.setStep("Opening a secure tunnel");
    const local = await t.start();
    if (!t.isUp) throw new RpcError("unavailable", "ssh tunnel did not come up");
    return { baseUrl: `ws://127.0.0.1:${local}` };
  }

  /** Find the Core's loopback port on the host, installing and/or starting it only when necessary. */
  private async resolveRemotePort(
    host: string,
    plat: RemotePlatform,
    o: SshOptions,
    allowInstall: boolean,
  ): Promise<number> {
    if (allowInstall) this.setStep("Checking Melon on the server");
    let st = await remoteStatus(host, plat, o);
    const want = this.lc.coreVersion;
    // T3 Code's model: a host runs the runtime released with this client. Older is upgraded on connect; a NEWER one
    // (put there by a newer Melon) is kept while its protocol still speaks ours, so two clients never flip-flop a host.
    const behind = isReleaseVersion(want) && (!isReleaseVersion(st.version) || compareVersions(st.version, want) < 0);
    if (!isCompatible(st) || (allowInstall && st.installed && behind)) {
      if (!allowInstall) throw new RpcError("unavailable", "remote Core missing or incompatible");
      const installed = await this.installPinned(host, plat, o, want, isCompatible(st));
      if (installed) st = await remoteStatus(host, plat, o);
    }
    // A Core still running an older version than the one now installed is restarted onto it, but only between agent
    // turns: with work in flight the old one keeps serving and the switch happens on a later connect.
    if (st.running && st.instance && st.version && st.instance.version !== st.version && compareVersions(st.instance.version, st.version) < 0) {
      if (st.busy) {
        this.log("info", `melon-service ${st.version} is installed; restart deferred while ${st.busy} agent turn(s) run on ${host}`);
      } else if (await this.restartRemote(host, plat, o, st)) {
        st = await remoteStatus(host, plat, o);
      }
    }
    if (!st.running || !st.instance) {
      // Prefer starting an INSTALLED service if there is one; otherwise launch a temporary process we own.
      if (allowInstall) this.setStep("Starting Melon on the server");
      if (st.service?.installed) {
        await remoteCli(host, plat, ["service", "start"], o);
        for (let i = 0; i < 40 && !st.running; i++) {
          await new Promise((r) => setTimeout(r, 500));
          st = await remoteStatus(host, plat, o);
        }
      }
      if (!st.running || !st.instance) {
        // Nothing is serving on the host (a temporary Core exited / the host rebooted and no service is installed):
        // start a fresh temporary Core so the environment keeps working. Its durable state is on disk and is reused.
        const inst = await startEphemeral(host, plat, this.lc.device.publicKey.slice(0, 16), o);
        this.rec.launchedByUs = true;
        st = { ...st, running: true, instance: inst };
        this.emit("persist");
      }
    } else if (st.instance.managedBy !== "ephemeral") {
      this.rec.launchedByUs = false; // an installed service / pre-existing process: reuse, never own
    }
    return st.instance!.port;
  }

  /**
   * Put the pinned runtime on the host: a local artifact of exactly that version (a dev build), else the released one,
   * which the host downloads itself (falling back to downloading it here and uploading). Without either, a dev client
   * uses its newest local artifact. Returns false when nothing newer could be installed but the host's runtime still
   * works (`usable`); throws when the host has nothing usable at all.
   */
  private async installPinned(
    host: string,
    plat: RemotePlatform,
    o: SshOptions,
    want: string,
    usable: boolean,
  ): Promise<boolean> {
    const progress = {
      ...o,
      onProgress: (m: string) => {
        this.log("info", `install: ${m}`);
        this.setStep(installStep(m));
      },
    };
    this.setStep("Installing Melon on the server");
    let art: RuntimeArtifact | null = findArtifact(plat, this.lc.artifactDirs, want);
    let released: ReleasedRuntime | null = null;
    if (!art && this.lc.releasedRuntime && isReleaseVersion(want)) {
      try {
        released = await this.lc.releasedRuntime(want, plat.os, plat.arch);
      } catch (e) {
        this.log("warn", `release lookup for melon-service ${want} failed: ${(e as Error).message}`);
      }
      if (released) art = { ...released, path: "" };
    }
    if (!art && !usable) art = findArtifact(plat, this.lc.artifactDirs);
    if (!art) {
      if (usable) {
        this.log("warn", `no melon-service ${want} for ${plat.os}/${plat.arch}; keeping the host's current runtime`);
        return false;
      }
      throw new RpcError(
        "unavailable",
        `no melon-service runtime for ${plat.os}/${plat.arch} is available; build it with tooling/package-core.mjs or set MELON_RUNTIME_DIR`,
        { kind: "no-artifact" },
      );
    }
    this.log("info", `installing melon-service ${art.version} on ${host}${art.url ? " (host downloads the release)" : ""}`);
    try {
      await installRuntime(host, plat, art, progress);
    } catch (e) {
      if (!released || !this.lc.downloadRuntime || (e as RpcError).details?.kind !== "host-download-failed") throw e;
      this.log("warn", `${(e as Error).message}; downloading it here and uploading`);
      const path = await this.lc.downloadRuntime(released);
      await installRuntime(host, plat, { ...released, url: undefined, path }, progress);
    }
    return true;
  }

  /** Restart the host's Core onto the installed version: our own temporary Core, or Melon's installed service. */
  private async restartRemote(host: string, plat: RemotePlatform, o: SshOptions, st: RemoteStatus): Promise<boolean> {
    const inst = st.instance!;
    const me = this.lc.device.publicKey.slice(0, 16);
    this.setStep("Restarting Melon on the server");
    if (inst.managedBy === "service") {
      this.log("info", `restarting the melon-service service on ${host} onto ${st.version}`);
      const r = await remoteCli(host, plat, ["service", "restart"], o);
      if (r.code !== 0) return false;
    } else if (inst.managedBy === "ephemeral" && inst.launchedBy === me) {
      this.log("info", `restarting the temporary melon-service on ${host} onto ${st.version}`);
      await stopEphemeral(host, plat, me, o);
    } else {
      return false; // someone else's process: never stopped on our say-so
    }
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 300));
      const now = await remoteStatus(host, plat, o);
      if (!now.running || now.instance?.pid !== inst.pid) return true;
    }
    return true;
  }

  /** Used by the supervisor right after first install: run `melon-service <args>` on the host. */
  async remote(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const host = this.rec.sshHost;
    if (!host) throw new RpcError("invalid_params", "not an ssh environment");
    const o = this.lc.sshOptions();
    const plat = (this.plat ??= await detectPlatform(host, o));
    return remoteCli(host, plat, args, o);
  }

  summaryRoutes(): RouteStatus[] {
    return sortRoutes(this.rec.routes).map((r) => this.routeStatus.get(r.id) ?? { ...r, state: "unknown" });
  }
}

/** A friendly step for the sidebar from an install progress message. */
function installStep(m: string): string {
  if (m.startsWith("host downloading")) return "Downloading Melon on the server";
  const up = /^uploading ([\d.]+ MB)/.exec(m);
  if (up) return `Uploading Melon (${up[1]})`;
  if (m.startsWith("verifying")) return "Verifying the download";
  if (m.startsWith("extracting")) return "Unpacking Melon on the server";
  if (m.startsWith("acquiring")) return "Preparing to install Melon";
  return "Installing Melon on the server";
}
