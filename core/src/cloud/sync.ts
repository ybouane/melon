/**
 * The sync engine (docs/MELON-CLOUD.md, docs/CLOUD-CORE.md), ported from the macOS client (Cloud/CloudSync.swift) and made
 * model-agnostic through `SyncHost` (host.ts).
 *
 * Every Space, folder, web tab, tool tab and split layout is one record (`<collection>/<id>`). Local changes are found by
 * diffing the host's snapshot against `base`, the last state both sides agreed on, stamped with a hybrid logical clock and
 * queued in an outbox kept on disk (`<home>/cloud/state.json`), so edits made offline, or before a crash, are pushed when the
 * network is back. The service keeps whichever write has the later clock (last writer wins per record); other devices hear
 * about it over the live WebSocket and pull it. A delete is a tombstone. Records are sealed with the account key
 * (SYNC-E2E §2): nothing is pushed or applied until this device holds it.
 */
import type WebSocket from "ws";
import type { CloudAccount } from "./account.js";
import type { CloudClient } from "./client.js";
import { CloudError } from "./errors.js";
import { hlcDevice, observe, tick } from "./hlc.js";
import { EXTRA_COLLECTIONS, isExtraCollection, isSyncCollection, type ExtraCollection, type RemoteChange, type RecordData, type SyncCollection, type SyncHost, type SyncSnapshot, SYNC_COLLECTIONS } from "./host.js";
import { normalize, type BrowserRows, type Rows, type Seen } from "./records.js";
import { DEVICE_KEY_PREFIX, HISTORY_MAX, historyCutoff, historyToWrite, profileOfRecord, recordIdFor, storedForm } from "./extras.js";
import type { CloudStore } from "./store.js";
import type { CloudVault } from "./vault.js";
import { logWarn } from "../log.js";
import { canon } from "../secure/session.js";
import { checkRecordProof, isSealed, openRecord, recordProof, sealRecord, type Keyring, type SealedRecord } from "../secure/vault.js";

interface Rec {
  data: string | null;
  hlc: string;
}
interface PendingChange {
  data: string | null;
  /** The agreed text before this change, kept for a Space, a tab and a deleted extension or password. */
  previous?: string;
  hlc: string;
  deviceId: string;
}
export interface SyncState {
  accountId: string | null;
  cursor: number;
  /** "collection/id" → the last agreed value (data null = deleted). */
  base: Record<string, Rec>;
  /** Local writes not yet acknowledged by the service. */
  outbox: Record<string, Rec>;
  clockMs: number;
  clockCounter: number;
  /** The collections the service accepts (from its last pull). */
  collections?: string[];
  /** The epoch each record's copy on the service is sealed under (re-encrypted gradually after a rotation). */
  epochs?: Record<string, number>;
  /** Set when this device just got the keyring of an account it didn't sync with yet: the next round pulls first. */
  rebasePull?: boolean;
  /** Remote changes taken into `base` that the host hasn't acknowledged applying yet. */
  pending?: Record<string, PendingChange>;
  /** Sync switched off by the person (kept across restarts). */
  paused?: boolean;
  /** Tool tab records this device has had as tabs: closing one here deletes it, whoever wrote it. */
  shown?: string[];
  /** The host window's run and the newest save of it seen (host.ts `saved`). */
  window?: { id: string; rev: number };
  /** Spaces just switched off for sync (`stopSpace`), until the shell's snapshots say so themselves. */
  stopped?: string[];
  /** Shares still to be stopped on the service (shares.ts): "keep" leaves the copies, "remove" deletes them. */
  shareOps?: Record<string, "keep" | "remove">;
  /** Deletions no key holder vouched for, not yet applied: a few are at the end of the pull, a mass of them waits for the person. */
  held?: Record<string, { hlc: string; deviceId: string }>;
  /** `held` is large enough that the person is being asked. */
  holding?: boolean;
  /** Writes the service refused for now (clock, quota): queued again, with a new clock, at the next round. */
  refused?: Record<string, Rec & { error: string }>;
}
/** What a mass deletion is measured over, and when it is one. */
const GUARDED = new Set(["tabs", "folders", "spaces", "tooltabs", "passwords", "extensions"]);
const HOLD_COUNT = 20;
const HOLD_SHARE = 0.3;
const freshState = (accountId: string | null = null): SyncState => ({ accountId, cursor: 0, base: {}, outbox: {}, clockMs: 0, clockCounter: 0 });

export type SyncStatusName = "off" | "syncing" | "synced" | "offline" | "failed" | "locked" | "paused";
export interface SyncStatus {
  state: SyncStatusName;
  lastSyncedAt: number | null;
  message: string | null;
  outbox: number;
  pending: number;
  live: boolean;
  /** Deletions from another device waiting for the person's answer (0: none). */
  heldDeletes: number;
}

export interface SyncOptions {
  /** Periodic pull when nothing was pushed to us (default 60 s). */
  pollMs?: number;
  /** Debounce of `syncSoon` (default 300 ms). */
  debounceMs?: number;
  /** First retry delay after a failed or offline round (default 5 s, doubling up to 2 min). */
  retryMs?: number;
  /** Ping of the live connection (default 30 s). */
  heartbeatMs?: number;
}

const MAX_PUSH = 500;
/** A push body's records stay around this size (the service takes 36 MB; smaller requests survive slow links). */
const MAX_PUSH_BYTES = 1_500_000;
const PULL_OVERLAP = 25;
/** In bytes: what still seals within the service's limit per record (secure/vault.ts PAD_MAX). */
const MAX_DATA = 48_000;
const size = (s: string): number => Buffer.byteLength(s);
const split = (key: string): [string, string] => {
  const i = key.indexOf("/");
  return [key.slice(0, i), key.slice(i + 1)];
};
/** A Space record's "Available on all my devices". */
const accountOf = (d: RecordData | null): unknown => (d?.access as { account?: unknown } | undefined)?.account;

const parse = (s: string | null | undefined): RecordData | null => {
  if (!s) return null;
  try {
    const v = JSON.parse(s) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as RecordData) : null;
  } catch {
    return null;
  }
};

export class CloudSync {
  private state: SyncState = freshState();
  private loaded = false;
  private current = new Map<string, string>();
  private snapshotCollections = new Set<string>();
  private excluded = new Set<string>();
  /** Profiles whose Spaces are all switched off for sync: their passwords and extensions neither leave nor arrive. */
  private excludedProfiles = new Set<string>();
  /** The extras (history, extensions, passwords, device directory) as the host last handed them over, by natural key. */
  private extraNatural = new Map<ExtraCollection, Map<string, RecordData>>();
  /** Extras records this device has had this run: only those can be sent as deleted. */
  private seen = new Set<string>();
  /** The extras records as they looked at the last scan (a password's full text: never written to disk). */
  private extraFull = new Map<string, string>();
  private haveSnapshot = false;
  /** Remote changes were taken in since the host's last snapshot: that snapshot predates them, so it isn't diffed (it would
   *  read what the host hasn't applied yet as deleted) until the host sends a new one. */
  private stale = false;
  /** What each record looked like at the last scan, as the shell sent it (this device's own view of it). */
  private lastLocal = new Map<string, string>();
  /** The shell's records of the current snapshot, before `normalize`. */
  private raw = new Map<string, string>();
  /** Per tab and Space record, what this device had at the last snapshot (records.ts). */
  private seenLocal = new Map<string, Seen>();
  /** A pull is going: its pages are handed to the shell together, so a tab never arrives before its Space. */
  private pulling = false;
  /** Records another device just changed, with what this device had then: while it still has exactly that, the difference
   *  from the record is a field the host didn't take in, not an edit (it would make two devices overwrite each other forever). */
  private keptAfterApply = new Map<string, string>();
  private unreadable = new Set<string>();
  /** Run once a round has gone through (shares.ts). */
  afterRound?: () => Promise<void>;
  private running = false;
  /** The round in flight, for a caller that asked for one meanwhile to wait for it. */
  private inflight: Promise<void> | null = null;
  private next: Promise<void> | null = null;
  private legacyMerged = false;
  /** The host's first-run Spaces that are still empty (host.ts). */
  private untouched = new Set<string>();
  private status_: { state: SyncStatusName; lastSyncedAt: number | null; message: string | null } = { state: "off", lastSyncedAt: null, message: null };
  private poll: NodeJS.Timeout | null = null;
  private soon: NodeJS.Timeout | null = null;
  private retry: NodeJS.Timeout | null = null;
  private retryDelay: number;
  private ws: WebSocket | null = null;
  private liveTimer: NodeJS.Timeout | null = null;
  private liveBackoff = 2000;
  private disposed = false;
  private readonly pollMs: number;
  private readonly debounceMs: number;
  private readonly retryMs: number;
  private readonly heartbeatMs: number;

  constructor(
    private readonly client: CloudClient,
    private readonly account: CloudAccount,
    private readonly vault: CloudVault,
    private readonly store: CloudStore,
    private readonly host: SyncHost,
    o: SyncOptions = {},
  ) {
    this.pollMs = o.pollMs ?? 60_000;
    this.debounceMs = o.debounceMs ?? 300;
    this.retryMs = o.retryMs ?? 5000;
    this.heartbeatMs = o.heartbeatMs ?? 30_000;
    this.retryDelay = this.retryMs;
  }

  // ── persistent state ──
  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    const s = this.store.readJson<SyncState>("state.json");
    if (s && typeof s === "object" && s.base && s.outbox) this.state = { ...freshState(), ...s };
  }
  private save(): void {
    try {
      this.store.writeJson("state.json", this.state);
    } catch (e) {
      logWarn("cloud", "couldn't save the sync state", e);
    }
  }
  private get me(): string {
    return this.account.session?.deviceId ?? "local";
  }
  private get keyring(): Keyring | null {
    return this.vault.keyring;
  }
  private get serverCollections(): Set<string> | null {
    return this.state.collections ? new Set(this.state.collections) : null;
  }
  private get paused(): boolean {
    return this.state.paused === true;
  }
  private get active(): boolean {
    return !this.disposed && !this.paused && !!this.account.session && this.client.enabled;
  }

  getStatus(): SyncStatus {
    this.load();
    return {
      state: this.paused && this.account.session ? "paused" : this.status_.state,
      lastSyncedAt: this.status_.lastSyncedAt,
      message: this.status_.message,
      outbox: Object.keys(this.state.outbox).length,
      pending: Object.keys(this.state.pending ?? {}).length,
      live: this.ws?.readyState === 1,
      heldDeletes: this.state.holding ? Object.keys(this.state.held ?? {}).length : 0,
    };
  }
  private setStatus(state: SyncStatusName, message: string | null = null): void {
    this.status_ = { state, lastSyncedAt: state === "synced" ? Date.now() : this.status_.lastSyncedAt, message };
    this.host.statusChanged?.();
  }

  // ── lifecycle ──
  /** A stopped Space switched back on. */
  resumeSpace(spaceId: string): void {
    delete this.state.shareOps?.[spaceId];
    this.load();
    if (!this.state.stopped?.includes(spaceId)) return;
    this.state.stopped = this.state.stopped.filter((id) => id !== spaceId);
    this.save();
  }

  /** Sign-in, sign-out, the pause switch or the configuration changed. */
  accountChanged(): void {
    this.load();
    const session = this.account.session;
    if (!session || !this.client.enabled) {
      this.stopLive();
      this.clearTimers();
      if (!session && this.state.accountId) {
        // Signed out: forget the account's sync state and keyring.
        this.vault.accountChanged(this.state.accountId);
        this.state = freshState();
        this.resetTransient();
        this.store.removeJson("state.json");
      }
      this.setStatus("off");
      return;
    }
    if (this.state.accountId !== session.accountId) {
      this.vault.accountChanged(this.state.accountId);
      this.state = freshState(session.accountId); // a different account starts fresh
      this.resetTransient();
      this.save();
    }
    if (this.paused) {
      this.stopLive();
      this.clearTimers();
      this.setStatus("paused");
      return;
    }
    this.poll ??= setInterval(() => this.syncSoon(), this.pollMs).unref();
    this.startLive();
    this.syncSoon();
  }

  private resetTransient(): void {
    this.seenLocal.clear();
    this.lastLocal.clear();
    this.keptAfterApply.clear();
    this.unreadable.clear();
    this.seen.clear();
    this.extraFull.clear();
    this.legacyMerged = false;
  }

  setPaused(on: boolean): void {
    this.load();
    if (this.paused === on) return;
    this.state.paused = on || undefined;
    this.save();
    this.accountChanged();
  }

  dispose(): void {
    this.disposed = true;
    this.stopLive();
    this.clearTimers();
  }

  private clearTimers(): void {
    if (this.poll) clearInterval(this.poll);
    if (this.soon) clearTimeout(this.soon);
    if (this.retry) clearTimeout(this.retry);
    this.poll = this.soon = this.retry = null;
  }

  syncSoon(): void {
    // One already waiting is left to run: restarting its wait on every change put it off for as long as changes kept
    // coming (a page renaming itself, a busy account), and nothing was sent or fetched meanwhile.
    if (!this.active || this.soon) return;
    this.soon = setTimeout(() => {
      this.soon = null;
      void this.syncNow();
    }, this.debounceMs);
    this.soon.unref();
  }

  /**
   * Notes which save the host's window is at. Returns true for a window that started from an older one than was already
   * seen (SyncSnapshot.saved): the agreed tabs, folders, splits and Spaces are then handed to it as changes to apply.
   */
  private cameBack(snap: SyncSnapshot): boolean {
    const { window: id, from, rev } = snap.saved!;
    const was = this.state.window;
    const older = !!was && was.id !== id && from < was.rev;
    this.state.window = { id, rev: was?.id === id ? Math.max(was.rev, rev) : rev };
    if (!older) {
      if (was?.id !== id || was.rev !== rev) this.save();
      return false;
    }
    const pending = (this.state.pending ??= {});
    for (const [key, rec] of Object.entries(this.state.base)) {
      const [col, rid] = split(key);
      if (!isSyncCollection(col) || col === "spaces" || pending[key]) continue;
      // Gone for good: only what the host still shows needs telling.
      if (rec.data === null && !snap[col]?.[rid]) continue;
      pending[key] = { data: rec.data, hlc: rec.hlc, deviceId: hlcDevice(rec.hlc) };
    }
    this.seenLocal.clear();
    this.keptAfterApply.clear();
    this.stale = true;
    this.save();
    this.emitPending();
    return true;
  }

  // ── the host's snapshot ──
  /** Takes the host's state; returns whether anything was queued. */
  setSnapshot(snap: SyncSnapshot): { queued: boolean; ignored?: string } {
    this.load();
    const spaces = snap.spaces;
    if (snap.ready === false || (!(snap.ready === true) && (!spaces || Object.keys(spaces).length === 0))) {
      return { queued: false, ignored: "not ready" };
    }
    if (snap.saved && this.cameBack(snap)) return { queued: false, ignored: "older state" };
    const excluded = new Set((snap.excludedSpaces ?? []).filter((x) => typeof x === "string"));
    // A snapshot taken before the shell heard of a stop must not send the Space again.
    const stopped = (this.state.stopped ?? []).filter((id) => !excluded.has(id));
    for (const id of stopped) excluded.add(id);
    if ((this.state.stopped?.length ?? 0) !== stopped.length) {
      this.state.stopped = stopped;
      this.save();
    }
    const cur = new Map<string, string>();
    const cols = new Set<string>();
    this.excludedProfiles = new Set((snap.excludedProfiles ?? []).filter((x) => typeof x === "string"));
    this.extraNatural = new Map();
    for (const col of EXTRA_COLLECTIONS) {
      const m = snap[col];
      if (!m || typeof m !== "object") continue;
      const natural = new Map<string, RecordData>();
      for (const [nk, data] of Object.entries(m)) {
        if (!nk || nk.length > 2048 || !data || typeof data !== "object" || Array.isArray(data)) continue;
        if (size(canon(data)) > MAX_DATA) {
          logWarn("cloud", `${col} record is too large to sync; skipped`);
          continue;
        }
        natural.set(nk, data as RecordData);
      }
      this.extraNatural.set(col, natural);
      cols.add(col);
    }
    const rows: BrowserRows = {};
    const raw = new Map<string, string>();
    for (const col of SYNC_COLLECTIONS) {
      const m = snap[col];
      if (!m || typeof m !== "object") continue;
      cols.add(col);
      const list: Rows = new Map();
      for (const [id, data] of Object.entries(m)) {
        if (!id || id.length > 128 || !data || typeof data !== "object" || Array.isArray(data)) continue;
        if (excluded.has(spaceOf(col, id, data))) continue;
        list.set(id, data as RecordData);
        raw.set(`${col}/${id}`, canon(data));
      }
      rows[col] = list;
    }
    const normalized = normalize(rows, (key) => parse(this.state.base[key]?.data) ?? undefined, this.seenLocal);
    for (const col of SYNC_COLLECTIONS) {
      for (const [id, rec] of normalized[col] ?? []) {
        let text = canon(rec);
        if (size(text) > MAX_DATA) {
          logWarn("cloud", `${col} record ${id} is too large to sync; skipped`);
          // What was agreed stands: left out of the snapshot it would read as deleted.
          const agreed = this.state.base[`${col}/${id}`]?.data;
          if (!agreed) continue;
          text = agreed;
        }
        cur.set(`${col}/${id}`, text);
      }
    }
    this.raw = raw;
    this.current = cur;
    this.snapshotCollections = cols;
    this.excluded = excluded;
    this.untouched = new Set((snap.untouchedSpaces ?? []).filter((x) => typeof x === "string"));
    this.haveSnapshot = true;
    this.stale = false;
    const queued = this.scan();
    if (queued) this.syncSoon();
    return { queued };
  }

  /** Diff the host's snapshot against `base`; queue what changed. */
  private scan(): boolean {
    if (!this.keyring || this.state.rebasePull || !this.haveSnapshot || this.stale || !this.account.session) return false;
    const server = this.serverCollections;
    const syncing = (col: string) => this.snapshotCollections.has(col) && (!server || server.has(col));
    const clock = this.state;
    let changed = false;
    const keyring = this.keyring;
    const extras = this.extraRecords(keyring, syncing);
    const current = new Map(this.current);
    for (const [key, text] of extras) current.set(key, text);
    this.extraFull = extras;
    const sealedNow = (key: string, data: string): string => {
      // A password is sealed right away: its plaintext never sits in the outbox (or the base) on disk.
      const [col, id] = split(key);
      return col === "passwords" ? canon(sealRecord(keyring!, col, id, JSON.parse(data))) : data;
    };
    const hasSpaces = this.untouched.size > 0 && Object.entries(this.state.base).some(([k, v]) => k.startsWith("spaces/") && v.data !== null && !this.untouched.has(k.slice("spaces/".length)));
    // While another device's tabs, folders or Spaces wait to be taken in, the host's rows are not where they will be: a
    // place worked out from them would undo that device's move, and it would answer in kind, without end.
    const behind = Object.keys(this.state.pending ?? {}).some((k) => isSyncCollection(split(k)[0]));
    for (let [key, data] of current) {
      const col = split(key)[0];
      if (!syncing(col)) continue;
      if (hasSpaces && col === "spaces" && !this.state.base[key] && this.untouched.has(split(key)[1])) continue;
      // Another device's change the host hasn't taken in yet: what the host holds is the older state, not an edit of it
      // (sending it would undo the change everywhere).
      if (this.state.pending?.[key]) continue;
      const mine = this.raw.get(key) ?? data;
      if (behind && isSyncCollection(col)) {
        const was = parse(this.state.base[key]?.data);
        if (typeof was?.order === "number") data = canon({ ...parse(data), order: was.order });
      }
      this.lastLocal.set(key, mine);
      if (isExtraCollection(col)) this.seen.add(key);
      const stored = storedForm(keyring, col, data);
      if (this.state.base[key]?.data === stored) {
        this.keptAfterApply.delete(key);
        continue;
      }
      const kept = this.keptAfterApply.get(key);
      if (kept !== undefined) {
        if (kept === mine) continue; // nothing changed here since the other device's change
        this.keptAfterApply.delete(key);
      }
      const hlc = tick(clock, this.me);
      this.state.base[key] = { data: stored, hlc };
      this.state.outbox[key] = { data: sealedNow(key, data), hlc };
      changed = true;
    }
    const shown = new Set(this.state.shown ?? []);
    const nowShown = [...current.keys()].filter((k) => k.startsWith("tooltabs/") || k.startsWith("splits/"));
    if (nowShown.some((k) => !shown.has(k))) {
      nowShown.forEach((k) => shown.add(k));
      changed = true;
    }
    this.state.shown = [...shown].filter((k) => this.state.base[k]?.data != null).slice(-500);
    // The guard against a change bouncing back only covers a copy the host still holds: once it's gone from the snapshot
    // (the remote removal was applied), putting it back by hand is a new change.
    for (const key of [...this.keptAfterApply.keys()]) if (!current.has(key) && syncing(split(key)[0])) this.keptAfterApply.delete(key);
    // Recent history older than the window leaves the agreed state quietly (never as a deletion).
    const cutoff = historyCutoff();
    for (const [key, rec] of Object.entries(this.state.base)) {
      if (!key.startsWith("history/") || rec.data === null || this.state.outbox[key]) continue;
      if (Number(parse(rec.data)?.date ?? 0) < cutoff) {
        delete this.state.base[key];
        changed = true;
      }
    }
    for (const [key, rec] of Object.entries(this.state.base)) {
      if (rec.data === null || current.has(key)) continue;
      const [col] = split(key);
      if (!syncing(col) || !isSyncCollection(col)) continue;
      // A change from another device the host hasn't applied yet isn't something it deleted.
      if (this.state.pending?.[key]) continue;
      // History is never sent as deleted (devices keep different recent visits). An extension or password is only deleted
      // by a device that had it: one still arriving, or on a profile that isn't loaded, isn't a removal.
      if (col === "history") continue;
      if ((col === "extensions" || col === "passwords") && !this.seen.has(key)) continue;
      // Tool tabs and split layouts this install never showed: missing here is how they look, not a deletion, also for
      // ones its device id wrote earlier (a restored or reinstalled computer). One it showed and closed is. Splits and the
      // device directory are only removed by their own device.
      if ((col === "splits" || col === "prefs") && hlcDevice(rec.hlc) !== this.me) continue;
      if ((col === "tooltabs" || col === "splits") && !shown.has(key)) continue;
      // A Space switched off for sync leaves quietly: its copies elsewhere are the person's call.
      const profile = profileOfRecord(col, parse(rec.data));
      const sid = spaceOf(col, split(key)[1], parse(rec.data) ?? {});
      if (this.excluded.has(sid) || (profile !== undefined && this.excludedProfiles.has(profile))) {
        delete this.state.base[key];
        delete this.state.outbox[key];
        changed = true;
        continue;
      }
      const tomb = { data: null, hlc: tick(clock, this.me) };
      this.state.base[key] = tomb;
      this.state.outbox[key] = { ...tomb };
      changed = true;
    }
    if (changed) this.save();
    return changed;
  }

  /** The extras as records (`<collection>/<opaque id>` → canonical text); none without the keyring or for a collection the service doesn't list. */
  private extraRecords(keyring: Keyring | null, syncing: (col: string) => boolean): Map<string, string> {
    const out = new Map<string, string>();
    if (!keyring) return out;
    for (const [col, natural] of this.extraNatural) {
      if (!syncing(col)) continue;
      let list = [...natural];
      if (col === "history") {
        const cutoff = historyCutoff();
        list = list.filter(([, d]) => Number(d.date ?? 0) >= cutoff).sort((a, b) => Number(b[1].date ?? 0) - Number(a[1].date ?? 0)).slice(0, HISTORY_MAX);
      }
      for (const [nk, data] of list) {
        if (col === "prefs" && !nk.startsWith(DEVICE_KEY_PREFIX)) continue;
        const profile = profileOfRecord(col, data);
        if (profile !== undefined && this.excludedProfiles.has(profile)) continue;
        const id = recordIdFor(keyring, col, nk);
        const key = `${col}/${id}`;
        let rec: RecordData | null = data;
        if (col === "history") {
          rec = historyToWrite(data, parse(this.state.base[key]?.data));
          if (!rec) continue;
        }
        out.set(key, canon(rec));
      }
    }
    return out;
  }

  /** The device directory (`prefs` records written by this account's devices running Melon), for "a folder on <device>". */
  directory(): { key: string; deviceId: string; name: string; serverId: string; home?: string; platform?: string }[] {
    this.load();
    const out: { key: string; deviceId: string; name: string; serverId: string; home?: string; platform?: string }[] = [];
    for (const [key, rec] of Object.entries(this.state.base)) {
      if (!key.startsWith("prefs/") || rec.data === null) continue;
      const d = parse(rec.data);
      if (!d || typeof d.key !== "string" || !d.key.startsWith(DEVICE_KEY_PREFIX) || typeof d.deviceId !== "string" || d.key !== DEVICE_KEY_PREFIX + d.deviceId) continue;
      if (typeof d.serverId !== "string" || !d.serverId.startsWith("ms2_")) continue;
      out.push({ key: d.key, deviceId: d.deviceId, name: typeof d.name === "string" && d.name ? d.name : "Computer", serverId: d.serverId, ...(typeof d.home === "string" ? { home: d.home } : {}), ...(typeof d.platform === "string" ? { platform: d.platform } : {}) });
    }
    return out;
  }

  // ── a sync round ──
  async syncNow(): Promise<void> {
    this.load();
    if (!this.active) return;
    if (this.running) {
      // A round already in flight may have started before what the caller changed: it waits for that one, then a
      // round of its own (a plain "return" told "Sync now" and the vault setup it was done while it hadn't begun).
      // Everyone who asks meanwhile shares that one next round.
      return (this.next ??= (this.inflight ?? Promise.resolve())
        .catch(() => undefined)
        .then(() => {
          this.next = null;
          return this.syncNow();
        }));
    }
    this.running = true;
    const done = this.round();
    this.inflight = done;
    return done;
  }

  private async round(): Promise<void> {
    try {
      this.setStatus("syncing");
      const gate = await this.vault.gate();
      if (gate.kind === "locked") {
        this.setStatus("locked");
        return;
      }
      if (gate.kind === "legacy") {
        // No vault yet: merge what the service still has readable (from before end-to-end encryption), push nothing; the
        // vault is set up by the person next (`cloud.vault.setup`).
        if (!this.legacyMerged) {
          this.state.cursor = 0;
          this.legacyMerged = true;
        }
        await this.pull(true);
        this.setStatus("locked", "setup");
        return;
      }
      if (this.state.rebasePull) {
        await this.pull();
        this.state.rebasePull = undefined;
        this.save();
      }
      this.requeueRefused();
      this.scan();
      await this.push();
      await this.pull();
      this.reencryptOldEpochs();
      if (Object.keys(this.state.outbox).length) await this.push();
      await this.afterRound?.();
      this.retryDelay = this.retryMs;
      const refused = Object.values(this.state.refused ?? {});
      if (!refused.length) this.setStatus("synced");
      else
        this.setStatus(
          "failed",
          refused.some((x) => x.error === "quota_exceeded")
            ? "Your Melon Cloud storage is full: some changes aren't synced."
            : "Some changes aren't synced: check this computer's date and time.",
        );
    } catch (e) {
      if (e instanceof CloudError && e.cloudCode === "encryption_required") {
        this.vault.recheck();
        this.setStatus("failed", e.message);
      } else if (e instanceof CloudError && e.isOffline) {
        this.setStatus("offline");
        this.scheduleRetry();
      } else if (e instanceof CloudError && e.status === 401) {
        this.setStatus("failed", e.message);
        this.accountChanged(); // the session may be gone
      } else {
        this.setStatus("failed", e instanceof Error ? e.message : String(e));
        this.scheduleRetry();
      }
    } finally {
      this.running = false;
    }
  }

  private scheduleRetry(): void {
    if (this.retry || !this.active) return;
    this.retry = setTimeout(() => {
      this.retry = null;
      void this.syncNow();
    }, this.retryDelay);
    this.retry.unref();
    this.retryDelay = Math.min(this.retryDelay * 2, 120_000);
  }

  private async push(): Promise<void> {
    const keyring = this.keyring;
    if (!keyring) return; // never without the key (nothing leaves this device readable)
    while (Object.keys(this.state.outbox).length) {
      const batch: [string, Rec][] = [];
      const ops: Record<string, unknown>[] = [];
      let bytes = 0;
      for (const [key, rec] of Object.entries(this.state.outbox)) {
        const [collection, id] = split(key);
        const plain = parse(rec.data);
        // A password was sealed when it was queued (its plaintext is never kept in the outbox).
        const data = plain ? (collection === "passwords" && isSealed(plain) ? plain : sealRecord(keyring, collection, id, plain)) : null;
        const op = { collection, id, hlc: rec.hlc, data, proof: recordProof(keyring, collection, id, rec.hlc, data) };
        bytes += size(JSON.stringify(op));
        if (batch.length && (bytes > MAX_PUSH_BYTES || batch.length >= MAX_PUSH)) break;
        batch.push([key, rec]);
        ops.push(op);
      }
      const r = await this.client.json<{ results?: { collection?: string; id?: string; accepted?: boolean; error?: string; current?: Record<string, unknown> }[] }>("POST", "/v1/sync/push", { auth: true, body: { ops } });
      const incoming: Record<string, unknown>[] = [];
      const epochs = (this.state.epochs ??= {});
      for (const res of r.results ?? []) {
        if (typeof res.collection !== "string" || typeof res.id !== "string") continue;
        const key = `${res.collection}/${res.id}`;
        const sent = batch.find(([k]) => k === key)?.[1];
        const now = this.state.outbox[key];
        if (sent && now && now.hlc === sent.hlc) delete this.state.outbox[key];
        if (res.accepted === false && sent && (res.error === "clock_skew" || res.error === "quota_exceeded")) (this.state.refused ??= {})[key] = { ...sent, error: res.error };
        else delete this.state.refused?.[key];
        if (res.accepted === false && res.error === "record_too_large") logWarn("cloud", `sync: ${res.collection} record ${res.id} is too large for Melon Cloud; not synced`);
        if (res.accepted !== false) {
          if (sent?.data == null) delete epochs[key];
          else epochs[key] = keyring.epoch;
        }
        // Refused: someone wrote this record later than we did. Take theirs.
        if (res.accepted === false && res.current) incoming.push(res.current);
      }
      if (incoming.length) this.apply(this.opened(incoming));
      this.save();
      if (batch.every(([k, v]) => this.state.outbox[k]?.hlc === v.hlc)) break; // nothing acknowledged: don't spin
    }
  }

  /** Refused writes that are still this device's latest word go out again, stamped now. */
  private requeueRefused(): void {
    for (const [key, rec] of Object.entries(this.state.refused ?? {})) {
      const b = this.state.base[key];
      if (b?.hlc === rec.hlc && !this.state.outbox[key]) {
        const hlc = tick(this.state, this.me);
        this.state.base[key] = { data: b.data, hlc };
        this.state.outbox[key] = { data: rec.data, hlc };
      }
      delete this.state.refused![key]; // the push puts it back if it is refused again
    }
  }

  // ── mass deletions ──
  /** Held deletions, when a pull has ended: applied if few, else kept for the person to decide. */
  private settleDeletes(): void {
    const held = Object.keys(this.state.held ?? {});
    if (!held.length) {
      this.state.holding = undefined;
      return;
    }
    if (this.state.holding) return;
    const live = Object.entries(this.state.base).filter(([k, v]) => v.data !== null && GUARDED.has(split(k)[0])).length;
    if (held.length > HOLD_COUNT && held.length > live * HOLD_SHARE) {
      this.state.holding = true;
      this.save();
      this.host.statusChanged?.();
    } else this.applyHeld();
  }

  private applyHeld(): void {
    const held = this.state.held ?? {};
    this.state.held = undefined;
    this.state.holding = undefined;
    this.apply(
      Object.entries(held).map(([key, v]) => {
        const [collection, id] = split(key);
        return { collection, id, data: null, hlc: v.hlc, deviceId: v.deviceId, proven: true };
      }),
    );
    this.save();
  }

  /** The person's answer about held deletions: apply them here too, or keep these items (and put them back everywhere). */
  answerHeldDeletes(apply: boolean): void {
    this.load();
    if (!this.state.holding) return;
    if (apply) this.applyHeld();
    else {
      // Forgetting what was agreed makes the next scan send each one again, newer than its deletion.
      for (const key of Object.keys(this.state.held ?? {})) {
        delete this.state.base[key];
        delete this.state.outbox[key];
      }
      this.state.held = undefined;
      this.state.holding = undefined;
      this.save();
      this.scan();
    }
    this.host.statusChanged?.();
    this.syncSoon();
  }

  /** `legacy`: no vault exists yet, records are readable as they are. Otherwise every record is opened with the keyring. */
  private async pull(legacy = false): Promise<void> {
    if (!legacy && !this.keyring) return;
    this.pulling = true;
    try {
      await this.pullPages(legacy);
      this.settleDeletes(); // only after a whole pull: part of a mass deletion would look like a few
    } finally {
      this.pulling = false;
      this.emitPending();
    }
  }

  private async pullPages(legacy: boolean): Promise<void> {
    let full = false;
    let seen = new Set<string>();
    let first = true;
    for (;;) {
      // The first request of a pull re-reads the last few sequence numbers: the service hands a pull the account's current
      // `seq` as its cursor, and a push still being written by another device can have bumped it before its record is
      // visible, so that record would be skipped for good. Records already held are recognised by their clock and skipped.
      const from = first && this.state.cursor > 0 ? Math.max(0, this.state.cursor - PULL_OVERLAP) : this.state.cursor;
      first = false;
      const r = await this.client.json<{ reset?: boolean; collections?: string[]; records?: Record<string, unknown>[]; cursor?: number; more?: boolean }>("GET", `/v1/sync/pull?cursor=${from}&limit=1000`, { auth: true });
      if (r.reset) {
        // Another device set up the vault meanwhile (its records were wiped): never read that as deletions.
        if (legacy) {
          this.vault.recheck();
          return;
        }
        // Our cursor is older than the service keeps tombstones for: read everything again and treat what's gone as deleted.
        this.state.cursor = 0;
        full = true;
        seen = new Set();
        if (Array.isArray(r.collections)) this.state.collections = r.collections;
        continue;
      }
      if (Array.isArray(r.collections)) this.state.collections = r.collections;
      const records = r.records ?? [];
      for (const rec of records) if (typeof rec.collection === "string" && typeof rec.id === "string") seen.add(`${rec.collection}/${rec.id}`);
      this.apply(legacy ? records.filter((x) => !isSealed(x.data)) : this.opened(records));
      const cursor = typeof r.cursor === "number" ? r.cursor : this.state.cursor;
      if (cursor !== this.state.cursor) {
        this.state.cursor = cursor;
        this.save();
      }
      if (r.more !== true) break;
    }
    if (full) {
      const gone = Object.entries(this.state.base).filter(([k, v]) => v.data !== null && !seen.has(k) && !this.state.outbox[k]);
      this.apply(
        gone.map(([k, v]) => {
          const [collection, id] = split(k);
          return { collection, id, data: null, hlc: `${v.hlc}~`, deviceId: this.me };
        }),
      );
      this.save();
    }
  }

  /** Pulled records with their data opened. One that doesn't open (another key, tampered, moved) is dropped and reported once. */
  private opened(records: Record<string, unknown>[]): Record<string, unknown>[] {
    const keyring = this.keyring;
    if (!keyring) return [];
    const out: Record<string, unknown>[] = [];
    const epochs = (this.state.epochs ??= {});
    for (const r of records) {
      if (typeof r.collection !== "string" || typeof r.id !== "string") continue;
      const key = `${r.collection}/${r.id}`;
      // A proof that doesn't match means the record, its clock or a deletion was made up: it isn't taken.
      const proof = typeof r.hlc === "string" ? checkRecordProof(keyring, r.collection, r.id, r.hlc, r.data ?? null, r.proof) : "none";
      if (proof === "bad") {
        if (!this.unreadable.has(key)) {
          this.unreadable.add(key);
          logWarn("cloud", `sync: ${r.collection} record ${r.id} doesn't carry this account's proof; ignored`);
        }
        continue;
      }
      if (r.data == null) {
        out.push({ ...r, data: null, proven: proof === "ok" });
        continue;
      }
      const plain = isSealed(r.data) ? openRecord(keyring, r.collection, r.id, r.data) : null;
      if (plain && typeof plain === "object") {
        out.push({ ...r, data: plain, proven: proof === "ok", ...(r.collection === "passwords" ? { sealed: r.data } : {}) });
        epochs[key] = (r.data as { e: number }).e;
      } else if (!this.unreadable.has(key)) {
        this.unreadable.add(key);
        logWarn("cloud", `sync: ${r.collection} record ${r.id} can't be opened with this account's key; ignored`);
      }
    }
    return out;
  }

  /** After a rotation, records whose service copy is still sealed under an older epoch are re-uploaded under the current one, up to 100 per round. */
  private reencryptOldEpochs(): void {
    const k = this.keyring;
    const epochs = this.state.epochs;
    if (!k || k.epoch <= 1 || !epochs) return;
    let n = 0;
    for (const [key, e] of Object.entries(epochs)) {
      if (e >= k.epoch || this.state.outbox[key]) continue;
      if (n >= 100) break;
      const rec = this.state.base[key];
      if (!rec || rec.data === null) {
        delete epochs[key];
        continue;
      }
      // A password isn't kept readable on disk: it is re-sealed from the host's copy, when it has one.
      const isPw = key.startsWith("passwords/");
      const full = isPw ? this.extraFull.get(key) : undefined;
      if (isPw && !full) continue;
      const hlc = tick(this.state, this.me);
      this.state.base[key] = { data: rec.data, hlc };
      this.state.outbox[key] = { data: full ? canon(sealRecord(k, "passwords", split(key)[1], JSON.parse(full))) : rec.data, hlc };
      n++;
    }
    if (n) this.save();
  }

  /** The keyring changed. `fresh`: this device now holds the key of an account it didn't sync with under it. */
  keyringChanged(fresh: boolean): void {
    this.load();
    if (fresh) {
      this.lastLocal.clear();
      this.keptAfterApply.clear();
      this.unreadable.clear();
      this.state.base = {};
      this.state.outbox = {};
      this.state.pending = {};
      this.state.held = this.state.holding = this.state.refused = undefined;
      this.state.cursor = 0;
      this.state.epochs = undefined;
      this.state.rebasePull = true;
      this.save();
    }
    this.syncSoon();
  }

  // ── remote changes → host ──
  private apply(records: Record<string, unknown>[]): void {
    const me = this.me;
    const pending = (this.state.pending ??= {});
    let any = false;
    for (const r of records) {
      const col = r.collection;
      const id = r.id;
      const hlc = r.hlc;
      if (typeof col !== "string" || typeof id !== "string" || typeof hlc !== "string") continue;
      observe(this.state, hlc);
      if (!isSyncCollection(col)) continue; // preferences, history, … aren't synced by this engine
      const key = `${col}/${id}`;
      const b = this.state.base[key];
      if (b && b.hlc >= hlc) continue; // ours is as new or newer (incl. our own echo)
      const data = r.data && typeof r.data === "object" ? (r.data as RecordData) : null;
      const sid = spaceOf(col, id, data ?? parse(b?.data) ?? {});
      if (this.excluded.has(sid)) continue; // a Space this device doesn't sync takes nothing in
      if (isExtraCollection(col)) {
        // A cleared or trimmed history stays here; a legacy `{v:1, box}` password (pre-vault) isn't read; a profile whose
        // Spaces don't sync takes nothing in; history older than the window isn't worth keeping.
        if (col === "history" && (!data || typeof data.url !== "string" || Number(data.date ?? 0) < historyCutoff())) continue;
        if (col === "passwords" && data && (typeof data.box === "string" || typeof data.origin !== "string")) continue;
        const profile = profileOfRecord(col, data ?? parse(b?.data));
        if (profile !== undefined && this.excludedProfiles.has(profile)) continue;
        if (col === "prefs" && data && (typeof data.key !== "string" || !data.key.startsWith(DEVICE_KEY_PREFIX))) continue;
      }
      const o = this.state.outbox[key];
      if (o && o.hlc >= hlc) continue;
      if (r.deviceId === me && b?.hlc === hlc) continue;
      const text = data ? canon(data) : null;
      if (text !== null) delete this.state.held?.[key];
      else if (r.proven !== true && GUARDED.has(col) && b && b.data !== null) {
        (this.state.held ??= {})[key] = { hlc, deviceId: typeof r.deviceId === "string" ? r.deviceId : hlcDevice(hlc) };
        this.save();
        continue;
      }
      // What the shell had before: to find a deleted extension or password, and what a Space record no longer says. A change
      // still waiting keeps the one from before the first.
      const previous =
        col === "spaces" || col === "tabs" || col === "tooltabs" ? (pending[key]?.previous ?? b?.data ?? undefined) : text === null && (col === "extensions" || col === "passwords") ? (b?.data ?? undefined) : undefined;
      // A password is kept on disk without its password: the base holds its digest, the pending change the sealed record.
      this.state.base[key] = { data: storedForm(this.keyring, col, text), hlc };
      delete this.state.outbox[key];
      const mine = this.lastLocal.get(key);
      // A Space's sharing switched off under this computer's own id is a second copy of this install: the host keeps its
      // choice (shell `spacePatch`), and what it says next goes out again.
      const ownOff = col === "spaces" && r.deviceId === me && accountOf(data) === false && accountOf(parse(mine)) === true;
      if (mine !== undefined && !ownOff) this.keptAfterApply.set(key, mine);
      if (text === null) this.lastLocal.delete(key);
      const sealed = col === "passwords" && text !== null && isSealed(r.sealed) ? (r.sealed as SealedRecord) : null;
      pending[key] = { data: sealed ? canon(sealed) : text, ...(previous ? { previous } : {}), hlc, deviceId: typeof r.deviceId === "string" ? r.deviceId : hlcDevice(hlc) };
      any = true;
    }
    if (any) {
      this.stale = true;
      this.save();
      if (!this.pulling) this.emitPending();
    }
  }

  /** Everything the host hasn't acknowledged, parents first for upserts and children first for deletions. */
  pendingChanges(): RemoteChange[] {
    this.load();
    if (this.pulling) return [];
    const all: readonly string[] = [...SYNC_COLLECTIONS, ...EXTRA_COLLECTIONS];
    const order = (c: string) => all.indexOf(c);
    const keyring = this.keyring;
    const list: RemoteChange[] = [];
    for (const [key, p] of Object.entries(this.state.pending ?? {})) {
      const [collection, id] = split(key);
      let data = parse(p.data);
      // A password waits sealed (opened here, in memory only); one that can't be opened yet stays pending.
      if (collection === "passwords" && data && isSealed(data)) {
        const plain = keyring ? openRecord(keyring, collection, id, data) : null;
        if (!plain || typeof plain !== "object") continue;
        data = plain as RecordData;
      }
      const previous = p.previous ? parse(p.previous) : null;
      list.push({ collection: collection as SyncCollection | ExtraCollection, id, data, ...(previous ? { previous } : {}), hlc: p.hlc, deviceId: p.deviceId });
    }
    const up = list.filter((c) => c.data !== null).sort((a, b) => order(a.collection) - order(b.collection));
    const del = list.filter((c) => c.data === null).sort((a, b) => order(b.collection) - order(a.collection));
    return [...up, ...del];
  }
  /**
   * What the shell needs besides the pending changes: the agreed positions (by id), and the splits those changes touch, as
   * the records form them (macOS CloudSync `applyBrowserRecords`).
   */
  context(changes: RemoteChange[]): { orders: Record<string, number>; splitGroups: { members: string[]; tree?: unknown }[] } {
    const orders: Record<string, number> = {};
    const members = new Map<string, string[]>();
    const wanted = new Set<string>();
    for (const c of changes) {
      if (c.collection === "splits" && c.data) wanted.add(c.id);
      if ((c.collection === "tabs" || c.collection === "tooltabs") && typeof c.data?.splitId === "string") wanted.add(c.data.splitId);
    }
    for (const [key, rec] of Object.entries(this.state.base)) {
      const [col, id] = split(key);
      if (rec.data === null || (col !== "spaces" && col !== "folders" && col !== "tabs" && col !== "tooltabs")) continue;
      const d = parse(rec.data);
      if (typeof d?.order === "number") orders[id] = d.order;
      if (typeof d?.splitId === "string" && wanted.has(d.splitId)) members.set(d.splitId, [...(members.get(d.splitId) ?? []), id]);
    }
    const splitGroups = [...members].map(([g, ids]) => {
      const tree = parse(this.state.base[`splits/${g}`]?.data)?.tree;
      return { members: ids.sort(), ...(tree ? { tree } : {}) };
    });
    return { orders, splitGroups };
  }

  /** The agreed records of one browser collection (what the shell repairs its Spaces from). */
  records(collection: string): { id: string; data: RecordData }[] {
    this.load();
    if (!(SYNC_COLLECTIONS as readonly string[]).includes(collection)) return [];
    const out: { id: string; data: RecordData }[] = [];
    for (const [key, rec] of Object.entries(this.state.base)) {
      const [col, id] = split(key);
      const d = col === collection ? parse(rec.data) : null;
      if (d) out.push({ id, data: d });
    }
    return out;
  }

  /**
   * A Space stops syncing here (macOS CloudSync `stopSync`): `removeEverywhere` deletes its records so the copies go;
   * `keepCopies` makes the service forget them, so the copies elsewhere become their own; `detachHere` only unlinks.
   */
  shareOps(): Record<string, "keep" | "remove"> {
    this.load();
    return { ...this.state.shareOps };
  }

  shareDone(spaceId: string): void {
    delete this.state.shareOps?.[spaceId];
    this.save();
  }

  /** The synced Spaces as the shell last gave them, and whether one it doesn't list was deleted (null: no snapshot yet). */
  spacesView(): { live: Map<string, RecordData>; deleted(spaceId: string): boolean } | null {
    this.load();
    if (!this.haveSnapshot) return null;
    const live = new Map<string, RecordData>();
    for (const [key, text] of this.current) {
      const [collection, id] = split(key);
      const data = collection === "spaces" && !this.excluded.has(id) ? parse(text) : null;
      if (data) live.set(id, data);
    }
    return { live, deleted: (id) => !this.excluded.has(id) && this.state.base[`spaces/${id}`]?.data === null };
  }

  async stopSpace(spaceId: string, mode: "keepCopies" | "removeEverywhere" | "detachHere"): Promise<void> {
    this.load();
    const keys = Object.entries(this.state.base)
      .filter(([key, rec]) => spaceOf(split(key)[0], split(key)[1], parse(rec.data) ?? {}) === spaceId && rec.data !== null)
      .map(([key]) => key);
    this.excluded.add(spaceId);
    this.state.stopped = [...new Set([...(this.state.stopped ?? []), spaceId])];
    if (mode !== "detachHere") this.state.shareOps = { ...this.state.shareOps, [spaceId]: mode === "keepCopies" ? "keep" : "remove" };
    for (const key of this.current.keys()) if (spaceOf(split(key)[0], split(key)[1], parse(this.current.get(key)) ?? {}) === spaceId) this.current.delete(key);
    for (const key of keys) {
      if (mode === "removeEverywhere") {
        const tomb = { data: null, hlc: tick(this.state, this.me) };
        this.state.base[key] = tomb;
        this.state.outbox[key] = { ...tomb };
      } else {
        delete this.state.base[key];
        delete this.state.outbox[key];
      }
      delete this.state.pending?.[key];
    }
    this.save();
    if (mode === "keepCopies" && keys.length) {
      const forget = keys.map((k) => ({ collection: split(k)[0], id: split(k)[1] }));
      for (let i = 0; i < forget.length; i += 500)
        await this.client.json("POST", "/v1/sync/forget", { auth: true, body: { keys: forget.slice(i, i + 500) } }).catch((e) => logWarn("cloud", "couldn't make the copies independent", e));
    }
    this.syncSoon();
  }

  private emitPending(): void {
    const changes = this.pendingChanges();
    if (changes.length) {
      try {
        this.host.applyRemote(changes);
      } catch (e) {
        logWarn("cloud", "the host failed to take remote changes", e);
      }
    }
  }
  /** Re-send the pending changes (the host just started listening). */
  redeliver(): number {
    this.emitPending();
    return Object.keys(this.state.pending ?? {}).length;
  }
  /** The host applied these changes. A change that was replaced by a newer one meanwhile stays pending. */
  ack(items: { collection: string; id: string; hlc: string }[]): number {
    this.load();
    let n = 0;
    for (const it of items) {
      const key = `${it.collection}/${it.id}`;
      const p = this.state.pending?.[key];
      if (p && p.hlc <= it.hlc) {
        delete this.state.pending![key];
        n++;
      }
    }
    if (n) this.save();
    return n;
  }

  // ── live updates ──
  private startLive(): void {
    if (this.ws || !this.active || this.liveTimer) return;
    void (async () => {
      try {
        const ws = await this.client.webSocket("/v1/sync/live");
        if (this.disposed || !this.active) {
          ws.close();
          return;
        }
        this.ws = ws;
        let heartbeat: NodeJS.Timeout | undefined;
        ws.on("open", () => {
          this.liveBackoff = 2000;
          // Whatever changed while there was no connection was announced to nobody: fetch it now.
          this.syncSoon();
          // A connection that died without closing (a laptop or VM that slept, a changed network) would stay "live" and
          // silent: it is dropped when a ping goes unanswered.
          let alive = true;
          ws.on("pong", () => (alive = true));
          heartbeat = setInterval(() => {
            if (!alive) return ws.terminate();
            alive = false;
            ws.ping();
          }, this.heartbeatMs);
          heartbeat.unref();
        });
        ws.on("close", () => clearInterval(heartbeat));
        ws.on("message", (d) => this.onFrame(d.toString()));
        ws.on("close", (code) => {
          if (this.ws === ws) this.ws = null;
          if (code === 4401) {
            // Signed out, revoked or deleted: find out which (a refresh that fails ends the session).
            void this.account.accessToken(true).then(() => this.retryLive(), () => this.accountChanged());
          } else this.retryLive();
        });
        ws.on("error", () => undefined); // `close` follows
      } catch {
        this.retryLive();
      }
    })();
  }
  private retryLive(): void {
    if (this.liveTimer || this.disposed || !this.active) return;
    const delay = this.liveBackoff + Math.random() * 1000;
    this.liveBackoff = Math.min(this.liveBackoff * 2, 120_000);
    this.liveTimer = setTimeout(() => {
      this.liveTimer = null;
      this.startLive();
    }, delay);
    this.liveTimer.unref();
  }
  private stopLive(): void {
    if (this.liveTimer) clearTimeout(this.liveTimer);
    this.liveTimer = null;
    const ws = this.ws;
    this.ws = null;
    ws?.removeAllListeners("close");
    ws?.close();
  }
  private onFrame(text: string): void {
    let d: Record<string, unknown>;
    try {
      d = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    if (this.vault.handleFrame(d)) return;
    // `changed`, shares-changed, grant frames and a server's `endpoint` all just nudge a sync round.
    if (typeof d.type === "string") this.syncSoon();
  }
}

/** Which Space a record belongs to (a Space's own id for the `spaces` collection). */
function spaceOf(col: string, id: string, data: RecordData): string {
  return col === "spaces" ? id : typeof data.spaceId === "string" ? data.spaceId : "";
}
