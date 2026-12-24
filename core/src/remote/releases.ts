/**
 * Released melon-service runtimes, as Melon Cloud lists them (served from updates.melon.surf).
 *
 * melon-service has its own MAJOR.MINOR.PATCH version (0.9.0); the Melon app bundles one and records it. As in T3 Code, a
 * client pins every remote host to that runtime: on connect, a host running an older one is moved to the client's. The cloud only says
 * where an artifact is; nothing is installed unless its Ed25519 release signature verifies against the pinned key.
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { compareVersions, isReleaseVersion, RELEASE_PUBKEY, verifyRelease, type IndexEntry } from "./updater.js";

export { compareVersions, isReleaseVersion, melonPart } from "./updater.js";

/** A released artifact: an index entry plus where to download it. */
export interface ReleasedRuntime extends IndexEntry {
  url: string;
  size: number;
}

/** Where releases are looked up: MELON_UPDATE_URL, else the Melon Cloud this build talks to. */
export const releaseFeed = (): string | null => {
  const u = process.env.MELON_UPDATE_URL || process.env.MELON_CLOUD_URL || "";
  return /^https:\/\/|^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(u) ? u.replace(/\/+$/, "") : null;
};

/** A release URL a host may download: https, or plain http on loopback (a development feed). */
const okUrl = (u: string): boolean => /^https:\/\//.test(u) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(u);

async function lookup(path: string, os: string, arch: string, extra: Record<string, string> = {}, feedOverride?: string): Promise<ReleasedRuntime | null> {
  const feed = feedOverride ?? releaseFeed();
  if (!feed || !RELEASE_PUBKEY) return null; // without a pinned key no downloaded runtime is trusted
  const q = new URLSearchParams({ os, arch, ...extra });
  const res = await fetch(`${feed}/v1/updates/melon-service/${path}?${q}`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`release lookup failed (HTTP ${res.status})`);
  const r = (await res.json()) as Partial<ReleasedRuntime>;
  if (!r.version || !r.url || !r.sha256 || !r.sig || !okUrl(r.url) || !/^[0-9a-f]{64}$/.test(r.sha256))
    throw new Error("the release feed returned an incomplete entry");
  const entry: ReleasedRuntime = {
    version: r.version,
    os,
    arch,
    path: r.url.split("/").pop() ?? `melon-service-${r.version}-${os}-${arch}.tar.gz`,
    sha256: r.sha256,
    sig: r.sig,
    url: r.url,
    size: Number(r.size) || 0,
  };
  verifyRelease(entry); // throws on a missing/invalid signature
  return entry;
}

/** An older release is signed too: a feed that answers with another version than the one asked for is refused. */
const exactly = (version: string, r: ReleasedRuntime | null): ReleasedRuntime | null => {
  if (r && compareVersions(r.version, version) !== 0) throw new Error(`the release feed answered with ${r.version} instead of ${version}`);
  return r;
};

/** The runtime released with exactly `version` (what a client pins its hosts to). */
export const releasedRuntime = (version: string, os: string, arch: string, feed?: string): Promise<ReleasedRuntime | null> =>
  isReleaseVersion(version) ? lookup(encodeURIComponent(version), os, arch, {}, feed).then((r) => exactly(version, r)) : Promise.resolve(null);

/** The newest released runtime on a channel (`melon-service update --latest` on a headless host). */
export const latestRuntime = (os: string, arch: string, channel = "stable", feed?: string): Promise<ReleasedRuntime | null> =>
  lookup("latest", os, arch, { channel }, feed);

const fileSha256 = (p: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(p)
      .on("data", (c) => h.update(c))
      .on("error", reject)
      .on("end", () => resolve(h.digest("hex")));
  });

/** Download a released artifact into `cacheDir` (reused while its checksum holds) and return its local path. */
export async function downloadRuntime(r: ReleasedRuntime, cacheDir: string): Promise<string> {
  mkdirSync(cacheDir, { recursive: true });
  const dest = join(cacheDir, `melon-service-${r.version}-${r.os}-${r.arch}.tar.gz`);
  if (existsSync(dest) && (await fileSha256(dest)) === r.sha256) return dest;
  const part = `${dest}.part-${process.pid}`;
  try {
    const res = await fetch(r.url, { signal: AbortSignal.timeout(15 * 60_000) });
    if (!res.ok || !res.body) throw new Error(`download failed (HTTP ${res.status})`);
    await pipeline(Readable.fromWeb(res.body as never), createWriteStream(part));
    if (r.size && statSync(part).size !== r.size) throw new Error("download was incomplete");
    if ((await fileSha256(part)) !== r.sha256) throw new Error("download failed its checksum");
    renameSync(part, dest);
    return dest;
  } finally {
    rmSync(part, { force: true });
  }
}
