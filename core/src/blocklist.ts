/**
 * Local Safe Browsing replacement, Core half. The engine's navigation throttle blocks hosts listed in
 * `MELON_BLOCKLIST_FILE`; this keeps that file fresh from public feeds. The list is downloaded, never queried
 * per URL, so nothing about the user's browsing leaves the machine. Disable with MELON_BLOCKLIST=0.
 */
import fs from "node:fs";
import path from "node:path";
import { logWarn } from "./log.js";

export const BLOCKLIST_FEEDS = [
  // abuse.ch URLhaus — hosts currently serving malware (hosts-file format).
  "https://urlhaus.abuse.ch/downloads/hostfile/",
  // Phishing.Database — currently active phishing domains (one per line).
  "https://raw.githubusercontent.com/Phishing-Database/Phishing.Database/master/phishing-domains-ACTIVE.txt",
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
    if (HOST_RE.test(host)) out.add(host);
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

/** Download every feed and atomically rewrite `file`. Feeds that fail are skipped (the old list stays if all fail). */
export async function refreshBlocklist(
  file: string,
  feeds: string[] = BLOCKLIST_FEEDS,
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  const hosts = new Set<string>();
  let ok = 0;
  for (const url of feeds) {
    try {
      for (const h of parseBlocklist(await fetchFeed(url, fetchImpl))) hosts.add(h);
      ok++;
    } catch (err) {
      logWarn("blocklist", `feed failed (${url})`, err);
    }
  }
  if (ok === 0) return 0;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(
    tmp,
    `# Melon blocklist — ${new Date().toISOString()} — ${hosts.size} hosts\n${[...hosts].join("\n")}\n`,
    { mode: 0o600 },
  );
  fs.renameSync(tmp, file);
  return hosts.size;
}

/** Start the periodic refresh (first run shortly after boot so it never competes with startup). */
export function startBlocklistUpdater(): void {
  const file = process.env.MELON_BLOCKLIST_FILE;
  if (!file || process.env.MELON_BLOCKLIST === "0") return;
  const run = () => {
    void refreshBlocklist(file).catch((err) => logWarn("blocklist", "refresh failed", err));
  };
  const first = setTimeout(run, 15_000);
  first.unref();
  const t = setInterval(run, REFRESH_MS);
  t.unref();
}
