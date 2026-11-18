/**
 * EnvironmentSupervisor — the client-side brain of Melon Remote, living in the user's local Core.
 *   - registry of known environments (persisted), their routes and pinned identities
 *   - one EnvironmentLink per environment, shared by EVERY workspace tool (fs/git/search/lsp/pty/agents)
 *   - a router interceptor: RPCs for a Space bound to an environment are executed by that environment's Core
 *     (the single execution backend), with Space ids translated, events/streams re-published locally
 *   - port forwarding so Chromium can preview remote dev servers without exposing them
 * Per-operation `ssh host cmd` calls are gone: SSH is only ever the TRANSPORT for the tunnel + the one-time bootstrap.
 */
import { CORE_VERSION } from "../version.js";
import { downloadRuntime, releasedRuntime } from "./releases.js";
import { createServer, type Server } from "node:net";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { WebSocket } from "ws";
import {
  RpcError,
  type EnvironmentSummary,
  type RouteConfig,
  type ServiceStatus,
  type SpaceConnection,
  type StreamFrame,
} from "@melon/rpc-protocol";
import { asAgentRunId, type AgentRun, type Space } from "@melon/types";
import type { CoreContext } from "../ctx.js";
import type { Handlers } from "../modules/module.js";
import type { RemoteClientHandlers } from "./clientHandlers.js";
import { EnvironmentClient, pairDevice, type LinkTarget } from "./connection.js";
import { loadOrCreateDevice, type DeviceIdentity } from "./device.js";
import { DEFAULT_TIMINGS, EnvironmentLink, type EnvRecord, type LinkContext, type LinkTimings } from "./link.js";
import { NetworkWatcher, classifyUrl, defaultPriority } from "./routes.js";
import { localService } from "./service.js";
import type { ConnectService } from "./connect.js";
import { CloudAccount, RelayDialer, isRelayDialUrl } from "./relay.js";
import { sshBin, type SshOptions } from "./ssh.js";
import { allowSshPrompt, sshAuthArgs, sshEnv } from "./sshAuth.js";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { logDebug } from "../log.js";

export interface SupervisorOptions {
  artifactDirs?: string[];
  /** Pin hosts to this runtime version instead of this Core's own (tests). */
  coreVersion?: string;
  timings?: Partial<LinkTimings>;
  watchNetwork?: boolean;
  /** Test hook / policy: trust new SSH host keys without asking. */
  acceptNewHostKey?: boolean;
}

const LOCAL_ONLY = /^(spaces\.|profiles\.|ssh\.|secrets\.|activity\.|remote\.)|^agents\.models$/;
/** Provider detection belongs to the machine the agent runs on: local unless a Space on an environment is named. */
const PROVIDER_PROBE = /^agents\.(platforms|detectModels)$/;
const REMOTE_KEYED = /^(fs|git|pty|agents|search|notes|tasks|mcp|lsp)\./;

const deadlineFor = (m: string): number =>
  /^(agents\.start|git\.(push|pull|prCreate|prList)|fs\.(archiveBase64|upload))/.test(m)
    ? 180_000
    : /^(search\.|git\.)/.test(m)
      ? 90_000
      : 45_000;

export class EnvironmentSupervisor implements RemoteClientHandlers {
  private links = new Map<string, EnvironmentLink>();
  private recs = new Map<string, EnvRecord>();
  private device: DeviceIdentity;
  private file: string;
  private lc: LinkContext;
  private net: NetworkWatcher | null;
  private forwards = new Map<string, { server: Server; sockets: Set<WebSocket>; envId: string; remotePort: number }>();
  private ptyOwner = new Map<string, string>();
  private runOwner = new Map<string, string>();
  /** Remote runs mid-turn (thinking/running/waiting), so a link that stays down can end them instead of leaving them
   *  "Thinking" forever on this Mac. */
  private liveRuns = new Map<string, { envId: string; run?: AgentRun }>();
  private dropTimers = new Map<string, NodeJS.Timeout>();
  private reverse = new Map<string, string>(); // `${envId}:${remoteSpaceId}` -> local space id
  private bootstrapping = new Map<string, Promise<string>>();
  /** The setup step under way for each host being connected for the first time. */
  private bootSteps = new Map<string, string>();
  private connect: ConnectService | null = null;
  attachConnect(c: ConnectService): void {
    this.connect = c;
  }
  private unreachable = new Set<string>(); // envs whose bootstrap failed permanently -> legacy ssh fallback
  /** Remote Spaces the user disconnected: no probing, no auto-connect until they connect again. */
  private manual = new Set<string>();
  /** Reachability of hosts served by plain SSH (no environment), probed in the background with backoff. */
  private probes = new Map<string, { state: SpaceConnection["state"]; detail?: string; since: number; fails: number; next: number }>();
  private probeTimer: NodeJS.Timeout | null = null;
  private since = new Map<string, { state: string; at: number }>();
  /** Melon Cloud sign-ins used to dial relay routes, one per cloud origin. */
  private clouds = new Map<string, CloudAccount>();
  cloudAccount(url: string): CloudAccount {
    const a = new CloudAccount(this.ctx.config.home, url);
    const cached = this.clouds.get(a.base);
    if (cached) return cached;
    this.clouds.set(a.base, a);
    return a;
  }

  constructor(
    private ctx: CoreContext,
    private opts: SupervisorOptions = {},
  ) {
    this.device = loadOrCreateDevice(ctx.config.home);
    this.file = join(ctx.config.home, "environment", "environments.json");
    this.net = opts.watchNetwork === false ? null : new NetworkWatcher();
    this.lc = {
      device: this.device,
      artifactDirs: [
        ...(opts.artifactDirs ?? []),
        process.env.MELON_RUNTIME_DIR ?? "",
        join(ctx.config.home, "runtimes"),
        // A dev checkout's own `tooling/package-core.mjs` output (core/dist/remote → <repo>/dist/runtimes).
        fileURLToPath(new URL("../../../dist/runtimes", import.meta.url)),
      ].filter(Boolean),
      sshOptions: (): SshOptions => ({ acceptNewHostKey: this.opts.acceptNewHostKey, promptPassword: true }),
      timings: { ...DEFAULT_TIMINGS, ...opts.timings },
      net: this.net,
      relayToken: (dialUrl) => this.cloudAccount(dialUrl).accessToken(),
      coreVersion: opts.coreVersion ?? CORE_VERSION,
      releasedRuntime,
      downloadRuntime: (r) => downloadRuntime(r, join(ctx.config.home, "runtimes", "cache")),
    };
    this.load();
  }

  // ── persistence ──────────────────────────────────────────────────────────────────────────────────
  private load(): void {
    try {
      if (!existsSync(this.file)) return;
      for (const r of JSON.parse(readFileSync(this.file, "utf8")) as EnvRecord[]) this.recs.set(r.environmentId, r);
    } catch {
      /* corrupt registry: start empty rather than crash the Core */
    }
  }
  private save(): void {
    mkdirSync(join(this.ctx.config.home, "environment"), { recursive: true, mode: 0o700 });
    const tmp = this.file + ".tmp";
    writeFileSync(tmp, JSON.stringify([...this.recs.values()], null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  // ── links ────────────────────────────────────────────────────────────────────────────────────────
  private link(envId: string): EnvironmentLink {
    let l = this.links.get(envId);
    if (l) return l;
    const rec = this.recs.get(envId);
    if (!rec) throw new RpcError("not_found", `unknown environment ${envId}`);
    l = new EnvironmentLink(rec, this.lc);
    l.on("persist", () => this.save());
    l.on("event", (ev, p) => this.onRemoteEvent(envId, ev, p));
    l.on("stream", (f) => this.ctx.streamOut(f));
    l.on("connected", (c, gap) => void this.onConnected(envId, c, gap));
    l.on("state", () => {
      this.emitStatus(envId);
      this.watchLink(envId, l!);
    });
    l.on("step", () => this.emitStatus(envId));
    this.links.set(envId, l);
    return l;
  }

  /**
   * A link that drops while a turn runs: give it a while to come back (ssh rides out ~2 minutes of sleep or a blip),
   * then end those runs here with a reason. The turn may still finish on the host; reconnecting shows it again.
   */
  private watchLink(envId: string, l: EnvironmentLink): void {
    const t = this.dropTimers.get(envId);
    if (l.state === "connected") {
      if (t) clearTimeout(t);
      this.dropTimers.delete(envId);
      return;
    }
    if (t || ![...this.liveRuns.values()].some((r) => r.envId === envId)) return;
    const ms = Number(process.env["MELON_REMOTE_TURN_LOST_MS"]) || 90_000;
    const timer = setTimeout(() => {
      this.dropTimers.delete(envId);
      if (this.links.get(envId)?.state !== "connected") this.abandonRuns(envId);
    }, ms);
    timer.unref?.();
    this.dropTimers.set(envId, timer);
  }

  private abandonRuns(envId: string): void {
    const name = this.recs.get(envId)?.name ?? "the remote machine";
    for (const [runId, r] of [...this.liveRuns]) {
      if (r.envId !== envId) continue;
      this.liveRuns.delete(runId);
      const at = Date.now();
      this.ctx.bus.emit("agent.event", {
        runId,
        event: {
          t: "message",
          role: "system",
          text: `Lost the connection to ${name} during this turn. It may still be running there: reconnect from the sidebar to see it, or send your message again once it's back.`,
          failure: { kind: "disconnected", action: "reconnect", detail: this.links.get(envId)?.lastError ?? undefined },
          at,
        },
      } as never);
      this.ctx.bus.emit("agent.event", { runId, event: { t: "status", state: "error", at } } as never);
      if (r.run) this.ctx.bus.emit("agent.updated", { run: { ...r.run, state: "error" } });
    }
  }

  /** Track which remote runs are mid-turn, from the events and run updates the host sends. */
  private noteRun(envId: string, runId: string, state: string | undefined, run?: AgentRun): void {
    if (!state) return;
    if (state === "thinking" || state === "running" || state === "waiting")
      this.liveRuns.set(runId, { envId, run: run ?? this.liveRuns.get(runId)?.run });
    else this.liveRuns.delete(runId);
  }

  /** Begin connecting every persisted environment in the background (called at Core start). */
  autoconnect(): void {
    for (const id of this.recs.keys()) this.link(id).start();
  }

  /** A link changed state: push every remote Space's status (the sidebar shows it; no toast per transition). */
  private emitStatus(_envId: string): void {
    void this.publishStatus();
  }

  private statusSeq = 0;
  private async publishStatus(): Promise<void> {
    const seq = ++this.statusSeq;
    const spaces = await this.spaceStatus();
    if (seq === this.statusSeq) this.ctx.bus.emit("remote.status", { spaces });
  }

  /** The connection state of every remote Space: its environment link's state, or the SSH probe's for hosts served
   *  by plain SSH. */
  async spaceStatus(): Promise<SpaceConnection[]> {
    const out: SpaceConnection[] = [];
    for (const sp of await this.ctx.store.listSpaces()) {
      const f = sp.folder;
      if (!f?.ssh && !f?.environmentId) continue;
      const envId =
        f.environmentId && this.recs.has(f.environmentId)
          ? f.environmentId
          : [...this.recs.values()].find((r) => f.ssh && r.sshHost === f.ssh)?.environmentId;
      let st: SpaceConnection;
      if (this.manual.has(sp.id)) st = { spaceId: sp.id, host: f.ssh, environmentId: envId, via: envId ? "environment" : "ssh", state: "disconnected", since: 0 };
      else if (envId) {
        const l = this.links.get(envId);
        const raw = l?.state ?? "disconnected";
        const state: SpaceConnection["state"] =
          raw === "connected" ? "connected" : raw === "reconnecting" ? "reconnecting" : raw === "connecting" ? "connecting" : raw === "error" ? "offline" : "connecting";
        // While connecting, the step under way; otherwise why the last attempt failed.
        const detail =
          state === "connected" ? undefined : (state === "connecting" || state === "reconnecting") && l?.step ? l.step : l?.lastError;
        st = { spaceId: sp.id, host: f.ssh ?? this.recs.get(envId)?.sshHost, environmentId: envId, via: "environment", state, since: 0, ...(detail ? { detail } : {}) };
      } else {
        const p = f.ssh ? this.probes.get(f.ssh) : undefined;
        st = { spaceId: sp.id, host: f.ssh, via: "ssh", state: p?.state ?? "connecting", since: p?.since ?? 0, ...(p?.detail ? { detail: p.detail } : {}), ...(p?.state === "offline" ? { retryAt: p.next } : {}) };
        // First connection to this host: Melon is being set up there, so say which step it is on.
        const boot = f.ssh ? this.bootSteps.get(f.ssh) : undefined;
        if (boot) st = { spaceId: sp.id, host: f.ssh, via: "ssh", state: "connecting", since: 0, detail: boot };
        if (f.ssh && !p) this.ensureProbing();
      }
      // Stamp when each Space entered its current state.
      const prev = this.since.get(sp.id);
      if (!prev || prev.state !== st.state) this.since.set(sp.id, { state: st.state, at: Date.now() });
      st.since = this.since.get(sp.id)!.at;
      out.push(st);
    }
    return out;
  }

  /** Probe plain-SSH hosts: every 20s while reachable, backing off to 2 minutes while not. Never for disconnected
   *  Spaces. Hosts that get an environment stop being probed (the link supervises them instead). */
  private ensureProbing(): void {
    if (this.probeTimer) return;
    const tick = async (): Promise<void> => {
      const hosts = new Set<string>();
      for (const sp of await this.ctx.store.listSpaces()) {
        const h = sp.folder?.ssh;
        if (!h || this.manual.has(sp.id)) continue;
        if ([...this.recs.values()].some((r) => r.sshHost === h)) continue;
        hosts.add(h);
      }
      let changed = false;
      await Promise.all(
        [...hosts].map(async (h) => {
          const p = this.probes.get(h);
          if (p && Date.now() < p.next) return;
          const r = await sshReachable(h);
          const fails = r.ok ? 0 : (p?.fails ?? 0) + 1;
          const state: SpaceConnection["state"] = r.ok ? "connected" : "offline";
          const next = Date.now() + (r.ok ? 20_000 : Math.min(120_000, 5_000 * 2 ** Math.min(fails, 5)));
          if (!p || p.state !== state || p.detail !== r.error) changed = true;
          this.probes.set(h, { state, detail: r.error, since: p && p.state === state ? p.since : Date.now(), fails, next });
        }),
      );
      for (const h of [...this.probes.keys()]) if (!hosts.has(h)) this.probes.delete(h);
      if (changed) void this.publishStatus();
    };
    this.probeTimer = setInterval(() => void tick().catch(() => {}), 5_000);
    this.probeTimer.unref?.();
    void tick().catch(() => {});
    // Network changes (Wi-Fi switch, wake from sleep) retry offline hosts right away.
    this.net?.on("change", () => {
      for (const p of this.probes.values()) p.next = 0;
    });
  }

  /** Connect a remote Space now: start (or bootstrap) its environment; plain-SSH hosts are re-probed at once. */
  async connectSpace(spaceId: string): Promise<SpaceConnection[]> {
    this.manual.delete(spaceId);
    const sp = await this.ctx.store.getSpace(spaceId as never);
    if (sp?.folder?.ssh) {
      allowSshPrompt(sp.folder.ssh);
      const p = this.probes.get(sp.folder.ssh);
      if (p) p.next = 0;
    }
    if (sp)
      void this.envForSpace(sp)
        // Disconnected again while Melon was still being set up on the host: leave the new environment idle.
        .then(async (id) => {
          if (this.manual.has(spaceId)) await this.disconnectSpace(spaceId);
          else if (id) this.link(id).start();
        })
        .catch(() => {})
        .finally(() => void this.publishStatus());
    this.ensureProbing();
    void this.publishStatus();
    return this.spaceStatus();
  }

  /** Take a Space offline: its environment link stops (the remote Core keeps running agents on the host). */
  async disconnectSpace(spaceId: string): Promise<SpaceConnection[]> {
    this.manual.add(spaceId);
    const sp = await this.ctx.store.getSpace(spaceId as never);
    const envId = sp?.folder?.environmentId;
    // Only stop the link when no other connected Space still uses that environment.
    if (envId) {
      const others = (await this.ctx.store.listSpaces()).filter((s) => s.id !== spaceId && s.folder?.environmentId === envId && !this.manual.has(s.id));
      if (!others.length) await this.links.get(envId)?.stop();
    }
    void this.publishStatus();
    return this.spaceStatus();
  }

  private async onConnected(envId: string, client: EnvironmentClient, gap: boolean): Promise<void> {
    // Rebuild ownership maps and resynchronise: after a gap (or a Core restart) re-announce agent runs so views refetch.
    try {
      await this.rebuildReverse(envId);
      const runs = (await client.call<AgentRun[]>("agents.list", {})) ?? [];
      for (const r of runs) {
        this.runOwner.set(r.id, envId);
        const local = this.reverse.get(`${envId}:${r.spaceId}`);
        if (local) this.noteRun(envId, r.id, r.state, { ...r, spaceId: local as never });
        if (local && gap) this.ctx.bus.emit("agent.updated", { run: { ...r, spaceId: local as never } });
      }
    } catch (e) {
      logDebug("supervisor", "agent-run gap replay failed (best effort)", e);
    }
  }

  private async rebuildReverse(envId: string): Promise<void> {
    for (const s of await this.ctx.store.listSpaces()) {
      if (s.folder?.environmentId === envId && s.folder.remoteSpaceId)
        this.reverse.set(`${envId}:${s.folder.remoteSpaceId}`, s.id);
    }
  }

  private onRemoteEvent(envId: string, event: string, payload: any): void {
    const map = (rid: string | undefined): string | undefined =>
      rid ? this.reverse.get(`${envId}:${rid}`) : undefined;
    switch (event) {
      case "fs.changed":
      case "git.changed":
      case "lsp.diagnostics":
      case "notes.changed":
      case "task.updated": {
        const sp = map(payload.spaceId);
        if (sp) this.ctx.bus.emit(event as never, { ...payload, spaceId: sp } as never);
        return;
      }
      case "agent.event": {
        this.runOwner.set(payload.runId, envId);
        if (payload.event?.t === "status") this.noteRun(envId, payload.runId, payload.event.state);
        this.ctx.bus.emit("agent.event", payload);
        return;
      }
      case "agent.updated": {
        const sp = map(payload.run?.spaceId);
        if (sp) {
          this.runOwner.set(payload.run.id, envId);
          this.ctx.runtime.runSpaces.set(payload.run.id, sp);
          this.noteRun(envId, payload.run.id, payload.run.state, { ...payload.run, spaceId: sp });
          this.ctx.bus.emit("agent.updated", { run: { ...payload.run, spaceId: sp } });
        }
        return;
      }
      case "notify": {
        const sp = map(payload.spaceId);
        this.ctx.bus.emit("notify", {
          ...payload,
          ...(sp ? { spaceId: sp } : { spaceId: undefined }),
          title: `${this.recs.get(envId)?.name ?? "remote"}: ${payload.title}`,
        });
        return;
      }
      default:
        return; // space.* and activity.* are the remote Core's own bookkeeping
    }
  }

  // ── summaries ────────────────────────────────────────────────────────────────────────────────────
  summarize(id: string): EnvironmentSummary {
    const r = this.recs.get(id);
    if (!r) throw new RpcError("not_found", `unknown environment ${id}`);
    const l = this.links.get(id);
    return {
      environmentId: id,
      name: r.name,
      fingerprint: r.fingerprint,
      state: l?.state ?? "disconnected",
      activeRoute: l?.active?.kind,
      routes: l ? l.summaryRoutes() : r.routes.map((x) => ({ ...x, state: "unknown" as const })),
      coreVersion: r.coreVersion,
      platform: r.platform,
      managedBy: r.managedBy,
      lastError: l?.lastError,
      sshHost: r.sshHost,
    };
  }
  list(): EnvironmentSummary[] {
    return [...this.recs.keys()].map((id) => this.summarize(id));
  }

  // ── adding environments ──────────────────────────────────────────────────────────────────────────
  async addSsh(
    host: string,
    o: { install?: boolean; service?: boolean; name?: string } = {},
  ): Promise<EnvironmentSummary> {
    const existing = [...this.recs.values()].find((r) => r.sshHost === host);
    if (existing) {
      this.link(existing.environmentId).start();
      return this.summarize(existing.environmentId);
    }
    const tmp: EnvRecord = {
      environmentId: "pending:" + randomUUID(),
      name: o.name ?? host,
      fingerprint: "",
      deviceId: "",
      routes: [{ id: "ssh", kind: "ssh", priority: defaultPriority.ssh, enabled: true, sshHost: host }],
      sshHost: host,
      createdAt: Date.now(),
    };
    const l = new EnvironmentLink(tmp, this.lc);
    const step = (s: string | undefined): void => {
      if (s) this.bootSteps.set(host, s);
      else this.bootSteps.delete(host);
      void this.publishStatus();
    };
    l.on("step", step);
    try {
      const target = await l.openSshTarget(); // detect → (install) → start/reuse → tunnel
      if (o.service) {
        const r = await l.remote(["service", "install"]);
        if (r.code !== 0) l.log("warn", `service install: ${r.stderr.trim().slice(-200)}`);
      }
      // SSH-authenticated pairing: ask the host to mint a one-time token BOUND to this device's public key. SSH proves
      // the user may administer the host; the application session is still established by the device-key protocol.
      l.setStep("Pairing this Mac with the server");
      const info = await l.sshPairingToken();
      const paired = await pairDevice(
        target,
        { environmentId: info.environmentId, fingerprint: info.fingerprint },
        info.token,
        this.device,
      );
      const rec: EnvRecord = {
        ...tmp,
        environmentId: info.environmentId,
        name: o.name ?? info.name ?? host,
        fingerprint: paired.identity.fingerprint,
        deviceId: paired.deviceId,
        devicePublicKey: this.device.publicKey,
        coreVersion: paired.identity.coreVersion,
        managedBy: paired.identity.managedBy,
      };
      l.off("step", step);
      await l.stop();
      step(undefined);
      this.recs.set(rec.environmentId, rec);
      this.save();
      this.link(rec.environmentId).start();
      await this.link(rec.environmentId).ready(30_000);
      return this.summarize(rec.environmentId);
    } catch (e) {
      l.off("step", step);
      step(undefined);
      await l.stop().catch((err) => logDebug("supervisor", "link stop after failed connect", err));
      throw e;
    }
  }

  /** Add an environment from a `melon-pair://host:port?e=&t=&fp=&tls=&s=&n=` URL (LAN / VPN / relay). A Melon Cloud
   *  relay pairing URL carries `r=<wss dial URL>` (from `melon-core connect relay pair`) instead of a reachable host. */
  async pairUrl(url: string, name?: string): Promise<EnvironmentSummary> {
    const u = new URL(url);
    if (u.protocol !== "melon-pair:") throw new RpcError("invalid_params", "not a Melon pairing URL");
    if (u.searchParams.get("r")) return this.pairCloudRelay(u, name);
    const scheme = u.searchParams.get("s") === "http" ? "http" : "https";
    const base = `${scheme}://${u.host}`;
    const envId = u.searchParams.get("e") ?? "";
    const fp = u.searchParams.get("fp") ?? "";
    const token = u.searchParams.get("t") ?? "";
    const tls = u.searchParams.get("tls") || undefined;
    if (!envId || !fp || !token)
      throw new RpcError("invalid_params", "pairing URL is missing its environment, fingerprint or token");
    const kind = classifyUrl(base);
    const target: LinkTarget = { baseUrl: base, tlsFingerprint: tls, publicCa: kind === "relay" };
    const paired = await pairDevice(target, { environmentId: envId, fingerprint: fp }, token, this.device);
    const route: RouteConfig = {
      id: randomUUID(),
      kind,
      priority: defaultPriority[kind],
      enabled: true,
      url: base,
      tlsFingerprint: tls,
    };
    const prev = this.recs.get(envId);
    const rec: EnvRecord = prev
      ? {
          ...prev,
          deviceId: paired.deviceId,
          devicePublicKey: this.device.publicKey,
          fingerprint: paired.identity.fingerprint,
          routes: [...prev.routes.filter((r) => r.url !== base), route],
        }
      : {
          environmentId: envId,
          name: name ?? u.searchParams.get("n") ?? u.host,
          fingerprint: paired.identity.fingerprint,
          deviceId: paired.deviceId,
          devicePublicKey: this.device.publicKey,
          routes: [route],
          createdAt: Date.now(),
          coreVersion: paired.identity.coreVersion,
          managedBy: paired.identity.managedBy,
        };
    this.recs.set(envId, rec);
    this.links.get(envId)?.rec && Object.assign(this.links.get(envId)!.rec, rec);
    this.save();
    this.link(envId).start();
    await this.link(envId).ready(20_000);
    return this.summarize(envId);
  }

  /** Melon Connect: add (or extend) an environment reached through its managed Cloudflare Tunnel hostname. The
   *  one-time token was issued BY THE ENVIRONMENT, bound to this device's key; the control plane only brokered it. */
  async pairRelay(o: {
    environmentId: string;
    fingerprint: string;
    url: string;
    token: string;
    name?: string;
  }): Promise<EnvironmentSummary> {
    const target: LinkTarget = { baseUrl: o.url, publicCa: true };
    const paired = await pairDevice(
      target,
      { environmentId: o.environmentId, fingerprint: o.fingerprint },
      o.token,
      this.device,
    );
    const route: RouteConfig = {
      id: "relay",
      kind: "relay",
      priority: defaultPriority.relay,
      enabled: true,
      url: o.url,
    };
    const prev = this.recs.get(o.environmentId);
    const rec: EnvRecord = prev
      ? {
          ...prev,
          deviceId: paired.deviceId,
          devicePublicKey: this.device.publicKey,
          fingerprint: paired.identity.fingerprint,
          routes: [...prev.routes.filter((r) => r.kind !== "relay"), route],
        }
      : {
          environmentId: o.environmentId,
          name: o.name ?? o.url,
          fingerprint: paired.identity.fingerprint,
          deviceId: paired.deviceId,
          devicePublicKey: this.device.publicKey,
          routes: [route],
          createdAt: Date.now(),
          coreVersion: paired.identity.coreVersion,
          managedBy: paired.identity.managedBy,
        };
    this.recs.set(rec.environmentId, rec);
    const l = this.links.get(rec.environmentId);
    if (l) {
      l.rec.routes = rec.routes;
      l.rec.deviceId = rec.deviceId;
    }
    this.save();
    this.link(rec.environmentId).start();
    await this.link(rec.environmentId).ready(20_000);
    return this.summarize(rec.environmentId);
  }

  /** Pair through the Melon Cloud relay: dial the environment over a temporary loopback listener, pin its TLS
   *  certificate (from the pairing URL) and key, then keep a relay route `{kind:"relay", url: <dial URL>}`. */
  private async pairCloudRelay(u: URL, name?: string): Promise<EnvironmentSummary> {
    const dialUrl = u.searchParams.get("r") ?? "";
    const envId = u.searchParams.get("e") ?? "";
    const fp = u.searchParams.get("fp") ?? "";
    const token = u.searchParams.get("t") ?? "";
    const tls = u.searchParams.get("tls") ?? "";
    if (!isRelayDialUrl(dialUrl) || !envId || !fp || !token || !/^[0-9a-f]{64}$/.test(tls))
      throw new RpcError(
        "invalid_params",
        "relay pairing URL is missing its dial URL, environment, fingerprint, token or TLS pin",
      );
    const dialer = new RelayDialer({ dialUrl, token: () => this.cloudAccount(dialUrl).accessToken() });
    let paired: Awaited<ReturnType<typeof pairDevice>>;
    try {
      const port = await dialer.start();
      paired = await pairDevice(
        { baseUrl: `https://127.0.0.1:${port}`, tlsFingerprint: tls },
        { environmentId: envId, fingerprint: fp },
        token,
        this.device,
      );
    } catch (e) {
      const why = dialer.lastClose;
      throw why ? new RpcError("unavailable", `${(e as Error).message} (relay: ${why.reason || why.code})`) : e;
    } finally {
      dialer.stop();
    }
    const route: RouteConfig = {
      id: "relay-cloud",
      kind: "relay",
      priority: defaultPriority.relay,
      enabled: true,
      url: dialUrl,
      tlsFingerprint: tls,
    };
    const prev = this.recs.get(envId);
    const rec: EnvRecord = prev
      ? {
          ...prev,
          deviceId: paired.deviceId,
          devicePublicKey: this.device.publicKey,
          fingerprint: paired.identity.fingerprint,
          routes: [...prev.routes.filter((r) => r.id !== route.id), route],
        }
      : {
          environmentId: envId,
          name: name ?? u.searchParams.get("n") ?? envId,
          fingerprint: paired.identity.fingerprint,
          deviceId: paired.deviceId,
          devicePublicKey: this.device.publicKey,
          routes: [route],
          createdAt: Date.now(),
          coreVersion: paired.identity.coreVersion,
          managedBy: paired.identity.managedBy,
        };
    this.recs.set(envId, rec);
    const l = this.links.get(envId);
    if (l) {
      l.rec.routes = rec.routes;
      l.rec.deviceId = rec.deviceId;
    }
    this.save();
    this.link(envId).start();
    await this.link(envId).ready(20_000);
    return this.summarize(envId);
  }

  private needConnect(): ConnectService {
    if (!this.connect) throw new RpcError("unavailable", "Melon Connect is not available in this Core");
    return this.connect;
  }

  get deviceIdentity(): DeviceIdentity {
    return this.device;
  }

  async setRoutes(id: string, routes: RouteConfig[]): Promise<EnvironmentSummary> {
    const rec = this.recs.get(id);
    if (!rec) throw new RpcError("not_found", `unknown environment ${id}`);
    rec.routes = routes.map((r, i) => ({ ...r, priority: r.priority ?? i }));
    this.save();
    const l = this.links.get(id);
    if (l) {
      l.rec.routes = rec.routes;
      void l.maybeFailback();
    }
    return this.summarize(id);
  }

  async remove(id: string): Promise<void> {
    const l = this.links.get(id);
    await l?.stop();
    this.links.delete(id);
    this.recs.delete(id);
    this.save();
  }

  // ── execution proxy ──────────────────────────────────────────────────────────────────────────────
  private async envForSpace(space: Space): Promise<string | null> {
    const f = space.folder;
    if (!f) return null;
    if (f.environmentId) return this.recs.has(f.environmentId) ? f.environmentId : null;
    if (!f.ssh) return null;
    // Legacy SSH Space: map (once) to the environment bootstrapped for that host, then remember it.
    const host = f.ssh;
    const known = [...this.recs.values()].find((r) => r.sshHost === host);
    let id = known?.environmentId;
    if (!id) {
      if (this.unreachable.has(host)) return null;
      let p = this.bootstrapping.get(host);
      if (!p) {
        p = this.addSsh(host, { install: true })
          .then((s) => s.environmentId)
          .finally(() => this.bootstrapping.delete(host));
        this.bootstrapping.set(host, p);
      }
      try {
        id = await p;
      } catch (e) {
        if ((e as RpcError).details?.["kind"] === "no-artifact") {
          this.unreachable.add(host);
          this.ctx.bus.emit("notify", {
            level: "warn",
            title: `No Melon runtime for ${host}`,
            body: "Falling back to per-command SSH for this host.",
            spaceId: space.id,
          });
          return null;
        }
        throw e;
      }
    }
    await this.ctx.store.updateSpace(space.id, { folder: { ...f, environmentId: id } });
    return id;
  }

  private async ensureRemoteSpace(envId: string, space: Space, client: EnvironmentClient): Promise<string> {
    const f = space.folder!;
    if (f.remoteSpaceId && f.environmentId === envId) {
      this.reverse.set(`${envId}:${f.remoteSpaceId}`, space.id);
      return f.remoteSpaceId;
    }
    let path = f.path;
    if (path === "~" || path.startsWith("~/")) {
      const info = await client.call<{ home: string }>("remote.info", {});
      path = path === "~" ? info.home : info.home + path.slice(1);
    }
    // Idempotent across devices/routes: reuse an existing Space for this path instead of duplicating it.
    const existing = (await client.call<Space[]>("spaces.list", {})).find((s) => s.folder?.path === path);
    const remote = existing ?? (await client.call<Space>("spaces.create", { name: space.name, folder: { path } }));
    await this.ctx.store.updateSpace(space.id, { folder: { ...f, environmentId: envId, remoteSpaceId: remote.id } });
    this.reverse.set(`${envId}:${remote.id}`, space.id);
    return remote.id;
  }

  /** Router hook: run `method` on the owning environment when the target is remote. */
  async intercept(
    method: string,
    params: any,
    local: () => Promise<unknown>,
  ): Promise<{ handled: false } | { handled: true; result: unknown }> {
    if (LOCAL_ONLY.test(method) || !REMOTE_KEYED.test(method)) return { handled: false };
    if (PROVIDER_PROBE.test(method) && !params?.spaceId) return { handled: false };
    if (method === "fs.reveal") {
      const sp = params?.spaceId ? await this.ctx.store.getSpace(params.spaceId) : null;
      if (sp && (sp.folder?.environmentId || sp.folder?.ssh))
        return { handled: true, result: { ok: false, remote: true } };
      return { handled: false };
    }
    // Cross-environment listing: agents.list without a Space = this machine's runs + every connected environment's.
    if (method === "agents.list" && !params?.spaceId) {
      const merged = [...((await local()) as AgentRun[])];
      for (const [id, l] of this.links) {
        if (l.state !== "connected" || !l.client) continue;
        try {
          for (const r of await l.client.call<AgentRun[]>("agents.list", {})) {
            const sp = this.reverse.get(`${id}:${r.spaceId}`);
            if (sp) {
              this.runOwner.set(r.id, id);
              this.ctx.runtime.runSpaces.set(r.id, sp);
              merged.push({ ...r, spaceId: sp as never });
            }
          }
        } catch {
          /* an unreachable environment simply contributes nothing */
        }
      }
      return { handled: true, result: merged };
    }

    let envId: string | null = null;
    let space: Space | null = null;
    if (params?.spaceId) {
      space = await this.ctx.store.getSpace(params.spaceId);
      if (space && this.manual.has(space.id) && (space.folder?.ssh || space.folder?.environmentId))
        throw new RpcError("unavailable", `${space.name} is disconnected. Connect it from the sidebar to use it.`);
      if (space) envId = await this.envForSpace(space);
    } else if (params?.runId && this.runOwner.has(params.runId)) envId = this.runOwner.get(params.runId)!;
    else if (params?.id && this.ptyOwner.has(params.id)) envId = this.ptyOwner.get(params.id)!;
    if (!envId) return { handled: false };

    const client = await this.link(envId).ready(25_000);
    const args = { ...params };
    if (space) args.spaceId = await this.ensureRemoteSpace(envId, space, client);
    let result: any;
    try {
      result = await client.call(method, args, { deadlineMs: deadlineFor(method) });
    } catch (e) {
      // The remote Space was deleted behind our back: forget the stale mapping and retry once.
      if (space && (e as RpcError).code === "not_found" && /space/i.test((e as Error).message)) {
        await this.ctx.store.updateSpace(space.id, { folder: { ...space.folder!, remoteSpaceId: undefined } });
        const sp2 = (await this.ctx.store.getSpace(space.id))!;
        args.spaceId = await this.ensureRemoteSpace(envId, sp2, client);
        result = await client.call(method, args, { deadlineMs: deadlineFor(method) });
      } else throw e;
    }
    const ptySpaces = this.ctx.runtime.ptySpaces;
    if (method === "pty.create" && result?.id) {
      this.ptyOwner.set(result.id, envId);
      if (space) ptySpaces.set(result.id, space.id);
    }
    if (method === "pty.attach" && result?.id) this.ptyOwner.set(result.id, envId);
    if (method === "pty.kill" && params?.id) this.ptyOwner.delete(params.id);
    if (method === "pty.list" && Array.isArray(result))
      for (const t of result) {
        this.ptyOwner.set(t.id, envId);
        if (space) ptySpaces.set(t.id, space.id);
      }
    if (method === "agents.start" && result?.id) {
      this.runOwner.set(result.id, envId);
      this.ctx.runtime.runSpaces.set(result.id, space!.id);
      result = { ...result, spaceId: space!.id, id: asAgentRunId(result.id) };
      this.noteRun(envId, result.id, result.state ?? "thinking", result);
    }
    if (method === "agents.list" && Array.isArray(result))
      result = result.map((r: AgentRun) => {
        this.runOwner.set(r.id, envId!);
        if (space) this.ctx.runtime.runSpaces.set(r.id, space.id);
        return { ...r, spaceId: space?.id ?? r.spaceId };
      });
    return { handled: true, result: result ?? undefined };
  }

  /** Router hook for client→terminal bytes. True when a remote terminal owns `streamId`. */
  interceptStream(streamId: string, frame: { data?: string; close?: boolean }): boolean {
    const envId = this.ptyOwner.get(streamId);
    if (!envId) return false;
    const client = this.links.get(envId)?.client;
    if (!client || client.closed) return true; // swallow: the terminal is remote and currently unreachable
    const f: StreamFrame = frame.close
      ? { t: "stream.close", streamId }
      : { t: "stream.data", streamId, data: frame.data ?? "" };
    client.sendStream(f);
    return true;
  }

  // ── port forwarding (remote dev-server preview) ──────────────────────────────────────────────────
  async forwardPort(spaceId: string, remotePort: number, localPort = 0): Promise<{ localPort: number; url: string }> {
    const space = await this.ctx.store.getSpace(spaceId as never);
    const envId = space ? await this.envForSpace(space) : null;
    if (!envId) throw new RpcError("invalid_params", "that Space is not backed by a remote environment");
    const link = this.link(envId);
    await link.ready();
    const sockets = new Set<WebSocket>();
    const server = createServer((sock) => {
      const c = link.client;
      if (!c) return sock.destroy();
      c.openTcp(remotePort).then(
        (ws) => {
          sockets.add(ws);
          sock.on("data", (d) => ws.readyState === ws.OPEN && ws.send(d, { binary: true }));
          ws.on("message", (d) => sock.write(d as Buffer));
          const end = (): void => {
            sockets.delete(ws);
            sock.destroy();
            ws.close();
          };
          ws.on("close", end);
          ws.on("error", end);
          sock.on("close", end);
          sock.on("error", end);
        },
        () => sock.destroy(),
      );
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(localPort, "127.0.0.1", () => resolve());
    });
    const lp = (server.address() as { port: number }).port; // loopback ONLY: never exposed beyond this machine
    this.forwards.set(`${spaceId}:${lp}`, { server, sockets, envId, remotePort });
    return { localPort: lp, url: `http://localhost:${lp}` };
  }

  unforwardPort(spaceId: string, localPort: number): void {
    const k = `${spaceId}:${localPort}`;
    const f = this.forwards.get(k);
    if (!f) return;
    for (const s of f.sockets) s.close();
    f.server.close();
    this.forwards.delete(k);
  }

  // ── RPC handlers ─────────────────────────────────────────────────────────────────────────────────
  get handlers(): Handlers {
    return {
      "remote.environments": () => this.list(),
      "remote.spaceStatus": () => this.spaceStatus(),
      "remote.connectSpace": ({ spaceId }) => this.connectSpace(spaceId),
      "remote.disconnectSpace": ({ spaceId }) => this.disconnectSpace(spaceId),
      "remote.addSsh": ({ host, install, service }) => this.addSsh(host, { install, service }),
      "remote.pair": ({ url, name }) => this.pairUrl(url, name),
      "remote.connect": async ({ environmentId }) => {
        this.link(environmentId).start();
        await this.link(environmentId)
          .ready()
          .catch(() => {});
        return this.summarize(environmentId);
      },
      "remote.disconnect": async ({ environmentId }) => {
        await this.links.get(environmentId)?.stop();
        return this.summarize(environmentId);
      },
      "remote.remove": ({ environmentId }) => this.remove(environmentId),
      "remote.setRoutes": ({ environmentId, routes }) => this.setRoutes(environmentId, routes),
      "remote.diagnostics": ({ environmentId }) => this.links.get(environmentId)?.diag ?? [],
      "remote.service": async ({ environmentId, action }): Promise<ServiceStatus> => {
        if (!environmentId) return localService(this.ctx.config.home, action);
        const l = this.link(environmentId);
        if (!this.recs.get(environmentId)?.sshHost)
          throw new RpcError("invalid_params", "service management over SSH needs an SSH route to that environment");
        const r = await l.remote(["service", action, "--json"]);
        if (r.code !== 0 && action !== "status")
          throw new RpcError("internal", r.stderr.trim().slice(-300) || "service command failed");
        try {
          return JSON.parse(
            r.stdout
              .trim()
              .split("\n")
              .filter((x) => x.startsWith("{"))
              .pop() ?? "{}",
          ) as ServiceStatus;
        } catch {
          return { manager: "none", installed: false, running: false };
        }
      },
      "remote.connectStatus": () => this.needConnect().status(),
      "remote.connectSignIn": () =>
        this.needConnect().beginSignIn(process.env.MELON_CONNECT_DEVICE_GRANT ? "device" : "pkce"),
      "remote.connectSignOut": async () => {
        const c = this.needConnect();
        await c.signOut();
        return c.status();
      },
      "remote.connectRegister": async () => {
        const c = this.needConnect();
        await c.register();
        await c.start();
        return c.status();
      },
      "remote.connectEnvironments": () => this.needConnect().environments(),
      "remote.connectAdd": async ({ environmentId }) =>
        (await this.needConnect().connectTo(environmentId)) as EnvironmentSummary,
      "remote.forwardPort": ({ spaceId, remotePort, localPort }) => this.forwardPort(spaceId, remotePort, localPort),
      "remote.unforwardPort": ({ spaceId, localPort }) => this.unforwardPort(spaceId, localPort),
    };
  }

  async dispose(): Promise<void> {
    if (this.probeTimer) clearInterval(this.probeTimer);
    await this.connect?.stop();
    this.net?.stop();
    for (const k of [...this.forwards.keys()]) {
      const [s, p] = k.split(":");
      this.unforwardPort(s!, Number(p));
    }
    // Disconnecting never stops installed services/foreground processes; temporary Cores keep running by design so
    // agents survive a Melon restart (their idle-exit timer reaps them).
    await Promise.all([...this.links.values()].map((l) => l.stop()));
  }
}

/** `ssh host true` with a short timeout, never prompting: can we reach the host right now? */
function sshReachable(host: string): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    execFile(
      sshBin(),
      [...sshAuthArgs(host), "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=1", host, "true"],
      { timeout: 15_000, env: sshEnv(host) },
      (err, _out, stderr) => {
        if (!err) return resolve({ ok: true });
        const line = String(stderr ?? "").trim().split("\n").filter(Boolean).pop() ?? (err as Error).message;
        resolve({ ok: false, error: line.replace(/^ssh: /, "").slice(0, 160) });
      },
    );
  });
}
