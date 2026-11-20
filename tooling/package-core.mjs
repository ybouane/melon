#!/usr/bin/env node
/**
 * Build a self-contained `melon-service` runtime artifact for ONE target platform:
 *   melon-service-<version>-<os>-<arch>.tar.gz  ->  melon-service-<version>/
 *       bin/melon-service            launcher (sh) / bin/melon-service.cmd (Windows)
 *       node/                     the Node.js runtime (official binary, checksum-verified); on Linux also node/lib/
 *                                 with libatomic.so.1, which Node links but minimal images (Amazon Linux) lack
 *       app/                      core dist + production node_modules (incl. native addons for THIS platform)
 *       LICENSE, NOTICE           Melon's license and notices
 *       manifest.json             sha256 of every file, checked by `melon-service verify`
 * plus an entry in <out>/index.json (sha256 + optional Ed25519 release signature).
 *
 * Native addons (better-sqlite3, node-pty) are compiled/prebuilt PER PLATFORM, so each target is normally built on a
 * matching machine (see .github/workflows/melon-service.yml for the os/arch matrix). The Node binary for a *different*
 * target is downloaded from nodejs.org and verified against SHASUMS256.txt.
 *
 * Cross-building (e.g. a linux artifact on macOS): pass `--native-host <ssh host>` — a machine of the TARGET platform
 * with a C++ toolchain (gcc/g++, make, python3). The addons are compiled there with the target Node's own node-gyp and
 * headers (nothing is installed on that host; its temp dir is removed), and the foreign platform's prebuilt packages are
 * swapped for the target's. Provider SDK binaries (Claude Code, Codex) are left out: the host's own CLIs are used.
 *
 *   node tooling/package-core.mjs [--out dist/runtimes] [--sign-key key.pem] [--node-version 20.19.3] [--host-node]
 *                                 [--with-provider-bins]   (keep the SDKs' vendored Claude Code / Codex CLIs)
 *   node tooling/package-core.mjs --os linux --arch x64 --native-host my-linux-box
 */
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, sign as edSign } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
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
// macOS tar would add AppleDouble `._*` entries (xattrs), which then fail the manifest check on the host.
process.env.COPYFILE_DISABLE = "1";
const run = (cmd, args, o = {}) => execFileSync(cmd, args, { stdio: "inherit", ...o });
// bsdtar (macOS) stores extended attributes (com.apple.provenance…) as LIBARCHIVE.xattr pax records, which GNU tar on
// the host warns about for every file: build archives without them. GNU tar stores none unless asked.
const isBsdTar = /bsdtar/.test(execFileSync("tar", ["--version"], { encoding: "utf8" }));
const TAR_CLEAN = isBsdTar ? ["--no-xattrs", "--no-mac-metadata", "--no-fflags"] : [];
const sha256 = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

const pkg = JSON.parse(readFileSync(join(root, "core", "package.json"), "utf8"));
// melon-service ships with the app and carries the app's version (the Chromium version + optional suffix), so a Melon
// pins its remote hosts to exactly the runtime it was released with.
const version = process.env.MELON_CORE_VERSION ?? execFileSync(join(root, "tooling", "melon-version.sh"), { encoding: "utf8" }).trim() ?? pkg.version;
const name = `melon-service-${version}`;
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
// CORE_VERSION is read from the deployed package.json: stamp the release version there.
const appPkg = join(stage, "app", "package.json");
writeFileSync(appPkg, JSON.stringify({ ...JSON.parse(readFileSync(appPkg, "utf8")), version }, null, 2));

console.log(`==> Node ${nodeVersion} for ${os}/${arch}`);
const nodeDir = join(stage, "node");
mkdirSync(join(nodeDir, "bin"), { recursive: true });
// The host's own Node is copied only on request (--host-node): a package-manager Node (Homebrew) links libraries that
// only exist on this machine, so a runtime that ships anywhere else gets the official binary of the same version.
const sameAsHost = argv.includes("--host-node") && os === (({ darwin: "darwin", linux: "linux", win32: "windows" })[hostPlatform()]) && arch === hostArch() && nodeVersion === process.versions.node;
if (sameAsHost) {
  copyFileSync(process.execPath, join(nodeDir, "bin", os === "windows" ? "node.exe" : "node"));
} else {
  const plat = os === "windows" ? "win" : os;
  const base = `https://nodejs.org/dist/v${nodeVersion}`;
  const file = `node-v${nodeVersion}-${plat}-${arch}.${os === "windows" ? "zip" : "tar.gz"}`;
  const sums = execFileSync("curl", ["-fsSL", `${base}/SHASUMS256.txt`], { encoding: "utf8" });
  const want = sums.split("\n").find((l) => l.endsWith(file))?.split(/\s+/)[0];
  if (!want) throw new Error(`no checksum for ${file}`);
  const cache = join(root, "dist", ".node-cache");
  mkdirSync(cache, { recursive: true });
  const dl = join(cache, file);
  if (!existsSync(dl) || sha256(dl) !== want) run("curl", ["-fsSL", "-o", dl, `${base}/${file}`]);
  if (sha256(dl) !== want) throw new Error("downloaded Node archive failed its checksum");
  const ex = join(work, "nodex");
  mkdirSync(ex);
  if (os === "windows") run("tar", ["-xf", dl, "-C", ex]); else run("tar", ["-xzf", dl, "-C", ex]);
  const inner = readdirSync(ex)[0];
  copyFileSync(join(ex, inner, os === "windows" ? "node.exe" : "bin/node"), join(nodeDir, "bin", os === "windows" ? "node.exe" : "node"));
}
if (os !== "windows") chmodSync(join(nodeDir, "bin", "node"), 0o755);

const hostOs = ({ darwin: "darwin", linux: "linux", win32: "windows" })[hostPlatform()];
if (os !== hostOs || arch !== hostArch()) await crossTarget();
else if (os === "linux") bundleLibatomic(execFileSync("sh", ["-c", "readlink -f \"$(gcc -print-file-name=libatomic.so.1)\""], { encoding: "utf8" }).trim());
if ((os === hostOs && arch === hostArch()) && !argv.includes("--with-provider-bins")) {
  // The provider SDKs vendor whole CLIs (Claude Code ≈ 210 MB, Codex ≈ 200 MB). As in T3 Code, the runtime drives the
  // CLIs installed where it runs (detect.ts finds claude/codex, including Codex inside ChatGPT.app), so they're left out.
  const store = join(stage, "app", "node_modules", ".pnpm");
  for (const d of readdirSync(store))
    if (/^@anthropic-ai\+claude-agent-sdk-[a-z]+-/.test(d) || /^@openai\+codex@[^_]*-(darwin|linux|win32)-/.test(d))
      rmSync(join(store, d), { recursive: true, force: true });
}

console.log(`==> launcher`);
mkdirSync(join(stage, "bin"), { recursive: true });
if (os === "windows") {
  writeFileSync(join(stage, "bin", "melon-service.cmd"), `@echo off\r\nset "MELON_CORE_BIN=%~f0"\r\n"%~dp0..\\node\\bin\\node.exe" "%~dp0..\\app\\dist\\cli.js" %*\r\n`);
} else {
  writeFileSync(join(stage, "bin", "melon-service"), `#!/bin/sh
# Resolve symlinks so \`current/bin/melon-service\` finds its own install directory.
SELF="$0"
while [ -h "$SELF" ]; do
  D=$(cd "$(dirname "$SELF")" && pwd -P); L=$(readlink "$SELF"); case "$L" in /*) SELF="$L" ;; *) SELF="$D/$L" ;; esac
done
DIR=$(cd "$(dirname "$SELF")/.." && pwd -P)
export MELON_CORE_BIN="\${MELON_CORE_BIN:-$DIR/bin/melon-service}"
${os === "linux" ? `# Libraries Node needs that minimal images lack (libatomic). The Core takes this back out of its children's environment.
if [ -d "$DIR/node/lib" ]; then
  export MELON_RUNTIME_LIB="$DIR/node/lib" MELON_SAVED_LD_LIBRARY_PATH="\${LD_LIBRARY_PATH-}"
  export LD_LIBRARY_PATH="$DIR/node/lib\${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
fi
` : ""}exec "$DIR/node/bin/node" "$DIR/app/dist/cli.js" "$@"
`, { mode: 0o755 });
}

// A non-HFS volume (e.g. an external SSD) keeps xattrs as real `._*` files: they're not part of the runtime.
run("find", [stage, "-name", "._*", "-delete"]);
// Links into pruned or workspace-only packages dangle once installed (some still resolve here, into the repo): drop
// every link that doesn't land inside the runtime (a strict code-signature check rejects a bundle with any).
const stageReal = realpathSync(stage);
const prune = (dir) => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isSymbolicLink()) {
      let real = null;
      try { real = realpathSync(p); } catch { /* dangling */ }
      if (!real || !(real === stageReal || real.startsWith(stageReal + "/"))) unlinkSync(p);   // rmSync refuses a link to a directory on Node 25
    } else if (e.isDirectory()) prune(p);
  }
};
prune(stage);
// Native prebuilds ship for every platform: keep only this target's. node-pty's spawn-helper comes out of the package
// without its exec bit, which breaks terminals (posix_spawn) and leaves it unsigned (notarization rejects the app).
const prebuildTarget = `${os === "windows" ? "win32" : os}-${arch}`;
for (const dir of execFileSync("find", [stage, "-type", "d", "-name", "prebuilds"], { encoding: "utf8" }).split("\n").filter(Boolean)) {
  for (const e of readdirSync(dir)) if (e !== prebuildTarget) rmSync(join(dir, e), { recursive: true, force: true });
  const helper = join(dir, prebuildTarget, "spawn-helper");
  if (existsSync(helper)) chmodSync(helper, 0o755);
}
for (const f of ["LICENSE", "NOTICE"]) copyFileSync(join(root, f), join(stage, f));

console.log(`==> manifest`);
const { buildManifest } = await import(pathToUrl(join(root, "core", "dist", "remote", "manifest.js")));
writeFileSync(join(stage, "manifest.json"), JSON.stringify(buildManifest(stage, { version, os, arch }), null, 2));

console.log(`==> archive`);
mkdirSync(outDir, { recursive: true });
const fileName = `${name}-${os}-${arch}.tar.gz`;
run("tar", [...TAR_CLEAN, "-czf", join(outDir, fileName), "-C", work, name]);
const digest = sha256(join(outDir, fileName));
const entry = { version, os, arch, path: fileName, sha256: digest };
const keyPath = opt("sign-key", process.env.MELON_RELEASE_KEY);
if (keyPath) entry.sig = edSign(null, Buffer.from(`melon-service|${version}|${os}|${arch}|${digest}`), createPrivateKey(readFileSync(keyPath))).toString("base64url");
const idxPath = join(outDir, "index.json");
const idx = (existsSync(idxPath) ? JSON.parse(readFileSync(idxPath, "utf8")) : []).filter((e) => !(e.version === version && e.os === os && e.arch === arch));
idx.push(entry);
writeFileSync(idxPath, JSON.stringify(idx, null, 2));
rmSync(work, { recursive: true, force: true });
console.log(`\nbuilt ${join(outDir, fileName)} (${(statSync(join(outDir, fileName)).size / 1e6).toFixed(1)} MB)\nsha256 ${digest}${entry.sig ? "\nsigned" : "\nUNSIGNED (pass --sign-key to sign)"}`);

/** Swap the host platform's native pieces in `app/` for the target's (see the header). */
async function crossTarget() {
  const nativeHost = opt("native-host");
  if (os === "windows") throw new Error("cross-building a windows runtime isn't supported; build it on windows");
  if (!nativeHost) throw new Error(`building for ${os}/${arch} on ${hostOs}/${hostArch()} needs --native-host <ssh host of that platform>`);
  const app = join(stage, "app");
  const store = join(app, "node_modules", ".pnpm");
  const hostTag = `${hostPlatform()}-${hostArch()}`;
  console.log(`==> cross-target ${os}/${arch}: removing ${hostTag} binaries`);
  // Platform packages of the host (provider SDK binaries, ripgrep): drop them and their links.
  for (const d of readdirSync(store)) if (d.includes(`-${hostPlatform()}-`) || d.includes(`-${hostTag}@`)) rmSync(join(store, d), { recursive: true, force: true });
  for (const scope of ["@anthropic-ai", "@openai", "@vscode"]) {
    const dir = join(app, "node_modules", scope);
    if (!existsSync(dir)) continue;
    for (const d of readdirSync(dir)) if (d.includes(`-${hostPlatform()}-`)) rmSync(join(dir, d), { recursive: true, force: true });
  }
  // ripgrep for the target (search): its platform package from the npm registry.
  const rgVer = JSON.parse(readFileSync(realpath(join(app, "node_modules", "@vscode", "ripgrep", "package.json")), "utf8")).version;
  const rgPkg = `@vscode/ripgrep-${os}-${arch}`;
  const tgz = execFileSync("npm", ["pack", `${rgPkg}@${rgVer}`, "--silent"], { cwd: work, encoding: "utf8" }).trim().split("\n").pop();
  const rgDir = join(app, "node_modules", "@vscode", `ripgrep-${os}-${arch}`);
  mkdirSync(rgDir, { recursive: true });
  run("tar", ["-xzf", join(work, tgz), "-C", rgDir, "--strip-components", "1"]);

  // Native addons: compile on the native host with the target Node (its tarball carries node-gyp + headers).
  const plat = os;
  const nodeTar = `node-v${nodeVersion}-${plat}-${arch}.tar.gz`;
  const nodeTarPath = join(work, nodeTar);
  if (!existsSync(nodeTarPath)) {
    const base = `https://nodejs.org/dist/v${nodeVersion}`;
    const sums = execFileSync("curl", ["-fsSL", `${base}/SHASUMS256.txt`], { encoding: "utf8" });
    const want = sums.split("\n").find((l) => l.endsWith(nodeTar))?.split(/\s+/)[0];
    run("curl", ["-fsSL", "-o", nodeTarPath, `${base}/${nodeTar}`]);
    if (!want || sha256(nodeTarPath) !== want) throw new Error("Node archive failed its checksum");
  }
  const addons = ["better-sqlite3", "node-pty"]
    .map((n) => ({ name: n, dir: join(app, "node_modules", n) }))
    .filter((a) => existsSync(a.dir))
    .map((a) => ({ ...a, real: realpath(a.dir) }));
  // Never touch the repo's own install: only the deployed copy inside the staging dir is rewritten.
  for (const a of addons) if (!a.real.startsWith(realpath(stage) + "/")) throw new Error(`${a.name} resolves outside the staging dir (${a.real})`);
  const src = join(work, "native-src");
  mkdirSync(src);
  for (const a of addons) {
    cpSync(a.real, join(src, a.name), { recursive: true, dereference: true, filter: (p) => !/\/(build|prebuilds|node_modules)$/.test(p) });
    // Header-only build deps (node-addon-api) aren't deployed with --prod: take them from the repo's install.
    const req = createRequire(join(root, "core", "package.json"));
    let own;
    try {
      own = dirname(req.resolve(`${a.name}/package.json`));
    } catch {
      continue;
    }
    const pj = JSON.parse(readFileSync(join(own, "package.json"), "utf8"));
    for (const dep of Object.keys({ ...pj.dependencies, ...pj.devDependencies })) {
      if (!/^node-addon-api$|^nan$/.test(dep)) continue;
      const d = dirname(createRequire(join(own, "package.json")).resolve(`${dep}/package.json`));
      cpSync(d, join(src, a.name, "node_modules", dep), { recursive: true, dereference: true });
    }
  }
  run("tar", [...TAR_CLEAN, "-czf", join(work, "native-src.tgz"), "-C", src, "."]);
  const remoteDir = execFileSync("ssh", ["-o", "BatchMode=yes", nativeHost, "mktemp -d /tmp/melon-native-XXXXXX"], { encoding: "utf8" }).trim();
  if (!remoteDir.startsWith("/tmp/melon-native-")) throw new Error(`unexpected temp dir on ${nativeHost}: ${remoteDir}`);
  try {
    console.log(`==> compiling ${addons.map((a) => a.name).join(", ")} on ${nativeHost} (${remoteDir})`);
    run("scp", ["-q", "-o", "BatchMode=yes", nodeTarPath, join(work, "native-src.tgz"), `${nativeHost}:${remoteDir}/`]);
    const nd = `${remoteDir}/node-v${nodeVersion}-${plat}-${arch}`;
    const gyp = `${nd}/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js`;
    const script = [
      "set -e",
      `cd ${remoteDir}`,
      `tar -xzf ${nodeTar}`,
      "mkdir src && tar -xzf native-src.tgz -C src --warning=no-unknown-keyword",
      `export PATH=${nd}/bin:$PATH`,
      ...addons.map((a) => `(cd src/${a.name} && node ${gyp} rebuild --release --nodedir=${nd} -j max >/dev/null)`),
      // Node links libatomic.so.1, which minimal Linux images leave out: ship the native host's copy beside it.
      `cp -L "$(gcc -print-file-name=libatomic.so.1)" src/libatomic.so.1`,
      `cd src && tar -czf ../out.tgz libatomic.so.1 ${addons.map((a) => `${a.name}/build/Release/*.node`).join(" ")}`,
    ].join(" && ");
    run("ssh", ["-o", "BatchMode=yes", nativeHost, `bash -c '${script}'`]);
    run("scp", ["-q", "-o", "BatchMode=yes", `${nativeHost}:${remoteDir}/out.tgz`, join(work, "native-out.tgz")]);
  } finally {
    execFileSync("ssh", ["-o", "BatchMode=yes", nativeHost, `rm -rf ${remoteDir}`]);
  }
  const out = join(work, "native-out");
  mkdirSync(out);
  run("tar", ["-xzf", join(work, "native-out.tgz"), "-C", out]);
  bundleLibatomic(join(out, "libatomic.so.1"));
  for (const a of addons) {
    // The deployed package directory is the real one (not a link): replace the host's binaries with the target's.
    rmSync(join(a.real, "build"), { recursive: true, force: true });
    rmSync(join(a.real, "prebuilds"), { recursive: true, force: true });
    cpSync(join(out, a.name, "build"), join(a.real, "build"), { recursive: true });
  }
}

/** Put libatomic.so.1 into node/lib (the Linux launcher adds it to the library path). */
function bundleLibatomic(from) {
  if (!existsSync(from) || statSync(from).size < 1000) throw new Error(`no libatomic.so.1 to bundle (${from})`);
  mkdirSync(join(stage, "node", "lib"), { recursive: true });
  copyFileSync(from, join(stage, "node", "lib", "libatomic.so.1"));
  chmodSync(join(stage, "node", "lib", "libatomic.so.1"), 0o644);
}

function realpath(p) {
  return realpathSync(p);
}

function pathToUrl(p) { return new URL(`file://${p}`).href; }
