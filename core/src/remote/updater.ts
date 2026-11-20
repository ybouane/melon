/**
 * Versioned, integrity-verified, atomic runtime installs on THIS machine (the `melon-service update` command and the
 * same logic the SSH installer applies remotely). Layout under <root> (default ~/.melon-service):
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

/** The release-signing public key (Ed25519, raw base64url). Its private half stays offline with the maintainers.
 *  MELON_RELEASE_PUBKEY overrides it (a private fork's own key, or "" to test unsigned builds). */
export const DEFAULT_RELEASE_PUBKEY = "X4pBbNhlyvgYtzdjDWs0MtItXlrACrDGPdeGZ_C7ndM";
export const RELEASE_PUBKEY = process.env.MELON_RELEASE_PUBKEY ?? DEFAULT_RELEASE_PUBKEY;

const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)\.(\d+)(?:-([a-z]{1,3}))?$/;

export const isReleaseVersion = (v: string | undefined): v is string => !!v && VERSION_RE.test(v);

/** Order Melon versions: the four numbers, then no suffix < a < … < z < aa. Non-release versions sort first. */
export function compareVersions(a: string, b: string): number {
  const ma = VERSION_RE.exec(a);
  const mb = VERSION_RE.exec(b);
  if (!ma || !mb) return ma ? 1 : mb ? -1 : a.localeCompare(b, undefined, { numeric: true });
  for (let i = 1; i <= 4; i++) {
    const d = Number(ma[i]) - Number(mb[i]);
    if (d) return d;
  }
  const sa = ma[5] ?? "";
  const sb = mb[5] ?? "";
  return sa.length - sb.length || (sa < sb ? -1 : sa > sb ? 1 : 0);
}


export const releaseMessage = (e: Pick<IndexEntry, "version" | "os" | "arch" | "sha256">): string =>
  `melon-service|${e.version}|${e.os}|${e.arch}|${e.sha256}`;

export function verifyRelease(e: IndexEntry, pubkey = RELEASE_PUBKEY): void {
  if (!pubkey) return; // unsigned builds are allowed only when the release key is explicitly turned off
  if (!e.sig || !verifyMessage(pubkey, releaseMessage(e), e.sig))
    throw new Error("release signature is missing or invalid; refusing to install");
}

export async function installArtifact(
  root: string,
  artifactPath: string,
  entry: IndexEntry,
  opts: { allowUnsigned?: boolean } = {},
): Promise<{ dir: string; changed: boolean }> {
  if (!opts.allowUnsigned || entry.sig) verifyRelease(entry);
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
    await exec("tar", ["-xzf", artifactPath, "-C", part, "--strip-components=1", ...(await tarQuietFlags())]);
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

let quiet: Promise<string[]> | null = null;
/** GNU tar warns about every macOS pax xattr keyword in an archive built on a Mac; bsdtar doesn't (and lacks the flag). */
export const tarQuietFlags = (): Promise<string[]> =>
  (quiet ??= exec("tar", ["--version"]).then(
    (r) => (/GNU tar/.test(r.stdout) ? ["--warning=no-unknown-keyword"] : []),
    () => [],
  ));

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
      .sort((a, b) => compareVersions(b.version, a.version))[0] ?? null
  );
}

export const readIndex = (dir: string): IndexEntry[] =>
  JSON.parse(readFileSync(join(dir, "index.json"), "utf8")) as IndexEntry[];
export const writeIndex = (dir: string, idx: IndexEntry[]): void =>
  writeFileSync(join(dir, "index.json"), JSON.stringify(idx, null, 2));
