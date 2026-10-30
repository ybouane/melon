#!/usr/bin/env node
/**
 * Build a self-contained `melon-core` runtime artifact for ONE target platform:
 *   melon-core-<version>-<os>-<arch>.tar.gz  ->  melon-core-<version>/
 *       bin/melon-core            launcher (sh) / bin/melon-core.cmd (Windows)
 *       node/                     the Node.js runtime (official binary, checksum-verified)
 *       app/                      core dist + production node_modules (incl. native addons for THIS platform)
 *       manifest.json             sha256 of every file, checked by `melon-core verify`
 * plus an entry in <out>/index.json (sha256 + optional Ed25519 release signature).
 *
 * Native addons (better-sqlite3, node-pty) are compiled/prebuilt PER PLATFORM, so each target is built on a matching
 * machine (see .github/workflows/melon-core.yml for the os/arch matrix). The Node binary for a *different* target is
 * downloaded from nodejs.org and verified against SHASUMS256.txt, but cross-building the addons is not supported.
 *
 *   node tooling/package-core.mjs [--out dist/runtimes] [--sign-key key.pem] [--node-version 20.19.3]
 */
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, sign as edSign } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { arch as hostArch, platform as hostPlatform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf("--" + k); return i >= 0 ? argv[i + 1] : d; };
const outDir = resolve(opt("out", join(root, "dist", "runtimes")));
const nodeVersion = opt("node-version", process.versions.node);
const os = ({ darwin: "darwin", linux: "linux", win32: "windows" })[opt("os", hostPlatform())] ?? hostPlatform();
const arch = ({ x64: "x64", arm64: "arm64" })[opt("arch", hostArch())] ?? hostArch();
const run = (cmd, args, o = {}) => execFileSync(cmd, args, { stdio: "inherit", ...o });
const sha256 = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

const pkg = JSON.parse(readFileSync(join(root, "core", "package.json"), "utf8"));
const version = process.env.MELON_CORE_VERSION ?? pkg.version;
const name = `melon-core-${version}`;
// Work on the same volume as the repo: `pnpm deploy` mis-relativizes paths across volumes (e.g. an external SSD).
mkdirSync(join(root, "dist"), { recursive: true });
const work = mkdtempSync(join(root, "dist", ".pack-"));
const stage = join(work, name);
mkdirSync(stage, { recursive: true });

console.log(`==> building packages + core`);
run("pnpm", ["-r", "--filter", "./packages/**", "build"], { cwd: root });
run("pnpm", ["--filter", "@melon/core", "build"], { cwd: root });

console.log(`==> deploying production dependencies`);
run("pnpm", ["--filter", "@melon/core", "deploy", "--prod", join(stage, "app")], { cwd: root });

console.log(`==> Node ${nodeVersion} for ${os}/${arch}`);
const nodeDir = join(stage, "node");
mkdirSync(join(nodeDir, "bin"), { recursive: true });
const sameAsHost = os === (({ darwin: "darwin", linux: "linux", win32: "windows" })[hostPlatform()]) && arch === hostArch() && nodeVersion === process.versions.node;
if (sameAsHost) {
  copyFileSync(process.execPath, join(nodeDir, "bin", os === "windows" ? "node.exe" : "node"));
} else {
  const plat = os === "windows" ? "win" : os;
  const base = `https://nodejs.org/dist/v${nodeVersion}`;
  const file = `node-v${nodeVersion}-${plat}-${arch}.${os === "windows" ? "zip" : "tar.gz"}`;
  const sums = execFileSync("curl", ["-fsSL", `${base}/SHASUMS256.txt`], { encoding: "utf8" });
  const want = sums.split("\n").find((l) => l.endsWith(file))?.split(/\s+/)[0];
  if (!want) throw new Error(`no checksum for ${file}`);
  const dl = join(work, file);
  run("curl", ["-fsSL", "-o", dl, `${base}/${file}`]);
  if (sha256(dl) !== want) throw new Error("downloaded Node archive failed its checksum");
  const ex = join(work, "nodex");
  mkdirSync(ex);
  if (os === "windows") run("tar", ["-xf", dl, "-C", ex]); else run("tar", ["-xzf", dl, "-C", ex]);
  const inner = readdirSync(ex)[0];
  copyFileSync(join(ex, inner, os === "windows" ? "node.exe" : "bin/node"), join(nodeDir, "bin", os === "windows" ? "node.exe" : "node"));
}
if (os !== "windows") chmodSync(join(nodeDir, "bin", "node"), 0o755);

console.log(`==> launcher`);
mkdirSync(join(stage, "bin"), { recursive: true });
if (os === "windows") {
  writeFileSync(join(stage, "bin", "melon-core.cmd"), `@echo off\r\nset "MELON_CORE_BIN=%~f0"\r\n"%~dp0..\\node\\bin\\node.exe" "%~dp0..\\app\\dist\\cli.js" %*\r\n`);
} else {
  writeFileSync(join(stage, "bin", "melon-core"), `#!/bin/sh
# Resolve symlinks so \`current/bin/melon-core\` finds its own install directory.
SELF="$0"
while [ -h "$SELF" ]; do
  D=$(cd "$(dirname "$SELF")" && pwd -P); L=$(readlink "$SELF"); case "$L" in /*) SELF="$L" ;; *) SELF="$D/$L" ;; esac
done
DIR=$(cd "$(dirname "$SELF")/.." && pwd -P)
export MELON_CORE_BIN="\${MELON_CORE_BIN:-$DIR/bin/melon-core}"
exec "$DIR/node/bin/node" "$DIR/app/dist/cli.js" "$@"
`, { mode: 0o755 });
}

console.log(`==> manifest`);
const { buildManifest } = await import(pathToUrl(join(root, "core", "dist", "remote", "manifest.js")));
writeFileSync(join(stage, "manifest.json"), JSON.stringify(buildManifest(stage, { version, os, arch }), null, 2));

console.log(`==> archive`);
mkdirSync(outDir, { recursive: true });
const fileName = `${name}-${os}-${arch}.tar.gz`;
run("tar", ["-czf", join(outDir, fileName), "-C", work, name]);
const digest = sha256(join(outDir, fileName));
const entry = { version, os, arch, path: fileName, sha256: digest };
const keyPath = opt("sign-key", process.env.MELON_RELEASE_KEY);
if (keyPath) entry.sig = edSign(null, Buffer.from(`melon-core|${version}|${os}|${arch}|${digest}`), createPrivateKey(readFileSync(keyPath))).toString("base64url");
const idxPath = join(outDir, "index.json");
const idx = (existsSync(idxPath) ? JSON.parse(readFileSync(idxPath, "utf8")) : []).filter((e) => !(e.version === version && e.os === os && e.arch === arch));
idx.push(entry);
writeFileSync(idxPath, JSON.stringify(idx, null, 2));
rmSync(work, { recursive: true, force: true });
console.log(`\nbuilt ${join(outDir, fileName)} (${(statSync(join(outDir, fileName)).size / 1e6).toFixed(1)} MB)\nsha256 ${digest}${entry.sig ? "\nsigned" : "\nUNSIGNED (pass --sign-key to sign)"}`);

function pathToUrl(p) { return new URL(`file://${p}`).href; }
