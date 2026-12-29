/**
 * The account sync's extras on Windows and Linux (macOS Cloud/SyncExtras.swift): recent history, each profile's Web Store
 * extensions and saved passwords, and this computer in the account's device directory. The engine reads and writes the
 * profiles (`sync.*` bridge commands); the Core seals and merges the records (core/src/cloud/extras.ts).
 *
 * Only profiles of Spaces that sync take part: a Space switched off keeps its passwords, extensions and visits to itself.
 * History is one record per profile and URL, and comes in only to the profile it names.
 *
 * Every device's Default profile has an id of its own, so records name it "default" (as macOS and iOS do); other
 * profiles keep their id, which is the Space's for a Space with its own profile.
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

const DEFAULT_PROFILE = "default";

/** An extension another device added, waiting for the person here (usePrompts listens for `SYNC_EXTENSION_EVENT`). */
export interface SyncedExtensionAsk {
  profile: string;
  id: string;
  name: string;
}
export const SYNC_EXTENSION_EVENT = "melon:sync-extension";
const ASKS = "melon.sync.extensionAsks";
const DECLINED = "melon.sync.declinedExtensions";
const askKey = (a: { profile: string; id: string }) => `${a.profile}:${a.id}`;
function stored<T>(key: string): T[] {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? "[]") as unknown;
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}
const store = (key: string, v: unknown[]) => localStorage.setItem(key, JSON.stringify(v));

/** Questions not answered yet (kept across restarts: the change that brought them is already acknowledged). */
export const pendingExtensionAsks = (): SyncedExtensionAsk[] => stored<SyncedExtensionAsk>(ASKS);

export function answerExtensionAsk(host: Host, a: SyncedExtensionAsk, accept: boolean): void {
  store(ASKS, pendingExtensionAsks().filter((x) => askKey(x) !== askKey(a)));
  if (accept) host.send({ type: "sync.extension.install", profile: a.profile, id: a.id });
  // Declined here only: it is never reported as removed, so other devices keep it.
  else store(DECLINED, [...stored<string>(DECLINED).filter((k) => k !== askKey(a)), askKey(a)].slice(-500));
}

function askToInstall(a: SyncedExtensionAsk): void {
  if (stored<string>(DECLINED).includes(askKey(a))) return;
  const asks = pendingExtensionAsks();
  if (!asks.some((x) => askKey(x) === askKey(a))) store(ASKS, [...asks, a]);
  window.dispatchEvent(new CustomEvent(SYNC_EXTENSION_EVENT));
}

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
  /** This device's Default profile (null until the Core answers: passwords and extensions wait for it). */
  private defaultId: string | null = null;
  private waiting: [readonly ExtrasChange[], readonly Space[]][] = [];
  /** Visits of a profile no Space here uses yet (its Space may still be arriving). */
  private early = new Map<string, SyncVisit[]>();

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

  private wire = (p: string) => (p === this.defaultId ? DEFAULT_PROFILE : p);
  private local = (p: string) => (p === DEFAULT_PROFILE ? (this.defaultId ?? p) : p);

  private async readDefaultProfile(): Promise<void> {
    if (this.defaultId) return;
    try {
      const list = await callCore<{ id: string; name: string }[]>(this.host, "profiles.list", {}, 4000);
      const id = (list.find((p) => p.name === "Default") ?? list[0])?.id;
      if (!id || this.defaultId) return;
      this.defaultId = id;
      for (const [changes, spaces] of this.waiting.splice(0)) this.apply(changes, spaces);
      this.changed();
    } catch {
      // The Core isn't up yet; asked again at the next refresh.
    }
  }

  /** Ask the engine again (at most once a minute unless `force`): Chrome's stores have no change feed to listen to. */
  refresh(spaces: readonly Space[], force = false): void {
    void this.readDefaultProfile();
    for (const [profile, visits] of this.early) {
      if (!spaces.some((s) => profileOf(s) === profile)) continue;
      this.early.delete(profile);
      this.importVisits(profile, visits, spaces);
    }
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
    const out: ExtrasSnapshot = { excludedProfiles: [...all].filter((p) => !synced.has(p)).map(this.wire) };
    const profiles = this.wanted.filter((p) => synced.has(p));
    const ready = <T,>(m: Map<string, T>) => profiles.length > 0 && profiles.every((p) => m.has(p));
    if (this.defaultId && ready(this.history)) {
      const all = profiles.flatMap((p) => (this.history.get(p) ?? []).map((v) => ({ wire: this.wire(p), v })));
      const top = all.sort((a, b) => b.v.date - a.v.date).slice(0, HISTORY_MAX);
      out.history = Object.fromEntries(
        top.map(({ wire, v }) => [`${wire}\n${v.url}`, { profileId: wire, url: v.url, title: v.title || v.url, date: v.date, ...(v.visits ? { visits: v.visits } : {}) }]),
      );
    }
    if (this.defaultId && ready(this.extensions)) {
      out.extensions = {};
      for (const p of profiles)
        for (const x of this.extensions.get(p) ?? []) out.extensions[`${this.wire(p)}:${x.id}`] = { profileId: this.wire(p), extId: x.id, name: x.name };
    }
    if (this.defaultId && ready(this.passwords)) {
      out.passwords = {};
      for (const p of profiles)
        for (const l of this.passwords.get(p) ?? [])
          out.passwords[`${this.wire(p)}\n${l.origin}\n${l.username}`] = { profileId: this.wire(p), origin: l.origin, username: l.username, password: l.password, blocked: l.blocked };
    }
    if (this.device) {
      const d = this.device;
      out.prefs = { [`melon.device/${d.id}`]: { key: `melon.device/${d.id}`, deviceId: d.id, name: d.name, serverId: d.serverId, ...(d.home ? { home: d.home } : {}), platform: onLinux ? "linux" : "windows" } };
    }
    return out;
  }

  private importVisits(profile: string, items: SyncVisit[], spaces: readonly Space[]): void {
    const users = spaces.filter((s) => profileOf(s) === profile);
    // A profile only Spaces with sync off use takes nothing in.
    if (users.length && users.every((s) => s.sync?.enabled === false)) return;
    if (!users.length && profile !== this.defaultId) this.early.set(profile, [...(this.early.get(profile) ?? []), ...items].slice(-HISTORY_MAX));
    else this.host.send({ type: "sync.history.import", profile, items });
  }

  /** Other devices' changes, written into the profiles they name (history from before that: into each syncing profile). */
  apply(changes: readonly ExtrasChange[], spaces: readonly Space[]): void {
    // What names a profile waits for the Default profile's id.
    const named = (c: ExtrasChange) => c.collection !== "history" || !!c.data?.profileId;
    if (!this.defaultId && changes.some(named)) {
      this.waiting.push([changes.filter(named), spaces]);
      changes = changes.filter((c) => !named(c));
      void this.readDefaultProfile();
    }
    const synced = [...new Set(spaces.filter((s) => s.sync?.enabled !== false).map(profileOf))];
    // Web addresses only: another device doesn't get to put a file: or chrome: address into this one's history.
    const visits = changes.filter((c) => c.collection === "history" && /^https?:\/\//i.test(str(c.data?.url)));
    const byProfile = new Map<string, SyncVisit[]>();
    for (const c of visits) {
      const profile = this.local(str(c.data?.profileId));
      for (const p of profile ? [profile] : synced) byProfile.set(p, [...(byProfile.get(p) ?? []), c.data as unknown as SyncVisit]);
    }
    for (const [profile, items] of byProfile) this.importVisits(profile, items, spaces);
    const have = (p: string, id: string) => this.extensions.get(p)?.some((x) => x.id === id);
    const login = (d: Record<string, unknown>): SyncLogin => ({ origin: str(d.origin), username: str(d.username), password: str(d.password), blocked: d.blocked === true });
    const installing = new Set<string>();
    for (const c of changes) {
      const d = c.data ?? c.previous;
      const profile = this.local(str(d?.profileId));
      if (!d || !profile || !synced.includes(profile)) continue; // a profile this computer has no Space for, or doesn't sync
      if (c.collection === "extensions") {
        const id = str(d.extId);
        if (!id) continue;
        if (c.data && !have(profile, id) && !installing.has(`${profile}:${id}`)) {
          installing.add(`${profile}:${id}`);
          askToInstall({ profile, id, name: str(d.name) || id });
        } else if (!c.data && have(profile, id)) this.host.send({ type: "sync.extension.remove", profile, id });
      } else if (c.collection === "passwords") {
        this.host.send({ type: c.data ? "sync.passwords.import" : "sync.passwords.remove", profile, items: [login(d)] });
      }
    }
    if (changes.some((c) => c.collection === "passwords" || c.collection === "extensions" || c.collection === "history")) this.soon();
  }
}
