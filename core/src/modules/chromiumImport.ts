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
 *  - Cookies: `Network/Cookies`, encrypted as the passwords are (the Mac imports these too).
 *  - Extensions: the ids of the enabled Web Store ones, which the shell installs again from the store (as the Mac does).
 *
 * Firefox's cookies are read here as well (`cookies.sqlite`, not encrypted): Chrome's importer has no reader for them.
 */
import { createDecipheriv, pbkdf2Sync } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "../remote/db.js";
import type { CoreContext } from "../ctx.js";
import { parseBookmarksFile } from "./bookmarksFile.js";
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
export interface ImportedCookie {
  /** With a leading dot for a cookie its whole domain gets. */
  host: string;
  path: string;
  name: string;
  value: string;
  secure: boolean;
  httpOnly: boolean;
  /** Unix ms; 0 for one that ends with the session. */
  expires: number;
  sameSite: "unspecified" | "none" | "lax" | "strict";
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
export interface ImportedExtension {
  id: string;
  name: string;
}
export interface ChromiumRead {
  extensions?: ImportedExtension[];
  bookmarks?: ImportedBookmark[];
  history?: ImportedHistory[];
  passwords?: ImportedLogin[];
  /** Logins that could not be read, and why ("app-bound" on Windows, "no key"). */
  passwordsSkipped?: { count: number; reason: string };
  cookies?: ImportedCookie[];
  cookiesSkipped?: { count: number; reason: string };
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
    if (node) walk(node, name === "other" ? ["Other bookmarks"] : name === "synced" ? ["Mobile bookmarks"] : [], name === "bookmark_bar");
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
  return linuxBytes(blob, keys)?.toString("utf8") ?? null;
}
function linuxBytes(blob: Buffer, keys: { v10: Buffer; v11?: Buffer | null }): Buffer | null {
  const tag = blob.subarray(0, 3).toString("latin1");
  const key = tag === "v10" ? keys.v10 : tag === "v11" ? keys.v11 : null;
  if (!key || blob.length < 3 + 16) return null;
  try {
    const d = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
    return Buffer.concat([d.update(blob.subarray(3)), d.final()]);
  } catch {
    return null;
  }
}

/** AES-256-GCM, the Windows "v10": 12-byte nonce, ciphertext, 16-byte tag. */
export function decryptWindows(blob: Buffer, key: Buffer): string | null {
  return windowsBytes(blob, key)?.toString("utf8") ?? null;
}
function windowsBytes(blob: Buffer, key: Buffer): Buffer | null {
  if (blob.subarray(0, 3).toString("latin1") !== "v10" || blob.length < 3 + 12 + 16) return null;
  try {
    const d = createDecipheriv("aes-256-gcm", key, blob.subarray(3, 15));
    d.setAuthTag(blob.subarray(blob.length - 16));
    return Buffer.concat([d.update(blob.subarray(15, blob.length - 16)), d.final()]);
  } catch {
    return null;
  }
}

/** The key `Local State` wraps with DPAPI (the current user's), unwrapped through PowerShell. */
function windowsKey(dir: string): Buffer | null {
  try {
    const wrapped = (JSON.parse(readFileSync(join(dir, "Local State"), "utf8").replace(/^\uFEFF/, "")) as { os_crypt?: { encrypted_key?: string } }).os_crypt?.encrypted_key;
    if (!wrapped) return null;
    const blob = Buffer.from(wrapped, "base64");
    if (blob.subarray(0, 5).toString("latin1") !== "DPAPI") return null;
    // The blob goes in the environment: arguments after -Command are joined into the command text, never into $args.
    const script = "Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String($env:MELON_DPAPI_BLOB); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser'))";
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, env: { ...process.env, MELON_DPAPI_BLOB: blob.subarray(5).toString("base64") } });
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

/** Rows of a CSV file: quoted fields with commas, doubled quotes and line breaks inside, a byte order mark, CRLF. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.length > 1 || row[0] !== "") rows.push(row);
  return rows;
}

const CSV_COLUMNS = {
  url: ["url", "login_uri", "website", "web site", "login url", "origin", "hostname", "site"],
  username: ["username", "login_username", "user name", "user", "login", "email", "login name"],
  password: ["password", "login_password", "pass"],
  /** Firefox's export: a login for a basic-auth prompt has a realm, not a form. */
  httpRealm: ["httprealm"],
  action: ["formactionorigin"],
};

/**
 * The passwords file a browser exports (Chrome, Edge and Brave: name,url,username,password,note; Firefox: url,username,password,
 * httpRealm,formActionOrigin,...; Safari and Apple Passwords: Title,URL,Username,Password,Notes,OTPAuth; 1Password, Bitwarden,
 * LastPass, Dashlane: their own column names), read by its header row. Chrome keeps passwords it protects with the machine
 * (app-bound encryption) away from other programs, but exports them to such a file when the person asks it to.
 */
export function parsePasswordsCsv(text: string): { logins: ImportedLogin[]; skipped: number } {
  const rows = parseCsv(text);
  const header = (rows.shift() ?? []).map((h) => h.trim().toLowerCase());
  const col = (names: string[]) => header.findIndex((h) => names.includes(h));
  const [url, user, pass, realmAt, actionAt] = [col(CSV_COLUMNS.url), col(CSV_COLUMNS.username), col(CSV_COLUMNS.password), col(CSV_COLUMNS.httpRealm), col(CSV_COLUMNS.action)];
  if (url < 0 || pass < 0) throw new Error("This doesn't look like a passwords file: it needs a URL and a Password column.");
  const logins: ImportedLogin[] = [];
  let skipped = 0;
  const seen = new Set<string>();
  for (const r of rows) {
    const password = r[pass] ?? "";
    let address = (r[url] ?? "").trim();
    if (!password || !address || (realmAt >= 0 && (r[realmAt] ?? "").trim())) {
      skipped++;
      continue;
    }
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(address)) address = `https://${address}`;
    let origin: URL;
    try {
      origin = new URL(address);
    } catch {
      skipped++;
      continue;
    }
    if (origin.protocol !== "https:" && origin.protocol !== "http:") {
      skipped++;
      continue;
    }
    origin.hash = "";
    const username = (r[user] ?? "").trim();
    const key = `${origin.origin}\0${username}\0${password}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const action = actionAt >= 0 ? (r[actionAt] ?? "").trim() : "";
    logins.push({ origin: origin.href, action, usernameElement: "", username, passwordElement: "", password, realm: `${origin.origin}/` });
  }
  return { logins, skipped };
}

/** Where a Chromium browser keeps its passwords page: the address it opens and the program (Windows keeps programs in known places, not on a search path Melon itself may be on). */
const PASSWORD_PAGES: Record<string, { page: string; win: string[]; linux: string[] }> = {
  chrome: { page: "chrome://password-manager/settings", win: ["Google\\Chrome\\Application\\chrome.exe"], linux: ["google-chrome", "google-chrome-stable"] },
  edge: { page: "edge://wallet/passwords", win: ["Microsoft\\Edge\\Application\\msedge.exe"], linux: ["microsoft-edge", "microsoft-edge-stable"] },
  brave: { page: "brave://password-manager/settings", win: ["BraveSoftware\\Brave-Browser\\Application\\brave.exe"], linux: ["brave-browser", "brave"] },
  vivaldi: { page: "vivaldi://settings/passwords", win: ["Vivaldi\\Application\\vivaldi.exe"], linux: ["vivaldi"] },
  chromium: { page: "chrome://password-manager/settings", win: ["Chromium\\Application\\chrome.exe"], linux: ["chromium", "chromium-browser"] },
  firefox: { page: "about:logins", win: ["Mozilla Firefox\\firefox.exe"], linux: ["firefox", "firefox-esr"] },
};

/** Opens that browser's passwords page, where "Export passwords" is. Resolves to false when the browser isn't found. */
export function openPasswordsPage(id: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  const known = PASSWORD_PAGES[id];
  if (!known) return false;
  let exe: string | undefined;
  if (platform === "win32") {
    const roots = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA].filter((x): x is string => !!x);
    exe = roots.flatMap((r) => known.win.map((rel) => join(r, rel.replaceAll("\\", "/")))).find((f) => existsSync(f));
  } else {
    exe = known.linux.find((name) => spawnSync("which", [name], { encoding: "utf8" }).status === 0);
  }
  if (!exe) return false;
  spawn(exe, [known.page], { detached: true, stdio: "ignore" }).unref();
  return true;
}

const SAME_SITE: Record<number, ImportedCookie["sameSite"]> = { 0: "none", 1: "lax", 2: "strict" };

export function readCookies(b: ChromiumBrowser, profileDir: string, work: string, platform: NodeJS.Platform = process.platform): { cookies: ImportedCookie[]; skipped?: { count: number; reason: string } } {
  const copy = readableCopy(existsSync(join(profileDir, "Network", "Cookies")) ? join(profileDir, "Network", "Cookies") : join(profileDir, "Cookies"), work);
  if (!copy) return { cookies: [] };
  const win = platform === "win32";
  const keys = win ? null : { v10: linuxKey("peanuts"), v11: (() => { const p = secretPassword(b.secretApp); return p ? linuxKey(p) : null; })() };
  const winKey = win ? windowsKey(b.dir) : null;
  const db = openSqlite(copy);
  const cookies: ImportedCookie[] = [];
  let skipped = 0;
  let reason = "";
  try {
    // From version 24 the encrypted value starts with the SHA-256 of the cookie's host.
    const hashed = Number((db.prepare("SELECT value FROM meta WHERE key = 'version'").all() as J[])[0]?.value ?? 0) >= 24;
    const rows = db.prepare("SELECT host_key, path, name, value, encrypted_value, expires_utc / 1000 AS expires_ms, has_expires, is_secure, is_httponly, samesite FROM cookies").all() as J[];
    for (const r of rows) {
      const expires = r.has_expires ? Number(r.expires_ms) - WEBKIT_EPOCH_MS : 0;
      if (expires && expires < Date.now()) continue;
      let value = String(r.value ?? "");
      const blob = Buffer.from((r.encrypted_value as Uint8Array | undefined) ?? []);
      if (blob.length) {
        const tag = blob.subarray(0, 3).toString("latin1");
        const plain = win ? (tag !== "v20" && winKey ? windowsBytes(blob, winKey) : null) : linuxBytes(blob, keys!);
        if (!plain) {
          skipped++;
          reason = tag === "v20" ? "app-bound" : win ? (winKey ? "unreadable" : "no key") : tag === "v11" && !keys!.v11 ? "no keyring" : "unreadable";
          continue;
        }
        value = plain.subarray(hashed ? 32 : 0).toString("utf8");
      }
      cookies.push({ host: String(r.host_key ?? ""), path: String(r.path ?? "/"), name: String(r.name ?? ""), value, secure: !!r.is_secure, httpOnly: !!r.is_httponly, expires, sameSite: SAME_SITE[Number(r.samesite)] ?? "unspecified" });
    }
  } finally {
    db.close();
  }
  return { cookies, skipped: skipped ? { count: skipped, reason } : undefined };
}

/** Firefox's folders: the distribution's package, the snap and the Flatpak on Linux; %APPDATA% on Windows. */
function firefoxDirs(env: Env): string[] {
  if (env.platform === "win32") return env.appData ? [join(env.appData, "Mozilla", "Firefox")] : [];
  return [join(env.home, ".mozilla", "firefox"), join(env.home, "snap", "firefox", "common", ".mozilla", "firefox"), join(env.home, ".var", "app", "org.mozilla.firefox", ".mozilla", "firefox")];
}

/** The folder of the Firefox profile called `name` (profiles.ini), else of the default one. */
export function firefoxProfileDir(name: string, env: Env = { home: homedir(), platform: process.platform, appData: process.env.APPDATA }): string | null {
  const found: { dir: string; name: string; isDefault: boolean }[] = [];
  for (const root of firefoxDirs(env)) {
    const ini = join(root, "profiles.ini");
    if (!existsSync(ini)) continue;
    for (const section of readFileSync(ini, "utf8").split(/^(?=\[)/m)) {
      if (!section.startsWith("[Profile")) continue;
      const at = (key: string) => new RegExp(`^${key}=(.*?)\\r?$`, "m").exec(section)?.[1] ?? "";
      const path = at("Path");
      if (path) found.push({ dir: at("IsRelative") === "0" ? path : join(root, path), name: at("Name"), isDefault: at("Default") === "1" });
    }
  }
  const held = found.filter((p) => existsSync(join(p.dir, "cookies.sqlite")));
  return (held.find((p) => p.name === name) ?? held.find((p) => p.isDefault) ?? held[0])?.dir ?? null;
}

/**
 * Where a Firefox profile keeps its logins. Chrome's importer reads `logins.json` (up to the Firefox that moved them to the
 * application-services store, `logins.db`, whose entries only Firefox can open): for that store the count is known and the logins
 * can come over through Firefox's own export file.
 */
export function firefoxLoginsStore(profileDir: string, work: string): { store: "json" | "db" | "none"; count: number } {
  if (existsSync(join(profileDir, "logins.json"))) return { store: "json", count: 0 };
  const copy = readableCopy(join(profileDir, "logins.db"), work);
  if (!copy) return { store: "none", count: 0 };
  const db = openSqlite(copy);
  try {
    const n = (table: string) => Number((db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as J).n ?? 0);
    return { store: "db", count: Math.max(n("loginsL"), n("loginsM")) };
  } catch {
    return { store: "none", count: 0 };
  } finally {
    db.close();
  }
}

export function readFirefoxCookies(profileDir: string, work: string): ImportedCookie[] {
  const copy = readableCopy(join(profileDir, "cookies.sqlite"), work);
  if (!copy) return [];
  const db = openSqlite(copy);
  try {
    // Cookies of a container tab (`originAttributes`) belong to that container's sign-in, not to the profile.
    const rows = db.prepare("SELECT host, path, name, value, expiry, isSecure, isHttpOnly, sameSite FROM moz_cookies WHERE originAttributes = ''").all() as J[];
    return rows.flatMap((r) => {
      // Seconds before Firefox 142, milliseconds since.
      const expiry = Number(r.expiry);
      const expires = expiry > 1e12 ? expiry : expiry * 1000;
      if (expires < Date.now()) return [];
      return [{ host: String(r.host ?? ""), path: String(r.path ?? "/"), name: String(r.name ?? ""), value: String(r.value ?? ""), secure: !!r.isSecure, httpOnly: !!r.isHttpOnly, expires, sameSite: SAME_SITE[Number(r.sameSite)] ?? "unspecified" }];
    });
  } finally {
    db.close();
  }
}

/** Extensions Chrome puts in every profile; nothing the person chose. */
const BUILT_IN_EXTENSIONS = new Set([
  "ghbmnnjooekpmoecnnnilnnbdlolhkhi", "nmmhkkegccagdldgiimedpiccmgmieda", "pjkljhegncpnkpknbcohdijeoejaedia",
  "apdfllckaahabafndbhieahigkjlhalf", "blpcfgokakmgnkcojhhkbfbldkacnbeo", "aohghmighlieiainnegkcijnfilokake",
  "felcaaldnbdncclmgdcncolpebgiejap", "aapocclcgogkmnckokdopfmhonfmgoek",
]);

type Json = Record<string, any>;
const readJson = (file: string): Json | undefined => {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Json;
  } catch {
    return undefined;
  }
};

/** The enabled Web Store extensions of a profile: what the person installed, not Chrome's own (ProfileImport+Sources.swift). */
export function readExtensions(profileDir: string): ImportedExtension[] {
  const settings: Json = {};
  for (const name of ["Secure Preferences", "Preferences"]) Object.assign(settings, readJson(join(profileDir, name))?.extensions?.settings);
  const out: ImportedExtension[] = [];
  for (const [id, v] of Object.entries(settings as Record<string, Json>)) {
    if (!/^[a-p]{32}$/.test(id) || BUILT_IN_EXTENSIONS.has(id)) continue;
    if (v?.from_webstore !== true || ![1, 6].includes(v.location) || v.was_installed_by_default === true || v.was_installed_by_oem === true) continue;
    // Disabled: a state of 0 (older Chrome) or any disable reason.
    if (v.state === 0 || (Array.isArray(v.disable_reasons) ? v.disable_reasons.length : v.disable_reasons)) continue;
    // The unpacked copy: Preferences does not always repeat the manifest.
    const versions = join(profileDir, "Extensions", id);
    const version = existsSync(versions) ? readdirSync(versions).sort().at(-1) : undefined;
    const files = version ? join(versions, version) : undefined;
    const manifest: Json | undefined = v.manifest ?? (files ? readJson(join(files, "manifest.json")) : undefined);
    // Hosted apps and themes aren't extensions.
    if (manifest?.app || manifest?.theme) continue;
    let name = typeof manifest?.name === "string" && manifest.name ? (manifest.name as string) : id;
    const key = /^__MSG_(.+)__$/.exec(name)?.[1]?.toLowerCase();
    if (key) {
      name = id;
      for (const locale of [manifest?.default_locale ?? "en", "en", "en_US"]) {
        const messages = files ? readJson(join(files, "_locales", String(locale), "messages.json")) : undefined;
        const message = Object.entries(messages ?? {}).find(([k]) => k.toLowerCase() === key)?.[1] as Json | undefined;
        if (message?.message) {
          name = String(message.message);
          break;
        }
      }
    }
    out.push({ id, name });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

export function readChromium(b: ChromiumBrowser, profile: string, kinds: string[]): ChromiumRead {
  const dir = profile === "." ? b.dir : join(b.dir, profile);
  const work = mkdtempSync(join(tmpdir(), "melon-import-"));
  const out: ChromiumRead = {};
  try {
    if (kinds.includes("favorites") && existsSync(join(dir, "Bookmarks"))) out.bookmarks = parseBookmarks(readFileSync(join(dir, "Bookmarks"), "utf8"));
    if (kinds.includes("history")) out.history = readHistory(join(dir, "History"), work);
    if (kinds.includes("extensions")) out.extensions = readExtensions(dir);
    if (kinds.includes("passwords")) {
      const p = readPasswords(b, dir, work);
      out.passwords = p.logins;
      out.passwordsSkipped = p.skipped;
    }
    if (kinds.includes("cookies")) {
      const c = readCookies(b, dir, work);
      out.cookies = c.cookies;
      out.cookiesSkipped = c.skipped;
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
      browsers: findBrowsers().map((b) => ({
        id: b.id,
        name: b.name,
        // With each profile's extensions by name, which the import screen lists before it brings them over.
        profiles: b.profiles.map((p) => ({ ...p, extensions: readExtensions(p.id === "." ? b.dir : join(b.dir, p.id)).map((x) => x.name) })),
      })),
    }),
    /** One profile's `favorites`, `history`, `passwords`, `cookies` and `extensions`, as asked. */
    "spaces.importChromiumRead": async (p: { browser: string; profile: string; kinds: string[] }) => {
      const b = findBrowsers().find((x) => x.id === p.browser);
      if (!b) throw new Error("That browser isn't here.");
      return readChromium(b, p.profile, p.kinds);
    },
    /** A passwords file the person exported from a browser (or a password manager): its logins, for the engine's profile writer. */
    "spaces.importPasswordsCsv": async (p: { text: string }) => {
      if (typeof p.text !== "string" || p.text.length > 50_000_000) throw new Error("That file is too big to be a passwords file.");
      return parsePasswordsCsv(p.text);
    },
    /** The text of a bookmarks file the person picked in the shell (bookmarksFile.ts): its web bookmarks and folders. */
    "spaces.importBookmarksFile": async (p: { text: string }) => {
      if (typeof p.text !== "string") throw new Error("That file isn't a bookmarks file.");
      return parseBookmarksFile(p.text);
    },
    /** Which store a Firefox profile keeps its logins in, and how many are in it (Chrome's importer reads only the older one). */
    "spaces.importFirefoxLogins": async (p: { profile: string }) => {
      const dir = firefoxProfileDir(p.profile);
      if (!dir) return { store: "none", count: 0 };
      const work = mkdtempSync(join(tmpdir(), "melon-import-"));
      try {
        return firefoxLoginsStore(dir, work);
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    },
    /** Opens a Chromium browser's passwords page, to export them from. */
    "spaces.importOpenPasswords": async (p: { browser: string }) => ({ opened: openPasswordsPage(p.browser) }),
    /** The cookies of one Firefox profile; Chrome's importer reads the rest of it. */
    "spaces.importFirefoxCookies": async (p: { profile: string }) => {
      const dir = firefoxProfileDir(p.profile);
      if (!dir) throw new Error("Firefox's cookies aren't here.");
      const work = mkdtempSync(join(tmpdir(), "melon-import-"));
      try {
        return { cookies: readFirefoxCookies(dir, work) };
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    },
  } as never,
});
