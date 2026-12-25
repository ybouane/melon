/**
 * Local Safe Browsing replacement, Core half. The engine's navigation throttle blocks hosts listed in
 * `MELON_BLOCKLIST_FILE`; this keeps that file fresh from public feeds. The list is downloaded, never queried
 * per URL, so nothing about the user's browsing leaves the machine. Disable with MELON_BLOCKLIST=0.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { logWarn } from "./log.js";

export const BLOCKLIST_FEEDS = [
  // malware-filter (curbengh): URLhaus's malware hosts and PhishTank/OpenPhish/IPThreat's phishing hosts, with popular
  // domains taken out (Tranco and Cloudflare Radar top lists) so a site that merely hosted one bad page isn't blocked.
  // They replace URLhaus's own host file (it needs an API key since 21 Oct 2026) and Phishing.Database, which listed
  // whole domains like gravatar.com and sites.google.com.
  "https://malware-filter.gitlab.io/malware-filter/urlhaus-filter-hosts.txt",
  "https://malware-filter.gitlab.io/malware-filter/phishing-filter-hosts.txt",
];

/**
 * Shared platforms a feed must never block whole (their users' pages can be bad; the platform isn't). A listed host
 * under one of them (`someone.wordpress.com`) still counts: only the platform itself and its own subdomains above
 * users' pages are spared. The engine blocks a host's subdomains too, so one wrong entry here blocks every page.
 */
const NEVER_BLOCK = new Set([
  "gravatar.com", "en.gravatar.com", "wordpress.com", "google.com", "sites.google.com", "docs.google.com",
  "drive.google.com", "plus.google.com", "appengine.google.com", "github.com", "github.io", "githubusercontent.com",
  "gitlab.com", "gitlab.io", "microsoft.com", "live.com", "office.com", "sharepoint.com", "onedrive.live.com",
  "apple.com", "icloud.com", "dropbox.com", "box.com", "amazonaws.com", "s3.amazonaws.com", "cloudfront.net",
  "azurewebsites.net", "blob.core.windows.net", "web.app", "firebaseapp.com", "pages.dev", "workers.dev", "netlify.app",
  "vercel.app", "herokuapp.com", "weebly.com", "wixsite.com", "blogspot.com", "medium.com", "notion.site", "canva.com",
  "linkedin.com", "facebook.com", "instagram.com", "twitter.com", "x.com", "youtube.com", "t.me", "telegram.org",
  "discord.com", "discord.gg", "bit.ly", "tinyurl.com", "forms.gle", "typeform.com", "jotform.com", "webflow.io",
]);

/**
 * Ad and tracker domains for the engine's content blocker (MELON_ADBLOCK_FILE): blocked when a page loads them as
 * third parties. Domain lists (the data, downloaded at run time, not shipped): HaGeZi's Light list and Peter Lowe's.
 */
export const ADBLOCK_FEEDS = [
  "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/light-onlydomains.txt",
  "https://pgl.yoyo.org/adservers/serverlist.php?hostformat=nohtml&showintro=0&mimetype=plaintext",
];

const REFRESH_MS = 12 * 60 * 60 * 1000;
const MAX_FEED_BYTES = 64 * 1024 * 1024;
const HOST_RE = /^(?=.{1,253}$)([a-z0-9-]+\.)+[a-z0-9-]+$/;

/** Parse hosts-style / plain-domain text into valid, lowercase, de-duplicated hostnames. IPv4 literals are kept (URLhaus lists malware IPs); local names are dropped. */
export function parseBlocklist(text: string): string[] {
  const out = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    const host = parts[parts.length - 1]!.toLowerCase();
    if (host === "localhost" || host.endsWith(".local")) continue;
    if (HOST_RE.test(host) && !NEVER_BLOCK.has(host)) out.add(host);
  }
  return [...out];
}

async function fetchFeed(url: string, fetchImpl: typeof fetch): Promise<string> {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > MAX_FEED_BYTES) throw new Error("feed too large");
  return text;
}

/** After this long a list that looks wrong is taken anyway: the feed really did change. */
const DOUBT_MS = 7 * 24 * 60 * 60 * 1000;

/** An error page parses to nothing; a list that lost most of its hosts, or grew many times over, isn't the same list. */
function plausible(now: string[], last: { hosts: string[]; age: number } | null): boolean {
  if (now.length === 0) return false;
  if (!last || last.hosts.length < 1000 || last.age > DOUBT_MS) return true;
  return now.length > last.hosts.length / 3 && now.length < last.hosts.length * 5;
}

function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readLast(file: string): { hosts: string[]; age: number } | null {
  try {
    return { hosts: fs.readFileSync(file, "utf8").split("\n").filter(Boolean), age: Date.now() - fs.statSync(file).mtimeMs };
  } catch {
    return null;
  }
}

/**
 * Download every feed and atomically rewrite `file`. A feed that fails, or sends something implausible, counts with its
 * last good list (kept beside `file`); the old file stays untouched when no feed answers.
 */
export async function refreshBlocklist(
  file: string,
  feeds: string[] = BLOCKLIST_FEEDS,
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  const hosts = new Set<string>();
  let ok = 0;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const url of feeds) {
    const kept = `${file}.feed-${createHash("sha256").update(url).digest("hex").slice(0, 12)}`;
    const last = readLast(kept);
    let list = last?.hosts ?? [];
    try {
      const fetched = parseBlocklist(await fetchFeed(url, fetchImpl));
      if (!plausible(fetched, last)) throw new Error(`${fetched.length} hosts where there were ${list.length}`);
      list = fetched;
      writeAtomic(kept, list.join("\n"));
      ok++;
    } catch (err) {
      logWarn("blocklist", `feed failed (${url})${list.length ? "; its last list is kept" : ""}`, err);
    }
    for (const h of list) hosts.add(h);
  }
  if (ok === 0) return 0;
  writeAtomic(file, `# Melon blocklist — ${new Date().toISOString()} — ${hosts.size} hosts\n${[...hosts].join("\n")}\n`);
  return hosts.size;
}

/** Start the periodic refreshes (first run shortly after boot so it never competes with startup). */
export function startBlocklistUpdater(): void {
  const lists: [string | undefined, string[]][] = [];
  if (process.env.MELON_BLOCKLIST !== "0") lists.push([process.env.MELON_BLOCKLIST_FILE, BLOCKLIST_FEEDS]);
  if (process.env.MELON_ADBLOCK_UPDATE !== "0") lists.push([process.env.MELON_ADBLOCK_FILE, ADBLOCK_FEEDS]);
  for (const [file, feeds] of lists) {
    if (!file) continue;
    const run = () => {
      void refreshBlocklist(file, feeds).catch((err) => logWarn("blocklist", "refresh failed", err));
    };
    // A missing or stale list is fetched soon after boot; a fresh one waits until it's due.
    let age = Infinity;
    try { age = Date.now() - fs.statSync(file).mtimeMs; } catch { /* missing */ }
    const first = setTimeout(run, Math.max(15_000, REFRESH_MS - age));
    first.unref();
    const t = setInterval(run, REFRESH_MS);
    t.unref();
  }
}
