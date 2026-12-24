/**
 * The pinned Bun that builds the single-binary Melon Server (and runs the Core's tests under Bun). Never a system
 * install: the official release zips from GitHub, checked against the SHA-256s below, unpacked once into
 * dist/.bun-cache (repo-ignored).
 *
 *   import { bunFor, hostBun, BUN_VERSION } from "./bun.mjs";
 *   hostBun()                       → the bun that runs on this machine (bundler + test runner)
 *   bunFor("linux-x64-baseline")    → the bun runtime a compiled binary for that target is built from
 *   node tooling/bun.mjs [target]   → prints the path (downloads + verifies it first)
 * Env: MELON_BUN=<bun binary> uses that bun on this machine instead (CI with its own pinned setup).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { arch, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const BUN_VERSION = "1.4.4";
/** SHA-256 of the release zips, from github.com/oven-sh/bun/releases/download/bun-v1.4.4/SHASUMS256.txt (that file is
 *  PGP-signed by the Bun team; it was fetched twice, a day apart, with identical contents). */
const BUN_SHA256 = {
  "1.4.4": {
    "darwin-aarch64": "c240d7f0ccb90c263a849fcdb09b7ee62630d921348ed6aafda86b9d577bc510",
    "darwin-x64": "50a3491f73abc2fe81673171a85762d3bc2cc1680ccecadd983de99adf77977e",
    "darwin-x64-baseline": "d4a155adfbfd09155eb3ba05c9e3a544f39297d7a68616d3c7759f67ab5c47dc",
    "linux-x64": "bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c",
    "linux-x64-baseline": "e0446eb55995772eb9894bebae9a6be368d985a8b9271ee124486f9946eedd76",
    "linux-x64-musl": "a5a8ccc5e74dcb883fe974f125a7bdb3b41e5195ed1b870e73f17effd3eb2b2d",
    "linux-x64-musl-baseline": "6e9c37098b293920aed28bfb51ab240e26d23bfdd9bbfecb3ad428ac166549bc",
    "linux-aarch64": "baa6bb36f51d6e58561e02bbea825038a9df454f673d6d776e8bbf86f8c7850e",
    "linux-aarch64-musl": "57f01b02ac7113c61c935f28f38c2eab849e3c970dab21f8b640a87b1ef65009",
  },
};

const cache = join(root, "dist", ".bun-cache");
const sha256 = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

/** The pinned bun runtime for one of Bun's release targets (e.g. linux-x64-baseline), downloaded and verified once. */
export function bunFor(target, version = BUN_VERSION) {
  const want = BUN_SHA256[version]?.[target];
  if (!want) throw new Error(`no pinned checksum for bun ${version} ${target}`);
  const dir = join(cache, `bun-v${version}-${target}`);
  const bin = join(dir, "bun");
  const zip = join(cache, `bun-v${version}-bun-${target}.zip`);
  // The kept copy goes into what Melon ships: it is held against the pinned zip every time, not only when it was made.
  if (existsSync(bin) && existsSync(zip) && sha256(zip) === want) {
    const inZip = execFileSync("unzip", ["-p", zip, `bun-${target}/bun`], { maxBuffer: 1 << 30 });
    if (inZip.equals(readFileSync(bin))) return bin;
  }
  mkdirSync(cache, { recursive: true });
  if (!existsSync(zip) || sha256(zip) !== want)
    execFileSync("curl", ["-fsSL", "--retry", "2", "-o", zip, `https://github.com/oven-sh/bun/releases/download/bun-v${version}/bun-${target}.zip`], { stdio: "inherit" });
  if (sha256(zip) !== want) {
    rmSync(zip, { force: true });
    throw new Error(`bun-${target}.zip (${version}) failed its checksum`);
  }
  const tmp = `${dir}.tmp-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  execFileSync("unzip", ["-q", "-o", zip, "-d", tmp]);
  rmSync(dir, { recursive: true, force: true });
  renameSync(join(tmp, `bun-${target}`), dir);
  rmSync(tmp, { recursive: true, force: true });
  chmodSync(bin, 0o755);
  return bin;
}

/** Bun's release target name for this machine. */
export const hostTarget = () => `${platform()}-${arch() === "arm64" ? "aarch64" : "x64"}`;

/** The bun that runs here: MELON_BUN, else the pinned one for this machine. */
export const hostBun = () => process.env.MELON_BUN || bunFor(hostTarget());

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(process.argv[2] ? bunFor(process.argv[2]) : hostBun());
