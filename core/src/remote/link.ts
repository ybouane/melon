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
  type ActiveRouteInfo,
  type RouteStatus,
  type StreamFrame,
} from "@melon/rpc-protocol";
import type { DeviceIdentity } from "./device.js";
import { serverIdOf } from "../secure/session.js";
import { EnvironmentClient, probeHello, type LinkTarget } from "./connection.js";
import type { CacheDiscovery, DiscoveryProvider } from "./discovery.js";
import type { SignedServerEndpoint } from "./endpoint.js";
import { NetworkWatcher, classifyUrl, defaultPriority, directPriority, normalizeRoute, sortRoutes } from "./routes.js";
import { bonjourSid, browseCached, forgetBrowse } from "./bonjour.js";
import {
  Tunnel,
  detectPlatform,
  findArtifact,
  installRuntime,
  platformRuntimeArch,
  isCompatible,
  remoteCli,
  remoteStatus,
  startEphemeral,
  stopEphemeral,
  type RemotePlatform,
  type RemoteStatus,
  type RuntimeArtifact,
  type SshOptions,
  sshExec,
} from "./ssh.js";
import { compareVersions, isReleaseVersion, releaseFeed, type ReleasedRuntime } from "./releases.js";
import { updateChannel } from "./channel.js";
import { backoffDelay, failureKind, isPermanentFailure, permanent } from "./failures.js";
import { flavorOf, type RuntimeFlavor } from "./target.js";
export { isPermanentFailure } from "./failures.js";
import { REMOTE_PROTOCOL_VERSION } from "@melon/rpc-protocol";

export interface EnvRecord {
  /** Copies whose "Available on all my devices: off" this server already got (local Space ids). Not sent again. */
  accessOff?: string[];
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
  /** The single Bun binary couldn't run on this host (an old CPU or kernel): install its Node build instead while one
   *  is released. `runtimeFallback` says why, for the logs. */
  runtimeFlavor?: "node";
  runtimeFallback?: string;
  /** Found through account access (docs/ACCOUNT-ACCESS.md): no pairing, admitted by the account's access key. */
  account?: boolean;
  /** Legacy: when this device last ran `melon-service auth refresh` (no longer used: SSH enrollment doesn't expire). */
  sshProvenAt?: number;
  /** Devices removed from the account whose keys are still to be revoked on this server (applied on the next connect). */
  pendingDeviceRevocations?: string[];
}

export interface LinkTimings {
  probeTimeoutMs: number;
  failbackMs: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  /** Consecutive failed attempts (or connections that drop right away) before the link stops retrying by itself. */
  maxAttempts: number;
  /** A connection that lasted at least this long was healthy: its loss reconnects at once and resets the backoff. */
  stableMs: number;
  /** Failed installs of one runtime version before the link stops trying to install it. */
  maxInstallAttempts: number;
  /** While on SSH because the tunnel didn't answer, ask the server to repair its tunnel at most this often. */
  tunnelRepairMs: number;
  /** Failback probes back off up to this interval while the better routes keep failing. */
  failbackMaxMs: number;
}
export const DEFAULT_TIMINGS: LinkTimings = {
  probeTimeoutMs: 3500,
  failbackMs: 15_000,
  backoffBaseMs: 1000,
  backoffMaxMs: 30_000,
  maxAttempts: 10,
  stableMs: 10_000,
  maxInstallAttempts: 2,
  tunnelRepairMs: 5 * 60_000,
  failbackMaxMs: 5 * 60_000,
};

/** A tunnel/direct route that reached the server but failed to make a session this many times in a row is skipped in
 *  favour of SSH until it works again (failback keeps trying it), so a half-broken tunnel can't stall the link. */
const ROUTE_FAIL_LIMIT = 2;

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
  /** Install a local artifact of the pinned version even when that version is released (runtime development). */
  preferLocalRuntime?: boolean;
  /** The account's access key for a server (docs/ACCOUNT-ACCESS.md), when this device holds the account keyring. */
  accountKey?: (serverId: string) => { epoch: number; sign(message: Buffer): string } | null;
  /** Tests: the address actually dialed for a route's URL (a stand-in for a Quick Tunnel's public name). */
  dialUrl?: (url: string) => string;
  /** Where a server updating itself (`remote.selfUpdate`) looks up the release: this Melon's own release feed. */
  releaseFeed?: () => string | null;
}

/** After a server restarts onto an update it applied itself, its new address arrives as a lease: wait this long for it
 *  (tunnel/direct only) before SSH may be used, so an update over the tunnel never ends in an SSH sign-in. */
const SELF_UPDATE_WAIT_MS = 120_000;
/** While a server waits for agent turns to end before moving onto an update: how often to ask it again. */
const UPGRADE_RETRY_MS = 120_000;

export class EnvironmentLink extends EventEmitter<LinkEvents> {
  state: EnvironmentConnectionState = "disconnected";
  client: EnvironmentClient | null = null;
  active: RouteConfig | null = null;
  routeStatus = new Map<string, RouteStatus>();
  lastError?: string;
  /** The connection step under way (shown next to "Connecting…" in the sidebar); undefined once connected or failed. */
  step?: string;
  diag: { at: number; level: string; message: string }[] = [];
  /**
   * Why the link stopped retrying by itself. `permanent`: only the person can fix it (a changed key, refused
   * credentials, a host Melon Server can't run on); otherwise it gave up after too many failures in a row and comes
   * back on a network change. Either way an explicit Connect (`start({ manual: true })`) tries again.
   */
  halted: { error: RpcError; permanent: boolean } | null = null;
  /** When the next automatic attempt happens (ms), while waiting between attempts. */
  nextRetryAt?: number;
  private tunnel: Tunnel | null = null;
  /** Use the SSH route next time (and install/upgrade over it): another route reached an incompatible or unenrolled server. */
  private forceSsh = false;
  /** Treat the host's runtime as incompatible on the next SSH bootstrap (its session refused our protocol). */
  private forceInstall = false;
  private installFailures = new Map<string, { count: number; last: RpcError }>();
  /** Versions a background upgrade was already attempted for during this run. */
  private upgradeTried = new Set<string>();
  /** The host's Melon Server is restarting onto a new version: the drop that follows is expected. */
  private upgrading = false;
  /** Until then, the link reconnects without SSH: the server is restarting onto an update it applied itself. */
  private noSshUntil = 0;
  /**
   * The server runs an older Melon Server and couldn't be updated in the background (the update would need an SSH
   * sign-in, or the server can't update itself): offered as "Update…" in its connection details, never as a prompt.
   */
  serverUpdate?: { from?: string; to: string; needsSignIn: boolean; reason?: string };

  /** A single-use invitation for the first connection (QR link or SSH enrollment); dropped once used. */
  pendingInvite?: { id: string; secret: Buffer };
  private unsubDiscovery: (() => void) | null = null;
  private plat: RemotePlatform | null = null;
  private running = false;
  private wake: (() => void) | null = null;
  private failures = 0;
  private wasConnected = false;
  private failbackTimer: NodeJS.Timeout | null = null;
  /** Session failures in a row per tunnel/direct route (see ROUTE_FAIL_LIMIT). */
  private routeFails = new Map<string, number>();
  /** Failback attempts in a row that found no better route working (the failback interval backs off). */
  private failbackFails = 0;
  /** The last route pick fell back to SSH although a tunnel/direct route was enabled (it didn't answer). */
  private sshFallback = false;
  private tunnelRepairAt = 0;
  private onNet = (): void => {
    this.log("info", "network changed; re-probing routes");
    forgetBrowse();
    this.routeFails.clear();
    this.failbackFails = 0;
    // A link that gave up after transient failures tries again on a new network; a permanent failure waits for the person.
    if (this.halted && !this.halted.permanent) return this.start({ manual: true });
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
  /** Begin (or keep) connecting. A halted link only restarts on an explicit `manual` start (the person's Connect). */
  start(o: { manual?: boolean } = {}): void {
    if (o.manual && this.halted) {
      this.halted = null;
      this.failures = 0;
      this.installFailures.clear();
      this.upgradeTried.clear();
      this.forceInstall = false;
      this.forceSsh = false;
    } else if (o.manual && !this.running) {
      this.failures = 0;
    }
    if (this.running || this.halted) {
      if (o.manual) this.wake?.(); // "Retry Now" skips the wait
      return;
    }
    this.running = true;
    this.lc.net?.off("change", this.onNet); // still attached after a transient halt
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
    this.halted = null;
    this.nextRetryAt = undefined;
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
        this.sshOpts(),
      ).catch(() => false);
      this.log("info", ok ? "stopped the temporary remote Core Melon launched" : "left the remote Core running");
    }
  }

  /** Resolve once connected (or reject after `ms`). */
  async ready(ms = 20_000): Promise<EnvironmentClient> {
    if (this.client && !this.client.closed && this.state === "connected") return this.client;
    // Stopped retrying: answer at once with the reason (tools calling in a loop never restart a failed bootstrap).
    if (this.halted) throw this.haltError();
    this.start();
    // While Melon Server is being set up or updated on the host (download, verify, start), keep waiting as long as that
    // makes progress, up to `setupMs`: a terminal opened during a first setup used to fail after 20 s with "not connected".
    const setupMs = Math.max(ms, 5 * 60_000);
    const started = Date.now();
    return new Promise((resolve, reject) => {
      let t: ReturnType<typeof setTimeout>;
      const expire = (): void => {
        if (this.step && /Melon Server/.test(this.step) && Date.now() - started < setupMs) {
          t = setTimeout(expire, ms);
          return;
        }
        cleanup();
        const why = this.lastError ?? (this.step ? `${this.step.replace(/…$/, "")} is taking longer than expected` : "couldn't connect yet");
        reject(new RpcError("unavailable", `${this.rec.name}: ${why}`));
      };
      t = setTimeout(expire, ms);
      const onS = (): void => {
        if (this.state === "connected" && this.client) {
          cleanup();
          resolve(this.client);
        } else if (this.halted) {
          cleanup();
          reject(this.haltError());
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
  /**
   * Connect, serve, reconnect. Every failure backs off exponentially (bounded); a permanent one (see failures.ts) stops
   * the loop at once with one clear reason, and so do `maxAttempts` failures in a row. A connection that drops right
   * after it was made counts as a failure too, so a server that accepts and then closes can't cause a reconnect storm.
   */
  private async loop(): Promise<void> {
    const t = this.lc.timings;
    while (this.running) {
      let picked: { route: RouteConfig; target: LinkTarget } | null = null;
      try {
        this.setState(this.client || this.failures || this.wasConnected ? "reconnecting" : "connecting");
        this.setStep(this.upgrading ? "Updating Melon Server" : "Looking for the server");
        this.nextRetryAt = undefined;
        picked = await this.pickRoute();
        this.setStep(this.upgrading ? "Updating Melon Server" : "Signing in");
        let client: EnvironmentClient;
        try {
          client = await this.connectVia(picked.route, picked.target, this.pendingInvite);
        } catch (e) {
          // A refused invitation never becomes valid again; a network failure before the handshake leaves it usable.
          if ((e as RpcError).details?.reason === "invite-invalid" || (e as RpcError).details?.reason === "declined" || (e as RpcError).details?.reason === "expired") this.pendingInvite = undefined;
          throw e;
        }
        this.pendingInvite = undefined;
        this.lastError = undefined;
        this.routeFails.delete(picked.route.id);
        this.forceSsh = false;
        this.forceInstall = false;
        const wasUpgrading = this.upgrading;
        this.upgrading = false;
        this.noSshUntil = 0; // back: SSH is the fallback again
        if (wasUpgrading) this.log("info", `Melon Server on ${this.rec.name} now runs ${client.server?.app ?? "the new version"}`);
        const at = Date.now();
        await this.runClient(client, picked.route);
        if (!this.running) return;
        if (this.upgrading) {
          // The server is restarting onto the version just installed: reconnect without counting it as a failure.
          await this.pause(Math.min(1500, t.backoffBaseMs));
          continue;
        }
        if (Date.now() - at >= t.stableMs) {
          this.failures = 0; // a healthy session dropped (sleep, network change): reconnect right away
          continue;
        }
        this.lastError = "the connection keeps dropping right after it is made";
        this.log("warn", this.lastError);
      } catch (e) {
        const err = e as RpcError;
        this.lastError = err.message;
        this.log("warn", this.lastError);
        this.setStep(undefined);
        // A tunnel/direct route that answers its probe but can't hold a session counts against that route: after a
        // couple of those, SSH (when there is one) takes over until failback finds the route working again.
        if (picked && picked.route.kind !== "ssh") this.routeFails.set(picked.route.id, (this.routeFails.get(picked.route.id) ?? 0) + 1);
        if (err.details?.kind === "key-changed") {
          // Never trust a replacement key silently: stop until the person re-verifies this server.
          this.rec.keyChanged = { presented: err.details?.presented as string | undefined, at: Date.now() };
          this.emit("persist");
          return this.halt(err, true);
        }
        const viaSsh = picked?.route.kind === "ssh";
        const sshRoute = this.routes().some((r) => r.kind === "ssh") && !!this.rec.sshHost;
        if (err.code === "version_mismatch") {
          // An older (or newer) Melon Server: over SSH it is upgraded in place; without SSH only the person can update it.
          if (sshRoute && !(viaSsh && this.forceInstall)) {
            this.log("info", `${this.rec.name} speaks another protocol version; updating it over SSH`);
            this.forceSsh = true;
            this.forceInstall = true;
            this.tunnel?.stop();
            this.tunnel = null;
            this.wake = null;
            continue; // straight to the upgrade, no backoff
          }
          return this.halt(
            permanent("incompatible", `${this.rec.name} runs a Melon Server version this Melon can't talk to. Update Melon on that server (or this Mac), then connect again.`),
            true,
          );
        }
        if (err.code === "unauthenticated" && !viaSsh && sshRoute && !this.forceSsh) {
          // Unknown to the server over the tunnel: enroll this device again over SSH.
          this.forceSsh = true;
          continue;
        }
        // Found through account access and refused: the account may not have turned it on there yet (or a credential
        // holder hasn't pushed the new key): keep retrying with backoff instead of waiting for the person.
        if (isPermanentFailure(err) && !(this.rec.account && failureKind(err) === "denied")) return this.halt(err, true);
        // A link that worked before is "reconnecting" (it heals by itself); one that never connected is an error.
        this.setState(this.failures === 0 && !this.client && !this.wasConnected ? "error" : "reconnecting");
      }
      if (!this.running) return;
      if (this.upgrading && Date.now() < this.noSshUntil) {
        // Restarting onto an update it applied itself: its new address is on the way (a lease). Not a failure.
        await this.pause(Math.min(1500, t.backoffBaseMs * 2));
        continue;
      }
      // A computer found through the account may only be off, or not publishing yet: it is looked for again, less often,
      // rather than left for the person to retry.
      const patient = !!this.rec.account && !this.rec.sshHost;
      if (this.failures >= t.maxAttempts && !patient) {
        return this.halt(
          new RpcError("unavailable", `Couldn't connect to ${this.rec.name}${this.lastError ? `: ${this.lastError}` : ""}`, { kind: "unreachable" }),
          false,
        );
      }
      const delay = backoffDelay(this.failures++, t.backoffBaseMs, this.failures > t.maxAttempts ? t.backoffMaxMs * 4 : t.backoffMaxMs);
      this.nextRetryAt = Date.now() + delay;
      this.emit("step", this.step); // the sidebar shows when the next attempt is
      await this.pause(delay);
      this.nextRetryAt = undefined;
    }
  }

  /** Wait `ms`, or less when woken (network change, Retry Now, stop). */
  private pause(ms: number): Promise<void> {
    return new Promise<void>((r) => {
      const timer = setTimeout(done, ms);
      timer.unref?.();
      const self = this;
      function done(): void {
        clearTimeout(timer);
        if (self.wake === done) self.wake = null;
        r();
      }
      this.wake = done;
    });
  }

  /** Stop retrying by itself and report why (state `error`); see `halted`. */
  private halt(error: RpcError, permanentFailure: boolean): void {
    this.halted = { error, permanent: permanentFailure };
    this.lastError = error.message;
    this.running = false;
    this.nextRetryAt = undefined;
    this.tunnel?.stop();
    this.tunnel = null;
    if (permanentFailure) this.lc.net?.off("change", this.onNet); // a new network doesn't fix it
    this.log("warn", `stopped retrying${permanentFailure ? "" : " for now"}: ${error.message}`);
    this.setStep(undefined);
    this.setState("error");
    this.emit("step", undefined);
  }

  private haltError(): RpcError {
    const h = this.halted!;
    return new RpcError(h.error.code, `${this.rec.name}: ${h.error.message}`, { ...(h.error.details ?? {}), halted: true, permanent: h.permanent });
  }

  private async runClient(client: EnvironmentClient, route: RouteConfig): Promise<void> {
    this.client = client;
    this.active = route;
    this.wasConnected = true;
    this.setStep(undefined);
    this.setState("connected");
    this.log("info", `connected via ${route.kind}`);
    this.failbackFails = 0;
    this.armFailback();
    // Tunnel first: SSH is the session route only while nothing better answers. Off it, its forward isn't kept open;
    // on it because the tunnel didn't answer, the server is asked to repair its tunnel (and the new address comes back).
    if (route.kind !== "ssh") this.closeSshForward();
    else if (this.sshFallback || !this.rec.routes.some((r) => r.kind === "tunnel" && r.enabled)) void this.repairTunnel(client);
    // Serve until the link's client closes — following a failback, which swaps in a client on a better route.
    let cur = client;
    let why = "";
    for (;;) {
      await new Promise<void>((resolve) => {
        if (cur.closed || cur.retired) return resolve();
        cur.once("retired", () => resolve());
        cur.once("close", (reason?: unknown) => {
          why = typeof reason === "string" ? reason : "";
          resolve();
        });
      });
      const next = this.client;
      if (next && next !== cur && !next.closed) {
        cur = next;
        continue;
      }
      break;
    }
    if (this.client === cur || this.client?.closed) {
      this.client = null;
      this.active = null;
      // With the reason (the WebSocket close code and text, or what ended it here), so a report says who closed it.
      this.log("warn", why ? `connection lost (${why})` : "connection lost");
      if (this.running) this.setState("reconnecting");
    }
  }

  /** The SSH `-L` forward, when the session runs over another route (it's opened again if SSH is needed). */
  private closeSshForward(): void {
    if (!this.tunnel) return;
    this.tunnel.stop();
    this.tunnel = null;
    this.log("info", "closed the SSH forward (the session runs over the tunnel)");
  }

  /**
   * On SSH because the server's tunnel didn't answer (or this device doesn't know its address yet): ask the server to
   * repair its tunnel (`remote.access {repairTunnel}`, a credential holder's call; it never turns a tunnel on) and take
   * the lease it answers with. The new address arrives as a lease, which fails the link back to the tunnel. At most
   * every `tunnelRepairMs`.
   */
  private async repairTunnel(c: EnvironmentClient): Promise<void> {
    if (Date.now() - this.tunnelRepairAt < this.lc.timings.tunnelRepairMs) return;
    this.tunnelRepairAt = Date.now();
    try {
      const r = await c.call<{ settings?: { tunnel?: boolean }; repair?: string; endpoint?: SignedServerEndpoint }>(
        "remote.access",
        { repairTunnel: true },
        { deadlineMs: 30_000 },
      );
      this.log("info", r.settings?.tunnel ? `asked ${this.rec.name} to repair its tunnel: ${r.repair ?? "an older server"}` : `${this.rec.name} has its tunnel turned off; staying on SSH`);
      if (r.endpoint && this.rec.edPub && this.lc.discovery) this.lc.discovery.cache.offer(this.rec.edPub, r.endpoint);
    } catch (e) {
      this.log("info", `couldn't ask ${this.rec.name} to repair its tunnel: ${(e as Error).message}`);
    }
  }

  private async connectVia(route: RouteConfig, target: LinkTarget, invite?: { id: string; secret: Buffer }): Promise<EnvironmentClient> {
    // This device's key changed since it was authorized (its private key couldn't be read back, so a new one was made):
    // the server would refuse it. Over SSH, enroll the new key right away instead of failing forever.
    const keyChanged = !!this.rec.devicePublicKey && this.rec.devicePublicKey !== this.lc.device.publicKey;
    if (!invite && keyChanged && this.canRepairOverSsh(route)) invite = await this.repairOverSsh("this device's key changed");
    // Paired before servers had a permanent identity: learn it over SSH (the same trust root as a first pairing).
    if (!invite && !this.rec.serverId && this.canRepairOverSsh(route)) invite = await this.repairOverSsh("this server was paired with an older Melon");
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
    if (!this.rec.serverId)
      throw permanent("re-pair", `${this.rec.name} was paired with an older Melon and has no SSH route to pair it again: remove it and pair it again`);
    // The account's access key, when this device holds the keyring: the server uses it only when it doesn't already
    // know this device (or its account epoch is stale). Bound to the handshake, useless on replay.
    const account = this.lc.accountKey?.(this.rec.serverId) ?? undefined;
    return new EnvironmentClient({
      target,
      pin: { serverId: this.rec.serverId, edPub: this.rec.edPub ?? "" },
      device: this.lc.device,
      invite,
      ...(account ? { account } : {}),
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
   * Every SSH sign-in enrolls this device as a credential holder (basis `ssh`), also when the server already knows it
   * with less (an account or grant row): that row is dropped first so even an older server makes it new.
   * Administrative enrollment over SSH: `melon-service pair --new-device --bind <this device's key>` on the host returns a
   * pre-approved, single-use invitation bound to this key, plus the server's identity (read over the same SSH channel —
   * SSH is the trust root for first contact and recovery).
   */
  async sshInvitation(): Promise<{ environmentId: string; serverId: string; edPub: string; fingerprint: string; name?: string; id: string; secret: string }> {
    // Over SSH (the proof of owning the server) drop this device's limited row first: a server that predates the
    // upgrade-on-sign-in rule would ignore the invitation for a device it already knows. The enrollment makes it new.
    try {
      const l = await this.remote(["auth", "devices", "--json"]);
      const rows = l.code === 0 ? (JSON.parse(l.stdout.trim().split("\n").filter((x) => x.startsWith("[")).pop() ?? "[]") as { deviceId: string; publicKey: string; spaces?: string[]; revokedAt?: number }[]) : [];
      const mine = rows.find((d) => d.publicKey === this.lc.device.publicKey && !d.revokedAt && d.spaces);
      if (mine) await this.remote(["auth", "revoke", mine.deviceId]);
    } catch (e) {
      this.log("info", `couldn't look at this device's access on ${this.rec.name}: ${(e as Error).message}`);
    }
    const out = await this.remote(["pair", "--new-device", "--json", "--ttl", "120", "--bind", this.lc.device.publicKey, "--label", `ssh:${this.lc.device.name}`]);
    if (out.code !== 0)
      throw new RpcError("unavailable", `could not enroll this device on ${this.rec.sshHost}: ${out.stderr.trim().slice(-200)}`);
    const j = JSON.parse(out.stdout.trim().split("\n").filter((x) => x.startsWith("{")).pop() ?? "{}");
    if (!j.serverId || !j.edPub || !j.id || !j.secret) throw new RpcError("unavailable", `${this.rec.sshHost} runs a Melon too old for this app`);
    // A server's id is derived from its key: a host can't name one and hand over another.
    if (serverIdOf(j.edPub) !== j.serverId || typeof j.environmentId !== "string" || !j.environmentId)
      throw new RpcError("environment_mismatch", `${this.rec.sshHost} gave an identity that doesn't match its key`);
    return j;
  }

  /**
   * This device is connected but only for some Spaces (it was paired or admitted that way), and the person asked for
   * something only a credential holder may do. When the server is reachable over SSH, sign in there: it enrolls this
   * device as a full one, and the session is made again with that.
   */
  async enrollOverSsh(): Promise<EnvironmentClient | null> {
    const ssh = this.routes().find((r) => r.kind === "ssh");
    if (!ssh || !this.canRepairOverSsh(ssh)) return null;
    const inv = await this.repairOverSsh("this device only has access to some Spaces there");
    this.pendingInvite = inv;
    const old = this.client;
    old?.close();
    // The loop reconnects with the invitation; wait for the new session.
    await new Promise((r) => setTimeout(r, 50));
    this.start({ manual: true });
    const c = await this.ready(60_000);
    return c === old ? null : c;
  }

  private async repairOverSsh(why: string): Promise<{ id: string; secret: Buffer }> {
    this.log("warn", `${why}; enrolling it again over SSH`);
    this.setStep("Pairing this device with the server");
    const inv = await this.sshInvitation();
    if (this.rec.serverId && inv.serverId !== this.rec.serverId) {
      // The host now has another identity: never follow it on our own.
      throw new RpcError("environment_mismatch", `${this.rec.sshHost} now has a different Melon Server identity — it must be verified again`, { kind: "key-changed", presented: inv.edPub });
    }
    if (!this.rec.serverId) {
      this.rec.serverId = inv.serverId;
      this.rec.edPub = inv.edPub;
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
    // Only the session the link uses: a session being retired (a better route took over) is still attached to the same
    // terminals, and its copy of every frame would show the output twice.
    c.on("stream", (f) => {
      if (this.client && !this.client.closed && this.client !== c) return;
      this.emit("stream", f);
    });
    c.on("streamGap", (id) => this.emit("streamGap", id));
    this.rec.epoch = c.epoch;
    this.rec.devicePublicKey ??= this.lc.device.publicKey;
    this.emit("persist");
    this.emit("connected", c, gapped());
    void this.upgradeIfBehind(c);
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
      // A direct address ranks by its network (LAN, tailnet, IPv6, a mapped port); one from an older server is a LAN one.
      const via = kind === "direct" ? (u.via && u.via in directPriority ? u.via : "lan") : undefined;
      const priority = (via ? directPriority[via] : defaultPriority[kind]) + i * 0.01;
      return { id: `lease-${u.kind}-${i}`, kind, priority, enabled: true, url: u.url, source: "lease" as const, ...(via ? { via } : {}) };
    });
    const before = JSON.stringify(this.rec.routes.filter((r) => r.source === "lease").map((r) => r.url));
    const after = JSON.stringify(fromLease.map((r) => r.url));
    if (before === after) return false;
    // A route the person switched off stays off when its address changes.
    const off = new Set(this.rec.routes.filter((r) => r.source === "lease" && !r.enabled).map((r) => r.kind));
    this.rec.routes = [...keep, ...fromLease.map((r) => (off.has(r.kind) ? { ...r, enabled: false } : r))];
    // A new address gets a fresh chance (route ids stay the same across addresses).
    for (const r of fromLease) this.routeFails.delete(r.id);
    this.log("info", `new address from the server (generation ${lease.generation})`);
    this.emit("persist");
    return true;
  }

  /**
   * This server on the local network (Bonjour), when it announces itself there: an address to try even when the cached
   * one is stale or Melon Cloud is down. Only a hint — the session handshake authenticates the server. True on a change.
   */
  private async discoverLocal(): Promise<boolean> {
    const sid = this.rec.serverId;
    if (!sid) return false;
    const want = bonjourSid(sid);
    const find = (await browseCached()).find((f) => f.sid === want);
    const url = find ? (find.address.includes(":") ? `ws://[${find.address}]:${find.port}` : `ws://${find.address}:${find.port}`) : null;
    const prev = this.rec.routes.find((r) => r.source === "bonjour");
    // The same address the lease already has needs no second route.
    const dup = !!url && this.rec.routes.some((r) => r.source !== "bonjour" && r.url === url);
    const next = url && !dup ? url : null;
    if ((prev?.url ?? null) === next) return false;
    this.rec.routes = this.rec.routes.filter((r) => r.source !== "bonjour");
    if (next) {
      this.rec.routes.push({ id: "bonjour", kind: "direct", via: "lan", priority: directPriority.lan - 0.5, enabled: true, url: next, source: "bonjour" });
      this.routeFails.delete("bonjour");
      this.log("info", `found ${this.rec.name} on the local network`);
    }
    this.emit("persist");
    return true;
  }

  /** Ask every discovery provider for the newest lease (verified against the pinned key) and apply it. */
  private async discover(): Promise<void> {
    await this.discoverLocal().catch(() => false);
    const d = this.lc.discovery;
    const sid = this.rec.serverId;
    if (!d || !sid || !this.rec.edPub) return;
    const cached = d.cache.newest(sid);
    let changed = cached ? this.applyLease(cached) : false;
    let asked = false;
    for (const p of d.resolvers()) {
      try {
        asked = true;
        const l = await p.resolve(sid);
        if (l && d.cache.offer(this.rec.edPub, l) === null) changed = this.applyLease(l) || changed;
      } catch (e) {
        this.log("info", `discovery via ${p.name} failed: ${(e as Error).message}`);
      }
    }
    // The tunnel's name no longer resolves and Melon Cloud has nothing newer for this server: say so once, since then
    // the server itself is gone or runs under another identity (the Space's record or the device directory moves on).
    const dnsGone = /ENOTFOUND|EAI_AGAIN/.test(this.lastError ?? "");
    if (asked && dnsGone && !changed && this.noNewerLogged !== this.lastError) {
      this.noNewerLogged = this.lastError;
      this.log("warn", `Melon Cloud has no newer address for ${this.rec.name}: it may be offline, or running under a new identity`);
    }
  }
  private noNewerLogged: string | undefined;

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
      // A tunnel goes out to Cloudflare and back (and its name may be new to the resolver): it is given longer.
      const timeout = this.lc.timings.probeTimeoutMs * (route.kind === "tunnel" ? 2 : 1);
      if (this.rec.serverId)
        await probeHello(target.baseUrl, this.rec.serverId, timeout).catch((e: RpcError) => {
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
    return { baseUrl: this.lc.dialUrl?.(route.url) ?? route.url };
  }

  private async pickRoute(): Promise<{ route: RouteConfig; target: LinkTarget }> {
    await this.discover();
    const all = this.routes();
    // Another route reached a server we can't use as is (older protocol, this device unknown): go over SSH, which can
    // upgrade the server and enroll this device.
    const hasSsh = all.some((r) => r.kind === "ssh");
    let list = this.forceSsh && hasSsh ? all.filter((r) => r.kind === "ssh") : all;
    // Routes that answered but couldn't hold a session lately wait behind SSH (failback retries them).
    if (hasSsh) list = list.filter((r) => r.kind === "ssh" || (this.routeFails.get(r.id) ?? 0) < ROUTE_FAIL_LIMIT);
    // The server is restarting onto an update it applied itself: wait for its tunnel and new address, never SSH.
    if (!this.forceSsh && Date.now() < this.noSshUntil) {
      list = all.filter((r) => r.kind !== "ssh");
      if (!list.length) throw new RpcError("unavailable", `waiting for ${this.rec.name} to come back after its update`);
    }
    if (!list.length)
      throw new RpcError(
        "unavailable",
        this.rec.account && !all.length ? `${this.rec.name} hasn't published an address yet. Check that Melon is open and online on that computer.` : "no enabled routes",
      );
    this.sshFallback = false;
    // Probe the direct routes in parallel (short timeout); walk priority order, only bootstrapping SSH when it is
    // the best route still standing.
    const direct = list.filter((r) => r.kind !== "ssh");
    const results = new Map<string, LinkTarget | Error>();
    await this.probeAll(direct, results);
    let lastErr: Error | null = null;
    for (const r of list) {
      if (r.kind === "ssh") {
        // Reaching for SSH although a tunnel/direct route is configured: it didn't answer (or keeps failing).
        this.sshFallback = !this.forceSsh && all.some((x) => x.kind !== "ssh");
        if (this.sshFallback) this.log("info", "the tunnel didn't answer; falling back to SSH");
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
    // Only local addresses, none answering (a firewall, another network): the person needs to know there is no tunnel.
    if (this.rec.account && !hasSsh && !list.some((r) => r.kind === "tunnel") && (lastErr as RpcError | null)?.code === "unavailable")
      throw new RpcError(
        "unavailable",
        `Couldn't reach ${this.rec.name} on its local network address, and it hasn't published an internet tunnel yet. If this stays, Settings ▸ Connections on that computer says why.`,
      );
    throw lastErr ?? new RpcError("unavailable", "no route is reachable");
  }

  /**
   * Probe `routes` (in priority order) at once, into `results`. Settled when every route ahead of one that answers has
   * answered too, or a moment after the first answer: an address that swallows packets (a firewall, another network)
   * must not hold up the tunnel for its whole timeout. Failback moves to a preferred route that answers later.
   */
  private probeAll(routes: RouteConfig[], results: Map<string, LinkTarget | Error>): Promise<void> {
    return new Promise((resolve) => {
      let grace: NodeJS.Timeout | undefined;
      let open = routes.length;
      const done = (): void => {
        clearTimeout(grace);
        resolve();
      };
      const check = (): void => {
        open--;
        const works = (r: RouteConfig): boolean => results.has(r.id) && !(results.get(r.id) instanceof Error);
        const first = routes.findIndex(works);
        if (!open || (first >= 0 && routes.slice(0, first).every((r) => results.has(r.id)))) return done();
        if (first >= 0) grace ??= setTimeout(done, this.lc.timings.probeTimeoutMs / 4);
      };
      if (!routes.length) return resolve();
      for (const r of routes)
        void this.probe(r, false)
          .then(
            (t) => results.set(r.id, t),
            (e) => results.set(r.id, e as Error),
          )
          .then(check);
    });
  }

  /** Re-check better routes every `failbackMs`, backing off (to `failbackMaxMs`) while they keep failing. */
  private armFailback(): void {
    if (this.failbackTimer) clearTimeout(this.failbackTimer);
    const t = this.lc.timings;
    const delay = Math.min(t.failbackMaxMs, t.failbackMs * 2 ** Math.min(this.failbackFails, 8));
    this.failbackTimer = setTimeout(() => {
      void this.maybeFailback().finally(() => this.running && this.client && this.armFailback());
    }, delay);
    this.failbackTimer.unref?.();
  }

  private failingBack = false;
  /**
   * While on a less-preferred route (SSH, typically), return to a better one as soon as it is healthy: a new session
   * first, then the swap (terminals and agents resume on it). True when it moved.
   */
  async maybeFailback(): Promise<boolean> {
    const cur = this.active;
    const live = this.client;
    if (!cur || !live || live.closed || this.failingBack) return false;
    // A server that just appeared on this network is a better route too.
    if (cur.kind !== "direct" || cur.via !== "lan") await this.discoverLocal().catch(() => false);
    // The route in use was switched off (Settings ▸ Connections turned Direct off): leave it for any other enabled
    // route that answers, not only a preferred one. The session stays up on it until another route is.
    const all = this.routes();
    const dropped = !all.some((r) => r.id === cur.id);
    const better = all.filter((r) => (dropped ? r.id !== cur.id : r.priority < cur.priority) && r.kind !== "ssh");
    if (!better.length) return false;
    this.failingBack = true;
    try {
      for (const r of better) {
        try {
          const target = await this.probe(r, false);
          const next = await this.connectVia(r, target);
          if (this.client !== live || live.closed || !this.running) {
            next.close(); // the link moved on meanwhile (reconnected, stopped)
            return false;
          }
          this.routeFails.delete(r.id);
          this.failbackFails = 0;
          this.client = next;
          this.active = r;
          this.log("info", dropped ? `left the disabled ${cur.kind} route for ${r.kind}` : `returned to preferred route ${r.kind}`);
          // Calls still in flight finish on the old session (and its SSH forward) before it closes.
          live.retire(() => {
            if (cur.kind === "ssh" && this.active?.kind !== "ssh") this.closeSshForward();
          });
          this.emit("state", this.state);
          return true;
        } catch {
          /* try the next preferred route */
        }
      }
      this.failbackFails++;
      return false;
    } finally {
      this.failingBack = false;
    }
  }

  // ── SSH route: bootstrap + tunnel ────────────────────────────────────────────────────────────────
  async openSshTarget(): Promise<LinkTarget> {
    const host = this.rec.sshHost;
    if (!host) throw new RpcError("invalid_params", "ssh route without a host");
    if (this.tunnel?.isUp) return { baseUrl: `ws://127.0.0.1:${this.tunnel.localPort}` };
    const o = this.sshOpts();
    if (!this.plat) this.setStep("Reaching the server over SSH");
    const plat = (this.plat ??= await detectPlatform(host, o));
    this.rec.remoteHome = plat.home;
    const port = await this.resolveRemotePort(host, plat, o, true);
    this.tunnel?.stop();
    const t = new Tunnel(host, () => this.resolveRemotePort(host, plat, o, false), o);
    t.on("down", (why) => this.log("warn", `ssh tunnel down: ${why}`));
    t.on("failed", (e) => {
      // The tunnel stopped retrying: the next connection attempt re-bootstraps over SSH (and reports why if it can't).
      this.log("warn", `ssh tunnel gave up: ${e.message}`);
      if (this.tunnel === t) this.tunnel = null;
    });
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
    if (allowInstall) this.setStep("Checking Melon Server");
    let st = await remoteStatus(host, plat, o);
    const want = this.lc.coreVersion;
    // A host whose Melon Server only speaks a NEWER protocol was set up by a newer Melon: this Mac must update, not the host.
    const pr = st.instance?.protocol;
    if (pr && pr.min > REMOTE_PROTOCOL_VERSION)
      throw permanent("client-too-old", `${host} runs a newer Melon Server (${st.instance?.version ?? st.version ?? "?"}) than this Melon can talk to. Update Melon on this Mac.`);
    // T3 Code's model: a host runs the runtime released with this client. Older is upgraded on connect; a NEWER one
    // (put there by a newer Melon) is kept while its protocol still speaks ours, so two clients never flip-flop a host.
    const behind = isReleaseVersion(want) && (!isReleaseVersion(st.version) || compareVersions(st.version, want) < 0);
    const compatible = isCompatible(st) && !this.forceInstall;
    if (!compatible || (allowInstall && st.installed && behind)) {
      if (!allowInstall) throw new RpcError("unavailable", "remote Core missing or incompatible");
      const installed = await this.installPinned(host, plat, o, want, compatible, st.installed);
      if (installed) {
        st = await remoteStatus(host, plat, o);
        await this.retireLegacy(host, o);
      }
    }
    // A Core still running an older version than the one now installed is restarted onto it, but only between agent
    // turns: with work in flight the old one keeps serving and the switch happens on a later connect.
    if (st.running && st.instance && st.version && st.instance.version !== st.version && compareVersions(st.instance.version, st.version) < 0) {
      const usable = compatible && isCompatible({ ...st, installed: true });
      if (st.busy && usable) {
        this.log("info", `melon-service ${st.version} is installed; restart deferred while ${st.busy} agent turn(s) run on ${host}`);
      } else if (await this.restartRemote(host, plat, o, st, usable)) {
        st = await remoteStatus(host, plat, o);
      } else if (!usable) {
        throw permanent("restart-needed", `Melon Server was updated on ${host}, but the old one there couldn't be restarted. Run \`melon-service service restart\` on the server, then connect again.`);
      }
    }
    if (!st.running || !st.instance) {
      // Prefer starting an INSTALLED service if there is one; otherwise launch a temporary process we own.
      if (allowInstall) this.setStep("Starting Melon Server");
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
   * Put the pinned runtime on the host. A released version comes from its official install link: the host downloads
   * it itself, and only when it can't is it fetched here (signature-verified) and sent over SSH. Without a release, a
   * local artifact of exactly that version (a dev build) is sent, or, for a host with nothing usable, the newest local
   * one. Returns false when nothing newer could be installed but the host's runtime still works (`usable`); throws when
   * the host has nothing usable at all. Failed installs of a version are bounded (`maxInstallAttempts`).
   */
  private async installPinned(
    host: string,
    plat: RemotePlatform,
    o: SshOptions,
    want: string,
    usable: boolean,
    upgrade = false,
  ): Promise<boolean> {
    const prior = this.installFailures.get(want);
    if (prior && prior.count >= this.lc.timings.maxInstallAttempts) {
      if (usable) return false; // keep using what the host has; the person can retry with Connect
      throw isPermanentFailure(prior.last) ? prior.last : permanent("install-failed", prior.last.message);
    }
    const stepText = upgrade ? "Updating Melon Server" : "Setting up Melon Server";
    const progress = {
      ...o,
      onProgress: (m: string) => {
        this.log("info", `install: ${m}`);
        this.setStep(stepText);
      },
    };
    this.setStep(stepText);
    // The single Bun binary by default; its Node build on a host where the binary couldn't run (remembered per host),
    // while that is still released. A Bun install that fails because the binary can't run here falls back once.
    const first: RuntimeFlavor = this.rec.runtimeFlavor === "node" ? "node" : "bun";
    let picked: { art: RuntimeArtifact; uploadFallback?: () => Promise<string> } | null;
    try {
      picked = first === "node" ? await this.pickArtifact(host, plat, want, usable, "node").catch(() => null) : null;
      picked ??= await this.pickArtifact(host, plat, want, usable, "bun");
    } catch (e) {
      if (usable) return false; // whatever the host runs now keeps working
      throw e;
    }
    if (!picked) {
      let arch = "?";
      try {
        arch = platformRuntimeArch(plat, host);
      } catch {
        /* reported by pickArtifact when it matters */
      }
      if (usable) {
        this.log("warn", `no melon-service ${want} for ${plat.os}/${arch}; keeping the host's current runtime`);
        return false;
      }
      throw permanent(
        "no-artifact",
        `No Melon Server ${isReleaseVersion(want) ? want + " " : ""}is available for ${host} (${plat.os}/${arch}).${isReleaseVersion(want) ? "" : " Build it with tooling/package-core.mjs or set MELON_RUNTIME_DIR."}`,
      );
    }
    const install = async (p: { art: RuntimeArtifact; uploadFallback?: () => Promise<string> }): Promise<void> => {
      this.log("info", `installing melon-service ${p.art.version} (${p.art.os}/${p.art.arch}) on ${host}${p.art.url ? " from its install link" : " from this Mac"}`);
      await installRuntime(host, plat, p.art, { ...progress, uploadFallback: p.uploadFallback });
    };
    try {
      try {
        await install(picked);
      } catch (e) {
        const err = e as RpcError;
        // The Bun binary arrived intact but can't run on this host (illegal instruction, a kernel or loader problem):
        // the Node build of the same version, if there is one for this host.
        if (flavorOf(picked.art.arch) !== "bun" || err.details?.["runtimeFailed"] !== true) throw err;
        const node = await this.pickArtifact(host, plat, picked.art.version, true, "node").catch(() => null);
        if (!node) throw err;
        this.log("warn", `the single-binary Melon Server can't run on ${host} (${err.message}); installing its Node build instead`);
        await install(node);
        this.rec.runtimeFlavor = "node";
        this.rec.runtimeFallback = err.message;
        this.emit("persist");
      }
      this.installFailures.delete(want);
      // A first install follows this Melon's own update channel: a dev build sets its server up on dev releases too.
      if (!usable && !upgrade && updateChannel() === "dev") {
        const r = await remoteCli(host, plat, ["config", "set", "update-channel", "dev"], o).catch(() => null);
        if (r?.code !== 0) this.log("warn", `couldn't put melon-service on ${host} on the dev channel`);
        else this.log("info", `melon-service on ${host} follows dev releases, as this Melon does`);
      }
      return true;
    } catch (e) {
      const err = e as RpcError;
      if (failureKind(err) !== "install-busy") this.installFailures.set(want, { count: (prior?.count ?? 0) + 1, last: err });
      throw err;
    }
  }

  /**
   * The runtime file of one flavor for this host: a released version comes from its official install link (the host
   * downloads it itself; only when it can't is it fetched here, signature-verified, and sent over SSH). Without a
   * release, a local artifact of exactly that version (a dev build), or, for a host with nothing usable, the newest
   * local one. Null when there is none; throws when the host can't run that flavor at all.
   */
  private async pickArtifact(
    host: string,
    plat: RemotePlatform,
    want: string,
    usable: boolean,
    flavor: RuntimeFlavor,
  ): Promise<{ art: RuntimeArtifact; uploadFallback?: () => Promise<string> } | null> {
    const preferLocal = !!this.lc.preferLocalRuntime;
    // The build for this host's CPU and C library (glibc 2.28+, legacy glibc 2.17+, or musl), or why there's none.
    const target = { os: plat.os, arch: platformRuntimeArch(plat, host, flavor) };
    const local = findArtifact(target, this.lc.artifactDirs, want);
    let released: ReleasedRuntime | null = null;
    if ((!local || !preferLocal) && this.lc.releasedRuntime && isReleaseVersion(want)) {
      try {
        released = await this.lc.releasedRuntime(want, target.os, target.arch);
      } catch (e) {
        this.log("warn", `release lookup for melon-service ${want} (${target.os}/${target.arch}) failed: ${(e as Error).message}`);
      }
    }
    if (released && !(preferLocal && local)) {
      // The same file, if this Mac already has it; else download it here (checksum + signature verified) and send it.
      const dl = this.lc.downloadRuntime;
      const r = released;
      const uploadFallback = local && local.sha256 === r.sha256 ? async () => local.path : dl ? () => dl(r) : undefined;
      return { art: { ...r, path: "" }, uploadFallback };
    }
    if (local) return { art: local };
    const any = usable ? null : findArtifact(target, this.lc.artifactDirs);
    return any ? { art: any } : null;
  }

  /**
   * Connected (over any route) to a host whose Melon Server is older than this Melon: update it in the background, then
   * it restarts onto the new version between agent turns. The drop that follows is expected (`upgrading`) and reconnects
   * at once. Tried once per version per run; a failure leaves the working older server in place.
   *
   * Over the session first: a server that can update itself (`service.update`) downloads and verifies the release and
   * restarts — no SSH at all, whichever route this session uses. Otherwise over SSH, but in the background only when SSH
   * works without asking (a key, the agent, or a password already given in this run): a host that would need a password
   * is never prompted for here; the update is offered in its connection details instead (`serverUpdate`).
   */
  private async upgradeIfBehind(c: EnvironmentClient, interactive = false): Promise<void> {
    const want = this.lc.coreVersion;
    const have = c.server?.app;
    if (!isReleaseVersion(want) || (!interactive && this.upgradeTried.has(want))) return;
    if (isReleaseVersion(have) && compareVersions(have, want) >= 0) {
      this.serverUpdate = undefined;
      return;
    }
    this.upgradeTried.add(want);
    if (c.has("service.update") && (await this.selfUpdate(c, want))) return;
    const host = this.rec.sshHost;
    if (!host) {
      this.offerUpdate(have, want, false, `${this.rec.name} can't update itself: update Melon on that computer`);
      return;
    }
    const o: SshOptions = interactive
      ? { ...this.lc.sshOptions(), promptPassword: true, promptReason: `Melon needs to sign in over SSH to update Melon Server on ${this.rec.name} to ${want}.` }
      : { ...this.lc.sshOptions(), promptPassword: false };
    try {
      await this.upgradeOverSsh(c, host, o, have, want);
      this.serverUpdate = undefined;
    } catch (e) {
      this.upgrading = false;
      const err = e as RpcError;
      const signIn = err.details?.kind === "ssh-auth";
      this.log(signIn && !interactive ? "info" : "warn", signIn && !interactive
        ? `Melon Server ${want} is available for ${this.rec.name}; updating it needs an SSH sign-in (offered in its connection details)`
        : `background update of Melon Server on ${host} failed: ${err.message}`);
      this.offerUpdate(have, want, signIn, signIn ? undefined : err.message);
      if (interactive) throw err;
    } finally {
      if (this.state === "connected") this.setStep(undefined);
    }
  }

  private offerUpdate(from: string | undefined, to: string, needsSignIn: boolean, reason?: string): void {
    this.serverUpdate = { ...(from ? { from } : {}), to, needsSignIn, ...(reason ? { reason } : {}) };
    this.emit("state", this.state); // the connection details show it
  }

  /** `remote.selfUpdate` over the session. True when handled (updated, deferred, or nothing to do); false to try SSH. */
  private async selfUpdate(c: EnvironmentClient, want: string): Promise<boolean> {
    this.log("info", `updating Melon Server on ${this.rec.name} from ${c.server?.app ?? "an older version"} to ${want} (over the session)`);
    try {
      const r = await c.call<{ state: string; version: string; running: string; busy?: number }>(
        "remote.selfUpdate",
        { version: want, channel: updateChannel(), ...(this.feed() ? { feed: this.feed()! } : {}) },
        { deadlineMs: 20 * 60_000 },
      );
      if (r.state === "restarting") {
        if (this.client === c && !c.closed) {
          this.upgrading = true;
          this.noSshUntil = Date.now() + SELF_UPDATE_WAIT_MS;
        }
        this.serverUpdate = undefined;
        this.log("info", `${this.rec.name} installed Melon Server ${r.version} and is restarting onto it`);
      } else if (r.state === "deferred") {
        this.upgradeTried.delete(want); // look again on the next connect
        // …and while this link stays up (a tunnel link lasts for days): a server from before it restarts by itself once
        // its turns end only moves over when asked again.
        this.retryUpgradeLater(c);
        this.log("info", `${this.rec.name} installed Melon Server ${r.version}; it takes over after the ${r.busy ?? "running"} agent turn(s)`);
      } else if (r.state === "manual") {
        this.log("info", `${this.rec.name} installed Melon Server ${r.version}; it was started by hand, so restart it there to use it`);
        this.offerUpdate(r.running, r.version, false, "installed; restart Melon Server on the server to use it");
      }
      return true;
    } catch (e) {
      this.log("info", `${this.rec.name} couldn't update itself (${(e as Error).message}); trying over SSH`);
      return false;
    }
  }

  private upgradeRetry: ReturnType<typeof setTimeout> | null = null;
  private retryUpgradeLater(c: EnvironmentClient): void {
    if (this.upgradeRetry) return;
    this.upgradeRetry = setTimeout(() => {
      this.upgradeRetry = null;
      if (this.client === c && !c.closed && this.state === "connected") void this.upgradeIfBehind(c).catch(() => {});
    }, UPGRADE_RETRY_MS);
    this.upgradeRetry.unref?.();
  }

  private feed(): string | null {
    return this.lc.releaseFeed ? this.lc.releaseFeed() : releaseFeed();
  }

  /** The SSH update path (install the pinned runtime, restart the host's Core onto it between agent turns). */
  private async upgradeOverSsh(c: EnvironmentClient, host: string, o: SshOptions, have: string | undefined, want: string): Promise<void> {
    const plat = (this.plat ??= await detectPlatform(host, o));
    let st = await remoteStatus(host, plat, o);
    if (isReleaseVersion(st.version) && compareVersions(st.version, want) >= 0 && st.instance?.version === st.version) return;
    this.log("info", `updating Melon Server on ${host} from ${have ?? "an older version"} to ${want}`);
    const behind = !isReleaseVersion(st.version) || compareVersions(st.version, want) < 0;
    if (behind && !(await this.installPinned(host, plat, o, want, true, true))) return;
    st = await remoteStatus(host, plat, o);
    if (!st.running || !st.instance || !st.version || compareVersions(st.instance.version, st.version) >= 0) return;
    if (st.busy) {
      this.log("info", `melon-service ${st.version} is installed on ${host}; it takes over after the ${st.busy} running agent turn(s)`);
      this.upgradeTried.delete(want); // look again on the next connect
      return;
    }
    if (this.client !== c || c.closed) return;
    this.upgrading = true;
    if (!(await this.restartRemote(host, plat, o, st))) this.upgrading = false;
  }

  /**
   * The person asked to update this server's Melon Server ("Update…" in its connection details): over the session when
   * the server can update itself, else over SSH — which may ask for the SSH password, saying why.
   */
  async updateServer(): Promise<void> {
    const c = this.client && !this.client.closed ? this.client : await this.ready(30_000);
    this.upgradeTried.delete(this.lc.coreVersion);
    await this.upgradeIfBehind(c, true);
  }

  /** Restart the host's Core onto the installed version: our own temporary Core, or Melon's installed service. */
  /**
   * Move a running older Melon Server onto the version now installed. Every Melon Server on the host runs as this SSH
   * user and is Melon's own, so:
   *  - an installed service is restarted; if that fails (its unit still points at an old layout), it's reinstalled first;
   *  - a temporary one is restarted whichever device launched it (another Mac on an older Melon, typically);
   *  - one started by hand in a terminal is stopped only when this Melon can't use it at all (`usable` false).
   * The caller has already deferred this while agent turns run on a usable server.
   */
  private async restartRemote(host: string, plat: RemotePlatform, o: SshOptions, st: RemoteStatus, usable = false): Promise<boolean> {
    const inst = st.instance!;
    const me = this.lc.device.publicKey.slice(0, 16);
    this.setStep("Updating Melon Server");
    if (inst.managedBy === "service") {
      this.log("info", `restarting the melon-service service on ${host} onto ${st.version}`);
      let r = await remoteCli(host, plat, ["service", "restart"], o);
      if (r.code !== 0) {
        this.log("info", `restart failed on ${host}; reinstalling the service so it runs ${st.version}`);
        await remoteCli(host, plat, ["service", "install"], o);
        r = await remoteCli(host, plat, ["service", "restart"], o);
        if (r.code !== 0) return false;
      }
    } else if (inst.managedBy === "ephemeral") {
      this.log("info", `restarting the temporary melon-service on ${host} onto ${st.version}${inst.launchedBy === me ? "" : " (it was started by another device)"}`);
      if (inst.launchedBy === me) await stopEphemeral(host, plat, me, o);
      else if ((await remoteCli(host, plat, ["stop"], o)).code !== 0) return false;
    } else if (!usable) {
      this.log("info", `stopping the older melon-service ${inst.version} started by hand on ${host}: this Melon can't use it`);
      if ((await remoteCli(host, plat, ["stop"], o)).code !== 0) return false;
    } else {
      this.log("info", `melon-service ${st.version} is installed on ${host}; the running ${inst.version} was started by hand and keeps serving`);
      return false;
    }
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 300));
      const now = await remoteStatus(host, plat, o);
      if (!now.running || now.instance?.pid !== inst.pid) return true;
    }
    return true;
  }

  /**
   * Hosts set up before the rename still run the old `melon-core` background service (~/.melon-core): it can't talk to
   * this Melon and only holds resources. Stop and disable it once the new Melon Server is in place; its data stays.
   */
  private async retireLegacy(host: string, o: SshOptions): Promise<void> {
    const script = [
      `[ -d "$HOME/.melon-core" ] || exit 0`,
      `if command -v systemctl >/dev/null 2>&1; then systemctl --user disable --now melon-core.service >/dev/null 2>&1 && echo MELON-LEGACY-STOPPED; fi`,
      `if command -v launchctl >/dev/null 2>&1; then launchctl bootout "gui/$(id -u)/dev.melon.core" >/dev/null 2>&1 && echo MELON-LEGACY-STOPPED; fi`,
      `exit 0`,
    ].join("\n");
    const r = await sshExec(host, "sh -s", { ...o, input: script, timeoutMs: 20_000 }).catch(() => null);
    if (r && /MELON-LEGACY-STOPPED/.test(r.stdout)) this.log("info", `stopped the old melon-core service on ${host} (replaced by melon-service; ~/.melon-core is kept)`);
  }

  /** Used by the supervisor right after first install: run `melon-service <args>` on the host. */
  async remote(args: string[], opts: Partial<SshOptions> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
    const host = this.rec.sshHost;
    if (!host) throw new RpcError("invalid_params", "not an ssh environment");
    const o = { ...this.sshOpts(), ...opts };
    const plat = (this.plat ??= await detectPlatform(host, o));
    return remoteCli(host, plat, args, o);
  }

  /** SSH options for this link's own SSH work, with why a password would be needed now (shown in the dialog). */
  private sshOpts(): SshOptions {
    return { ...this.lc.sshOptions(), promptReason: this.sshReason() };
  }

  private sshReason(): string {
    const name = this.rec.name;
    if (this.rec.environmentId.startsWith("pending:")) return `Melon needs to sign in over SSH to set up Melon Server on ${this.rec.sshHost ?? name}.`;
    if (this.forceInstall) return `${name} runs a Melon Server this Melon can't talk to; Melon needs to sign in over SSH to update it.`;
    if (this.forceSsh) return `${name} doesn't recognize this device any more; Melon needs to sign in over SSH to enroll it again.`;
    if (this.sshFallback) return `The tunnel to ${name} can't be reached; Melon needs to sign in over SSH to repair it.`;
    if (this.rec.routes.some((r) => r.kind !== "ssh" && r.enabled)) return `Melon needs to sign in over SSH to reach Melon Server on ${name}.`;
    return `Melon connects to ${name} over SSH.`;
  }

  /** The live route in the person's terms, with its latency (the session's own round trip, else the probe's). */
  activeInfo(): ActiveRouteInfo | undefined {
    const r = this.active;
    const c = this.client;
    if (!r || !c || c.closed) return undefined;
    let host: string | undefined;
    try {
      host = r.kind === "ssh" ? this.rec.sshHost : r.url ? new URL(r.url).hostname.replace(/^\[|\]$/g, "") : undefined;
    } catch {
      host = undefined;
    }
    const latencyMs = c.rttMs ?? this.routeStatus.get(r.id)?.latencyMs;
    return { kind: r.kind, ...(r.via ? { via: r.via } : {}), ...(host ? { host } : {}), ...(latencyMs !== undefined ? { latencyMs } : {}), ...(r.source ? { source: r.source } : {}) };
  }

  summaryRoutes(): RouteStatus[] {
    return sortRoutes(this.rec.routes).map((r) => this.routeStatus.get(r.id) ?? { ...r, state: "unknown" });
  }
}
