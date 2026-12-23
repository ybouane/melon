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
 *  MELON_RELEASE_PUBKEY overrides it (a private fork's or a test's own key; an empty value is ignored, so it can't turn
 *  signature checks off). The desktop shells drop the override in release builds. */
export const DEFAULT_RELEASE_PUBKEY = "X4pBbNhlyvgYtzdjDWs0MtItXlrACrDGPdeGZ_C7ndM";
export const RELEASE_PUBKEY = process.env.MELON_RELEASE_PUBKEY || DEFAULT_RELEASE_PUBKEY;

/** An address an update may come from: https, or plain http on this machine (a development feed). The host has to end
 *  there, so `http://localhost.example.com` is not loopback. */
export const isSecureFeedUrl = (u: string): boolean => /^https:\/\/|^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?([/?#]|$)/.test(u);

/**
 * Melon versions. Each product has its own MAJOR.MINOR.PATCH (Melon Server `0.9.0`); the Mac app puts the Chromium version
 * in front (`158.0.8127.36-0.9.0`) and only the Melon part is compared. Versions from before that scheme (the Chromium
 * version plus an optional letter suffix: `158.0.8127.36-b`, `156.0.8078.47-as`) still parse, order among themselves as
 * they always did (no suffix < a < … < z < aa), and are older than every MAJOR.MINOR.PATCH version.
 */
const MELON_RE = /^(?:\d+\.\d+\.\d+\.\d+-)?(\d+)\.(\d+)\.(\d+)$/;
const LEGACY_RE = /^(\d+)\.(\d+)\.(\d+)\.(\d+)(?:-([a-z]{1,3}))?$/;

type Parsed = { melon: [number, number, number] } | { legacy: [number, number, number, number]; suffix: string };

export function parseVersion(v: string | undefined): Parsed | null {
  if (!v) return null;
  let m = MELON_RE.exec(v);
  if (m) return { melon: [Number(m[1]), Number(m[2]), Number(m[3])] };
  m = LEGACY_RE.exec(v);
  if (m) return { legacy: [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])], suffix: m[5] ?? "" };
  return null;
}

/** The Melon part of a version (`158.0.8127.36-0.9.0` → `0.9.0`); null for an old-format or non-release version. */
export const melonPart = (v: string | undefined): string | null => {
  const p = parseVersion(v);
  return p && "melon" in p ? p.melon.join(".") : null;
};

export const isReleaseVersion = (v: string | undefined): v is string => parseVersion(v) !== null;

/** Order Melon versions (see above). Non-release versions sort first. */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return pa ? 1 : pb ? -1 : a.localeCompare(b, undefined, { numeric: true });
  if ("melon" in pa !== "melon" in pb) return "melon" in pa ? 1 : -1;
  if ("melon" in pa && "melon" in pb) {
    for (let i = 0; i < 3; i++) if (pa.melon[i] !== pb.melon[i]) return pa.melon[i]! - pb.melon[i]!;
    return 0;
  }
  const la = pa as Extract<Parsed, { legacy: unknown }>;
  const lb = pb as Extract<Parsed, { legacy: unknown }>;
  for (let i = 0; i < 4; i++) if (la.legacy[i] !== lb.legacy[i]) return la.legacy[i]! - lb.legacy[i]!;
  return la.suffix.length - lb.suffix.length || (la.suffix < lb.suffix ? -1 : la.suffix > lb.suffix ? 1 : 0);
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
