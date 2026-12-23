#!/usr/bin/env node
/**
 * Is the Chromium that Melon is built on (engine/config.env) still current? Compares it with Chrome's stable releases for
 * macOS (Google's public version list; only the platform is sent) and fails once a newer release has been out for longer than the
 * deadline: most of them fix security holes that are public from that day on.
 *   node tooling/check-chromium.mjs [--days 7]     .github/workflows/chromium.yml runs it every day
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const DEADLINE_DAYS = 7;
const DAY = 86_400_000;
const FEED =
  "https://versionhistory.googleapis.com/v1/chrome/platforms/mac/channels/stable/versions/all/releases?order_by=version%20desc&page_size=200";

export function compareVersions(a, b) {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 4; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

/** The version the engine builds: the later point release when one is set, else the tag's own. */
export function pinnedVersion(config) {
  const value = (name) => new RegExp(`^${name}="([^"]*)"`, "m").exec(config)?.[1] ?? "";
  const v = value("UC_CHROMIUM_VERSION") || value("UC_MACOS_REF").replace(/-.*/, "");
  if (!/^\d+(\.\d+){3}$/.test(v)) throw new Error("engine/config.env names no exact Chromium version");
  return v;
}

/** Releases newer than `pinned` that reached people (a rollout to nobody doesn't count), by when each first did. */
export function judge(pinned, releases, now = Date.now(), days = DEADLINE_DAYS) {
  const first = new Map();
  for (const r of releases) {
    const at = Date.parse(r.serving?.startTime ?? "");
    if (!(r.fraction > 0) || Number.isNaN(at) || compareVersions(r.version, pinned) <= 0) continue;
    first.set(r.version, Math.min(at, first.get(r.version) ?? Infinity));
  }
  const newer = [...first].map(([version, at]) => ({ version, at })).sort((a, b) => a.at - b.at);
  if (!newer.length) return { state: "current", newer };
  const age = Math.floor((now - newer[0].at) / DAY);
  return { state: age > days ? "overdue" : "behind", age, newer };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf("--days");
  const days = i > 0 ? Number(process.argv[i + 1]) : DEADLINE_DAYS;
  const pinned = pinnedVersion(readFileSync(new URL("../engine/config.env", import.meta.url), "utf8"));
  const res = await fetch(FEED, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`Chrome's version list answered ${res.status}`);
  const { releases } = await res.json();
  if (!Array.isArray(releases) || !releases.length) throw new Error("Chrome's version list is empty");
  const r = judge(pinned, releases, Date.now(), days);
  const latest = r.newer
    .map((n) => n.version)
    .sort(compareVersions)
    .pop();
  if (r.state === "current") console.log(`Chromium ${pinned} is current.`);
  else {
    const line = `Chromium ${pinned} is ${r.newer.length} release${r.newer.length === 1 ? "" : "s"} behind Chrome stable (${latest}); the first one missed came out ${r.age} day${r.age === 1 ? "" : "s"} ago (deadline: ${days}).`;
    console.log(
      r.state === "overdue"
        ? `${process.env.GITHUB_ACTIONS ? "::error::" : ""}${line} Update it: docs/guide/updating-chromium.md`
        : line,
    );
    if (r.state === "overdue") process.exitCode = 1;
  }
}
