/**
 * Versioned, integrity-verified, atomic runtime installs on THIS machine (the `melon-core update` command and the
 * same logic the SSH installer applies remotely). Layout under <root> (default ~/.melon-core):
 *   versions/<version>-<sha12>/   immutable installs        current -> versions/…   (atomic symlink flip)
 *   previous -> …                 rollback target           data/                    identity, devices, projects, agent
 *                                                                                    sessions — NEVER touched
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { verifyMessage } from "./crypto.js";
import { verifyManifest } from "./manifest.js";

const exec = promisify(execFile);

export interface IndexEntry {
  version: string;
  os: string;
  arch: string;
  path: string;
  sha256: string;
  sig?: string;
}

/** The release-signing public key (Ed25519, raw base64url). Empty until a release key is provisioned. */
export const RELEASE_PUBKEY = process.env.MELON_RELEASE_PUBKEY ?? "";

export const releaseMessage = (e: Pick<IndexEntry, "version" | "os" | "arch" | "sha256">): string =>
  `melon-core|${e.version}|${e.os}|${e.arch}|${e.sha256}`;

export function verifyRelease(e: IndexEntry, pubkey = RELEASE_PUBKEY): void {
  if (!pubkey) return; // unsigned dev builds are allowed only when no release key is configured
  if (!e.sig || !verifyMessage(pubkey, releaseMessage(e), e.sig))
    throw new Error("release signature is missing or invalid; refusing to install");
}

export async function installArtifact(
  root: string,
  artifactPath: string,
  entry: IndexEntry,
): Promise<{ dir: string; changed: boolean }> {
  verifyRelease(entry);
  const got = createHash("sha256").update(readFileSync(artifactPath)).digest("hex");
  if (got !== entry.sha256) throw new Error("artifact checksum mismatch; refusing to install");
  const dir = join(root, "versions", `${entry.version}-${entry.sha256.slice(0, 12)}`);
  const current = join(root, "current");
  const already = existsSync(current) && safeReadlink(current) === dir;
  if (already && verifyManifest(dir).ok) return { dir, changed: false };
  mkdirSync(join(root, "versions"), { recursive: true });
  mkdirSync(join(root, "data"), { recursive: true }); // data lives beside, never inside, a version
  const lock = join(root, ".install.lock");
  try {
    mkdirSync(lock);
  } catch {
    throw new Error("another install is in progress");
  }
  try {
    const part = dir + ".partial";
    rmSync(part, { recursive: true, force: true });
    mkdirSync(part, { recursive: true });
    await exec("tar", ["-xzf", artifactPath, "-C", part, "--strip-components=1"]);
    const v = verifyManifest(part);
    if (!v.ok) {
      rmSync(part, { recursive: true, force: true });
      throw new Error(`install failed verification: ${v.problems.slice(0, 3).join("; ")}`);
    }
    rmSync(dir, { recursive: true, force: true });
    renameSync(part, dir);
    const prev = safeReadlink(current);
    atomicSymlink(dir, current);
    if (prev && prev !== dir) atomicSymlink(prev, join(root, "previous"));
    return { dir, changed: true };
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/** Roll `current` back to `previous` (also atomic). */
export function rollback(root: string): string | null {
  const prev = safeReadlink(join(root, "previous"));
  if (!prev || !existsSync(prev)) return null;
  const cur = safeReadlink(join(root, "current"));
  atomicSymlink(prev, join(root, "current"));
  if (cur) atomicSymlink(cur, join(root, "previous"));
  return prev;
}

const safeReadlink = (p: string): string | null => {
  try {
    return readlinkSync(p);
  } catch {
    return null;
  }
};

function atomicSymlink(target: string, link: string): void {
  const tmp = `${link}.new-${process.pid}`;
  rmSync(tmp, { force: true });
  symlinkSync(target, tmp);
  renameSync(tmp, link); // rename(2) over the old link is atomic: `current` always names a complete install
}

export function newestFor(index: IndexEntry[], os: string, arch: string): IndexEntry | null {
  return (
    index
      .filter((e) => e.os === os && e.arch === arch)
      .sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }))[0] ?? null
  );
}

export const readIndex = (dir: string): IndexEntry[] =>
  JSON.parse(readFileSync(join(dir, "index.json"), "utf8")) as IndexEntry[];
export const writeIndex = (dir: string, idx: IndexEntry[]): void =>
  writeFileSync(join(dir, "index.json"), JSON.stringify(idx, null, 2));
