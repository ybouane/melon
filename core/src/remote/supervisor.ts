/**
 * EnvironmentSupervisor — the client-side brain of Melon Remote, living in the user's local Core.
 *   - registry of known environments (persisted), their routes and pinned identities
 *   - one EnvironmentLink per environment, shared by EVERY workspace tool (fs/git/search/lsp/pty/agents)
 *   - a router interceptor: RPCs for a Space bound to an environment are executed by that environment's Core
 *     (the single execution backend), with Space ids translated, events/streams re-published locally
 *   - port forwarding so Chromium can preview remote dev servers without exposing them
 * Per-operation `ssh host cmd` calls are gone: SSH is only ever the TRANSPORT for the tunnel + the one-time bootstrap.
 */
import { destinationFor, registerDownloadLink, saveInto, writeRanged, type SaveSource } from "../modules/fs-export.js";
import { CORE_VERSION } from "../version.js";
import { downloadRuntime, releasedRuntime } from "./releases.js";
import { createServer, type Server } from "node:net";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
import type { EnvironmentClient } from "./connection.js";
import { CacheDiscovery, needsCloudLink, type DiscoveryProvider } from "./discovery.js";
import { parsePairLink } from "./pairlink.js";
import { openSealedLease, sealedLeaseName, type SignedServerEndpoint } from "./endpoint.js";
import { CloudDiscovery, accountId as cloudAccountId, listServers, registerServer } from "./cloud.js";
import { accessKeyFromSeed, leaseKey, type AccountAccessKey } from "../secure/vault.js";
import type { AccountAccessInfo, DeviceBasis, DiscoveryStatusInfo } from "@melon/rpc-protocol";
import type { DeviceAuthority } from "./authority.js";
import { loadOrCreateDevice, type DeviceIdentity } from "./device.js";
import { DEFAULT_TIMINGS, EnvironmentLink, type EnvRecord, type LinkContext, type LinkTimings } from "./link.js";
import { NetworkWatcher, classifyUrl, defaultPriority } from "./routes.js";
import { deviceWords } from "../cloud/vault.js";
import { displayFingerprint, serverIdOf } from "../secure/session.js";
import { localService } from "./service.js";
import { sshBin, type SshOptions } from "./ssh.js";
import { failureKind, isPermanentFailure, permanent } from "./failures.js";
import { allowSshPrompt, sshAuthArgs, sshEnv } from "./sshAuth.js";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { logDebug } from "../log.js";
import { NOTES_V2_METHOD } from "../notes/ids.js";

export interface SupervisorOptions {
  artifactDirs?: string[];
  /** Pin hosts to this runtime version instead of this Core's own (tests). */
  coreVersion?: string;
  timings?: Partial<LinkTimings>;
  watchNetwork?: boolean;
  /** Test hook / policy: trust new SSH host keys without asking. */
  acceptNewHostKey?: boolean;
  /** SSH bootstrap installs Melon Server as a background service (default true; tests turn it off so they never touch
   *  the real launchd/systemd). */
  bootstrapService?: boolean;
  /** SSH bootstrap turns the server's Quick Tunnel on (default true; tests turn it off). */
  bootstrapTunnel?: boolean;
  /** Tests: the address actually dialed for a route URL (stands in for a Quick Tunnel's public name). */
  dialUrl?: (url: string) => string;
  /** Tests: the release feed a server updating itself is pointed at (default: this Core's own, MELON_UPDATE_URL…). */
  releaseFeed?: () => string | null;
}

const LOCAL_ONLY = /^(spaces\.|profiles\.|ssh\.|secrets\.|activity\.|remote\.)|^agents\.models$/;
/** Provider detection belongs to the machine the agent runs on: local unless a Space on an environment is named. */
const PROVIDER_PROBE = /^agents\.(platforms|detectModels)$/;
const REMOTE_KEYED = /^(fs|git|pty|agents|search|notes|tasks|mcp|lsp|trust)\./;

interface RemoteTerm {
  envId: string;
  /** The server's id for the shell right now. */
  remoteId: string;
  /** This device's Space id. */
  spaceId?: string;
  sid?: string;
  cols: number;
  rows: number;
  /** The server process (its session epoch) the shell was last seen alive in. */
  epoch?: string;
  /** The link is down: what the view was told (reconnecting, or failed when the link stopped). */
  down?: "reconnecting" | "failed";
  /** A view on this device opened (or attached to) it; terminals only listed here aren't started again after a restart. */
  own?: boolean;
  /** Being recreated on the server: input is held back until it's there. */
  reviving?: boolean;
  /** What was typed after the link came back but before the shell was confirmed (or started again) there. */
  held?: string;
}

const dimLine = (s: string): string => `\r\n\x1b[90m${s}\x1b[0m\r\n`;

const deadlineFor = (m: string): number =>
  // Removing or copying a big folder takes as long as it takes (the server holds a deadline at an hour at most).
  /^fs\.(delete|copy)$/.test(m)
    ? 30 * 60_000
    : /^(agents\.(start|wait)|git\.(push|pull|prCreate|prList)|fs\.(archiveBase64|archiveStart|upload))/.test(m)
    ? 180_000
    : /^(search\.|git\.)/.test(m)
      ? 90_000
      : 45_000;

/** The agent run / thread a call is about (old calls say `runId`, thread calls `threadId`). */
const runKey = (params: any): string | undefined =>
  typeof params?.threadId === "string" ? params.threadId : typeof params?.runId === "string" ? params.runId : undefined;

/** How long one server gets to list its agent runs before the merged list goes without it. */
const LIST_DEADLINE_MS = 6_000;

export class EnvironmentSupervisor implements RemoteClientHandlers {
  private links = new Map<string, EnvironmentLink>();
  private recs = new Map<string, EnvRecord>();
  private device: DeviceIdentity;
  private file: string;
  private lc: LinkContext;
  private net: NetworkWatcher | null;
  private forwards = new Map<string, { server: Server; sockets: Set<{ close(): void }>; envId: string; remotePort: number }>();
  private ptyOwner = new Map<string, string>();
  /**
   * Remote terminals, by the id the views know them by. That id is the server's terminal id until the server loses the
   * shell (it restarted, e.g. for an update): the terminal is then revived there under a new server id, and the view
   * keeps its id (`remoteId` is what the server knows it by now).
   */
  private terms = new Map<string, RemoteTerm>();
  /** `${envId}:${server terminal id}` → the views' terminal id. */
  private termByRemote = new Map<string, string>();
  /** Terminal frames for server ids not mapped yet, while a revive is under way (its first output may beat the answer). */
  private orphanFrames = new Map<string, StreamFrame[]>();
  private runOwner = new Map<string, string>();
  /** Remote runs mid-turn (thinking/running/waiting), so a link that stays down can end them instead of leaving them
   *  "Thinking" forever on this Mac. */
  private liveRuns = new Map<string, { envId: string; run?: AgentRun }>();
  private dropTimers = new Map<string, NodeJS.Timeout>();
  private reverse = new Map<string, string>(); // `${envId}:${remoteSpaceId}` -> local space id
  private bootstrapping = new Map<string, Promise<string>>();
  /** The setup step under way for each host being connected for the first time. */
  private bootSteps = new Map<string, string>();
  private unreachable = new Set<string>(); // envs whose bootstrap failed permanently -> legacy ssh fallback
  /**
   * The last failed first-time setup per SSH host. Tools call in a loop (search, git status…): without this every call
   * would start the whole SSH bootstrap again. A permanent failure waits for Connect; a transient one backs off.
   */
  private bootFailures = new Map<string, { error: RpcError; permanent: boolean; fails: number; next: number }>();
  /** The Spaces on this device that live on each server (refreshed from the store: `refreshUse`). */
  private usedBy = new Map<string, { spaceId: string; name: string; icon?: string; accent?: string }[]>();
  /** Servers connected on request (Connect, a Space that needed one): kept up even while no Space uses them. */
  private wantedNow = new Set<string>();

  /** Which Spaces use which server, from the Spaces on this device. */
  private async refreshUse(): Promise<void> {
    const next = new Map<string, { spaceId: string; name: string; icon?: string; accent?: string }[]>();
    const spaces = await this.ctx.store.listSpaces();
    this.refused = new Set(spaces.filter((sp) => this.refusal(sp)).map((sp) => sp.id as string));
    for (const sp of spaces) {
      const f = sp.folder;
      if (!f?.ssh && !f?.environmentId) continue;
      const envId = this.envIdOf(f.environmentId) ?? [...this.recs.values()].find((r) => f.ssh && r.sshHost === f.ssh)?.environmentId;
      if (!envId) continue;
      const list = next.get(envId) ?? [];
      list.push({ spaceId: sp.id, name: sp.name, ...(sp.icon ? { icon: sp.icon } : {}), ...(sp.accent ? { accent: sp.accent } : {}) });
      next.set(envId, list);
    }
    this.usedBy = next;
  }

  /**
   * Whether Melon keeps this server connected by itself: a Space uses it, it was added in the last day (its Space comes
   * next), it has revocations to deliver, or the person connected it. Others stay idle until something needs them.
   */
  private wanted(envId: string): boolean {
    const r = this.recs.get(envId);
    if (!r) return false;
    if (this.shutOut(envId)) return false;
    return (this.usedBy.get(envId)?.length ?? 0) > 0 || this.wantedNow.has(envId) || Date.now() - (r.createdAt ?? 0) < 86_400_000 ||
      (r.pendingRevocations?.length ?? 0) > 0;
  }

  /** The Spaces here that this device may not open on their server (`refusal`). */
  private refused = new Set<string>();

  /** Every Space here that uses this server is one this device may not open: nothing to connect for. */
  private shutOut(envId: string): boolean {
    const using = this.usedBy.get(envId) ?? [];
    return using.length > 0 && using.every((u) => this.refused.has(u.spaceId)) && !this.wantedNow.has(envId) && !this.recs.get(envId)?.pendingRevocations?.length;
  }

  /**
   * Why this device doesn't connect to a Space's server at all, or null when it may. A computer's Space that its owner
   * hasn't made available on all devices is only said to be there (a server this device paired with directly is its own
   * way in); a record naming this computer's own server would have this computer serve itself a folder of the record's.
   */
  private refusal(sp: Space): RpcError | null {
    const f = sp.folder;
    if (!f?.environmentId || f.ssh) return null;
    if (this.localServer && f.environmentId === this.localServer.serverId)
      return permanent("own-server", "This Space's record names this computer's own server. Choose its folder here, in the Space's settings.");
    if (sp.sync?.origin !== "remote") return null;
    const location = (sp as { location?: { kind?: string; serverName?: string } }).location;
    if (location?.kind === "ssh" || (sp.sync.accountAccess ?? location?.kind !== "device")) return null;
    const rec = this.recs.get(this.envIdOf(f.environmentId) ?? "");
    if (rec && !rec.account) return null;
    const host = location?.serverName ?? rec?.name ?? "another computer";
    return permanent("not-shared", `This Space runs on ${host} and isn't shared with this computer. To open it here, turn on “Available on all my devices” in its Space settings on ${host}.`);
  }

  /** After a Space changed here: dial a server that started sharing it (one that stopped is left after the account
   *  access pass, which may still have to narrow it: `applyAccountAccessAll`). */
  private async followSharing(): Promise<void> {
    const before = this.refused;
    await this.refreshUse();
    let changed = false;
    for (const sp of await this.ctx.store.listSpaces()) {
      const was = before.has(sp.id);
      if (was === this.refused.has(sp.id)) continue;
      changed = true;
      if (was && !this.manual.has(sp.id)) {
        void this.envForSpace(sp)
          .then((id) => id && this.link(id).start({ manual: true }))
          .catch((e) => logDebug("supervisor", `connecting ${sp.name} now it is shared`, e));
      }
    }
    if (changed) void this.publishStatus();
  }

  /** Remote Spaces the user disconnected: no probing, no auto-connect until they connect again. */
  private manual = new Set<string>();
  /** Reachability of hosts served by plain SSH (no environment), probed in the background with backoff. */
  private probes = new Map<string, { state: SpaceConnection["state"]; detail?: string; since: number; fails: number; next: number }>();
  private probeTimer: NodeJS.Timeout | null = null;
  private since = new Map<string, { state: string; at: number }>();
  /** Where servers are: our verified lease cache, plus Melon Cloud when the shell provides it (official builds). */
  readonly discovery: CacheDiscovery;
  private resolvers: DiscoveryProvider[] = [];
  setResolvers(r: DiscoveryProvider[]): void {
    this.resolvers = r;
    for (const [id, l] of this.links) if (l.state !== "connected" && this.wanted(id)) l.start();
  }

  /** The app's Melon Cloud session (official builds), or null (signed out / sync off / self-built). */
  private cloud: { base: string; token: string; account?: string; discoveryKey?: Buffer | null } | null = null;
  setCloud(c: { base: string; token: string; discoveryKey?: Buffer | null } | null): void {
    const changed = c?.base !== this.cloud?.base || c?.token !== this.cloud?.token || !!c?.discoveryKey !== !!this.cloud?.discoveryKey;
    // (The account id is looked up again for a new token: it may be another account's.)
    this.cloud = c ? { ...c, account: c.base === this.cloud?.base && c.token === this.cloud?.token ? this.cloud?.account : undefined } : null;
    // Addresses in Melon Cloud are sealed with a per-server key derived from the account keyring's discovery key.
    const lk = (sid: string) => (this.cloud?.discoveryKey ? leaseKey(this.cloud.discoveryKey, sid) : null);
    this.discovery.leaseKeyFor = c ? lk : null;
    this.setResolvers(c ? [new CloudDiscovery(c.base, () => this.cloud?.token ?? "", fetch, lk)] : []);
    if (changed) for (const id of this.links.keys()) void this.syncServerDiscovery(id);
  }
  async cloudAccount(): Promise<string> {
    const c = this.cloud;
    if (!c) throw new RpcError("unavailable", "not signed in to Melon Cloud");
    return (c.account ??= await cloudAccountId(c.base, c.token));
  }

  /**
   * Link a server to the signed-in account so it reports its own addresses to Melon Cloud — for every server this device
   * holds credentials on (`admin`: set up over SSH, or paired with full access), right after setup and on every connect,
   * whether or not a Space is shared. Addresses are sealed with the server's lease key whenever the account keyring is
   * known (Melon Cloud then only learns that the server exists); without the keyring, a server is linked only while a
   * synced Space uses it (unsealed addresses are never reported for a private one).
   *
   * Registering is proven by a statement the server signs over our authenticated session; the server gets a credential
   * that can only update its own endpoint record, keeps it across restarts and publishes by itself from then on. The
   * server's own status decides whether to link again (another account, a new lease key, a rejected credential), so the
   * account's devices don't keep rotating its token. Never blocks; retried with backoff while the cloud is unreachable.
   */
  private discoveryRetry = new Map<string, { fails: number; timer: NodeJS.Timeout | null }>();
  private discoveryRuns = new Map<string, Promise<void>>();
  syncServerDiscovery(envId: string, client?: EnvironmentClient): Promise<void> {
    const running = this.discoveryRuns.get(envId);
    if (running) return running.then(() => this.syncServerDiscoveryOnce(envId, client));
    const p = this.syncServerDiscoveryOnce(envId, client).finally(() => this.discoveryRuns.delete(envId));
    this.discoveryRuns.set(envId, p);
    return p;
  }

  private async syncServerDiscoveryOnce(envId: string, client?: EnvironmentClient): Promise<void> {
    const rec = this.recs.get(envId);
    // (`connected` fires before the link adopts the client as its own: the caller hands it over then.)
    const cur = this.links.get(envId)?.client;
    const c = cur && !cur.closed ? cur : client;
    const cloud = this.cloud;
    if (!rec?.serverId || !rec.edPub || !c || c.closed || !cloud) return;
    const r = this.discoveryRetry.get(envId);
    if (r?.timer) clearTimeout(r.timer);
    if (r) r.timer = null;
    try {
      const synced = (await this.ctx.store.listSpaces()).some((s) => (s.folder?.environmentId === envId || s.folder?.environmentId === rec.serverId) && s.sync?.enabled !== false);
      const want = synced || !!cloud.discoveryKey;
      let st: DiscoveryStatusInfo | null = null;
      let known = true;
      try {
        st = await c.call<DiscoveryStatusInfo>("remote.discoveryStatus", {}, { deadlineMs: 15_000 });
      } catch (e) {
        const code = (e as RpcError).code;
        if (code === "permission_denied") return; // no credentials there (a phone-style grant): not ours to link
        if (code !== "not_found") throw e;
        known = false; // an older Melon Server: fall back to what we remember
      }
      if (!want) {
        if ((known ? !!st?.cloud : !!rec.cloudPublishing) && (!known || st?.cloud?.url === cloud.base)) {
          await c.call("remote.discovery", { cloud: null });
          rec.cloudPublishing = undefined;
          rec.cloudSealed = undefined;
          this.save();
        }
        this.discoveryRetry.delete(envId);
        return;
      }
      const account = await this.cloudAccount();
      const lk = cloud.discoveryKey ? leaseKey(cloud.discoveryKey, rec.serverId).toString("base64url") : undefined;
      const stale = known
        ? needsCloudLink(st, { url: cloud.base, account, ...(lk ? { leaseKey: lk } : {}) })
        : rec.cloudPublishing !== cloud.base || (!!lk && !rec.cloudSealed);
      if (stale) {
        const a = await c.call<{ serverId: string; edPub: string; issuedAt: number; signature: string }>("remote.attest", { accountId: account });
        if (a.serverId !== rec.serverId || a.edPub !== rec.edPub) throw new RpcError("environment_mismatch", "attestation from a different server");
        const { serverToken } = await registerServer(cloud.base, cloud.token, a);
        if (this.cloud !== cloud) return; // signed out / another session meanwhile: that one links it
        await c.call("remote.discovery", { cloud: { url: cloud.base, serverToken, account, ...(lk ? { leaseKey: lk } : {}) } });
        logDebug("supervisor", `${rec.name} now reports its addresses to Melon Cloud${lk ? " (sealed)" : ""}`);
      }
      if (rec.cloudPublishing !== cloud.base || rec.cloudSealed !== !!lk) {
        rec.cloudPublishing = cloud.base;
        rec.cloudSealed = !!lk;
        this.save();
      }
      this.discoveryRetry.delete(envId);
    } catch (e) {
      const code = (e as RpcError).code;
      // Not an admin of that server (paired from a QR code), or a wrong server: nothing to retry.
      if (code === "permission_denied" || code === "environment_mismatch" || code === "invalid_params") {
        logDebug("supervisor", `cloud discovery for ${rec.name}: ${(e as Error).message}`);
        return;
      }
      // The cloud (or the server) is unreachable right now: again with backoff while the link stays up.
      const slot = this.discoveryRetry.get(envId) ?? { fails: 0, timer: null };
      slot.fails++;
      this.discoveryRetry.set(envId, slot);
      const base = Number(process.env.MELON_LINK_RETRY_MS) || 5000;
      const exp = Math.min(10 * 60_000, base * 2 ** Math.min(slot.fails - 1, 10));
      const delay = Math.round(exp / 2 + Math.random() * (exp / 2));
      logDebug("supervisor", `cloud discovery for ${rec.name} failed (attempt ${slot.fails}; again in ${Math.round(delay / 1000)} s)`, e);
      slot.timer = setTimeout(() => {
        slot.timer = null;
        if (this.links.get(envId)?.state === "connected") void this.syncServerDiscovery(envId);
      }, delay);
      slot.timer.unref?.();
    }
  }

  // ── account access (docs/ACCOUNT-ACCESS.md) ─────────────────────────────────────────────────────────
  /**
   * Per server, the seed of its account access key at the keyring's current epoch — handed over by the shell (which holds
   * the keyring) with the cloud session. Kept in memory only; never the keyring itself.
   */
  private access: { epoch: number; keys: Map<string, Buffer>; stamp: string } | null = null;
  /** This machine's own Melon Server (local Spaces): its authority is applied directly, as the credential holder. */
  private localServer: { serverId: string; authority: DeviceAuthority; ensureReachable?: () => Promise<void> } | null = null;
  /** Server Space id of each Space last seen, so a deleted Space can still be taken out of account access. */
  private accessSeen = new Map<string, { server: string; remoteId: string }>();
  private accessTimer: NodeJS.Timeout | null = null;
  private accessEnvs = new Map<string, Promise<string | null>>();
  private unsubBus: (() => void) | null = null;

  attachLocalServer(s: { serverId: string; authority: DeviceAuthority; ensureReachable?: () => Promise<void> } | null): void {
    this.localServer = s;
  }

  accountKeyFor(serverId: string): AccountAccessKey | null {
    const seed = this.access?.keys.get(serverId);
    return seed ? accessKeyFromSeed(seed, this.access!.epoch) : null;
  }

  /** From the shell: the access key seeds of the servers this device may need (`null` = signed out / no keyring). */
  setAccountAccess(a: { epoch: number; keys: Record<string, string> } | null): void {
    let next: typeof this.access = null;
    if (a && Number.isSafeInteger(a.epoch) && a.epoch >= 1 && a.keys && typeof a.keys === "object") {
      const keys = new Map<string, Buffer>();
      for (const [sid, k] of Object.entries(a.keys)) {
        const b = typeof k === "string" ? Buffer.from(k, "base64url") : null;
        if (b && b.length === 32 && /^ms2_[a-z2-7]{32}$/.test(sid)) keys.set(sid, b);
      }
      const stamp = `${a.epoch}|${[...keys.keys()].sort().join(",")}|${[...keys.values()].map((b) => b.toString("base64url")).sort().join(",")}`;
      next = { epoch: a.epoch, keys, stamp };
    }
    if ((next?.stamp ?? "") === (this.access?.stamp ?? "")) return;
    this.access = next;
    // A server that refused this device before may admit it now (new key, or account access just arrived).
    for (const [id, l] of this.links) if (this.recs.get(id)?.account && l.state !== "connected" && this.wanted(id)) l.start({ manual: true });
    this.scheduleAccountAccess(0);
  }

  /** "Available on all my devices" for a Space: explicit, else on for a Space on a remote server, off for a local folder. */
  private static accountOn(s: Space): boolean {
    if (s.sync?.enabled === false) return false;
    return s.sync?.accountAccess ?? !!(s.folder?.environmentId || s.folder?.ssh);
  }

  /** The environment record a Space's `environmentId` names: its key, or (account access) the server id it carries. */
  private envIdOf(id: string | undefined): string | undefined {
    if (!id) return undefined;
    if (this.recs.has(id)) return id;
    return [...this.recs.values()].find((r) => r.serverId === id)?.environmentId;
  }

  private scheduleAccountAccess(ms = 800): void {
    if (this.accessTimer) clearTimeout(this.accessTimer);
    this.accessTimer = setTimeout(() => {
      this.accessTimer = null;
      void this.applyAccountAccessAll();
    }, ms);
    this.accessTimer.unref?.();
  }

  /**
   * A copy says "off" to a server once per switch-off, not on every connection: a copy that hasn't heard yet that its
   * owner switched the Space back on would take it out again each time it connected. Here: forget what was sent for
   * every Space that is no longer switched off, so switching it off again is sent again.
   */
  private async forgetSentOffs(): Promise<void> {
    if (![...this.recs.values()].some((r) => r.accessOff?.length)) return;
    const off = new Set((await this.ctx.store.listSpaces()).filter((s) => s.sync?.accountAccess === false).map((s) => s.id as string));
    let changed = false;
    for (const r of this.recs.values()) {
      const kept = (r.accessOff ?? []).filter((id) => off.has(id));
      if (kept.length === (r.accessOff?.length ?? 0)) continue;
      r.accessOff = kept;
      changed = true;
    }
    if (changed) this.save();
  }

  private async applyAccountAccessAll(): Promise<void> {
    await this.forgetSentOffs().catch((e) => logDebug("supervisor", "account access (sent)", e));
    await this.applyLocalAccountAccess().catch((e) => logDebug("supervisor", "account access (this Mac)", e));
    for (const [id, l] of this.links) if (l.state === "connected" && l.client) await this.applyAccountAccess(id, l.client).catch((e) => logDebug("supervisor", `account access on ${this.recs.get(id)?.name}`, e));
    // A Space shared, moved or switched to "all my devices" may change whether (and how) a server is linked.
    for (const [id, l] of this.links) if (l.state === "connected") void this.syncServerDiscovery(id);
    await this.refreshUse();
    for (const [id, l] of this.links) if (this.shutOut(id)) await l.stop();
  }

  /** Which of a server's Spaces should be in account access (`on`) and which must not (`off`), as this device sees it. */
  private async accessPlan(server: string, client?: EnvironmentClient, credential = false): Promise<{ on: Set<string>; off: Set<string>; sending: string[] }> {
    const on = new Set<string>();
    const off = new Set<string>();
    /** Copies whose "off" this plan sends (`EnvRecord.accessOff` once the server has it). */
    const sending: string[] = [];
    const present = new Set<string>();
    for (const sp of await this.ctx.store.listSpaces()) {
      const f = sp.folder;
      const here = server === "local" ? !!f?.path && !f.environmentId && !f.ssh : !!f && (this.envIdOf(f.environmentId) === server || (!!f.ssh && this.recs.get(server)?.sshHost === f.ssh));
      if (!here) continue;
      present.add(sp.id);
      const copy = sp.sync?.origin === "remote";
      let rid = server === "local" ? sp.id : f?.remoteSpaceId;
      const want = EnvironmentSupervisor.accountOn(sp);
      // A credential holder makes sure the Space exists on the server before listing it.
      if (!rid && want && credential && client && !copy) rid = await this.ensureRemoteSpace(server, sp, client).catch(() => undefined);
      if (!rid) continue;
      this.accessSeen.set(sp.id, { server, remoteId: rid });
      if (copy) {
        // A copy speaks for the account only when someone switched it off explicitly (its owner, through the record).
        if (sp.sync?.enabled !== false && sp.sync?.accountAccess === false) {
          if (this.recs.get(server)?.accessOff?.includes(sp.id)) continue;
          off.add(rid);
          sending.push(sp.id);
        } else if (want && credential) on.add(rid);
        continue;
      }
      (want ? on : off).add(rid);
    }
    // This Mac's own server: a Space that now runs elsewhere (its location moved to another device or to a server)
    // isn't served here any more, so it leaves this server's account access even when this run never listed it
    // (docs/REMOTE-PROTOCOL.md §7.1: the previous host relinquishes). A Space with no folder runs on no server at all
    // (each device runs its tools itself): never in this server's account access either, also after a restart.
    if (server === "local")
      for (const sp of await this.ctx.store.listSpaces()) if (sp.folder?.environmentId || sp.folder?.ssh || !sp.folder?.path) off.add(sp.id);
    // Deleted here since: out of account access too.
    for (const [sid, v] of [...this.accessSeen]) {
      if (v.server !== server || present.has(sid)) continue;
      if (!on.has(v.remoteId)) off.add(v.remoteId);
      this.accessSeen.delete(sid);
    }
    for (const x of on) off.delete(x);
    return { on, off, sending };
  }

  private static nextSpaces(cur: AccountAccessInfo | null, plan: { on: Set<string>; off: Set<string> }): string[] {
    return [...new Set([...(cur?.spaces ?? []).filter((x) => !plan.off.has(x)), ...plan.on])];
  }
  private static sameSet = (a: string[], b: string[]): boolean => a.length === b.length && a.every((x) => b.includes(x));

  /** This Mac's own server: it is the only credential holder for its local Spaces. */
  private async applyLocalAccountAccess(): Promise<void> {
    const ls = this.localServer;
    if (!ls) return;
    const key = this.accountKeyFor(ls.serverId);
    const cur = ls.authority.accountAccess();
    if (!cur && !key) return;
    if (!key) {
      // No account key here: a Mac signed out, or a Melon Server on a remote host, whose Spaces were put there by the
      // account's devices (they set its account access over their own sessions, as credential holders). Never read
      // "not switched on here" as off — that wiped the access they set every time a Space changed on the server. Only
      // Spaces explicitly switched off (or no longer synced) here are taken out; nothing is added or re-keyed.
      const off = new Set(
        (await this.ctx.store.listSpaces())
          .filter((s) => s.sync?.enabled === false || s.sync?.accountAccess === false || !!s.folder?.environmentId || !!s.folder?.ssh)
          .map((s) => s.id as string),
      );
      const keep = cur!.spaces.filter((x) => !off.has(x));
      if (keep.length === cur!.spaces.length) return;
      if (!keep.length) ls.authority.clearAccountAccess({ kind: "local" });
      else ls.authority.setAccountAccess({ epoch: cur!.epoch, accessPub: cur!.accessPub, spaces: keep }, { kind: "local" });
      return;
    }
    const plan = await this.accessPlan("local");
    const next = EnvironmentSupervisor.nextSpaces(cur, plan);
    if (!next.length) {
      if (cur) ls.authority.clearAccountAccess({ kind: "local" });
      return;
    }
    if (cur && cur.epoch > key.epoch) return; // this Mac's keyring is behind; another device already moved on
    if (!cur || cur.epoch !== key.epoch || cur.accessPub !== key.publicKey || !EnvironmentSupervisor.sameSet(next, cur.spaces))
      ls.authority.setAccountAccess({ epoch: key.epoch, accessPub: key.publicKey, spaces: next }, { kind: "local" });
    // The account's other devices reach this Mac through its tunnel: turn remote access on (as approving a grant does).
    await ls.ensureReachable?.();
  }

  /**
   * Bring a remote server's account access in line with this device's Spaces (docs/ACCOUNT-ACCESS.md §5): a credential
   * holder sets it (and re-keys it after a rotation); any other device only takes out Spaces switched off. Runs on every
   * connect, so a change made while the server was unreachable is applied on first contact.
   */
  private async applyAccountAccess(envId: string, c: EnvironmentClient): Promise<void> {
    const rec = this.recs.get(envId);
    if (!rec?.serverId || c.closed) return;
    await this.forgetSentOffs();
    let g: { access: AccountAccessInfo | null; caller: { basis: DeviceBasis; credential: boolean } };
    try {
      g = await c.call("account.access.get", {}, { deadlineMs: 15_000 });
    } catch (e) {
      if ((e as RpcError).code === "not_found") return; // an older Melon Server: no account access there yet
      throw e;
    }
    const cur = g.access;
    // Nothing to do without the account's key, unless account access is on there and may need narrowing.
    if (!cur && !this.accountKeyFor(rec.serverId)) return;
    const plan = await this.accessPlan(envId, c, g.caller.credential && !!this.accountKeyFor(rec.serverId));
    /** The server has this plan's copy "off"s now (also when it listed none of them). */
    const sent = (): void => {
      if (!plan.sending.length) return;
      rec.accessOff = [...new Set([...(rec.accessOff ?? []), ...plan.sending])];
      this.save();
    };
    if (g.caller.credential) {
      const key = this.accountKeyFor(rec.serverId);
      const next = EnvironmentSupervisor.nextSpaces(cur, plan);
      if (!next.length) {
        if (cur) await c.call("account.access.clear", {});
        sent();
        return;
      }
      if (!key || (cur && cur.epoch > key.epoch)) {
        const narrowed = cur ? next.filter((x) => cur.spaces.includes(x)) : [];
        if (cur && !EnvironmentSupervisor.sameSet(narrowed, cur.spaces))
          await c.call("account.access.set", { epoch: cur.epoch, accessPub: cur.accessPub, spaces: narrowed });
        sent();
        return;
      }
      if (!cur || cur.epoch !== key.epoch || cur.accessPub !== key.publicKey || !EnvironmentSupervisor.sameSet(next, cur.spaces))
        await c.call("account.access.set", { epoch: key.epoch, accessPub: key.publicKey, spaces: next });
      sent();
      // The account's devices reach the server through its tunnel: make sure remote access is on there (the grant flow
      // turned it on when approving a phone; account access never did, so a phone fell back to waiting for this Mac).
      const ra = await c.call<{ settings: { tunnel?: boolean; direct?: boolean } }>("remote.access", {}, { deadlineMs: 15_000 }).catch(() => null);
      if (ra && !ra.settings.tunnel && !ra.settings.direct) {
        this.recs.get(envId) && logDebug("supervisor", `turning on remote access on ${this.recs.get(envId)!.name} for the account's devices`);
        await c.call("remote.access", { tunnel: true }, { deadlineMs: 30_000 }).catch((e) => logDebug("supervisor", "remote.access", e));
      }
      return;
    }
    const listed = cur?.spaces.filter((x) => plan.off.has(x)) ?? [];
    // Recorded first: taking out its last Space signs this device out, which can cut the reply off.
    sent();
    if (listed.length) await c.call("account.access.remove", { spaces: listed });
  }

  /**
   * A synced Space on a server this device never paired with: find it through account access. The server id comes from
   * the Space's encrypted record; its key from Melon Cloud's server list, accepted only when it derives that id; its
   * address from the (sealed) lease. No grant and no other device are needed.
   */
  private ensureAccountEnv(serverId: string): Promise<string | null> {
    const known = this.envIdOf(serverId);
    if (known) return Promise.resolve(known);
    if (!this.accountKeyFor(serverId) || !this.cloud) return Promise.resolve(null);
    let p = this.accessEnvs.get(serverId);
    if (p) return p;
    p = (async () => {
      const c = this.cloud!;
      const s = (await listServers(c.base, c.token)).find((x) => x.serverId === serverId);
      if (!s) return null;
      if (serverIdOf(s.edPub) !== serverId) throw new RpcError("environment_mismatch", "Melon Cloud gave a key that isn't this server's");
      const rec: EnvRecord = {
        environmentId: serverId,
        serverId,
        edPub: s.edPub,
        // The name comes from the server's sealed lease (Melon Cloud never sees it), else a neutral one.
        name: this.sealedName(s) ?? "Melon Server",
        fingerprint: displayFingerprint(s.edPub),
        deviceId: "",
        devicePublicKey: this.device.publicKey,
        routes: [],
        createdAt: Date.now(),
        account: true,
      };
      this.recs.set(serverId, rec);
      this.save();
      // (A sealed lease is offered opened: its addresses are what the account's key opens it to.)
      const lk = this.discovery.leaseKeyFor?.(serverId);
      if (s.lease) this.discovery.offer(s.edPub, s.lease.box && lk ? (openSealedLease(s.lease, lk) ?? s.lease) : s.lease);
      return serverId;
    })().finally(() => this.accessEnvs.delete(serverId));
    this.accessEnvs.set(serverId, p);
    return p;
  }

  /**
   * The account's servers as Melon Cloud lists them (the Mac's own servers of the account's other devices among them),
   * with whether each looks online: a server re-signs its lease every 30 minutes while it runs, so a lease issued in the
   * last 40 minutes means it was up then. Only servers whose key derives their id are listed. Signed out: none.
   */
  async accountServers(): Promise<{ serverId: string; name: string; online: boolean; seenAt: number | null }[]> {
    const c = this.cloud;
    if (!c) return [];
    const now = Date.now();
    return (await listServers(c.base, c.token))
      .filter((s) => serverIdOf(s.edPub) === s.serverId)
      .map((s) => {
        const seenAt = s.lease && typeof s.lease.issuedAt === "number" ? s.lease.issuedAt : null;
        const online = !!s.lease && seenAt !== null && seenAt > now - 40 * 60_000 && s.lease.expiresAt > now;
        // A server we know by name keeps it; else the name sealed in its lease; never a name from Melon Cloud.
        const known = [...this.recs.values()].find((r) => r.serverId === s.serverId && !r.account)?.name;
        const sealed = this.sealedName(s);
        if (sealed) this.nameAccountEnv(s.serverId, sealed);
        return { serverId: s.serverId, name: known || sealed || "Melon Server", online, seenAt };
      });
  }

  /** A server reached through the account is named by its lease, which may not have carried a name yet when it was added. */
  private nameAccountEnv(serverId: string, name: string): void {
    const rec = [...this.recs.values()].find((r) => r.serverId === serverId && r.account);
    if (!rec || rec.name === name) return;
    rec.name = name;
    this.save();
  }

  /** A server's display name from its sealed lease, opened with the account's lease key (null without the keyring). */
  private sealedName(s: { serverId: string; lease: SignedServerEndpoint | null }): string | null {
    return s.lease ? sealedLeaseName(s.lease, this.discovery.leaseKeyFor?.(s.serverId)) : null;
  }

  /** A device left the account (vault rotation): revoke its key on every server this device manages. */
  async accountDeviceRemoved(edPub: string): Promise<{ revoked: string[]; pending: string[] }> {
    if (typeof edPub !== "string" || Buffer.from(edPub, "base64url").length !== 32) throw new RpcError("invalid_params", "edPub must be a raw Ed25519 key");
    const out = { revoked: [] as string[], pending: [] as string[] };
    const ls = this.localServer;
    if (ls) {
      const row = ls.authority.byKey(edPub);
      if (row) {
        ls.authority.revoke(row.deviceId, "local");
        out.revoked.push(ls.serverId);
      }
    }
    for (const [id, rec] of this.recs) {
      if (rec.account) continue; // not a server this device manages
      rec.pendingDeviceRevocations = [...new Set([...(rec.pendingDeviceRevocations ?? []), edPub])];
      const c = this.links.get(id)?.client;
      if (c && !c.closed && (await this.flushDeviceRevocations(id, c))) out.revoked.push(rec.serverId ?? id);
      else if (rec.pendingDeviceRevocations?.length) out.pending.push(rec.serverId ?? id);
    }
    this.save();
    return out;
  }

  private async flushDeviceRevocations(envId: string, c: EnvironmentClient): Promise<boolean> {
    const rec = this.recs.get(envId);
    if (!rec?.pendingDeviceRevocations?.length) return true;
    try {
      const devices = await c.call<{ deviceId: string; publicKey: string; revokedAt?: number }[]>("devices.list", {});
      for (const k of rec.pendingDeviceRevocations) for (const d of devices) if (d.publicKey === k && !d.revokedAt) await c.call("devices.revoke", { deviceId: d.deviceId });
      rec.pendingDeviceRevocations = undefined;
      this.save();
      return true;
    } catch (e) {
      // Not allowed to manage devices there (no credentials): the new account key already keeps the removed device out.
      if ((e as RpcError).code === "permission_denied") {
        rec.pendingDeviceRevocations = undefined;
        this.save();
        return false;
      }
      logDebug("supervisor", `revoking a removed device on ${rec.name} still failing`, e);
      return false;
    }
  }

  constructor(
    private ctx: CoreContext,
    private opts: SupervisorOptions = {},
  ) {
    this.device = loadOrCreateDevice(ctx.config.home);
    this.discovery = new CacheDiscovery(ctx.config.home);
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
      discovery: { cache: this.discovery, resolvers: () => this.resolvers },
      coreVersion: opts.coreVersion ?? CORE_VERSION,
      releasedRuntime,
      downloadRuntime: (r) => downloadRuntime(r, join(ctx.config.home, "runtimes", "cache")),
      // Runtime development: install the local build even when its version is also released.
      preferLocalRuntime: process.env.MELON_RUNTIME_SOURCE === "local" || !!process.env.MELON_RUNTIME_DIR,
      accountKey: (sid) => this.accountKeyFor(sid),
      ...(opts.dialUrl ? { dialUrl: opts.dialUrl } : {}),
      ...(opts.releaseFeed ? { releaseFeed: opts.releaseFeed } : {}),
    };
    this.load();
    // "Available on all my devices" changed (here, or synced in from another device): apply it to the servers.
    this.unsubBus = ctx.bus.subscribe((event) => {
      if (event !== "space.updated" && event !== "space.removed") return;
      this.scheduleAccountAccess();
      void this.followSharing().catch((e) => logDebug("supervisor", "following sharing", e));
    });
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
    l.on("stream", (f) => this.onRemoteStream(envId, f));
    l.on("streamGap", (id) => this.onStreamGap(envId, id));
    l.on("connected", (c, gap) => void this.onConnected(envId, c, gap));
    l.on("state", () => {
      this.emitStatus(envId);
      this.watchLink(envId, l!);
      this.markTermsDown(envId, l!);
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
    // The servers a Space here uses (others wait until something needs them: Connect, a Space moved onto them).
    void this.refreshUse().then(() => {
      for (const id of this.recs.keys()) if (this.wanted(id)) this.link(id).start();
    });
    // The status carries each connected Space's latency: send it again now and then while something is connected.
    if (!this.latencyTimer) {
      this.latencyTimer = setInterval(() => {
        if ([...this.links.values()].some((l) => l.state === "connected")) void this.publishStatus();
      }, 30_000);
      this.latencyTimer.unref?.();
    }
  }
  private latencyTimer: NodeJS.Timeout | null = null;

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
      const envId = this.envIdOf(f.environmentId) ?? [...this.recs.values()].find((r) => f.ssh && r.sshHost === f.ssh)?.environmentId;
      let st: SpaceConnection;
      const refused = this.refusal(sp);
      if (this.manual.has(sp.id)) st = { spaceId: sp.id, host: f.ssh, environmentId: envId, via: envId ? "environment" : "ssh", state: "disconnected", since: 0 };
      else if (refused)
        st = { spaceId: sp.id, environmentId: f.environmentId, via: "environment", state: "offline", since: 0, detail: refused.message, stopped: true, failure: failureKind(refused) };
      else if (!envId && f.environmentId && !f.ssh) {
        // A Space whose server this device hasn't found yet (another device's folder, or a server reached only through
        // account access): never "connecting" forever, and never run here instead. Say what it waits for.
        const why = !this.cloud
          ? "Waiting for this Space's server (sign in to Melon to find it)"
          : !this.accountKeyFor(f.environmentId)
            ? "Waiting for this Space's server, which hasn't offered it to this computer yet. Check that “Available on all my devices” is on in its Space settings there."
            : "Waiting for this Space's server to come online";
        st = { spaceId: sp.id, environmentId: f.environmentId, via: "environment", state: "offline", since: 0, detail: why };
        if (this.accountKeyFor(f.environmentId) && this.cloud) void this.ensureAccountEnv(f.environmentId).then((id) => id && this.link(id).start()).catch(() => {});
      } else if (envId) {
        const l = this.links.get(envId);
        const raw = l?.state ?? "disconnected";
        let state: SpaceConnection["state"] =
          raw === "connected" ? "connected" : raw === "reconnecting" ? "reconnecting" : raw === "connecting" ? "connecting" : raw === "error" ? "offline" : "connecting";
        // While connecting, the step under way; otherwise why the last attempt failed. A server being set up over SSH
        // reports its steps on the setup link (by host), not this one: they win while it runs.
        const boot = f.ssh ? this.bootSteps.get(f.ssh) : undefined;
        if (boot && state !== "connected") state = "connecting";
        const detail =
          state === "connected"
            ? undefined
            : boot ?? ((state === "connecting" || state === "reconnecting") && l?.step ? l.step : l?.lastError);
        st = {
          spaceId: sp.id,
          // The name the person knows it by: the SSH host, else the server's own name ("Computer B" for another device).
          host: f.ssh ?? this.recs.get(envId)?.sshHost ?? this.recs.get(envId)?.name,
          environmentId: envId,
          via: "environment",
          state,
          since: 0,
          ...(detail ? { detail } : {}),
          ...(l?.nextRetryAt && state !== "connected" ? { retryAt: l.nextRetryAt } : {}),
          // Connected: by which route, on which network, how fast (the status tooltip).
          ...(state === "connected" && l?.activeInfo() ? { route: l.activeInfo() } : {}),
          // Stopped retrying by itself: the sidebar offers Try Again instead of "retrying…".
          ...(l?.halted ? { stopped: true, ...(failureKind(l.halted.error) ? { failure: failureKind(l.halted.error) } : {}) } : {}),
        };
      } else {
        const p = f.ssh ? this.probes.get(f.ssh) : undefined;
        st = { spaceId: sp.id, host: f.ssh, via: "ssh", state: p?.state ?? "connecting", since: p?.since ?? 0, ...(p?.detail ? { detail: p.detail } : {}), ...(p?.state === "offline" ? { retryAt: p.next } : {}) };
        // First connection to this host: Melon is being set up there, so say which step it is on.
        const boot = f.ssh ? this.bootSteps.get(f.ssh) : undefined;
        const bootFail = f.ssh ? this.bootFailures.get(f.ssh) : undefined;
        if (boot) st = { spaceId: sp.id, host: f.ssh, via: "ssh", state: "connecting", since: 0, detail: boot };
        else if (bootFail)
          st = {
            spaceId: sp.id,
            host: f.ssh,
            via: "ssh",
            state: "offline",
            since: 0,
            detail: bootFail.error.message,
            ...(bootFail.permanent ? { stopped: true, ...(failureKind(bootFail.error) ? { failure: failureKind(bootFail.error) } : {}) } : { retryAt: bootFail.next }),
          };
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

  /** Connect a remote Space now: start (or bootstrap) its environment; plain-SSH hosts are re-probed at once.
   *  `auto`: the Space was only opened, so one that was disconnected here stays disconnected. */
  async connectSpace(spaceId: string, auto = false): Promise<SpaceConnection[]> {
    if (auto && this.manual.has(spaceId)) return this.spaceStatus();
    this.manual.delete(spaceId);
    const sp = await this.ctx.store.getSpace(spaceId as never);
    if (sp?.folder?.ssh) {
      allowSshPrompt(sp.folder.ssh);
      this.bootFailures.delete(sp.folder.ssh); // the person asked: set it up again now
      const p = this.probes.get(sp.folder.ssh);
      if (p) p.next = 0;
    }
    if (sp)
      void this.envForSpace(sp)
        // Disconnected again while Melon was still being set up on the host: leave the new environment idle.
        .then(async (id) => {
          if (this.manual.has(spaceId)) await this.disconnectSpace(spaceId);
          else if (id) {
            this.link(id).start({ manual: true });
            // Its agent views pick up where they were (they were told it was disconnected).
            for (const threadId of this.ctx.runtime.agentSubs.openThreads())
              if (this.ctx.runtime.runSpaces.get(threadId) === spaceId) this.ctx.bus.emit("agent.resync", { threadId, reason: "resync_required" });
          }
        })
        .catch(() => {})
        .finally(() => void this.publishStatus());
    this.ensureProbing();
    void this.publishStatus();
    return this.spaceStatus();
  }

  /** Take a Space offline: its environment link stops (the remote Core keeps running agents on the host). */
  /** The Space (this device's id) a call without a spaceId belongs to: its conversation's or its terminal's. */
  private spaceOfRoute(params: any): string | undefined {
    const k = runKey(params);
    if (k) return this.ctx.runtime.runSpaces.get(k);
    if (typeof params?.id === "string") return this.terms.get(params.id)?.spaceId;
    return undefined;
  }

  /** Whether events for this conversation are held back (its Space was disconnected here). */
  private threadSilenced(threadId: string | undefined): boolean {
    const sp = threadId ? this.ctx.runtime.runSpaces.get(threadId) : undefined;
    return !!sp && this.manual.has(sp);
  }

  async disconnectSpace(spaceId: string): Promise<SpaceConnection[]> {
    this.manual.add(spaceId);
    // Its open views learn at once: agent views resubscribe (and are told it's disconnected), terminals show it.
    for (const threadId of this.ctx.runtime.agentSubs.openThreads())
      if (this.ctx.runtime.runSpaces.get(threadId) === spaceId) this.ctx.bus.emit("agent.resync", { threadId, reason: "resync_required" });
    for (const [id, t] of this.terms) if (t.spaceId === spaceId) this.termStatus(id, t, "failed", "This Space is disconnected.");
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

  // ── remote terminals across drops, route swaps and server restarts ─────────────────────────────────
  private termStatus(localId: string, t: RemoteTerm, state: "reconnecting" | "connected" | "failed", error?: string): void {
    if (!t.spaceId) return;
    this.ctx.bus.emit("pty.status", {
      spaceId: t.spaceId,
      id: localId,
      ...(t.sid ? { sid: t.sid } : {}),
      state,
      attempt: state === "reconnecting" ? 1 : 0,
      maxAttempts: 1,
      ...(error ? { error: { code: "unavailable", message: error, retryable: true } } : {}),
    });
  }

  /** Send what was typed while the terminal was being checked (or started again) after a reconnect. */
  private flushHeld(t: RemoteTerm): void {
    const data = t.held;
    t.held = undefined;
    const c = this.links.get(t.envId)?.client;
    if (data && c && !c.closed) c.sendStream({ t: "stream.data", streamId: t.remoteId, data });
  }

  /** Track a terminal the server just handed out (create / attach / list), under the id the views will use. */
  private noteTerm(envId: string, remoteId: string, client: EnvironmentClient, o: { spaceId?: string; sid?: string; cols?: number; rows?: number; own?: boolean }): string {
    const localId = this.termByRemote.get(`${envId}:${remoteId}`) ?? remoteId;
    const t = this.terms.get(localId);
    if (t) {
      if (o.cols && o.rows) Object.assign(t, { cols: o.cols, rows: o.rows });
      t.epoch = client.epoch;
      t.spaceId ??= o.spaceId;
      t.sid ??= o.sid;
      if (o.own) t.own = true;
    } else {
      this.terms.set(localId, { envId, remoteId, spaceId: o.spaceId, sid: o.sid, cols: o.cols ?? 80, rows: o.rows ?? 24, epoch: client.epoch, own: o.own });
      this.termByRemote.set(`${envId}:${remoteId}`, localId);
    }
    this.ptyOwner.set(localId, envId);
    if (o.spaceId) this.ctx.runtime.ptySpaces.set(localId, o.spaceId);
    return localId;
  }

  private forgetTerm(localId: string): void {
    const t = this.terms.get(localId);
    if (t) this.termByRemote.delete(`${t.envId}:${t.remoteId}`);
    this.terms.delete(localId);
    this.ptyOwner.delete(localId);
  }

  /** Terminal output from the server, re-addressed to the views' terminal id. */
  private onRemoteStream(envId: string, f: StreamFrame): void {
    const localId = this.termByRemote.get(`${envId}:${f.streamId}`);
    // The same server can be linked twice (two saved connections to it): both sessions get every terminal's output, but
    // only the connection that owns the terminal may show it, or every typed character appears twice.
    const owner = this.ptyOwner.get(localId ?? f.streamId);
    if (owner && owner !== envId) return;
    if (!localId) {
      // A revived shell's first bytes can arrive before its id does: hold them until it's mapped.
      if (f.t !== "stream.open" && [...this.terms.values()].some((t) => t.envId === envId && t.reviving)) {
        const q = this.orphanFrames.get(`${envId}:${f.streamId}`) ?? [];
        if (q.length < 256) q.push(f);
        this.orphanFrames.set(`${envId}:${f.streamId}`, q);
        return;
      }
      this.ctx.streamOut(f);
      return;
    }
    if (f.t === "stream.close") this.forgetTerm(localId);
    this.ctx.streamOut({ ...f, streamId: localId });
  }

  /** The server skipped some of a terminal's output for this device (it couldn't keep up): say so in the terminal. */
  private onStreamGap(envId: string, remoteId: string): void {
    const localId = this.termByRemote.get(`${envId}:${remoteId}`) ?? remoteId;
    this.ctx.streamOut({ t: "stream.data", streamId: localId, data: dimLine("[some output was skipped: too much at once]") });
  }

  /** The link left "connected": every terminal on it shows "Reconnecting" (or the reason it stopped) instead of
   *  silently swallowing what's typed. */
  private markTermsDown(envId: string, l: EnvironmentLink): void {
    if (l.state === "connected") return;
    for (const [localId, t] of this.terms) {
      if (t.envId !== envId) continue;
      t.held = undefined; // typed into a terminal that can't be reached: not replayed minutes later
      const stopped = !!l.halted || l.state === "disconnected";
      if (t.down === (stopped ? "failed" : "reconnecting")) continue;
      t.down = stopped ? "failed" : "reconnecting";
      const name = this.recs.get(envId)?.name ?? "the server";
      this.termStatus(
        localId,
        t,
        t.down,
        stopped ? (l.halted?.error.message ?? `Disconnected from ${name}. Connect it from the sidebar to use this terminal.`) : undefined,
      );
    }
  }

  /**
   * After every (re)connect — a drop, a failover to SSH, a failback to the tunnel, a server restart — make sure each
   * open terminal still has its shell on the server. Still there: carry on (output was never bound to the old session).
   * Gone because the server restarted: start it again there (same `sid`, so the server's saved scrollback and tmux
   * session, when there is one, come back) under the same id for the view. Gone in the same server process: the shell
   * ended while we were away, so the view is told it ended.
   */
  private reconciling = new Map<string, Promise<void>>();
  /** One check per server at a time (a failback can report two sessions back to back): never two revives of a shell. */
  private reconcileTerms(envId: string, client: EnvironmentClient): Promise<void> {
    const next = (this.reconciling.get(envId) ?? Promise.resolve())
      .then(() => this.reconcileTermsNow(envId, client))
      .catch((e) => logDebug("supervisor", "terminal check after reconnect failed", e));
    this.reconciling.set(envId, next);
    void next.finally(() => this.reconciling.get(envId) === next && this.reconciling.delete(envId));
    return next;
  }

  private async reconcileTermsNow(envId: string, client: EnvironmentClient): Promise<void> {
    const mine = [...this.terms].filter(([, t]) => t.envId === envId);
    if (!mine.length) return;
    const bySpace = new Map<string, Set<string> | null>();
    for (const [, t] of mine) {
      if (!t.spaceId || bySpace.has(t.spaceId)) continue;
      const sp = await this.ctx.store.getSpace(t.spaceId as never);
      const rsid = sp?.folder?.remoteSpaceId;
      try {
        const list = rsid ? await client.call<{ id: string }[]>("pty.list", { spaceId: rsid }, { deadlineMs: 15_000 }) : null;
        bySpace.set(t.spaceId, list ? new Set(list.map((x) => x.id)) : null);
      } catch {
        bySpace.set(t.spaceId, null);
      }
    }
    for (const [localId, t] of mine) {
      if (client.closed || this.terms.get(localId) !== t || t.reviving) continue;
      let alive: boolean | null = null; // null: couldn't tell (the session went away meanwhile)
      const listed = t.spaceId ? bySpace.get(t.spaceId) : null;
      if (listed) alive = listed.has(t.remoteId);
      else
        try {
          await client.call("pty.attach", { id: t.remoteId }, { deadlineMs: 15_000 });
          alive = true;
        } catch (e) {
          alive = (e as RpcError).code === "not_found" ? false : null;
        }
      if (alive === null) continue;
      if (alive) {
        t.epoch = client.epoch;
        if (t.down) {
          t.down = undefined;
          this.termStatus(localId, t, "connected");
        }
        this.flushHeld(t);
        continue;
      }
      if (!t.own || (t.epoch && client.epoch && t.epoch === client.epoch)) {
        // Same server process, no shell: it ended while this device wasn't listening. (A terminal no view here opened
        // is simply forgotten: it isn't started again for nobody.)
        this.forgetTerm(localId);
        this.ctx.streamOut({ t: "stream.close", streamId: localId });
        continue;
      }
      await this.reviveTerm(envId, localId, t, client);
    }
  }

  private async reviveTerm(envId: string, localId: string, t: RemoteTerm, client: EnvironmentClient): Promise<void> {
    const space = t.spaceId ? await this.ctx.store.getSpace(t.spaceId as never) : null;
    if (!space) {
      this.forgetTerm(localId);
      this.ctx.streamOut({ t: "stream.close", streamId: localId });
      return;
    }
    t.reviving = true;
    try {
      const rsid = await this.ensureRemoteSpace(envId, space, client);
      const created = await client.call<{ id: string }>(
        "pty.create",
        { spaceId: rsid, cols: t.cols, rows: t.rows, ...(t.sid ? { sid: t.sid } : {}) },
        { deadlineMs: 30_000 },
      );
      if (this.terms.get(localId) !== t) return; // closed meanwhile
      this.termByRemote.delete(`${envId}:${t.remoteId}`);
      t.remoteId = created.id;
      t.epoch = client.epoch;
      this.termByRemote.set(`${envId}:${created.id}`, localId);
      const name = this.recs.get(envId)?.name ?? "the server";
      this.ctx.streamOut({ t: "stream.data", streamId: localId, data: dimLine(`[${name} restarted: new shell]`) });
      t.reviving = false;
      for (const f of this.orphanFrames.get(`${envId}:${created.id}`) ?? []) this.onRemoteStream(envId, f);
      t.down = undefined;
      this.termStatus(localId, t, "connected");
      this.flushHeld(t);
    } catch (e) {
      // Couldn't start it again (the Space is gone there, the session dropped): the next connect tries again; a
      // Space that no longer exists ends the terminal.
      if ((e as RpcError).code === "not_found") {
        this.forgetTerm(localId);
        this.ctx.streamOut({ t: "stream.close", streamId: localId });
      }
      logDebug("supervisor", `couldn't start terminal ${localId} again on ${this.recs.get(envId)?.name}`, e);
    } finally {
      t.reviving = false;
      if (![...this.terms.values()].some((x) => x.envId === envId && x.reviving))
        for (const k of [...this.orphanFrames.keys()]) if (k.startsWith(`${envId}:`)) this.orphanFrames.delete(k);
    }
  }

  private async onConnected(envId: string, client: EnvironmentClient, gap: boolean): Promise<void> {
    void this.reconcileTerms(envId, client);
    void this.syncServerDiscovery(envId, client);
    void this.flushRevocations(envId, client);
    void this.flushDeviceRevocations(envId, client);
    void this.applyAccountAccess(envId, client).catch((e) => logDebug("supervisor", `account access on ${this.recs.get(envId)?.name}`, e));
    // Rebuild ownership maps and resynchronise: after a gap (or a Core restart) re-announce agent runs so views refetch.
    try {
      await this.rebuildReverse(envId);
      const runs = (await client.call<AgentRun[]>("agents.list", { own: true })) ?? [];
      for (const r of runs) {
        this.runOwner.set(r.id, envId);
        const local = this.reverse.get(`${envId}:${r.spaceId}`);
        if (local) this.noteRun(envId, r.id, r.state, { ...r, spaceId: local as never });
        if (local && gap) this.ctx.bus.emit("agent.updated", { run: { ...r, spaceId: local as never } });
      }
    } catch (e) {
      logDebug("supervisor", "agent-run gap replay failed (best effort)", e);
    }
    // A new session to the server has no subscriptions: views following its threads resubscribe (a snapshot or a
    // replay from their last seq), which goes through this link again. Even when the run list above failed (a link
    // that drops again right away): a view left without its subscription shows no output until it resubscribes.
    for (const threadId of this.ctx.runtime.agentSubs.openThreads())
      if (this.runOwner.get(threadId) === envId) this.ctx.bus.emit("agent.resync", { threadId, reason: "resync_required" });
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
    // A server speaks only for its own conversations: one of this computer's, or another connected server's, is not taken
    // on its say-so (calls follow the owner, so what is typed there would go to it).
    const conversation = payload?.threadId ?? payload?.runId ?? payload?.summary?.threadId ?? payload?.run?.id;
    if (event.startsWith("agent.") && typeof conversation === "string") {
      const owner = this.runOwner.get(conversation);
      if (this.ctx.runtime.localThread?.(conversation) || (owner && owner !== envId && this.links.get(owner)?.state === "connected")) return;
    }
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
      case "agent.thread": {
        this.runOwner.set(payload.threadId, envId);
        if (this.threadSilenced(payload.threadId)) return;
        const ev = payload.event?.type === "thread.upserted" ? { ...payload.event, thread: this.mapThreadSpaces(envId, payload.event.thread) } : payload.event;
        this.ctx.bus.emit("agent.thread", { ...payload, event: ev });
        return;
      }
      case "agent.live":
      case "agent.commandOutput":
      case "agent.draft":
      case "agent.resync": {
        this.runOwner.set(payload.threadId, envId);
        if (this.threadSilenced(payload.threadId)) return;
        this.ctx.bus.emit(event as never, payload as never);
        return;
      }
      case "agent.shell": {
        const s = payload.summary;
        const sp = s ? map(s.spaceId) : undefined;
        if (s && sp) {
          this.runOwner.set(s.threadId, envId);
          const from = payload.movedFrom ? map(payload.movedFrom) : undefined;
          this.ctx.bus.emit("agent.shell", { summary: { ...s, spaceId: sp }, ...(from && from !== sp ? { movedFrom: from } : {}) });
        }
        return;
      }
      case "agent.event": {
        this.runOwner.set(payload.runId, envId);
        if (payload.event?.t === "status") this.noteRun(envId, payload.runId, payload.event.state);
        this.ctx.bus.emit("agent.event", payload);
        return;
      }
      case "pty.exited":
      case "pty.resized": {
        // The views know the terminal by their own id and Space (an exit code for the card; another device's size).
        const localId = this.termByRemote.get(`${envId}:${payload.id}`);
        const sp = (localId && this.terms.get(localId)?.spaceId) || map(payload.spaceId);
        if (localId && sp) this.ctx.bus.emit(event as never, { ...payload, id: localId, spaceId: sp } as never);
        return;
      }
      case "agent.updated": {
        // A run whose Space this device hasn't mapped back yet (it just reconnected) still reaches the run's views.
        const sp = map(payload.run?.spaceId) ?? (payload.run?.id ? this.ctx.runtime.runSpaces.get(payload.run.id) : undefined);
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
          title: `${this.recs.get(envId)?.name ?? "remote"}: ${String(payload.title ?? "").slice(0, 200)}`,
          ...(payload.body !== undefined ? { body: String(payload.body).slice(0, 1000) } : {}),
        });
        return;
      }
      case "remote.server": {
        // The cloud stopped accepting the server's credential: link it again while we're connected (if we may).
        if (payload?.discovery?.state === "rejected") void this.syncServerDiscovery(envId);
        // A new address (the tunnel came up or got a new host name), told over whatever route we're on — typically
        // SSH right after setting the server up: take it (verified against the pinned key), so the link moves to the
        // tunnel instead of staying on SSH until the next reconnect.
        const rec = this.recs.get(envId);
        if (payload?.endpoint && rec?.edPub) {
          const why = this.discovery.offer(rec.edPub, payload.endpoint);
          if (why && why !== "stale") logDebug("supervisor", `ignored an address from ${rec.name}: ${why}`);
        }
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
      ...(l?.activeInfo() ? { active: l.activeInfo() } : {}),
      routes: l ? l.summaryRoutes() : r.routes.map((x) => ({ ...x, state: "unknown" as const })),
      coreVersion: r.coreVersion,
      platform: r.platform,
      managedBy: r.managedBy,
      lastError: l?.lastError,
      sshHost: r.sshHost,
      serverId: r.serverId,
      edPub: r.edPub,
      ...(r.keyChanged ? { keyChanged: { ...r.keyChanged, ...(r.keyChanged.presented ? { presentedFingerprint: displayFingerprint(r.keyChanged.presented) } : {}) } } : {}),
      ...(r.pendingRevocations?.length ? { pendingRevocations: r.pendingRevocations.length } : {}),
      ...(l?.serverUpdate ? { serverUpdate: l.serverUpdate } : {}),
      addressSource: r.routes.some((x) => x.source === "lease") ? "lease" : r.routes.some((x) => x.source === "manual") ? "manual" : r.routes.some((x) => x.source === "pairing") ? "pairing" : r.sshHost ? "ssh" : undefined,
      spaces: this.usedBy.get(id) ?? [],
      ...(!this.wanted(id) && (!l || l.state === "disconnected") ? { idle: true } : {}),
    };
  }
  list(): EnvironmentSummary[] {
    return [...this.recs.keys()].map((id) => this.summarize(id));
  }

  // ── adding environments ──────────────────────────────────────────────────────────────────────────
  async addSsh(
    host: string,
    o: { install?: boolean; service?: boolean; tunnel?: boolean; name?: string } = {},
  ): Promise<EnvironmentSummary> {
    const existing = [...this.recs.values()].find((r) => r.sshHost === host);
    if (existing) {
      this.link(existing.environmentId).start({ manual: true });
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
      await l.openSshTarget(); // detect → (install) → start/reuse → tunnel
      // Melon Server is a persistent background service (systemd user unit / LaunchAgent / Windows service): it keeps
      // terminals and agents running after SSH and this app go away, and comes back after a reboot.
      if ((o.service ?? this.opts.bootstrapService) !== false) {
        l.setStep("Setting up Melon Server");
        const r = await l.remote(["service", "install", "--json"]);
        if (r.code !== 0) l.log("warn", `service install: ${r.stderr.trim().slice(-200)}`);
      }
      // Trust is established over SSH (the user's own SSH credentials and host-key checks): the server's identity is read
      // and pinned here, and this device is enrolled with a pre-approved invitation bound to its key.
      l.setStep("Pairing this device with the server");
      const inv = await l.sshInvitation();
      if ((o.tunnel ?? this.opts.bootstrapTunnel) !== false) {
        const t = await l.remote(["tunnel", "on", "--json"]);
        if (t.code !== 0) l.log("warn", `tunnel: ${t.stderr.trim().slice(-200)}`);
      }
      const rec: EnvRecord = {
        ...tmp,
        environmentId: inv.environmentId,
        serverId: inv.serverId,
        edPub: inv.edPub,
        name: o.name ?? inv.name ?? host,
        fingerprint: displayFingerprint(inv.edPub),
        deviceId: "",
        devicePublicKey: this.device.publicKey,
      };
      // The ids come from the host: one that names another server's record must not take it over.
      const same = [...this.recs.values()].filter((r) => r.environmentId === inv.environmentId || r.serverId === inv.serverId);
      const other = same.find((r) => (r.edPub && r.edPub !== inv.edPub) || (r.serverId && r.serverId !== inv.serverId));
      if (other)
        throw new RpcError("environment_mismatch", `${host} claims to be ${other.name}, but has a different identity. If you reinstalled that server, remove it here first.`);
      const prev = same[0];
      if (prev) Object.assign(rec, { ...prev, sshHost: host, routes: [...prev.routes.filter((r) => r.kind !== "ssh"), ...tmp.routes], serverId: inv.serverId, edPub: inv.edPub, devicePublicKey: this.device.publicKey });
      l.off("step", step);
      await l.stop();
      step(undefined);
      this.recs.set(rec.environmentId, rec);
      this.save();
      const link = this.link(rec.environmentId);
      // A link already up for this server takes the new host and routes too.
      if (prev) Object.assign(link.rec, rec);
      link.pendingInvite = { id: inv.id, secret: Buffer.from(inv.secret, "base64url") };
      link.start();
      await link.ready(45_000);
      return this.summarize(rec.environmentId);
    } catch (e) {
      l.off("step", step);
      step(undefined);
      await l.stop().catch((err) => logDebug("supervisor", "link stop after failed connect", err));
      throw e;
    }
  }

  /**
   * Pair with a server from a `melon://pair` link / QR code (no cloud needed): pin the identity in the link, connect with
   * the invitation, and wait while an authorized device approves this one.
   */
  async pairUrl(link: string, name?: string): Promise<EnvironmentSummary> {
    const pl = parsePairLink(link);
    if (!pl.invite) throw new RpcError("invalid_params", "this link has no invitation (use it to update a server's address instead)");
    if (!pl.urls.length) throw new RpcError("invalid_params", "this link has no address; ask for a new one");
    const prev = [...this.recs.values()].find((r) => r.serverId === pl.serverId);
    const routes: RouteConfig[] = pl.urls.map((url, i) => {
      const kind = classifyUrl(url) === "tunnel" ? "tunnel" : "direct";
      return { id: `pair-${i}`, kind, priority: defaultPriority[kind] + i * 0.01, enabled: true, url, source: "pairing" as const };
    });
    const rec: EnvRecord = prev
      ? { ...prev, name: name ?? (prev.name === "Melon Server" && pl.name ? pl.name : prev.name), routes: [...prev.routes.filter((r) => r.source !== "pairing"), ...routes] }
      : {
          environmentId: pl.serverId,
          serverId: pl.serverId,
          edPub: pl.edPub,
          name: name ?? pl.name ?? "Melon Server",
          fingerprint: displayFingerprint(pl.edPub),
          deviceId: "",
          devicePublicKey: this.device.publicKey,
          routes,
          createdAt: Date.now(),
        };
    if (prev && prev.edPub && prev.edPub !== pl.edPub) throw new RpcError("environment_mismatch", "that link is for a server with a different identity");
    this.recs.set(rec.environmentId, rec);
    this.save();
    const l = this.link(rec.environmentId);
    Object.assign(l.rec, rec);
    l.pendingInvite = pl.invite;
    l.start({ manual: true });
    // Approval happens on another device; give the person time to accept.
    await l.ready(10 * 60_000);
    // A device already let in connects without the invitation: it mustn't ask again with it after a revocation.
    l.pendingInvite = undefined;
    return this.summarize(rec.environmentId);
  }

  /**
   * Re-point a paired server at new addresses without re-pairing: a `melon://pair` link (with or without invitation), a
   * signed lease (JSON), or a bare `wss://…` URL. The identity in a link must be the pinned one; a lease must verify.
   */
  async updateAddress(id: string, input: string): Promise<EnvironmentSummary> {
    const rec = this.recs.get(id);
    if (!rec?.serverId || !rec.edPub) throw new RpcError("not_found", `unknown server ${id}`);
    const text = input.trim();
    let urls: string[] = [];
    if (text.startsWith("{")) {
      const why = this.discovery.offer(rec.edPub, JSON.parse(text));
      if (why) throw new RpcError("invalid_params", `that address record isn't valid for this server (${why})`);
    } else if (text.startsWith("melon:")) {
      const pl = parsePairLink(text);
      if (pl.serverId !== rec.serverId || pl.edPub !== rec.edPub) throw new RpcError("environment_mismatch", "that link is for a different server");
      urls = pl.urls;
    } else if (/^(wss?|https?):\/\//.test(text)) {
      urls = [text.replace(/^https:/, "wss:").replace(/^http:/, "ws:").replace(/\/v2\/connect$/, "").replace(/\/$/, "")];
    } else throw new RpcError("invalid_params", "paste a Melon link or a server address");
    if (urls.length) {
      const manual: RouteConfig[] = urls.map((url, i) => {
        const kind = classifyUrl(url) === "tunnel" ? "tunnel" : "direct";
        return { id: `manual-${i}`, kind, priority: defaultPriority[kind] - 1 + i * 0.01, enabled: true, url, source: "manual" as const };
      });
      rec.routes = [...rec.routes.filter((r) => r.source !== "manual" && !(r.kind === "tunnel" && manual.some((m) => m.kind === "tunnel"))), ...manual];
    }
    this.save();
    const l = this.link(id);
    l.rec.routes = rec.routes;
    l.start({ manual: true });
    await l.ready(20_000).catch(() => undefined);
    return this.summarize(id);
  }

  /**
   * The remote server that runs `spaceId`, connected, with that Space's id on the server — or null for a Space this
   * machine runs itself.
   */
  async serverForSpace(spaceId: string): Promise<{ client: EnvironmentClient; envId: string; serverId: string; edPub: string; name: string; remoteSpaceId: string } | null> {
    const space = await this.ctx.store.getSpace(spaceId as never);
    if (!space) throw new RpcError("not_found", `space not found: ${spaceId}`);
    const envId = await this.envForSpace(space);
    if (!envId) return null;
    const rec = this.recs.get(envId)!;
    if (!rec.serverId || !rec.edPub) throw new RpcError("unavailable", `${rec.name} needs to be connected again over SSH first`);
    const client = await this.link(envId).ready(20_000);
    const remoteSpaceId = await this.ensureRemoteSpace(envId, space, client);
    return { client, envId, serverId: rec.serverId, edPub: rec.edPub, name: rec.name, remoteSpaceId };
  }

  /** Revocations that couldn't reach their server yet (offline): retried on every connect, reported to the shell. */
  queueRevocation(envId: string, r: { spaceId: string; edPub?: string }): void {
    const rec = this.recs.get(envId);
    if (!rec) return;
    rec.pendingRevocations = [...(rec.pendingRevocations ?? []).filter((x) => !(x.spaceId === r.spaceId && x.edPub === r.edPub)), { ...r, at: Date.now() }];
    this.save();
  }
  pendingRevocations(): { environmentId: string; name: string; spaceId: string; edPub?: string; at: number }[] {
    return [...this.recs.values()].flatMap((r) => (r.pendingRevocations ?? []).map((p) => ({ environmentId: r.environmentId, name: r.name, ...p })));
  }
  private async flushRevocations(envId: string, c: EnvironmentClient): Promise<void> {
    const rec = this.recs.get(envId);
    if (!rec?.pendingRevocations?.length) return;
    for (const p of [...rec.pendingRevocations]) {
      try {
        const devices = await c.call<{ deviceId: string; publicKey: string }[]>("devices.list", {});
        const ids = p.edPub ? devices.filter((d) => d.publicKey === p.edPub).map((d) => d.deviceId) : undefined;
        if (!ids || ids.length) await c.call("remote.revokeSpaceAccess", { spaceId: p.spaceId, ...(ids ? { deviceIds: ids } : {}) });
        rec.pendingRevocations = rec.pendingRevocations!.filter((x) => x !== p);
        this.save();
      } catch (e) {
        logDebug("supervisor", `pending revocation on ${rec.name} still failing`, e);
        return;
      }
    }
    this.ctx.bus.emit("notify", { level: "info", title: `Access revoked on ${rec.name}`, body: "The revocation that was waiting for this server is now in effect." });
  }

  /** The person confirmed (out of band) that a server's NEW identity key is legitimate: pin it. */
  async acceptIdentity(id: string, edPub: string): Promise<EnvironmentSummary> {
    const rec = this.recs.get(id);
    if (!rec) throw new RpcError("not_found", `unknown server ${id}`);
    if (!rec.keyChanged || rec.keyChanged.presented !== edPub) throw new RpcError("invalid_params", "that isn't the key this server presented");
    const { serverIdOf } = await import("../secure/session.js");
    const l = this.link(id);
    await l.stop();
    Object.assign(rec, { serverId: serverIdOf(edPub), edPub, fingerprint: displayFingerprint(edPub), keyChanged: undefined, lastSeq: 0, epoch: undefined });
    Object.assign(l.rec, rec);
    this.discovery.forget(rec.serverId!);
    this.save();
    l.start({ manual: true });
    return this.summarize(id);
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
    const refused = this.refusal(space);
    if (refused) throw refused;
    if (f.environmentId) {
      const known = this.envIdOf(f.environmentId);
      if (known) return known;
      // A server this device never paired with (a Space synced from another device): account access, if it's on.
      return f.environmentId.startsWith("ms2_") ? this.ensureAccountEnv(f.environmentId) : null;
    }
    if (!f.ssh) return null;
    // Legacy SSH Space: map (once) to the environment bootstrapped for that host, then remember it.
    const host = f.ssh;
    const known = [...this.recs.values()].find((r) => r.sshHost === host);
    let id = known?.environmentId;
    if (!id) {
      if (this.unreachable.has(host)) return null;
      const failed = this.bootFailures.get(host);
      if (failed && (failed.permanent || Date.now() < failed.next)) throw failed.error;
      let p = this.bootstrapping.get(host);
      if (!p) {
        p = this.addSsh(host, { install: true })
          .then((s) => {
            this.bootFailures.delete(host);
            return s.environmentId;
          })
          .catch((e: RpcError) => {
            const fails = (this.bootFailures.get(host)?.fails ?? 0) + 1;
            const perm = isPermanentFailure(e);
            this.bootFailures.set(host, { error: e, permanent: perm, fails, next: Date.now() + Math.min(10 * 60_000, 30_000 * 2 ** Math.min(fails - 1, 5)) });
            void this.publishStatus();
            throw e;
          })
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

  /** One lookup/creation per Space at a time (a tool call and the account access pass can ask at once). */
  private remoteSpaceInflight = new Map<string, Promise<string>>();
  private ensureRemoteSpace(envId: string, space: Space, client: EnvironmentClient): Promise<string> {
    const k = `${envId}:${space.id}`;
    let p = this.remoteSpaceInflight.get(k);
    if (!p) {
      p = this.ensureRemoteSpaceNow(envId, space, client).finally(() => this.remoteSpaceInflight.delete(k));
      this.remoteSpaceInflight.set(k, p);
    }
    return p;
  }

  private async ensureRemoteSpaceNow(envId: string, space0: Space, client: EnvironmentClient): Promise<string> {
    // Re-read: another caller may have just bound it.
    const space = (await this.ctx.store.getSpace(space0.id)) ?? space0;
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
    // One server Space per synced Space — several may share a server and even a folder, and stay distinct:
    //  1. the id the Space's record gives it on this server (a copy on another device, a Space moved here);
    //  2. the server Space created for it, which takes the synced id (`spaces.create {id}`), so every device of the
    //     account lands on the same one;
    //  3. for a copy whose record lost its server Space id (older builds created them under random ids): the one Space
    //     with that folder that no other Space here uses, if there is exactly one;
    //  4. a new one, with the synced id.
    const list = await client.call<Space[]>("spaces.list", {});
    const taken = new Set(
      (await this.ctx.store.listSpaces())
        .filter((s) => s.id !== space.id && this.envIdOf(s.folder?.environmentId) === envId && s.folder?.remoteSpaceId)
        .map((s) => s.folder!.remoteSpaceId!),
    );
    // Only a copy whose record lost its server Space id falls back on the folder: a Space created here never adopts
    // another Space's server Space, even in the same folder.
    const copy = space.sync?.origin === "remote";
    const byId = (id: string | undefined) => (id ? list.find((s) => s.id === id) : undefined);
    const legacy = list.filter((s) => s.folder?.path === path && !taken.has(s.id) && s.id !== space.id);
    const existing =
      byId(f.remoteSpaceId && !taken.has(f.remoteSpaceId) ? f.remoteSpaceId : undefined) ??
      byId(space.id) ??
      (copy && !f.remoteSpaceId && legacy.length === 1 ? legacy[0] : undefined);
    const remote =
      existing ??
      (await client.call<Space>("spaces.create", { id: space.id, name: space.name, folder: { path } }).catch(async (e) => {
        // Connected as a device with access to some Spaces only, but this Space is on an SSH host: sign in over SSH,
        // which enrolls this device with full access, and try again.
        if ((e as RpcError).code === "permission_denied" && space.folder?.ssh) {
          const up = await this.link(envId).enrollOverSsh().catch(() => null);
          if (up) return up.call<Space>("spaces.create", { id: space.id, name: space.name, folder: { path } });
        }
        // A device paired through a Space grant (a QR code) may only use the Spaces it was given: it can't add one.
        if ((e as RpcError).code === "permission_denied")
          throw new RpcError("permission_denied", `This device can't add Spaces to ${this.recs.get(envId)?.name ?? "that server"}: it was paired with access to specific Spaces only. Ask for "${space.name}" to be shared with this device, or pair it as an administrator.`);
        throw e;
      }));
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
    // Notes v2 live in the app's own Core whatever the Space's location (docs/NOTES.md §4): never forwarded.
    if (LOCAL_ONLY.test(method) || NOTES_V2_METHOD.test(method) || !REMOTE_KEYED.test(method)) return { handled: false };
    if (PROVIDER_PROBE.test(method) && !params?.spaceId) return { handled: false };
    if (method === "fs.reveal") {
      const sp = params?.spaceId ? await this.ctx.store.getSpace(params.spaceId) : null;
      if (sp && (sp.folder?.environmentId || sp.folder?.ssh))
        return { handled: true, result: { ok: false, remote: true } };
      return { handled: false };
    }
    // Cross-environment listing: agents.list without a Space = this machine's runs + every connected environment's.
    // `own` marks another computer asking for this one's runs: answering with every environment's too could send the
    // question back to the asker, and both would wait on each other.
    if (method === "agents.list" && !params?.spaceId && !params?.own) {
      const merged = [...((await local()) as AgentRun[])];
      // All at once, and briefly: a server that stopped answering held the whole list back for a minute, and the phone
      // and the other computers showed no conversations at all.
      await Promise.all(
        [...this.links].map(async ([id, l]) => {
          if (l.state !== "connected" || !l.client) return;
          try {
            for (const r of await l.client.call<AgentRun[]>("agents.list", { own: true }, { deadlineMs: LIST_DEADLINE_MS })) {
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
        }),
      );
      return { handled: true, result: merged };
    }

    let envId: string | null = null;
    let space: Space | null = null;
    if (params?.spaceId) {
      space = await this.ctx.store.getSpace(params.spaceId);
      if (space && this.manual.has(space.id) && (space.folder?.ssh || space.folder?.environmentId))
        throw new RpcError("unavailable", `${space.name} is disconnected. Connect it from the sidebar to use it.`);
      if (space) envId = await this.envForSpace(space);
    } else if (runKey(params) && this.runOwner.has(runKey(params)!)) envId = this.runOwner.get(runKey(params)!)!;
    // A run this Core doesn't have is a remote one it hasn't heard of yet (a view restored right after this Core
    // started, before its server reconnected): find its server instead of answering from the empty local log.
    // A thread in this Core's own store (an imported session, any thread after a restart) is answered here; only a run
    // this Core has never heard of is looked for on its servers.
    else if (runKey(params) && !this.ctx.runtime.agentRuns.has(runKey(params)!) && !this.ctx.runtime.localThread?.(runKey(params)!))
      envId = await this.findRunOwner(runKey(params)!);
    else if (params?.id && this.ptyOwner.has(params.id)) envId = this.ptyOwner.get(params.id)!;
    if (!envId) return { handled: false };
    // A Space is the unit that's connected or not: a call that reached its server through a conversation or a terminal
    // (no spaceId of its own) is refused when that conversation's or terminal's Space was disconnected, instead of
    // going on (and waking the server link) as if nothing happened.
    if (!space) {
      const owner = this.spaceOfRoute(params);
      if (owner && this.manual.has(owner)) {
        const name = (await this.ctx.store.getSpace(owner as never))?.name ?? "This Space";
        throw new RpcError("unavailable", `${name} is disconnected. Connect it from the sidebar to use it.`);
      }
    }

    // The server knows this whole Mac as one subscriber: a view that stops following a thread another view here still
    // shows must not unsubscribe the Mac (the other view would go on showing "working" with nothing new arriving).
    if ((method === "agents.unfollow" || method === "agents.unsubscribe") && typeof params?.subscriberId === "string" && runKey(params)) {
      this.ctx.runtime.agentSubs.unsubscribe(params.subscriberId, runKey(params)!);
      if (this.ctx.runtime.agentSubs.wanted(runKey(params)!)) return { handled: true, result: undefined };
    }
    let client = await this.link(envId).ready(25_000);
    const args = { ...params };
    if (space) args.spaceId = await this.ensureRemoteSpace(envId, space, client);
    // A file of a server's Space as a browser download: the link has to be this Core's (the page only reaches this one),
    // which reads the file from that server in pieces.
    if (method === "fs.downloadLink" && space) {
      const path = String(params?.path ?? ".");
      const size = (await client.call<{ size: number }>("fs.readRange", { spaceId: args.spaceId, path, offset: 0, length: 0 }, { deadlineMs: 30_000 })).size;
      const url = registerDownloadLink(this.ctx, {
        name: path.split("/").filter(Boolean).pop() ?? "download",
        size,
        read: async (offset, length) => {
          const c = await this.link(envId).ready(20_000);
          const r = await c.call<{ dataBase64: string }>("fs.readRange", { spaceId: args.spaceId, path, offset, length }, { deadlineMs: 60_000 });
          return Buffer.from(r.dataBase64, "base64");
        },
      });
      return { handled: true, result: { url, name: path.split("/").filter(Boolean).pop() ?? "download", size } };
    }
    // "Download to Folder…": the folder is on this machine, so this Core writes it, reading from the server.
    if (method === "fs.saveToFolder" && space) {
      const folder = await destinationFor(String(params?.dest ?? ""));
      const rel = String(params?.path || ".");
      const spaceId = args.spaceId;
      const call = async <T>(m: string, a: object): Promise<T> => {
        const c = await this.link(envId).ready(20_000);
        return c.call<T>(m, { spaceId, ...a }, { deadlineMs: 60_000 });
      };
      const source: SaveSource = {
        kind: async (p) => {
          const i = await call<{ exists: boolean; kind?: "file" | "dir" }>("fs.stat", { path: p });
          return i.exists ? (i.kind ?? "file") : null;
        },
        list: async (p) => (await call<{ name: string }[]>("fs.tree", { dir: p })).map((e) => e.name),
        copyFile: (p, out) => writeRanged((offset, length) => call("fs.readRange", { path: p, offset, length }), out),
      };
      const rootName = (space.folder?.path ?? "").split(/[\\/]/).filter(Boolean).pop() ?? space.name;
      const name = rel === "." ? rootName : (rel.split("/").filter(Boolean).pop() ?? "download");
      return { handled: true, result: { name: await saveInto(source, rel, folder, name), folder } };
    }
    // A terminal the server knows by another id now (revived after a server restart).
    if (/^pty\.(attach|resize|kill)$/.test(method) && params?.id && this.terms.has(params.id)) args.id = this.terms.get(params.id)!.remoteId;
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
    // A better route took over while the call ran: the old session is closing, so a terminal it opened or attached is
    // followed on the new one (what it printed meanwhile comes with its scrollback).
    if (/^pty\.(create|attach)$/.test(method) && result?.id && client.retired) {
      client = await this.link(envId).ready(10_000);
      const now = await client.call<{ scrollback: string }>("pty.attach", { id: result.id, cols: params?.cols, rows: params?.rows }, { deadlineMs: 15_000 });
      result = method === "pty.attach" ? now : { ...result, warmOutput: now.scrollback };
    }
    // Terminals: the views keep one id per terminal even when the server's id for it changes (a revived shell).
    if (method === "pty.create" && result?.id)
      result = { ...result, id: this.noteTerm(envId, result.id, client, { spaceId: space?.id, sid: params?.sid, cols: params?.cols, rows: params?.rows, own: true }) };
    if (method === "pty.attach" && result?.id)
      result = { ...result, id: this.noteTerm(envId, result.id, client, { spaceId: this.terms.get(params.id)?.spaceId, cols: params?.cols, rows: params?.rows, own: true }) };
    if (method === "pty.resize" && params?.id) {
      const t = this.terms.get(params.id);
      if (t) Object.assign(t, { cols: params.cols, rows: params.rows });
    }
    if (method === "pty.kill" && params?.id) {
      // The server announces `pty.exited` (then closes the stream) a moment after the kill; forgetting the terminal here
      // would drop that event, so the views never learned the shell ended. Keep it until the stream closes, with a
      // fallback that says so itself when the server's announcement never comes.
      const killed: string = params.id;
      const t = this.terms.get(killed);
      const timer = setTimeout(() => {
        const left = this.terms.get(killed);
        if (!left || left !== t) return;
        const sp = left.spaceId ?? space?.id;
        if (sp) this.ctx.bus.emit("pty.exited" as never, { spaceId: sp, id: killed, sid: left.sid, exitCode: -1 } as never);
        this.forgetTerm(killed);
      }, 5000);
      timer.unref?.();
    }
    // A view following a thread on the server is noted here too: after the link reconnects (a new session has no
    // subscriptions) it is told to resubscribe. Without this, a view of a remote conversation stopped getting its live
    // output at the first reconnect, until something else (sending a message) resubscribed it.
    const subscriber = typeof params?.subscriberId === "string" && params.subscriberId ? params.subscriberId : undefined;
    const followed = runKey(params);
    if (subscriber && followed) {
      if (method === "agents.subscribe" || method === "agents.follow") this.ctx.runtime.agentSubs.subscribe(subscriber, followed);
      else if (method === "agents.unsubscribe" || method === "agents.unfollow") this.ctx.runtime.agentSubs.unsubscribe(subscriber, followed);
    }
    if (method === "pty.list" && Array.isArray(result))
      result = result.map((t: { id: string; sid?: string; cols?: number; rows?: number }) => ({
        ...t,
        id: this.noteTerm(envId!, t.id, client, { spaceId: space?.id, sid: t.sid, cols: t.cols, rows: t.rows }),
      }));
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
    // Agent threads: the server names its own Space; the views know this device's.
    if (/^agents\.(subscribe|follow|thread|threads|subscribeSpace|fork|dispatch|historyPage)$/.test(method) && result)
      result = this.mapThreadSpaces(envId, result, space?.id);
    return { handled: true, result: result ?? undefined };
  }

  /** Rewrite the server's Space ids in agent-thread results and events to this device's (and learn thread owners). */
  private mapThreadSpaces(envId: string, v: any, localSpace?: string): any {
    const sp = (rid: unknown): string | undefined => (typeof rid === "string" ? (this.reverse.get(`${envId}:${rid}`) ?? localSpace) : localSpace);
    const thread = (t: any) => {
      if (!t || typeof t !== "object" || typeof t.threadId !== "string") return t;
      this.runOwner.set(t.threadId, envId);
      const local = sp(t.spaceId);
      if (local) this.ctx.runtime.runSpaces.set(t.threadId, local);
      return local ? { ...t, spaceId: local } : t;
    };
    if (Array.isArray(v)) return v.map(thread);
    if (v.kind === "snapshot") return { ...v, thread: thread(v.thread) };
    if (v.kind === "replay") return { ...v, events: v.events.map((e: any) => (e?.type === "thread.upserted" ? { ...e, thread: thread(e.thread) } : e)) };
    if (Array.isArray(v.threads)) return { ...v, threads: v.threads.map(thread) };
    if (typeof v.threadId === "string" && typeof v.outcome === "string") {
      this.runOwner.set(v.threadId, envId);
      if (localSpace) this.ctx.runtime.runSpaces.set(v.threadId, localSpace);
      return v;
    }
    return thread(v);
  }

  private runLookups = new Map<string, Promise<string | null>>();
  /** Which connected (or connecting) server has run `runId`; null when none does. */
  private findRunOwner(runId: string): Promise<string | null> {
    let p = this.runLookups.get(runId);
    if (p) return p;
    p = (async () => {
      const found = await Promise.all(
        [...this.recs.keys()].map(async (envId) => {
          // Only servers this device is connected or connecting to (never wakes a disconnected one).
          const l = this.links.get(envId);
          if (!l || l.halted || l.state === "disconnected") return null;
          try {
            const c = await l.ready(15_000);
            const runs = await c.call<AgentRun[]>("agents.list", { own: true }, { deadlineMs: 15_000 });
            for (const r of runs) {
              this.runOwner.set(r.id, envId);
              const sp = this.reverse.get(`${envId}:${r.spaceId}`);
              if (sp) this.ctx.runtime.runSpaces.set(r.id, sp);
            }
            if (runs.some((r) => r.id === runId)) return envId;
            // A thread the server's old run list doesn't carry (an imported session, a thread from before its restart).
            const t = await c.call<{ threadId?: string; spaceId?: string } | null>("agents.thread", { threadId: runId }, { deadlineMs: 15_000 }).catch(() => null);
            if (!t || t.threadId !== runId) return null;
            this.runOwner.set(runId, envId);
            const sp = t.spaceId ? this.reverse.get(`${envId}:${t.spaceId}`) : undefined;
            if (sp) this.ctx.runtime.runSpaces.set(runId, sp);
            return envId;
          } catch {
            return null;
          }
        }),
      );
      return found.find((x) => x) ?? null;
    })().finally(() => this.runLookups.delete(runId));
    this.runLookups.set(runId, p);
    return p;
  }

  /** Router hook for client→terminal bytes. True when a remote terminal owns `streamId`. */
  interceptStream(streamId: string, frame: { data?: string; close?: boolean }): boolean {
    const envId = this.ptyOwner.get(streamId);
    if (!envId) return false;
    const client = this.links.get(envId)?.client;
    // Unreachable right now (the view shows "Reconnecting"), or its shell is being started again: held back.
    if (!client || client.closed) return true;
    const t = this.terms.get(streamId);
    // Back, but the shell isn't confirmed (or started again) on the server yet: keep what's typed until it is.
    if (t && (t.reviving || t.down) && !frame.close) {
      if ((t.held?.length ?? 0) < 16_384) t.held = (t.held ?? "") + (frame.data ?? "");
      return true;
    }
    const remoteId = t?.remoteId ?? streamId;
    if (frame.close) this.forgetTerm(streamId);
    const f: StreamFrame = frame.close
      ? { t: "stream.close", streamId: remoteId }
      : { t: "stream.data", streamId: remoteId, data: frame.data ?? "" };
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
    const sockets = new Set<{ close(): void }>();
    const server = createServer((sock) => {
      const c = link.client;
      if (!c) return sock.destroy();
      sock.pause();
      c.openForward(remotePort, { onData: (d) => sock.write(d), onClose: () => sock.destroy() }).then(
        (fw) => {
          // Unforwarding closes both ends: the remote stream AND the local client socket (a kept-alive browser
          // connection otherwise outlived the forward and hung its next request).
          const entry = { close: (): void => (fw.close(), void sock.destroy()) };
          sockets.add(entry);
          sock.on("data", (d) => fw.write(d));
          const end = (): void => {
            if (!sockets.delete(entry)) return;
            sock.destroy();
            fw.close();
          };
          sock.on("close", end);
          sock.on("error", end);
          sock.resume();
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
      "remote.environments": async () => {
        await this.refreshUse();
        return this.list();
      },
      "remote.accountServers": () => this.accountServers(),
      "remote.spaceStatus": () => this.spaceStatus(),
      "remote.connectSpace": ({ spaceId, auto }) => this.connectSpace(spaceId, !!auto),
      "remote.disconnectSpace": ({ spaceId }) => this.disconnectSpace(spaceId),
      "remote.addSsh": ({ host, install, service }) => this.addSsh(host, { install, service }),
      "remote.pair": ({ url, name }) => this.pairUrl(url, name),
      "remote.connect": async ({ environmentId }) => {
        this.wantedNow.add(environmentId);
        this.link(environmentId).start({ manual: true });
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
      "remote.updateEnvironment": async ({ environmentId }) => {
        const rec = this.recs.get(environmentId);
        if (rec?.sshHost) allowSshPrompt(rec.sshHost); // the person asked: a dialog dismissed earlier may show again
        await this.link(environmentId).updateServer();
        return this.summarize(environmentId);
      },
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
      "remote.updateAddress": ({ environmentId, link }) => this.updateAddress(environmentId, link),
      "remote.deviceIdentity": () => ({ clientId: this.device.id, publicKey: this.device.publicKey, words: deviceWords(this.device.publicKey), encPublicKey: this.device.encPublicKey, name: this.device.name, ...(this.device.regenerated ? { regenerated: this.device.regenerated } : {}) }),
      "remote.acceptIdentity": ({ environmentId, edPub }: { environmentId: string; edPub: string }) => this.acceptIdentity(environmentId, edPub),
      "remote.forwardPort": ({ spaceId, remotePort, localPort }) => this.forwardPort(spaceId, remotePort, localPort),
      "remote.accountDeviceRemoved": ({ edPub }) => this.accountDeviceRemoved(edPub),
      "remote.unforwardPort": ({ spaceId, localPort }) => this.unforwardPort(spaceId, localPort),
    };
  }

  async dispose(): Promise<void> {
    if (this.probeTimer) clearInterval(this.probeTimer);
    if (this.latencyTimer) clearInterval(this.latencyTimer);
    if (this.accessTimer) clearTimeout(this.accessTimer);
    for (const r of this.discoveryRetry.values()) if (r.timer) clearTimeout(r.timer);
    this.discoveryRetry.clear();
    this.unsubBus?.();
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
