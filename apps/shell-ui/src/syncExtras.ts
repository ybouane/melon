/**
 * The account sync's extras on Windows and Linux (macOS Cloud/SyncExtras.swift): recent history, each profile's Web Store
 * extensions and saved passwords, and this computer in the account's device directory. The engine reads and writes the
 * profiles (`sync.*` bridge commands); the Core seals and merges the records (core/src/cloud/extras.ts).
 *
 * Only profiles of Spaces that sync take part: a Space switched off keeps its passwords, extensions and visits to itself.
 */
import type { Host, SyncLogin, SyncVisit } from "@melon/bridge";
import { callCore } from "./core.js";
import { onLinux } from "./os.js";
import type { Space } from "./spaces.js";

/** What the Core's `cloud.snapshot` takes for the extras (natural keys; see core/src/cloud/host.ts). */
export interface ExtrasSnapshot {
  history?: Record<string, object>;
  extensions?: Record<string, object>;
  passwords?: Record<string, object>;
  prefs?: Record<string, object>;
  excludedProfiles: string[];
}

export interface ExtrasChange {
  collection: string;
  id: string;
  data: Record<string, unknown> | null;
  previous?: Record<string, unknown>;
}

const HISTORY_DAYS = 30;
const HISTORY_MAX = 500;
const REFRESH_MS = 60_000;
const str = (v: unknown) => (typeof v === "string" ? v : "");

/** The profile a Space uses (its own unless it shares another). */
export const profileOf = (s: Space) => s.profileId || s.id;

export class SyncExtras {
  private history = new Map<string, readonly SyncVisit[]>();
  private passwords = new Map<string, readonly SyncLogin[]>();
  private extensions = new Map<string, readonly { id: string; name: string }[]>();
  /** The profiles asked for at the last refresh (a collection is ready once all of them answered). */
  private wanted: string[] = [];
  private lastAsk = 0;
  private device: { id: string; name: string; serverId: string; home: string } | null = null;
  private deviceAt = 0;
  private signature = "";
  private stop: (() => void) | null = null;

  constructor(
    private readonly host: Host,
    private readonly changed: () => void,
  ) {}

  start(): void {
    this.stop = this.host.listen((e) => {
      if (e.type === "sync.history") this.set(this.history, e.profile, e.items);
      else if (e.type === "sync.passwords") this.set(this.passwords, e.profile, e.items);
      else if (e.type === "sync.extensions") this.set(this.extensions, e.profile, e.items);
    });
  }
  dispose(): void {
    this.stop?.();
    this.stop = null;
  }
  private set<T>(map: Map<string, readonly T[]>, profile: string, items: readonly T[]): void {
    map.set(profile, items);
    const now = this.sig();
    if (now !== this.signature) {
      this.signature = now;
      this.changed();
    }
  }
  private sig(): string {
    return JSON.stringify([this.wanted.map((p) => [p, this.history.get(p), this.passwords.get(p), this.extensions.get(p)])]);
  }

  /** Ask the engine again (at most once a minute unless `force`): Chrome's stores have no change feed to listen to. */
  refresh(spaces: readonly Space[], force = false): void {
    const synced = spaces.filter((s) => s.sync?.enabled !== false);
    const profiles = [...new Set(synced.map(profileOf))].sort();
    const same = JSON.stringify(profiles) === JSON.stringify(this.wanted);
    this.wanted = profiles;
    if (!force && same && Date.now() - this.lastAsk < REFRESH_MS) return;
    this.lastAsk = Date.now();
    for (const p of profiles) {
      this.host.send({ type: "sync.history.export", profile: p, max: HISTORY_MAX, days: HISTORY_DAYS });
      this.host.send({ type: "sync.passwords.export", profile: p });
      this.host.send({ type: "sync.extensions.list", profile: p });
    }
    void this.readDevice();
  }
  /** Read the stores again on the next poll (a record was just written into one). */
  soon(): void {
    this.lastAsk = 0;
  }

  /** This computer for the account's device directory (a `prefs` record; the others offer "a folder on <this computer>"). */
  private async readDevice(): Promise<void> {
    if (this.device && Date.now() - this.deviceAt < 10 * 60_000) return;
    try {
      const info = await callCore<{ home?: string; hostname?: string; serverId?: string; environmentId?: string }>(this.host, "remote.info", {}, 8000);
      const status = await callCore<{ deviceId?: string | null }>(this.host, "cloud.status", {}, 5000);
      const serverId = info.serverId ?? info.environmentId;
      if (status.deviceId && serverId?.startsWith("ms2_")) {
        this.device = { id: status.deviceId, name: info.hostname || (onLinux ? "Linux computer" : "Windows computer"), serverId, home: info.home ?? "" };
        this.deviceAt = Date.now();
        this.changed();
      }
    } catch {
      // The Core isn't up yet; tried again at the next refresh.
    }
  }

  /** The extras the Core diffs against what the account holds; a collection not read yet is left out (never read as deleted). */
  snapshot(spaces: readonly Space[]): ExtrasSnapshot {
    const synced = new Set(spaces.filter((s) => s.sync?.enabled !== false).map(profileOf));
    const all = new Set(spaces.map(profileOf));
    const out: ExtrasSnapshot = { excludedProfiles: [...all].filter((p) => !synced.has(p)) };
    const profiles = this.wanted.filter((p) => synced.has(p));
    const ready = <T,>(m: Map<string, T>) => profiles.length > 0 && profiles.every((p) => m.has(p));
    if (ready(this.history)) {
      const merged = new Map<string, SyncVisit>();
      for (const p of profiles)
        for (const v of this.history.get(p) ?? []) {
          const had = merged.get(v.url);
          if (!had) merged.set(v.url, { ...v });
          else merged.set(v.url, { url: v.url, title: v.date >= had.date ? v.title || had.title : had.title, date: Math.max(v.date, had.date), visits: (had.visits ?? 0) + (v.visits ?? 0) });
        }
      const top = [...merged.values()].sort((a, b) => b.date - a.date).slice(0, HISTORY_MAX);
      out.history = Object.fromEntries(top.map((v) => [v.url, { url: v.url, title: v.title || v.url, date: v.date, ...(v.visits ? { visits: v.visits } : {}) }]));
    }
    if (ready(this.extensions)) {
      out.extensions = {};
      for (const p of profiles) for (const x of this.extensions.get(p) ?? []) out.extensions[`${p}:${x.id}`] = { profileId: p, extId: x.id, name: x.name };
    }
    if (ready(this.passwords)) {
      out.passwords = {};
      for (const p of profiles)
        for (const l of this.passwords.get(p) ?? []) out.passwords[`${p}\n${l.origin}\n${l.username}`] = { profileId: p, origin: l.origin, username: l.username, password: l.password, blocked: l.blocked };
    }
    if (this.device) {
      const d = this.device;
      out.prefs = { [`melon.device/${d.id}`]: { key: `melon.device/${d.id}`, deviceId: d.id, name: d.name, serverId: d.serverId, ...(d.home ? { home: d.home } : {}), platform: onLinux ? "linux" : "windows" } };
    }
    return out;
  }

  /** Other devices' changes, written into the profiles (history into each syncing profile; the rest into the one named). */
  apply(changes: readonly ExtrasChange[], spaces: readonly Space[]): void {
    const synced = [...new Set(spaces.filter((s) => s.sync?.enabled !== false).map(profileOf))];
    const visits = changes.filter((c) => c.collection === "history" && c.data).map((c) => c.data as unknown as SyncVisit);
    if (visits.length) for (const p of synced) this.host.send({ type: "sync.history.import", profile: p, items: visits });
    const have = (p: string, id: string) => this.extensions.get(p)?.some((x) => x.id === id);
    const login = (d: Record<string, unknown>): SyncLogin => ({ origin: str(d.origin), username: str(d.username), password: str(d.password), blocked: d.blocked === true });
    const installing = new Set<string>();
    for (const c of changes) {
      const d = c.data ?? c.previous;
      const profile = str(d?.profileId);
      if (!d || !profile || !synced.includes(profile)) continue; // a profile this computer has no Space for, or doesn't sync
      if (c.collection === "extensions") {
        const id = str(d.extId);
        if (!id) continue;
        if (c.data && !have(profile, id) && !installing.has(`${profile}:${id}`)) {
          installing.add(`${profile}:${id}`);
          this.host.send({ type: "sync.extension.install", profile, id });
        } else if (!c.data && have(profile, id)) this.host.send({ type: "sync.extension.remove", profile, id });
      } else if (c.collection === "passwords") {
        this.host.send({ type: c.data ? "sync.passwords.import" : "sync.passwords.remove", profile, items: [login(d)] });
      }
    }
    if (changes.some((c) => c.collection === "passwords" || c.collection === "extensions" || c.collection === "history")) this.soon();
  }
}
