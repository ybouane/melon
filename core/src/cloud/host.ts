/**
 * The seam between the Cloud client in the Core and the shell that owns the browser model (docs/CLOUD-CORE.md).
 *
 * The Core never reads the browser. The shell pushes a SNAPSHOT of what it has (`cloud.snapshot`), the Core diffs it against
 * the last state both sides agreed on and queues records in its outbox; remote changes come back as a list of
 * `RemoteChange`s the shell applies (delivered as the `cloud.remote` event, and readable with `cloud.sync.pending` after a
 * restart), then acknowledges (`cloud.sync.ack`).
 */

/** The collections this engine syncs (melon-cloud PROTOCOL §4). */
export const SYNC_COLLECTIONS = ["spaces", "folders", "tabs", "tooltabs", "splits"] as const;
export type SyncCollection = (typeof SYNC_COLLECTIONS)[number];
/**
 * The collections beyond the browser model (macOS Cloud/SyncExtras.swift): recent history, each profile's extensions,
 * saved passwords, and `prefs` (the account's device directory, docs/REMOTE-PROTOCOL.md §7.1). Their record ids are keyed
 * hashes of a natural key (`opaqueId`), so the host hands them over keyed by that natural key and the Core derives the id;
 * the natural key also travels inside the encrypted data.
 */
export const EXTRA_COLLECTIONS = ["history", "extensions", "passwords", "prefs"] as const;
export type ExtraCollection = (typeof EXTRA_COLLECTIONS)[number];
export const isExtraCollection = (c: string): c is ExtraCollection => (EXTRA_COLLECTIONS as readonly string[]).includes(c);
export const isSyncCollection = (c: string): c is SyncCollection | ExtraCollection =>
  (SYNC_COLLECTIONS as readonly string[]).includes(c) || isExtraCollection(c);

/**
 * Record shapes (the data of one record; the Core treats them as opaque JSON objects ≤ 48 KB, keys are the host's):
 *
 *   spaces/<spaceId>    { name, icon?, accent?, accent2?, background?, order, folderPath?, ssh?, location?, ownerDeviceId?, … }
 *   folders/<folderId>  { spaceId, name, order, collapsed, parentId? }
 *   tabs/<tabId>        { spaceId, url, title, pinned, order, folderId?, listPinned?, customTitle?, pinnedURL?, splitId? }
 *   tooltabs/<tabId>    { spaceId, kind, title, order, folderId?, listPinned?, customTitle?, splitId?, sid?, runId?, path?, params? }
 *   splits/<splitId>    { spaceId, tree, axisVertical, fractions? }
 *
 * `pinned` is the Favorites flag; `folderId` places a tab in a tab folder. Ids are the host's own ids (UUIDs, ≤ 128 chars).
 */
export type RecordData = Record<string, unknown>;

export interface SyncSnapshot {
  /**
   * The state the host currently has, per collection: `{ "<id>": data }`. A record that was synced and is now missing from
   * its collection is deleted everywhere (a tombstone). Collections the host leaves out (`undefined`) are not diffed at all.
   */
  spaces?: Record<string, RecordData>;
  folders?: Record<string, RecordData>;
  tabs?: Record<string, RecordData>;
  tooltabs?: Record<string, RecordData>;
  splits?: Record<string, RecordData>;
  /**
   * The extras, keyed by NATURAL key (`<url>`; `<profileId>:<extensionId>`; `<profileId>\n<origin>\n<username>`;
   * `melon.device/<deviceId>`). Left out (`undefined`) while the host hasn't read them yet. History is never deleted by a
   * snapshot; an extension or password missing from it is a deletion only if this device had it earlier in the run.
   */
  history?: Record<string, RecordData>;
  extensions?: Record<string, RecordData>;
  passwords?: Record<string, RecordData>;
  prefs?: Record<string, RecordData>;
  /**
   * `false` while the host isn't ready (Spaces not loaded yet): the snapshot is ignored, so nothing is read as "everything
   * was deleted". A snapshot with no Spaces is ignored too unless `ready: true` is given.
   */
  ready?: boolean;
  /** Spaces the host doesn't sync (opted out): their records are never pushed, never taken in, and leave quietly without tombstones. */
  excludedSpaces?: string[];
  /** Profiles every Space of which is opted out: their passwords and extensions neither leave nor arrive, and leave quietly. */
  excludedProfiles?: string[];
}

export interface RemoteChange {
  collection: SyncCollection | ExtraCollection;
  id: string;
  /** The record's new data, or null when it was deleted on another device. */
  data: RecordData | null;
  /** What this device had agreed before, for a deleted extension or password (the record's id is opaque): enough to find it. */
  previous?: RecordData;
  hlc: string;
  /** The device that wrote it (the HLC's device). */
  deviceId: string;
}

/** What the Core needs from the shell, implemented over RPC/events by the shell (and by tests). */
export interface SyncHost {
  /** New remote changes to apply to the browser: upserts parent-first (spaces, folders, tabs, tool tabs, splits), then deletions child-first. Re-sent until acknowledged. */
  applyRemote(changes: RemoteChange[]): void;
  /** The sync status or the vault changed (the shell refreshes Settings). */
  statusChanged?(): void;
}
