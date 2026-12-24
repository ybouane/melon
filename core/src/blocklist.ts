/**
 * Local Safe Browsing replacement, Core half. The engine's navigation throttle blocks hosts listed in
 * `MELON_BLOCKLIST_FILE`; this keeps that file fresh from public feeds. The list is downloaded, never queried
 * per URL, so nothing about the user's browsing leaves the machine. Disable with MELON_BLOCKLIST=0.
 */
import fs from "node:fs";
import path from "node:path";
import { buildRules, parseFilter } from "./filter-rules.js";
import { logWarn } from "./log.js";

export const BLOCKLIST_FEEDS = [
  // malware-filter (curbengh): URLhaus's malware hosts and PhishTank/OpenPhish/IPThreat's phishing hosts, with popular
  // domains taken out (Tranco and Cloudflare Radar top lists) so a site that merely hosted one bad page isn't blocked.
  // They replace URLhaus's own host file (it needs an API key since 21 Oct 2026) and Phishing.Database, which listed
  // whole domains like gravatar.com and sites.google.com.
  "https://malware-filter.gitlab.io/malware-filter/urlhaus-filter-hosts.txt",
  "https://malware-filter.gitlab.io/malware-filter/phishing-filter-hosts.txt",
  // Poland's national CERT: scam sites its staff confirmed, some 20,000 new ones a month (tooling/check-phishing.mjs
  // measures what the lists catch, and that they leave the most visited sites alone).
  "https://hole.cert.pl/domains/v2/domains.txt",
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

/** Full filter lists (which addresses, on which sites, with their exceptions), for the blocker's rules file. */
export const FILTER_FEEDS = ["https://easylist.to/easylist/easylist.txt", "https://easylist.to/easylist/easyprivacy.txt"];

/** Where the engine finds the rules that go with a domain list: `ads.txt` and `ads.rules.json`. */
export const rulesFileOf = (domains: string): string => domains.replace(/\.[^./\\]+$/, "") + ".rules.json";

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
  if (res.url && !res.url.startsWith("https:")) throw new Error("not over HTTPS");
  const text = await res.text();
  if (text.length > MAX_FEED_BYTES) throw new Error("feed too large");
  return text;
}

/**
 * The feeds aren't signed by who makes them: what protects them is HTTPS, `NEVER_BLOCK`, and this. A list that suddenly
 * loses most of its hosts (an error page, a takeover that lets bad sites through) or grows many times over (one that
 * blocks the web) isn't taken. The worst a feed can do is block or not block a site: nothing in it is ever run.
 */
const plausible = (list: string[], last: string[]): boolean =>
  list.length > 0 && (last.length < 1000 || (list.length > last.length / 3 && list.length < last.length * 5));

/** What each feed lists now, or listed last when it can't be had or what comes isn't it. `fresh`: how many answered. */
async function readFeeds(
  file: string,
  feeds: string[],
  parse: (text: string) => string[],
  fetchImpl: typeof fetch,
): Promise<{ lists: string[][]; fresh: number }> {
  const lists: string[][] = [];
  let fresh = 0;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const [i, url] of feeds.entries()) {
    const kept = `${file}.feed${i}`;
    let last: string[] = [];
    try {
      const [from, ...list] = fs.readFileSync(kept, "utf8").split("\n");
      if (from === `# ${url}`) last = list.filter(Boolean);
    } catch {
      /* first run */
    }
    try {
      const list = parse(await fetchFeed(url, fetchImpl));
      if (!plausible(list, last)) throw new Error(`${list.length} entries after ${last.length}: not this feed's list`);
      writeWhole(kept, `# ${url}\n${list.join("\n")}\n`);
      last = list;
      fresh++;
    } catch (err) {
      logWarn("blocklist", `feed failed (${url})${last.length ? "; its last list is kept" : ""}`, err);
    }
    lists.push(last);
  }
  return { lists, fresh };
}

function writeWhole(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Download every feed and atomically rewrite `file`. A feed that fails keeps its last list (the old file stays if all fail). */
export async function refreshBlocklist(
  file: string,
  feeds: string[] = BLOCKLIST_FEEDS,
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  const { lists, fresh } = await readFeeds(file, feeds, parseBlocklist, fetchImpl);
  if (fresh === 0) return 0;
  const hosts = new Set(lists.flat());
  writeWhole(file, `# Melon blocklist — ${new Date().toISOString()} — ${hosts.size} hosts\n${[...hosts].sort().join("\n")}\n`); // sorted: quicker for the engine to load
  return hosts.size;
}

/** The blocker's rules file (filter-rules.ts). Written even when no list could be had: Melon's own rules need none. */
export async function refreshRules(
  file: string,
  feeds: string[] = FILTER_FEEDS,
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  const usable = (text: string) => text.split(/\r?\n/).filter((line) => parseFilter(line));
  const { lists, fresh } = await readFeeds(file, feeds, usable, fetchImpl);
  if (fresh === 0 && fs.existsSync(file)) return 0;
  const rules = buildRules(lists.map((l) => l.join("\n")));
  writeWhole(file, JSON.stringify(rules));
  return rules.length;
}

/** Start the periodic refreshes (first run shortly after boot so it never competes with startup). */
export function startBlocklistUpdater(): void {
  const { MELON_BLOCKLIST_FILE: hosts, MELON_ADBLOCK_FILE: ads } = process.env;
  const jobs: { files: string[]; refresh: () => Promise<unknown> }[] = [];
  if (hosts && process.env.MELON_BLOCKLIST !== "0") jobs.push({ files: [hosts], refresh: () => refreshBlocklist(hosts, BLOCKLIST_FEEDS) });
  if (ads && process.env.MELON_ADBLOCK_UPDATE !== "0") {
    const rules = rulesFileOf(ads);
    // The rules first: the shell loads both once it sees the domain list change.
    jobs.push({ files: [ads, rules], refresh: () => refreshRules(rules).finally(() => refreshBlocklist(ads, ADBLOCK_FEEDS)) });
  }
  for (const { files, refresh } of jobs) {
    const run = () => {
      void refresh().catch((err) => logWarn("blocklist", "refresh failed", err));
    };
    // A missing or stale list is fetched soon after boot; a fresh one waits until it's due.
    const age = Math.max(...files.map((f) => {
      try { return Date.now() - fs.statSync(f).mtimeMs; } catch { return Infinity; }
    }));
    const first = setTimeout(run, Math.max(15_000, REFRESH_MS - age));
    first.unref();
    const t = setInterval(run, REFRESH_MS);
    t.unref();
  }
}
