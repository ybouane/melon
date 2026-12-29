/**
 * The records the sync carries beyond the browser model (docs/SYNC-E2E.md, macOS Cloud/SyncExtras.swift + VaultLogic): recent
 * history, each profile's extensions, saved passwords and the account's device directory (`prefs`). The record formats, ids
 * and merge rules here MUST stay byte-compatible with the Mac and iOS clients:
 *
 *   history/<opaque>     { profileId?, url, title, date (epoch seconds), visits? }   natural key: `<profileId>\n<url>`,
 *                        or the URL alone for visits from before history was per profile (no profileId)
 *   extensions/<opaque>  { profileId, extId, name }                                  natural key: `<profileId>:<extId>`
 *   passwords/<opaque>   { profileId, origin, username, password, blocked }          natural key: `<profileId>\n<origin>\n<username>`
 *   prefs/<opaque>       { key: "melon.device/<id>", deviceId, name, serverId, home?, platform? }   natural key: the `key`
 *
 * `<opaque>` = `opaqueId(keyring, collection, naturalKey)` (HMAC-SHA256 keyed with the keyring's id key, 32 base64url chars).
 */
import { createHmac } from "node:crypto";
import { canon } from "../secure/session.js";
import { opaqueId, type Keyring } from "../secure/vault.js";
import type { ExtraCollection, RecordData } from "./host.js";

/** What the Mac sends: the newest 500 visits of the past 30 days. */
export const HISTORY_DAYS = 30;
export const HISTORY_MAX = 500;
export const DEVICE_KEY_PREFIX = "melon.device/";

export const recordIdFor = (k: Keyring, collection: ExtraCollection, naturalKey: string): string => opaqueId(k, collection, naturalKey);
export const passwordNaturalKey = (profile: string, origin: string, username: string): string => `${profile}\n${origin}\n${username}`;

/**
 * What the sync state on disk keeps of a password: the login without its password; a keyed digest stands in, so a changed
 * password is still noticed (VaultLogic.storedForm). Other records are kept as they are.
 */
export function storedForm(k: Keyring | null, collection: string, text: string | null): string | null {
  if (collection !== "passwords" || text === null) return text;
  let o: RecordData;
  try {
    o = JSON.parse(text) as RecordData;
  } catch {
    return text;
  }
  if (typeof o.password === "string") {
    const mac = createHmac("sha256", k ? Buffer.from(k.idKey, "base64url") : Buffer.alloc(0)).update(`melon-pw/1\n${o.password}`).digest("base64url");
    const { password: _drop, ...rest } = o;
    return canon({ ...rest, pwd: mac });
  }
  return canon(o);
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/**
 * The history record this device writes for a URL. A visit is only worth a push when it is NEWER than what the account has;
 * otherwise the agreed record stands (devices keep different recent visits, and a visit count that differs only by how a
 * device stores it must never ping-pong between two of them).
 */
export function historyToWrite(local: RecordData, agreed: RecordData | null): RecordData | null {
  if (typeof local.url !== "string" || !local.url) return null;
  const date = Math.floor(num(local.date));
  const rec: RecordData = { url: local.url, title: typeof local.title === "string" ? local.title : local.url, date };
  if (typeof local.profileId === "string") rec.profileId = local.profileId;
  if (typeof local.visits === "number") rec.visits = Math.floor(local.visits);
  if (agreed && num(agreed.date) >= date) return agreed;
  if (agreed && typeof agreed.visits === "number" && (rec.visits === undefined || agreed.visits > (rec.visits as number))) rec.visits = agreed.visits;
  return rec;
}

/** The profile an extras record belongs to (a Space excluded from the sync excludes its profile's history, passwords and extensions). */
export const profileOfRecord = (collection: string, data: RecordData | null): string | undefined =>
  (collection === "history" || collection === "extensions" || collection === "passwords") && typeof data?.profileId === "string" ? data.profileId : undefined;

export const historyCutoff = (now = Date.now()): number => Math.floor(now / 1000) - HISTORY_DAYS * 86_400;
