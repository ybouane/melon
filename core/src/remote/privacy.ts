/**
 * macOS privacy (TCC) denials seen by remote devices. On a Mac, the Desktop, Documents and Downloads folders, iCloud
 * Drive, external and network drives, and other apps' data are protected: the first access asks the person at the Mac
 * ("Melon would like to access files in your Downloads folder") and a refusal — or nobody there to answer — fails with
 * EPERM ("Operation not permitted"). A device using this Mac from elsewhere would only see that errno. This turns it into
 * an error that says what to do, and tells the Mac (a local-only `privacy.denied` event: the shell notifies the person
 * and shows it in Settings ▸ Remote Access).
 *
 * Pure functions (no I/O) so the mapping is unit-tested on any OS.
 */
import { RpcError } from "@melon/rpc-protocol";

/** The protected places, as the shell's Remote Access panel names them (macos/…/UI/MacPrivacy.swift). */
export type PrivacyLocation =
  | "desktop"
  | "documents"
  | "downloads"
  | "icloud"
  | "volume"
  | "fullDisk";

export interface PrivacyHit {
  location: PrivacyLocation;
  /** What the person reads: "Downloads", "the drive “Backup”", "Mail's data". */
  label: string;
  /** The path that was refused, when known. */
  path?: string;
}

/** Folders under ~/Library that only Full Disk Access opens (no prompt: macOS refuses them silently). */
const FULL_DISK_LIBRARY: Record<string, string> = {
  Mail: "Mail's data",
  Messages: "Messages' data",
  Safari: "Safari's data",
  Cookies: "other apps' cookies",
  HomeKit: "Home data",
  "Application Support/com.apple.TCC": "the privacy database",
  "Application Support/AddressBook": "Contacts' data",
  "Application Support/CallHistoryDB": "call history",
  "Application Support/com.apple.sharedfilelist": "recent items",
  Calendars: "Calendar's data",
  Reminders: "Reminders' data",
  Suggestions: "Siri suggestions",
  Metadata: "Spotlight metadata",
  Containers: "other apps' data",
  "Group Containers": "other apps' data",
  "Daemon Containers": "other apps' data",
  "Biome": "usage data",
};

const trimSlash = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, "") : p);
const under = (p: string, dir: string): boolean => p === dir || p.startsWith(dir + "/");

/** Which protected place `path` is in, or null for a place macOS doesn't guard this way. Darwin only. */
export function classifyProtectedPath(path: string, home: string, platform: NodeJS.Platform = process.platform): PrivacyHit | null {
  if (platform !== "darwin" || !path || !path.startsWith("/")) return null;
  const p = trimSlash(path);
  const h = trimSlash(home);
  if (h && h !== "/") {
    const top: [string, PrivacyLocation, string][] = [
      ["Desktop", "desktop", "the Desktop folder"],
      ["Documents", "documents", "the Documents folder"],
      ["Downloads", "downloads", "the Downloads folder"],
      ["Library/Mobile Documents", "icloud", "iCloud Drive"],
      ["Library/CloudStorage", "icloud", "cloud storage (iCloud Drive, Dropbox, Google Drive…)"],
    ];
    for (const [rel, location, label] of top) if (under(p, `${h}/${rel}`)) return { location, label, path };
    for (const [rel, label] of Object.entries(FULL_DISK_LIBRARY)) {
      if (under(p, `${h}/Library/${rel}`)) return { location: "fullDisk", label, path };
    }
    if (under(p, `${h}/Pictures/Photos Library.photoslibrary`)) return { location: "fullDisk", label: "the Photos library", path };
  }
  // External and network drives are mounted under /Volumes (the startup disk's own entry is a link to "/").
  const vol = /^\/Volumes\/([^/]+)/.exec(p);
  if (vol) return { location: "volume", label: `the drive “${vol[1]}”`, path };
  if (under(p, "/Library/Application Support/com.apple.TCC")) return { location: "fullDisk", label: "the privacy database", path };
  if (under(p, "/Library/Mail") || under(p, "/private/var/db/dslocal")) return { location: "fullDisk", label: "system data", path };
  return null;
}

const errnoOf = (e: unknown): { code?: string; path?: string; message: string } => {
  if (e && typeof e === "object") {
    const o = e as { code?: unknown; path?: unknown; message?: unknown };
    return {
      code: typeof o.code === "string" ? o.code : undefined,
      path: typeof o.path === "string" ? o.path : undefined,
      message: typeof o.message === "string" ? o.message : String(e),
    };
  }
  return { message: String(e) };
};

/** A refusal that looks like macOS privacy: EPERM, or a tool's "Operation not permitted" (git, rg, zip…). Not EACCES,
 * which is ordinary Unix permissions (a chmod'ed file) and would make this message wrong. */
export function isPrivacyRefusal(e: unknown): boolean {
  const { code, message } = errnoOf(e);
  if (code === "EPERM") return true;
  if (code) return false; // another errno (EACCES, ENOENT…): not this
  return /operation not permitted/i.test(message);
}

/** The protected path an error is about: its own `path`, one quoted in its message, else the Space folder it ran in. */
export function refusedPath(e: unknown, home: string, fallback?: string | null): string | null {
  const { path, message } = errnoOf(e);
  if (path?.startsWith("/")) return path;
  if (path && fallback) return `${trimSlash(fallback)}/${path}`;
  // Absolute paths quoted in a tool's message ("…: '/Users/me/Downloads/x': Operation not permitted").
  const h = trimSlash(home);
  const m = message.match(/(\/(?:Users|Volumes|Library|private)\/[^'"\n:]*)/);
  if (m?.[1]) return trimSlash(m[1].trim());
  if (h && message.includes("~/")) {
    const t = message.match(/~\/([^'"\n:]*)/);
    if (t?.[1]) return `${h}/${t[1].trim()}`;
  }
  return fallback ?? null;
}

export interface PrivacyDenialContext {
  home: string;
  /** This Mac's name, as devices know it. */
  macName: string;
  /** Who macOS asks about: the app (a desktop Core runs inside Melon) or the background service. */
  app: "Melon" | "Melon Server";
  platform?: NodeJS.Platform;
  /** The Space folder (or the absolute path a call named), for errors that carry no path. */
  fallbackPath?: string | null;
}

export interface PrivacyDenial {
  hit: PrivacyHit;
  error: RpcError;
}

const macLabel = (name: string): string => name.replace(/\.local\.?$/i, "").trim() || "the Mac";

/** The friendly `permission_denied` for a remote call that macOS refused, or null when it isn't one. */
export function privacyDenial(err: unknown, c: PrivacyDenialContext): PrivacyDenial | null {
  if (err instanceof RpcError) return null;
  if (!isPrivacyRefusal(err)) return null;
  const path = refusedPath(err, c.home, c.fallbackPath);
  if (!path) return null;
  const hit = classifyProtectedPath(path, c.home, c.platform);
  if (!hit) return null;
  const mac = macLabel(c.macName);
  const fix =
    hit.location === "fullDisk"
      ? `turn on Full Disk Access for ${c.app} on that Mac (System Settings ▸ Privacy & Security ▸ Full Disk Access)`
      : `approve it on that Mac or turn on Full Disk Access for ${c.app} there`;
  const message = `macOS on ${mac} needs to allow ${c.app} to access ${hit.label} — ${fix}.`;
  return {
    hit,
    error: new RpcError("permission_denied", message, {
      reason: "macos-privacy",
      location: hit.location,
      label: hit.label,
      mac,
      ...(hit.path ? { path: hit.path } : {}),
    }),
  };
}

/** One notification per place per this long: a Files pane retrying every few seconds shouldn't flood the Mac. */
export const DENIAL_NOTICE_INTERVAL_MS = 10 * 60_000;

/** Throttles `privacy.denied` events per location. */
export class DenialThrottle {
  private last = new Map<string, number>();
  constructor(private readonly intervalMs = DENIAL_NOTICE_INTERVAL_MS) {}
  take(location: string, now = Date.now()): boolean {
    const t = this.last.get(location);
    if (t !== undefined && now - t < this.intervalMs) return false;
    this.last.set(location, now);
    return true;
  }
}
