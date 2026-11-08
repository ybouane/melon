/**
 * EnvironmentLink — the single, shared connection to ONE environment. Every workspace tool for every Space on that
 * environment goes through this object (no per-tool SSH sessions). It owns route selection and probing, the SSH
 * tunnel (when the SSH route is used), identity re-verification on every connect, reconnect with exponential
 * backoff, fail-back to preferred routes, and event-sequence resync.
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
import { EnvironmentClient, checkIdentity, fetchIdentity, type LinkTarget } from "./connection.js";
import { NetworkWatcher, sortRoutes } from "./routes.js";
import { RelayDialer, isRelayDialUrl } from "./relay.js";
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
  type SshOptions,
} from "./ssh.js";

export interface EnvRecord {
  environmentId: string;
  name: string;
  fingerprint: string;
  deviceId: string;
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
}

export interface LinkContext {
  device: DeviceIdentity;
  artifactDirs: string[];
  sshOptions: () => SshOptions;
  timings: LinkTimings;
  net: NetworkWatcher | null;
  /** Melon Cloud access token for a relay dial URL (the account that owns the environment). */
  relayToken?: (dialUrl: string) => Promise<string>;
}

export class EnvironmentLink extends EventEmitter<LinkEvents> {
  state: EnvironmentConnectionState = "disconnected";
  client: EnvironmentClient | null = null;
  active: RouteConfig | null = null;
  routeStatus = new Map<string, RouteStatus>();
  lastError?: string;
  diag: { at: number; level: string; message: string }[] = [];
  private tunnel: Tunnel | null = null;
  /** Relay routes: one loopback listener per route, piped over the cloud relay to the environment's TLS port. */
  private dialers = new Map<string, RelayDialer>();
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
    for (const d of this.dialers.values()) d.stop();
    this.dialers.clear();
    this.active = null;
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
        const picked = await this.pickRoute();
        const client = await this.connectVia(picked.route, picked.target);
        this.failures = 0;
        this.lastError = undefined;
        await this.runClient(client, picked.route);
      } catch (e) {
        this.lastError = (e as Error).message;
        this.log("warn", this.lastError);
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

  private async connectVia(route: RouteConfig, target: LinkTarget): Promise<EnvironmentClient> {
    const c = new EnvironmentClient({
      target,
      pin: { environmentId: this.rec.environmentId, fingerprint: this.rec.fingerprint },
      deviceId: this.rec.deviceId,
      device: this.lc.device,
      resumeFromSeq: this.rec.lastSeq,
      epoch: this.rec.epoch,
      clientName: "melon-core",
    });
    let gap = false;
    c.on("gap", () => (gap = true));
    await c.connect();
    // A legitimately rotated environment key is adopted (the new key was signed by the pinned one).
    if (c.fingerprint !== this.rec.fingerprint) {
      this.rec.fingerprint = c.fingerprint;
      this.emit("persist");
    }
    this.rec.coreVersion = c.identity.coreVersion;
    this.rec.platform = `${c.identity.platform}/${c.identity.arch}`;
    this.rec.managedBy = c.identity.managedBy;
    c.on("event", (ev, payload, seq) => {
      this.rec.lastSeq = seq;
      this.rec.epoch = c.epoch;
      this.emit("event", ev, payload);
    });
    c.on("stream", (f) => this.emit("stream", f));
    this.rec.epoch = c.epoch;
    this.emit("persist");
    this.emit("connected", c, gap);
    void route;
    return c;
  }

  // ── route probing / selection ────────────────────────────────────────────────────────────────────
  private routes(): RouteConfig[] {
    return sortRoutes(this.rec.routes.filter((r) => r.enabled));
  }

  private async probe(route: RouteConfig, allowSshBootstrap: boolean): Promise<LinkTarget> {
    const t0 = Date.now();
    const status: RouteStatus = { ...route, state: "probing" };
    this.routeStatus.set(route.id, status);
    try {
      const target = await this.targetFor(route, allowSshBootstrap);
      const doc = await fetchIdentity(target, this.lc.timings.probeTimeoutMs);
      checkIdentity(doc, { environmentId: this.rec.environmentId, fingerprint: this.rec.fingerprint });
      this.routeStatus.set(route.id, { ...route, state: "healthy", latencyMs: Date.now() - t0, checkedAt: Date.now() });
      return target;
    } catch (e) {
      const code = (e as RpcError).code;
      // Through the relay a refusal (offline, wrong account) surfaces as a dropped TLS socket; say why.
      const relay = this.dialers.get(route.id)?.lastClose;
      this.routeStatus.set(route.id, {
        ...route,
        state: code === "environment_mismatch" || code === "permission_denied" ? "denied" : "unhealthy",
        error: relay ? `${(e as Error).message} (relay: ${relay.reason || relay.code})` : (e as Error).message,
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
    if (route.kind === "relay" && isRelayDialUrl(route.url)) return this.openRelayTarget(route);
    return {
      baseUrl: route.url,
      tlsFingerprint: route.tlsFingerprint,
      publicCa: route.kind === "relay",
      allowInsecure: route.allowInsecure,
    };
  }

  private async pickRoute(): Promise<{ route: RouteConfig; target: LinkTarget }> {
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

  // ── relay route: loopback listener → Melon Cloud relay → the environment's own TLS port ─────────────
  private async openRelayTarget(route: RouteConfig): Promise<LinkTarget> {
    const tokenFor = this.lc.relayToken;
    if (!tokenFor) throw new RpcError("unavailable", "Melon Cloud relay routes are not available in this Core");
    let d = this.dialers.get(route.id);
    if (!d || d.dialUrl !== route.url) {
      d?.stop();
      const url = route.url!;
      d = new RelayDialer({ dialUrl: url, token: () => tokenFor(url) });
      this.dialers.set(route.id, d);
    }
    const port = await d.start();
    // The relay is untrusted: the environment's self-signed certificate MUST be pinned (no pin = refused).
    return { baseUrl: `https://127.0.0.1:${port}`, tlsFingerprint: route.tlsFingerprint };
  }

  // ── SSH route: bootstrap + tunnel ────────────────────────────────────────────────────────────────
  async openSshTarget(): Promise<LinkTarget> {
    const host = this.rec.sshHost;
    if (!host) throw new RpcError("invalid_params", "ssh route without a host");
    if (this.tunnel?.isUp) return { baseUrl: `http://127.0.0.1:${this.tunnel.localPort}` };
    const o = this.lc.sshOptions();
    const plat = (this.plat ??= await detectPlatform(host, o));
    this.rec.remoteHome = plat.home;
    const port = await this.resolveRemotePort(host, plat, o, true);
    this.tunnel?.stop();
    const t = new Tunnel(host, () => this.resolveRemotePort(host, plat, o, false), o);
    t.on("down", (why) => this.log("warn", `ssh tunnel down: ${why}`));
    t.on("up", (p) => this.log("info", `ssh tunnel up on 127.0.0.1:${p}`));
    this.tunnel = t;
    void port;
    const local = await t.start();
    if (!t.isUp) throw new RpcError("unavailable", "ssh tunnel did not come up");
    return { baseUrl: `http://127.0.0.1:${local}` };
  }

  /** Find the Core's loopback port on the host, installing and/or starting it only when necessary. */
  private async resolveRemotePort(
    host: string,
    plat: RemotePlatform,
    o: SshOptions,
    allowInstall: boolean,
  ): Promise<number> {
    let st = await remoteStatus(host, plat, o);
    if (!isCompatible(st)) {
      if (!allowInstall) throw new RpcError("unavailable", "remote Core missing or incompatible");
      const art = findArtifact(plat, this.lc.artifactDirs);
      if (!art)
        throw new RpcError(
          "unavailable",
          `no melon-core runtime for ${plat.os}/${plat.arch} is available locally; build it with tooling/package-core.mjs on that platform or set MELON_RUNTIME_DIR`,
          { kind: "no-artifact" },
        );
      this.log("info", `installing melon-core ${art.version} on ${host}`);
      await installRuntime(host, plat, art, { ...o, onProgress: (m) => this.log("info", `install: ${m}`) });
      st = await remoteStatus(host, plat, o);
    }
    if (!st.running || !st.instance) {
      // Prefer starting an INSTALLED service if there is one; otherwise launch a temporary process we own.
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

  /** Used by the supervisor right after first install: run `melon-core <args>` on the host. */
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
