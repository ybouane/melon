/**
 * Chrome, Edge, Brave, Vivaldi, Opera and Chromium read from their folders on Windows and Linux (macOS reads them in Swift:
 * ProfileImport.swift). Chrome's own importer, which the Windows and Linux shell uses for Firefox, has no reader for another
 * Chromium browser, so the Core reads the files and the shell hands the result to the engine's writer (`import.write`).
 *
 *  - Bookmarks: the `Bookmarks` JSON, with its folders.
 *  - History: the `History` database (a copy: the browser keeps it locked), http(s) pages with visit count and last visit.
 *  - Passwords: `Login Data`, decrypted the way the browser encrypts them. On Linux that is AES-128-CBC under a key from the
 *    Secret Service ("<browser> Safe Storage", `secret-tool`) or the fixed "peanuts" key when the browser had no keyring. On
 *    Windows the key is DPAPI-wrapped in `Local State` (AES-256-GCM, "v10"); Chrome and Edge 127+ wrap it a second time for the
 *    browser's own service ("v20", app-bound), which nothing outside the browser can undo, so those logins are counted, not read.
 */
import { createDecipheriv, pbkdf2Sync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "../remote/db.js";
import type { CoreContext } from "../ctx.js";
import type { CoreModule, ModuleFactory } from "./module.js";

export interface ChromiumBrowser {
  id: string;
  name: string;
  /** The folder with `Local State` and the profile folders. */
  dir: string;
  /** libsecret's application attribute for its "Safe Storage" entry (Linux). */
  secretApp: string;
}
export interface ChromiumProfile {
  /** The folder's name ("Default", "Profile 1"). */
  id: string;
  /** What the browser calls it ("Person 1", an account's name). */
  name: string;
}
export interface FoundBrowser extends ChromiumBrowser {
  profiles: ChromiumProfile[];
}
export interface ImportedBookmark {
  url: string;
  title: string;
  /** The folders it sat in, outermost first. */
  path: string[];
  inToolbar: boolean;
  /** Unix ms. */
  added: number;
}
export interface ImportedHistory {
  url: string;
  title: string;
  visits: number;
  typed: number;
  /** Unix ms. */
  last: number;
}
export interface ImportedLogin {
  origin: string;
  action: string;
  usernameElement: string;
  username: string;
  passwordElement: string;
  password: string;
  realm: string;
}
export interface ChromiumRead {
  bookmarks?: ImportedBookmark[];
  history?: ImportedHistory[];
  passwords?: ImportedLogin[];
  /** Logins that could not be read, and why ("app-bound" on Windows, "no key"). */
  passwordsSkipped?: { count: number; reason: string };
}

type Env = { home: string; platform: NodeJS.Platform; appData?: string; localAppData?: string };

/** The browsers' data folders on this system. */
export function knownBrowsers(env: Env = { home: homedir(), platform: process.platform, appData: process.env.APPDATA, localAppData: process.env.LOCALAPPDATA }): ChromiumBrowser[] {
  const h = env.home;
  if (env.platform === "win32") {
    const l = env.localAppData ?? join(h, "AppData", "Local");
    const r = env.appData ?? join(h, "AppData", "Roaming");
    return [
      { id: "chrome", name: "Google Chrome", dir: join(l, "Google", "Chrome", "User Data"), secretApp: "chrome" },
      { id: "edge", name: "Microsoft Edge", dir: join(l, "Microsoft", "Edge", "User Data"), secretApp: "microsoft-edge" },
      { id: "brave", name: "Brave", dir: join(l, "BraveSoftware", "Brave-Browser", "User Data"), secretApp: "brave" },
      { id: "vivaldi", name: "Vivaldi", dir: join(l, "Vivaldi", "User Data"), secretApp: "vivaldi" },
      { id: "opera", name: "Opera", dir: join(r, "Opera Software", "Opera Stable"), secretApp: "opera" },
      { id: "chromium", name: "Chromium", dir: join(l, "Chromium", "User Data"), secretApp: "chromium" },
    ];
  }
  const c = join(h, ".config");
  // Flatpak and Snap keep their own copy of the browser's folder under the app's sandbox.
  const flat = (app: string, sub: string) => join(h, ".var", "app", app, "config", sub);
  return [
    { id: "chrome", name: "Google Chrome", dir: join(c, "google-chrome"), secretApp: "chrome" },
    { id: "chrome", name: "Google Chrome", dir: flat("com.google.Chrome", "google-chrome"), secretApp: "chrome" },
    { id: "chromium", name: "Chromium", dir: join(c, "chromium"), secretApp: "chromium" },
    { id: "chromium", name: "Chromium", dir: join(h, "snap", "chromium", "common", "chromium"), secretApp: "chromium" },
    { id: "chromium", name: "Chromium", dir: flat("org.chromium.Chromium", "chromium"), secretApp: "chromium" },
    { id: "edge", name: "Microsoft Edge", dir: join(c, "microsoft-edge"), secretApp: "microsoft-edge" },
    { id: "edge", name: "Microsoft Edge", dir: flat("com.microsoft.Edge", "microsoft-edge"), secretApp: "microsoft-edge" },
    { id: "brave", name: "Brave", dir: join(c, "BraveSoftware", "Brave-Browser"), secretApp: "brave" },
    { id: "brave", name: "Brave", dir: flat("com.brave.Browser", join("BraveSoftware", "Brave-Browser")), secretApp: "brave" },
    { id: "vivaldi", name: "Vivaldi", dir: join(c, "vivaldi"), secretApp: "vivaldi" },
    { id: "opera", name: "Opera", dir: join(c, "opera"), secretApp: "opera" },
  ];
}

/** The profiles of a data folder: those `Local State` names, else every folder that holds a `Preferences` file. */
export function profilesIn(dir: string): ChromiumProfile[] {
  const out: ChromiumProfile[] = [];
  try {
    const cache = (JSON.parse(readFileSync(join(dir, "Local State"), "utf8")) as { profile?: { info_cache?: Record<string, { name?: string }> } }).profile?.info_cache ?? {};
    for (const [id, info] of Object.entries(cache)) if (existsSync(join(dir, id))) out.push({ id, name: info?.name || id });
  } catch {
    /* no Local State: look at the folders */
  }
  if (!out.length) {
    try {
      for (const d of readdirSync(dir, { withFileTypes: true })) {
        if (d.isDirectory() && (d.name === "Default" || /^Profile \d+$/.test(d.name)) && existsSync(join(dir, d.name, "Preferences"))) out.push({ id: d.name, name: d.name });
      }
    } catch {
      /* unreadable */
    }
  }
  // Opera keeps its one profile in the data folder itself.
  if (!out.length && existsSync(join(dir, "Preferences"))) out.push({ id: ".", name: "Default" });
  return out.sort((a, b) => (a.id === "Default" ? -1 : b.id === "Default" ? 1 : a.id.localeCompare(b.id, undefined, { numeric: true })));
}

/** The browsers installed, each once (the first folder found wins), with their profiles. */
export function findBrowsers(env?: Env): FoundBrowser[] {
  const seen = new Set<string>();
  const out: FoundBrowser[] = [];
  for (const b of knownBrowsers(env)) {
    if (seen.has(b.id) || !existsSync(b.dir)) continue;
    const profiles = profilesIn(b.dir);
    if (!profiles.length) continue;
    seen.add(b.id);
    out.push({ ...b, profiles });
  }
  return out;
}

type J = Record<string, unknown>;
const obj = (v: unknown): J | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as J) : undefined);
// Chromium's times count microseconds from 1601-01-01.
const WEBKIT_EPOCH_MS = 11_644_473_600_000;
const fromWebkit = (t: unknown) => (typeof t === "number" || typeof t === "bigint" || (typeof t === "string" && t) ? Math.round(Number(t) / 1000 - WEBKIT_EPOCH_MS) : 0);
const isWeb = (u: string) => /^https?:\/\//i.test(u);

/** The bookmarks of a `Bookmarks` file: the bookmarks bar's marked as such, the others with their folders. */
export function parseBookmarks(text: string): ImportedBookmark[] {
  const out: ImportedBookmark[] = [];
  const roots = obj(obj(JSON.parse(text))?.roots) ?? {};
  const walk = (node: J, path: string[], inToolbar: boolean) => {
    const kids = Array.isArray(node.children) ? (node.children as J[]) : [];
    for (const k of kids) {
      if (k.type === "folder") walk(k, [...path, String(k.name ?? "")], inToolbar);
      else if (k.type === "url" && typeof k.url === "string" && isWeb(k.url)) out.push({ url: k.url, title: String(k.name ?? "") || k.url, path, inToolbar, added: fromWebkit(k.date_added) });
    }
  };
  for (const [name, root] of Object.entries(roots)) {
    const node = obj(root);
    if (node) walk(node, name === "bookmark_bar" ? [] : name === "other" ? [] : name === "synced" ? ["Mobile bookmarks"] : [], name === "bookmark_bar");
  }
  return out;
}

/** A copy to read: the browser holds its databases open (and a WAL file beside them). */
function readableCopy(file: string, work: string): string | null {
  if (!existsSync(file)) return null;
  const copy = join(work, file.replace(/[^A-Za-z0-9]/g, "_"));
  copyFileSync(file, copy);
  for (const suffix of ["-wal", "-shm", "-journal"]) if (existsSync(file + suffix)) copyFileSync(file + suffix, copy + suffix);
  return copy;
}

export function readHistory(file: string, work: string, limit = 50_000): ImportedHistory[] {
  const copy = readableCopy(file, work);
  if (!copy) return [];
  const db = openSqlite(copy);
  try {
    // Chromium's microsecond times pass 2^53, so the database divides them down before they reach a JS number.
    const rows = db.prepare("SELECT url, title, visit_count, typed_count, last_visit_time / 1000 AS last_ms FROM urls WHERE hidden = 0 ORDER BY last_visit_time DESC LIMIT ?").all(limit) as J[];
    return rows
      .filter((r) => typeof r.url === "string" && isWeb(r.url as string))
      .map((r) => ({ url: r.url as string, title: String(r.title ?? ""), visits: Number(r.visit_count) || 1, typed: Number(r.typed_count) || 0, last: Number(r.last_ms) - WEBKIT_EPOCH_MS }));
  } finally {
    db.close();
  }
}

/** AES-128-CBC with the 16 bytes PBKDF2 makes of the keyring's password, the browsers' "v10" / "v11" on Linux. */
export function linuxKey(password: string): Buffer {
  return pbkdf2Sync(password, "saltysalt", 1, 16, "sha1");
}
export function decryptLinux(blob: Buffer, keys: { v10: Buffer; v11?: Buffer | null }): string | null {
  const tag = blob.subarray(0, 3).toString("latin1");
  const key = tag === "v10" ? keys.v10 : tag === "v11" ? keys.v11 : null;
  if (!key || blob.length < 3 + 16) return null;
  try {
    const d = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
    return Buffer.concat([d.update(blob.subarray(3)), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/** AES-256-GCM, the Windows "v10": 12-byte nonce, ciphertext, 16-byte tag. */
export function decryptWindows(blob: Buffer, key: Buffer): string | null {
  if (blob.subarray(0, 3).toString("latin1") !== "v10" || blob.length < 3 + 12 + 16) return null;
  try {
    const d = createDecipheriv("aes-256-gcm", key, blob.subarray(3, 15));
    d.setAuthTag(blob.subarray(blob.length - 16));
    return Buffer.concat([d.update(blob.subarray(15, blob.length - 16)), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/** The key `Local State` wraps with DPAPI (the current user's), unwrapped through PowerShell. */
function windowsKey(dir: string): Buffer | null {
  try {
    const wrapped = (JSON.parse(readFileSync(join(dir, "Local State"), "utf8")) as { os_crypt?: { encrypted_key?: string } }).os_crypt?.encrypted_key;
    if (!wrapped) return null;
    const blob = Buffer.from(wrapped, "base64");
    if (blob.subarray(0, 5).toString("latin1") !== "DPAPI") return null;
    const script = "Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String($args[0]); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser'))";
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script, blob.subarray(5).toString("base64")], { encoding: "utf8", windowsHide: true });
    return r.status === 0 && r.stdout.trim() ? Buffer.from(r.stdout.trim(), "base64") : null;
  } catch {
    return null;
  }
}

/** The Secret Service's "<browser> Safe Storage" password, for browsers that keep their key in the keyring. */
function secretPassword(app: string): string | null {
  const r = spawnSync("secret-tool", ["lookup", "application", app], { encoding: "utf8", timeout: 5000 });
  return r.status === 0 && r.stdout ? r.stdout.replace(/\n$/, "") : null;
}

export function readPasswords(b: ChromiumBrowser, profileDir: string, work: string, platform: NodeJS.Platform = process.platform): { logins: ImportedLogin[]; skipped?: { count: number; reason: string } } {
  const copy = readableCopy(join(profileDir, "Login Data"), work);
  if (!copy) return { logins: [] };
  const win = platform === "win32";
  const keys = win ? null : { v10: linuxKey("peanuts"), v11: (() => { const p = secretPassword(b.secretApp); return p ? linuxKey(p) : null; })() };
  const winKey = win ? windowsKey(b.dir) : null;
  const db = openSqlite(copy);
  const logins: ImportedLogin[] = [];
  let skipped = 0;
  let reason = "";
  try {
    const rows = db.prepare("SELECT origin_url, action_url, username_element, username_value, password_element, password_value, signon_realm, blacklisted_by_user FROM logins").all() as J[];
    for (const r of rows) {
      if (r.blacklisted_by_user) continue;
      const blob = Buffer.from((r.password_value as Uint8Array | undefined) ?? []);
      if (!blob.length) continue;
      const tag = blob.subarray(0, 3).toString("latin1");
      const password = win ? (tag === "v20" ? null : winKey ? decryptWindows(blob, winKey) : null) : decryptLinux(blob, keys!);
      if (password === null) {
        skipped++;
        reason = tag === "v20" ? "app-bound" : win ? (winKey ? "unreadable" : "no key") : tag === "v11" && !keys!.v11 ? "no keyring" : "unreadable";
        continue;
      }
      logins.push({
        origin: String(r.origin_url ?? ""),
        action: String(r.action_url ?? ""),
        usernameElement: String(r.username_element ?? ""),
        username: String(r.username_value ?? ""),
        passwordElement: String(r.password_element ?? ""),
        password,
        realm: String(r.signon_realm ?? ""),
      });
    }
  } finally {
    db.close();
  }
  return { logins, skipped: skipped ? { count: skipped, reason } : undefined };
}

export function readChromium(b: ChromiumBrowser, profile: string, kinds: string[]): ChromiumRead {
  const dir = profile === "." ? b.dir : join(b.dir, profile);
  const work = mkdtempSync(join(tmpdir(), "melon-import-"));
  const out: ChromiumRead = {};
  try {
    if (kinds.includes("favorites") && existsSync(join(dir, "Bookmarks"))) out.bookmarks = parseBookmarks(readFileSync(join(dir, "Bookmarks"), "utf8"));
    if (kinds.includes("history")) out.history = readHistory(join(dir, "History"), work);
    if (kinds.includes("passwords")) {
      const p = readPasswords(b, dir, work);
      out.passwords = p.logins;
      out.passwordsSkipped = p.skipped;
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return out;
}

export const chromiumImportModule: ModuleFactory = (_ctx: CoreContext): CoreModule => ({
  name: "chromiumImport",
  handlers: {
    /** The Chromium-family browsers on this computer with their profiles. */
    "spaces.importChromiumList": async () => ({
      browsers: findBrowsers().map((b) => ({ id: b.id, name: b.name, profiles: b.profiles })),
    }),
    /** Bookmarks, history and passwords of one profile (`favorites`, `history`, `passwords`). */
    "spaces.importChromiumRead": async (p: { browser: string; profile: string; kinds: string[] }) => {
      const b = findBrowsers().find((x) => x.id === p.browser);
      if (!b) throw new Error("That browser isn't here.");
      return readChromium(b, p.profile, p.kinds);
    },
  } as never,
});
