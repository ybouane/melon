#!/usr/bin/env node
// How many phishing sites does Melon's list block, and does it block real ones? Compares the list Melon downloads
// (core/src/blocklist.ts) with the newest phishing reports and with the most visited sites.
//
//   node tooling/check-phishing.mjs
//
// Only lists of names are read: no reported site is ever opened. Fails when one of the 1,000 most visited sites
// would be blocked.
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const root = fileURLToPath(new URL("..", import.meta.url));
const need = createRequire(join(root, "apps/browser-chrome/package.json"));
const { build } = createRequire(need.resolve("vite"))("esbuild");
const work = mkdtempSync(join(tmpdir(), "melon-phishing-"));
const out = join(work, "blocklist.mjs");
await build({
  entryPoints: [join(root, "core/src/blocklist.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile: out,
  logLevel: "error",
});
const { BLOCKLIST_FEEDS, parseBlocklist } = await import(out);
rmSync(work, { recursive: true, force: true });

const text = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
};
const hostOf = (line) => {
  try {
    return new URL(/^https?:/.test(line) ? line : `http://${line}`).hostname.toLowerCase();
  } catch {
    return null;
  }
};
const hosts = (body) => [
  ...new Set(
    body
      .split(/\r?\n/)
      .map((l) => hostOf(l.trim()))
      .filter(Boolean),
  ),
];

const [lists, reported, visited] = await Promise.all([
  Promise.all(BLOCKLIST_FEEDS.map(text)),
  text("https://openphish.com/feed.txt"), // reported in the last hours
  // Chrome's public list of the most visited sites (CrUX), "origin,rank" with ranks of 1000, 5000, 10000…
  fetch("https://raw.githubusercontent.com/zakird/crux-top-lists/main/data/global/current.csv.gz", {
    signal: AbortSignal.timeout(60_000),
  }).then(async (res) => {
    if (!res.ok) throw new Error(`most visited sites: HTTP ${res.status}`);
    return gunzipSync(Buffer.from(await res.arrayBuffer())).toString();
  }),
]);
const listed = new Set(lists.flatMap(parseBlocklist));
/** As the engine does: a listed host counts for everything under it. */
const blocked = (host) => {
  for (let h = host; h.includes("."); h = h.slice(h.indexOf(".") + 1)) if (listed.has(h)) return true;
  return false;
};
const sites = hosts(reported);
const caught = sites.filter(blocked).length;
const top = (n) =>
  hosts(
    visited
      .split("\n")
      .filter((l) => Number(l.split(",")[1]) <= n)
      .map((l) => l.split(",")[0])
      .join("\n"),
  ).filter(blocked);
const wrong = top(1000);
console.log(`Melon's list: ${listed.size} hosts`);
console.log(
  `Newest phishing sites blocked: ${caught} of ${sites.length} (${((100 * caught) / sites.length).toFixed(1)}%)`,
);
console.log(
  `Most visited sites blocked: ${wrong.length} of the top 1,000, ${top(10_000).length} of 10,000 ${top(10_000).join(" ")}`,
);
if (wrong.length) {
  console.error(`These would be blocked for everyone: ${wrong.join(" ")}`);
  process.exit(1);
}
