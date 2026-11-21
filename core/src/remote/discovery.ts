/**
 * Discovery (docs/REMOTE-PROTOCOL.md §7): where is server X right now? A replaceable layer, separate from transport and
 * from authentication. Every answer is a server-signed lease that the client checks against the PINNED key before using
 * it, so a provider can at worst withhold an address.
 *
 * Server side: `LeasePublisher` signs the current URL set and hands it to a sink (Melon Cloud once a signed-in device
 * with credentials linked this server to its account; nothing for self-built ones), immediately on change, every 30
 * minutes, and with backoff after a failure.
 * Client side: `DiscoveryProvider`s — `CacheDiscovery` (always), `CloudDiscovery` (official builds), and the manual /
 * peer paths, which feed `CacheDiscovery.offer`.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { DiscoveryStatusInfo } from "@melon/rpc-protocol";
import { join } from "node:path";
import { logWarn } from "../log.js";
import { LEASE_REFRESH_MS, checkLease, signLease, type EndpointState, type SignedServerEndpoint } from "./endpoint.js";

export interface DiscoveryProvider {
  readonly name: string;
  resolve(serverId: string): Promise<SignedServerEndpoint | null>;
  subscribe?(serverId: string, onChange: (lease: SignedServerEndpoint) => void): Promise<() => void>;
}

/** Where a server's lease goes when it changes. */
export interface LeaseSink {
  readonly name: string;
  publish(lease: SignedServerEndpoint): Promise<void>;
  unpublish(serverId: string): Promise<void>;
}

// ── server side ──────────────────────────────────────────────────────────────────────────────────

export type SinkState = "idle" | "ok" | "retrying" | "rejected";
export interface SinkStatus {
  state: SinkState;
  lastPublished?: { generation: number; issuedAt: number; at: number; empty?: boolean };
  lastError?: { message: string; at: number; code?: string };
  nextRetryAt?: number;
  failures: number;
}
interface SinkSlot extends SinkStatus {
  timer: NodeJS.Timeout | null;
  /** The sink holds a lease of ours (so a server whose transports were all turned off unpublishes it). */
  published: boolean;
  /** Already jumped the generation once for a `409 stale` from this sink. */
  bumped: boolean;
}

/** A sink's error that retrying won't fix: the credential (or the registration behind it) is gone. */
const isRejection = (e: unknown): boolean => {
  const c = (e as { code?: string })?.code;
  return c === "unauthenticated" || c === "permission_denied" || c === "not_found";
};
const isStale = (e: unknown): boolean => (e as { code?: string })?.code === "conflict";

/**
 * Signs this server's lease and keeps every sink up to date: immediately on a change, every 30 minutes (fresh expiry),
 * and — when a sink fails — again with exponential backoff and jitter instead of waiting for the next refresh. A sink
 * that rejects the credential is marked `rejected` (retried only at the 30-minute refresh) until it is replaced.
 *
 * An empty address set (the tunnel is restarting) is never published: the sink keeps the last good lease, which the
 * new tunnel's lease (a higher generation) replaces as soon as it is up. Only when every transport is turned off
 * (`wantsAddresses() === false`) is the lease taken down, so clients aren't sent to an address that is gone for good.
 */
export class LeasePublisher {
  private timer: NodeJS.Timeout | null = null;
  private last: SignedServerEndpoint | null = null;
  private sinks = new Map<LeaseSink, SinkSlot>();
  private inflight: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(
    private readonly o: {
      serverId: string;
      sign: (m: string) => string;
      state: () => EndpointState;
      /** False when no transport is meant to be on (tunnel and direct both off): an empty set then unpublishes. */
      wantsAddresses?: () => boolean;
      /** Jump the persisted generation (a sink answered `409 stale`). */
      bumpGeneration?: () => void;
      /** Any sink's status changed. */
      onStatus?: (sink: LeaseSink, s: SinkStatus) => void;
      retryBaseMs?: number;
      retryMaxMs?: number;
      refreshMs?: number;
    },
  ) {}

  /** The newest lease (signed now if none yet). Also what `remote.endpoint` answers over an existing session. */
  current(): SignedServerEndpoint {
    const s = this.o.state();
    if (!this.last || this.last.generation !== s.generation || canonUrls(this.last.urls) !== canonUrls(s.urls) || this.last.expiresAt - Date.now() < LEASE_REFRESH_MS)
      this.last = signLease(this.o.sign, this.o.serverId, s.generation, s.urls);
    return this.last;
  }

  addSink(s: LeaseSink): void {
    if (this.disposed) return;
    this.sinks.set(s, { state: "idle", failures: 0, timer: null, published: false, bumped: false });
    this.deliver(s);
    this.timer ??= setInterval(() => {
      this.last = null; // re-sign: refresh the lease's expiry
      this.push(true);
    }, this.o.refreshMs ?? LEASE_REFRESH_MS);
    this.timer.unref?.();
  }

  async removeSink(s: LeaseSink, unpublish = true): Promise<void> {
    const slot = this.sinks.get(s);
    if (slot?.timer) clearTimeout(slot.timer);
    this.sinks.delete(s);
    if (unpublish) await s.unpublish(this.o.serverId).catch((e) => logWarn("discovery", `unpublish via ${s.name} failed`, e));
    if (!this.sinks.size && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  get sinkNames(): string[] {
    return [...this.sinks.keys()].map((s) => s.name);
  }

  status(s: LeaseSink): SinkStatus | null {
    const x = this.sinks.get(s);
    if (!x) return null;
    const { timer: _t, published: _p, bumped: _b, ...st } = x;
    return { ...st };
  }

  /** Call when the URL set changed (new tunnel host name, tunnel gone, LAN change). */
  changed(): void {
    this.last = null;
    this.push(false);
  }

  /** Re-sign and deliver the current lease to every sink now, even unchanged (a client found the server hard to reach). */
  republish(): void {
    this.last = null;
    this.push(true);
  }

  /** Deliver the current lease to every sink now (pending retries are folded into this attempt). */
  private push(includeRejected: boolean): void {
    for (const [s, slot] of this.sinks) if (includeRejected || slot.state !== "rejected") this.deliver(s);
  }

  private deliver(s: LeaseSink): void {
    const slot = this.sinks.get(s);
    if (!slot || this.disposed) return;
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = null;
    slot.nextRetryAt = undefined;
    this.inflight = this.inflight.then(() => this.deliverNow(s)).catch((e) => logWarn("discovery", "lease delivery", e));
  }

  private async deliverNow(s: LeaseSink): Promise<void> {
    const slot = this.sinks.get(s);
    if (!slot || this.disposed) return;
    const lease = this.current();
    if (!lease.urls.length) {
      // Nothing to offer right now. While a transport is meant to be on, keep the sink's last good lease (the next one
      // supersedes it); with every transport off, take it down.
      if (this.o.wantsAddresses?.() === false && slot.published) {
        try {
          await s.unpublish(this.o.serverId);
          slot.published = false;
          slot.lastPublished = { generation: lease.generation, issuedAt: lease.issuedAt, at: Date.now(), empty: true };
          this.ok(s, slot);
        } catch (e) {
          this.failed(s, slot, e);
        }
      }
      return;
    }
    try {
      await s.publish(lease);
      slot.published = true;
      slot.lastPublished = { generation: lease.generation, issuedAt: lease.issuedAt, at: Date.now() };
      this.ok(s, slot);
    } catch (e) {
      if (isStale(e) && !slot.bumped && this.o.bumpGeneration) {
        // The sink holds a newer lease than we remember (restored state): jump past it once and publish again.
        slot.bumped = true;
        logWarn("discovery", `${s.name} holds a newer lease than this server remembers; moving the generation forward`);
        this.o.bumpGeneration();
        this.last = null;
        return this.deliverNow(s);
      }
      this.failed(s, slot, e);
    }
  }

  private ok(s: LeaseSink, slot: SinkSlot): void {
    slot.failures = 0;
    slot.state = "ok";
    slot.lastError = undefined;
    slot.nextRetryAt = undefined;
    this.o.onStatus?.(s, this.status(s)!);
  }

  private failed(s: LeaseSink, slot: SinkSlot, e: unknown): void {
    const err = e as { message?: string; code?: string; details?: { retryAfterMs?: number } };
    slot.lastError = { message: String(err?.message ?? e), at: Date.now(), ...(err?.code ? { code: err.code } : {}) };
    slot.failures++;
    if (isRejection(e)) {
      // A credential the cloud no longer accepts: retrying won't help until a device links this server again (the
      // 30-minute refresh still tries once, in case the cloud only had a bad moment).
      if (slot.state !== "rejected") logWarn("discovery", `${s.name} rejected this server's credential: ${slot.lastError.message}`);
      slot.state = "rejected";
      slot.nextRetryAt = undefined;
    } else {
      const base = this.o.retryBaseMs ?? 2000;
      const max = this.o.retryMaxMs ?? 5 * 60_000;
      const exp = Math.min(max, base * 2 ** Math.min(slot.failures - 1, 16));
      const delay = Math.max(err?.details?.retryAfterMs ?? 0, Math.round(exp / 2 + Math.random() * (exp / 2)));
      if (slot.failures === 1 || slot.failures % 5 === 0) logWarn("discovery", `publishing via ${s.name} failed (attempt ${slot.failures}; again in ${Math.round(delay / 1000)} s)`, e);
      slot.state = "retrying";
      slot.nextRetryAt = Date.now() + delay;
      slot.timer = setTimeout(() => {
        slot.timer = null;
        this.deliver(s);
      }, delay);
      slot.timer.unref?.();
    }
    this.o.onStatus?.(s, this.status(s)!);
  }

  /** Wait for the deliveries queued so far (tests, shutdown). */
  async settled(): Promise<void> {
    let p: Promise<void>;
    do {
      p = this.inflight;
      await p;
    } while (p !== this.inflight);
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const slot of this.sinks.values()) if (slot.timer) clearTimeout(slot.timer);
    this.sinks.clear();
  }
}

const canonUrls = (u: { url: string }[]): string => u.map((x) => x.url).join("|");

/** Identifies a lease key in a status answer without revealing it. */
export const leaseKeyId = (k: string): string => createHash("sha256").update(`melon-lease-key-id/1\n${k}`).digest("hex").slice(0, 16);

/**
 * Does a server need linking (again) to this account? Not linked, linked to another cloud or account, its credential
 * rejected, or publishing with another lease key (or unsealed) while the account's key is known.
 */
export function needsCloudLink(st: DiscoveryStatusInfo | null, want: { url: string; account: string; leaseKey?: string }): boolean {
  const c = st?.cloud;
  if (!c || st!.state === "rejected") return true;
  if (c.url.replace(/\/$/, "") !== want.url.replace(/\/$/, "") || c.account !== want.account) return true;
  return !!want.leaseKey && c.leaseKeyId !== leaseKeyId(want.leaseKey);
}

// ── client side ──────────────────────────────────────────────────────────────────────────────────

interface CacheEntry {
  edPub: string;
  lease: SignedServerEndpoint;
}

/**
 * The client's own memory of every server's newest valid lease (`<home>/environment/endpoints.json`). Offers from any
 * source (cloud, QR, a pasted link, a peer) go through `offer`, which keeps only verified, newer leases.
 */
export class CacheDiscovery implements DiscoveryProvider {
  readonly name = "cache";
  private map: Record<string, CacheEntry> = {};
  private listeners = new Map<string, Set<(l: SignedServerEndpoint) => void>>();
  private file: string;

  /** The per-server lease key, when the account keyring is known: sealed leases verify only with it. */
  leaseKeyFor: ((serverId: string) => Buffer | null) | null = null;

  constructor(home: string) {
    this.file = join(home, "environment", "endpoints.json");
    try {
      if (existsSync(this.file)) this.map = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      this.map = {};
    }
  }

  async resolve(serverId: string): Promise<SignedServerEndpoint | null> {
    return this.map[serverId]?.lease ?? null;
  }

  /** The newest lease we hold, even an expired one (its URLs are still worth a try; Noise authenticates). */
  newest(serverId: string): SignedServerEndpoint | null {
    return this.map[serverId]?.lease ?? null;
  }

  /** Accept a lease if it verifies against `edPub` and is newer than what we have. Returns why not, otherwise null. */
  offer(edPub: string, lease: unknown, now = Date.now()): string | null {
    const l = lease as SignedServerEndpoint;
    const have = l && typeof l.serverId === "string" ? this.map[l.serverId] : undefined;
    const key = l && typeof l.serverId === "string" ? (this.leaseKeyFor?.(l.serverId) ?? null) : null;
    const chk = checkLease(lease, edPub, have ? { generation: have.lease.generation, issuedAt: have.lease.issuedAt } : undefined, now, key);
    if (!chk.ok) return chk.reason;
    this.map[l.serverId] = { edPub, lease: l };
    this.save();
    for (const fn of this.listeners.get(l.serverId) ?? []) fn(l);
    return null;
  }

  forget(serverId: string): void {
    delete this.map[serverId];
    this.save();
  }

  async subscribe(serverId: string, onChange: (l: SignedServerEndpoint) => void): Promise<() => void> {
    const set = this.listeners.get(serverId) ?? new Set();
    set.add(onChange);
    this.listeners.set(serverId, set);
    return () => set.delete(onChange);
  }

  private save(): void {
    try {
      mkdirSync(join(this.file, ".."), { recursive: true, mode: 0o700 });
      writeFileSync(`${this.file}.tmp`, JSON.stringify(this.map), { mode: 0o600 });
      renameSync(`${this.file}.tmp`, this.file);
    } catch (e) {
      logWarn("discovery", "couldn't save endpoint cache", e);
    }
  }
}
