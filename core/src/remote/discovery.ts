/**
 * Discovery (docs/REMOTE-PROTOCOL.md §7): where is server X right now? A replaceable layer, separate from transport and
 * from authentication. Every answer is a server-signed lease that the client checks against the PINNED key before using
 * it, so a provider can at worst withhold an address.
 *
 * Server side: `LeasePublisher` signs the current URL set and hands it to a sink (Melon Cloud for official builds with a
 * synced Space; nothing for self-built ones), immediately on change and every 30 minutes.
 * Client side: `DiscoveryProvider`s — `CacheDiscovery` (always), `CloudDiscovery` (official builds), and the manual /
 * peer paths, which feed `CacheDiscovery.offer`.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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

export class LeasePublisher {
  private timer: NodeJS.Timeout | null = null;
  private last: SignedServerEndpoint | null = null;
  private sinks = new Set<LeaseSink>();
  private inflight: Promise<void> = Promise.resolve();

  constructor(
    private readonly o: {
      serverId: string;
      sign: (m: string) => string;
      state: () => EndpointState;
    },
  ) {}

  /** The newest lease (signed now if none yet). Also what `remote.endpoint` answers over an existing session. */
  current(): SignedServerEndpoint {
    const s = this.o.state();
    if (!this.last || this.last.generation !== s.generation || this.last.expiresAt - Date.now() < LEASE_REFRESH_MS)
      this.last = signLease(this.o.sign, this.o.serverId, s.generation, s.urls);
    return this.last;
  }

  addSink(s: LeaseSink): void {
    this.sinks.add(s);
    this.push();
    this.timer ??= setInterval(() => {
      this.last = null; // re-sign: refresh the lease's expiry
      this.push();
    }, LEASE_REFRESH_MS);
    this.timer.unref?.();
  }

  async removeSink(s: LeaseSink, unpublish = true): Promise<void> {
    this.sinks.delete(s);
    if (unpublish) await s.unpublish(this.o.serverId).catch((e) => logWarn("discovery", `unpublish via ${s.name} failed`, e));
    if (!this.sinks.size && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  get sinkNames(): string[] {
    return [...this.sinks].map((s) => s.name);
  }

  /** Call when the URL set changed (new tunnel host name, LAN change). */
  changed(): void {
    this.last = null;
    this.push();
  }

  private push(): void {
    if (!this.sinks.size) return;
    const lease = this.current();
    if (!lease.urls.length) return;
    this.inflight = this.inflight.then(async () => {
      for (const s of this.sinks) await s.publish(lease).catch((e) => logWarn("discovery", `publishing via ${s.name} failed`, e));
    });
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.sinks.clear();
  }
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
