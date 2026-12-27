#!/usr/bin/env node
/**
 * Build a self-contained `melon-service` runtime artifact for ONE target, in one of two flavors (`--runtime`):
 *
 * bun (default): the single binary. The Core is compiled with a pinned, checksum-verified Bun (tooling/bun.mjs) into
 * one executable that carries its JS, the runtime and the target's ripgrep; no node_modules, no native addons.
 *   melon-service-<version>-<os>-<arch>.tar.gz  ->  melon-service-<version>/
 *       bin/melon-service            launcher (sh): sets MELON_CORE_BIN (+ lib/ on musl), execs libexec/melon-service
 *       bin/melon-mcp                the MCP stdio bridge (sh): `melon-service mcp`
 *       libexec/melon-service        the compiled Core (darwin: signed, hardened runtime + JIT entitlements)
 *       lib/                         musl builds only: libstdc++ + libgcc_s (Alpine's base image has neither)
 *       LICENSE, NOTICE, manifest.json
 * Bun targets: linux x64 (and x64-glibc217, the same binary) use Bun's *baseline* build (x86-64-v2: SSE4.2/POPCNT,
 * no AVX/AVX2) so older CPUs and VMs with a reduced CPU model run it; `--cpu modern` builds the AVX2 one instead.
 *
 * node: the Node runtime it replaced, kept for one release cycle as the installer's fallback (published as
 * `<arch>-node`, see core/src/remote/target.ts) and still what the Mac app bundles:
 *   melon-service-<version>-<os>-<arch>-node.tar.gz  ->  melon-service-<version>/
 *       bin/melon-service            launcher (sh) / bin/melon-service.cmd (Windows)
 *       bin/melon-mcp                the MCP stdio bridge (sh / .cmd): `melon-service mcp`
 *       node/                     the Node.js runtime (Node 22 LTS by default, checksum-verified); musl builds also carry
 *                                 node/lib/ with libstdc++ + libgcc_s (Alpine's base image has neither)
 *       app/                      core dist + production node_modules (node-pty built for THIS target)
 *       LICENSE, NOTICE           Melon's license and notices
 *       manifest.json             sha256 of every file, checked by `melon-service verify`
 * Either way, plus an entry in <out>/index.json (sha256 + optional Ed25519 release signature over the flavored arch).
 *
 * Targets (`--os`/`--arch`; on Linux the arch names the C library too, see core/src/remote/target.ts):
 *   darwin  arm64 | x64                    official Node, node-pty's own N-API prebuilds
 *   linux   x64 | arm64                    glibc 2.28+  official Node (built on RHEL 8)
 *   linux   x64-glibc217                   glibc 2.17+  unofficial-builds.nodejs.org glibc-217 Node (CentOS 7, AL2)
 *   linux   x64-musl | arm64-musl          musl 1.2.3+  official (x64) / unofficial (arm64) musl Node (Alpine 3.17+)
 *   windows x64 | arm64                    official Node, node-pty's own prebuilds; from any machine, without symlinks
 * Every Linux target is built from any machine (macOS too): the only native addon left, node-pty, is cross-compiled
 * with a pinned, checksum-verified Zig (zig c++) against glibc 2.17 or musl, so its glibc floor never depends on the
 * build machine. SQLite is Node's built-in node:sqlite. Provider SDK binaries (Claude Code, Codex) are left out: the
 * host's own CLIs are used.
 *
 *   node tooling/package-core.mjs [--out dist/runtimes] [--sign-key key.pem] [--os linux --arch x64-musl]
 *                                 [--runtime bun|node]  (or --arch x64-musl-node)   [--cpu baseline|modern]
 *   node: [--node-version 22.23.5] [--host-node] [--with-provider-bins] (keep the SDKs' vendored Claude Code / Codex CLIs)
 * Env: MELON_ZIG=<zig binary> uses that Zig instead of downloading the pinned one; MELON_BUN=<bun> another bundler
 * bun on this machine; MELON_RELEASE_IDENTITY signs the darwin binary with that identity (else ad-hoc).
 */
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, sign as edSign } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { arch as hostArch, platform as hostPlatform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf("--" + k); return i >= 0 ? argv[i + 1] : d; };
const outDir = resolve(opt("out", join(root, "dist", "runtimes")));

/** The runtime's Node: the current Node 22 LTS, never whatever Node happens to run this script. */
const DEFAULT_NODE = "22.23.5";
const nodeVersion = opt("node-version", process.env.MELON_RUNTIME_NODE ?? DEFAULT_NODE);
/** SHA-256 of the default Node's archives, from nodejs.org/dist/v22.23.5/SHASUMS256.txt (GPG-signed by the Node release
 *  team) and unofficial-builds.nodejs.org/download/release/v22.23.5/SHASUMS256.txt (arm64 musl, glibc-217). Another
 *  --node-version is checked against the SHASUMS256.txt fetched over HTTPS. */
const NODE_SHA256 = {
  "22.23.5": {
    "node-v22.23.5-darwin-arm64.tar.gz": "e7131995759b61a0170b646010d2ad35a5d37b4cb0d471f3e8317eac6f742f3d",
    "node-v22.23.5-darwin-x64.tar.gz": "c53383238206b9ae4db23c5d8a63645e2e753bec8ab51a49cc81939aa64e9422",
    "node-v22.23.5-linux-x64.tar.gz": "c54118104acc524633b5abe106bbf44a53126ec8b4e5fa105cb92b5d7de8a1a1",
    "node-v22.23.5-linux-arm64.tar.gz": "8bd3dc69eee8f3f226315a80d7d1d4faccf217a4c8fae500168ac2e38f3bdba3",
    "node-v22.23.5-linux-x64-musl.tar.gz": "83b8ba916eb22e89ba8274426a40f7aa0011c6e4c5ff77a5b03793f781a90786",
    "node-v22.23.5-linux-arm64-musl.tar.gz": "51c72e3a1385b10d4c862a40c845fc7bea5b19e30c7e109dbdcc2077c55e39bb",
    "node-v22.23.5-linux-x64-glibc-217.tar.gz": "3422012451c9450b353e49bfa3b8b2b92684957316dde2961b13f433ba8f91a5",
    "node-v22.23.5-win-x64.zip": "4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3",
    "node-v22.23.5-win-arm64.zip": "c1856817f611738c77534efbff8a5a17990593eab24046bc8d2c23a77a160d13",
  },
};
/** Zig, only to cross-compile node-pty for Linux (ziglang.org, SHA-256 from its download index). */
const ZIG_VERSION = "0.17.1";
const ZIG_SHA256 = {
  "aarch64-macos": "75f1bc7a1e9852f17ec9a0c1895f767c4ec56d46bc8a834920eece1d0359dd8d",
  "x86_64-macos": "9af07b20319fbd0c92ee46ad23e81d6a782b1aaea2cfb8dcbff35f1d2c7ddbb7",
  "x86_64-linux": "3581863e3cbcfd0fce0efc682ce7e9e93da96668a977791d356a26d2a7e9b17a",
  "aarch64-linux": "a1546d5646eb184437918d6635ca6b762a0e889eac09cef720ee7a1ed3fe7795",
};
/** Alpine 3.23's libstdc++ / libgcc (gcc 15.2, what Node's musl builds are compiled with). Verified once against
 *  Alpine's RSA-signed APKINDEX (package checksum + datahash); pinned here by SHA-256. */
const ALPINE = "https://dl-cdn.alpinelinux.org/alpine/v3.23/main";
const MUSL_LIBS = {
  x64: [
    { apk: "x86_64/libgcc-15.2.0-r2.apk", sha256: "4279d14cbf43311312d3a7d43619f4c15ede2e46d5608ba421ed157ded57c700", file: "usr/lib/libgcc_s.so.1", as: "libgcc_s.so.1" },
    { apk: "x86_64/libstdc++-15.2.0-r2.apk", sha256: "d4be2967a06d78b499f5e136323f4ebe51ad367b381933b3369539499c4f5752", file: "usr/lib/libstdc++.so.6.0.34", as: "libstdc++.so.6" },
  ],
  arm64: [
    { apk: "aarch64/libgcc-15.2.0-r2.apk", sha256: "eaaafda78fde1c904e1741680ddea91649f051e29a343152c8a4327605704b0f", file: "usr/lib/libgcc_s.so.1", as: "libgcc_s.so.1" },
    { apk: "aarch64/libstdc++-15.2.0-r2.apk", sha256: "10d72e25f6fcc0f3d9fdd801c9bdaed81d6e836aa2b65b63f25d2d97f860a7d1", file: "usr/lib/libstdc++.so.6.0.34", as: "libstdc++.so.6" },
  ],
};

const os = ({ darwin: "darwin", linux: "linux", win32: "windows" })[opt("os", hostPlatform())] ?? hostPlatform();
/** The build (x64, arm64, x64-musl, arm64-musl, x64-glibc217) and its CPU / C library; `runtime` picks the flavor. */
const archArg = opt("arch", hostArch());
const runtime = archArg.endsWith("-node") ? "node" : opt("runtime", "bun");
if (!["bun", "node"].includes(runtime)) throw new Error(`--runtime is bun or node, not ${runtime}`);
const arch = archArg.replace(/-node$/, "");
/** What the release calls this file: the plain arch for the single binary, `<arch>-node` for the Node build. */
const releaseArch = runtime === "node" ? `${arch}-node` : arch;
const [cpu, flavor = "gnu"] = arch.split("-");
const LINUX_ARCHES = ["x64", "arm64", "x64-musl", "arm64-musl", "x64-glibc217"];
if (!["x64", "arm64"].includes(cpu) || (os === "linux" ? !LINUX_ARCHES.includes(arch) : arch !== cpu))
  throw new Error(`unsupported target ${os}/${arch} (linux: ${LINUX_ARCHES.join(", ")}; darwin/windows: x64, arm64)`);
const musl = flavor === "musl";
if (runtime === "bun" && os === "windows") throw new Error("the single-binary build isn't set up for windows yet: use --runtime node");
if (opt("native-host")) console.log("note: --native-host is no longer needed (node-pty is cross-compiled with Zig); ignoring it");
// macOS tar would add AppleDouble `._*` entries (xattrs), which then fail the manifest check on the host.
process.env.COPYFILE_DISABLE = "1";
const run = (cmd, args, o = {}) => execFileSync(cmd, args, { stdio: "inherit", ...o });
// bsdtar (macOS) stores extended attributes (com.apple.provenance…) as LIBARCHIVE.xattr pax records, which GNU tar on
// the host warns about for every file: build archives without them. GNU tar stores none unless asked.
const isBsdTar = /bsdtar/.test(execFileSync("tar", ["--version"], { encoding: "utf8" }));
const TAR_CLEAN = isBsdTar ? ["--no-xattrs", "--no-mac-metadata", "--no-fflags"] : [];
// Files owned by uid/gid 0 in the archive: a root install then owns them as root, not as this machine's uid 501.
const TAR_OWNER = isBsdTar ? ["--uid", "0", "--gid", "0", "--uname", "root", "--gname", "root"] : ["--owner=0", "--group=0", "--numeric-owner"];
const sha256 = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

const pkg = JSON.parse(readFileSync(join(root, "core", "package.json"), "utf8"));
// melon-service has its own MAJOR.MINOR.PATCH (tooling/versions.json, `melon-version.sh --server`); the app bundles one
// and pins its remote hosts to exactly that runtime. Release builds pass the planned version in MELON_CORE_VERSION.
const version = process.env.MELON_CORE_VERSION || execFileSync(join(root, "tooling", "melon-version.sh"), ["--server"], { encoding: "utf8" }).trim() || pkg.version;
const name = `melon-service-${version}`;
console.log(`==> melon-service ${version} for ${os}/${releaseArch} (${runtime === "bun" ? "single binary" : "Node runtime"})`);
// Work on the same volume as the repo: `pnpm deploy` mis-relativizes paths across volumes (e.g. an external SSD).
mkdirSync(join(root, "dist"), { recursive: true });
const work = mkdtempSync(join(root, "dist", ".pack-"));
const stage = join(work, name);
mkdirSync(stage, { recursive: true });
process.on("exit", () => rmSync(work, { recursive: true, force: true })); // also after a failed build
const cache = join(root, "dist", ".node-cache");
mkdirSync(cache, { recursive: true });

console.log(`==> building packages + core`);
run("pnpm", ["-r", "--filter", "./packages/**", "build"], { cwd: root });
run("pnpm", ["--filter", "@melon/core", "build"], { cwd: root });

const hostOs = ({ darwin: "darwin", linux: "linux", win32: "windows" })[hostPlatform()];
/** The unpacked Node release (node flavor): its headers build node-pty. */
let nodeHome = "";
if (runtime === "bun") await stageBun();
else {
  console.log(`==> deploying production dependencies`);
  // Windows can't count on unpacking symlinks: a flat node_modules there.
  const linker = os === "windows" ? ["--config.node-linker=hoisted"] : [];
  run("pnpm", ["--filter", "@melon/core", ...linker, "deploy", "--prod", join(stage, "app")], { cwd: root });
  // `pnpm deploy` exits 0 when the registry can't be reached, having left out whatever it couldn't download.
  const wanted = ["core", "packages/agent-adapters"].flatMap((p) => Object.entries(JSON.parse(readFileSync(join(root, p, "package.json"), "utf8")).dependencies ?? {}));
  const store = join(stage, "app", "node_modules", ".pnpm");
  const stored = existsSync(store) ? readdirSync(store) : [];
  const absent = wanted.filter(([dep, range]) => !range.startsWith("workspace:")
    && !existsSync(join(stage, "app", "node_modules", dep, "package.json")) && !stored.some((d) => d.startsWith(`${dep.replace("/", "+")}@`))).map(([dep]) => dep);
  if (absent.length) throw new Error(`pnpm deploy left out ${absent.join(", ")} (no network?)`);
  // Leftovers of earlier packaging runs that sit in core/dist (and so were deployed with it) are no part of the runtime.
  const deployedDist = join(stage, "app", "dist");
  if (existsSync(deployedDist)) for (const f of readdirSync(deployedDist)) if (f.startsWith(".pack-")) rmSync(join(deployedDist, f), { recursive: true, force: true });
  // CORE_VERSION is read from the deployed package.json: stamp the release version there.
  const appPkg = join(stage, "app", "package.json");
  writeFileSync(appPkg, JSON.stringify({ ...JSON.parse(readFileSync(appPkg, "utf8")), version }, null, 2));

  console.log(`==> Node ${nodeVersion} for ${os}/${arch}`);
  const nodeDir = join(stage, "node");
  mkdirSync(join(nodeDir, "bin"), { recursive: true });
  const nodeArchive = fetchNode();
  // The host's own Node is copied only on request (--host-node, a same-platform dev build): a package-manager Node
  // (Homebrew) links libraries that only exist on this machine, so a runtime that ships anywhere gets the official one.
  const sameAsHost = argv.includes("--host-node") && os === hostOs && os !== "linux" && arch === hostArch() && nodeVersion === process.versions.node;
  const nodeEx = join(work, "nodex");
  mkdirSync(nodeEx);
  if (os === "windows") run("tar", ["-xf", nodeArchive, "-C", nodeEx]); else run("tar", ["-xzf", nodeArchive, "-C", nodeEx]);
  nodeHome = join(nodeEx, readdirSync(nodeEx)[0]);
  copyFileSync(sameAsHost ? process.execPath : join(nodeHome, os === "windows" ? "node.exe" : "bin/node"), join(nodeDir, "bin", os === "windows" ? "node.exe" : "node"));
  if (os !== "windows") chmodSync(join(nodeDir, "bin", "node"), 0o755);

  if (os !== hostOs || cpu !== hostArch()) await crossTarget();
  if (os === "linux") {
    await linuxNodePty();
    if (musl) bundleMuslLibs(join(stage, "node", "lib"));
    checkLinuxBinaries([join(stage, "node", "bin", "node"), join(stage, "app", "node_modules", "node-pty", "build", "Release", "pty.node")], arch === "x64-glibc217" ? "2.17" : "2.28");
  }
  if (os === "windows" && !argv.includes("--with-provider-bins")) {
    for (const scope of ["@anthropic-ai", "@openai"]) {
      const dir = join(stage, "app", "node_modules", scope);
      if (!existsSync(dir)) continue;
      for (const d of readdirSync(dir))
        if (/^claude-agent-sdk-[a-z]+-|^codex-(darwin|linux|win32)-/.test(d)) rmSync(join(dir, d), { recursive: true, force: true });
    }
  } else if (os === hostOs && cpu === hostArch() && !argv.includes("--with-provider-bins")) {
    // The provider SDKs vendor whole CLIs (Claude Code ≈ 210 MB, Codex ≈ 200 MB). As in T3 Code, the runtime drives the
    // CLIs installed where it runs (detect.ts finds claude/codex, including Codex inside ChatGPT.app), so they're left out.
    const store = join(stage, "app", "node_modules", ".pnpm");
    for (const d of readdirSync(store))
      if (/^@anthropic-ai\+claude-agent-sdk-[a-z]+-/.test(d) || /^@openai\+codex@[^_]*-(darwin|linux|win32)-/.test(d))
        rmSync(join(store, d), { recursive: true, force: true });
  }

  writeLauncher("node/lib", `"$DIR/node/bin/node" "$DIR/app/dist/cli.js"`);
}

// Command links in node_modules/.bin are symlinks, which Windows may refuse to unpack; nothing runs them there.
if (os === "windows") rmSync(join(stage, "app", "node_modules", ".bin"), { recursive: true, force: true });
// Only what runs: no sources or tests of the Core (`deploy` copies the whole package) and no source maps.
for (const f of ["src", "test", "bin", "tsconfig.json", "tsconfig.tsbuildinfo"]) rmSync(join(stage, "app", f), { recursive: true, force: true });
if (existsSync(join(stage, "app"))) run("find", [join(stage, "app"), "-type", "f", "-name", "*.map", "-delete"]);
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
const prebuildTarget = `${os === "windows" ? "win32" : os}-${cpu}`;
for (const dir of execFileSync("find", [stage, "-type", "d", "-name", "prebuilds"], { encoding: "utf8" }).split("\n").filter(Boolean)) {
  for (const e of readdirSync(dir)) if (e !== prebuildTarget) rmSync(join(dir, e), { recursive: true, force: true });
  const helper = join(dir, prebuildTarget, "spawn-helper");
  if (existsSync(helper)) chmodSync(helper, 0o755);
}
for (const f of ["LICENSE", "NOTICE"]) copyFileSync(join(root, f), join(stage, f));
// The single binary has no node_modules beside it: the licenses of everything compiled into it ship as one file.
if (runtime === "bun") writeFileSync(join(stage, "THIRD-PARTY-LICENSES.txt"), thirdPartyLicenses());

console.log(`==> manifest`);
const { buildManifest } = await import(pathToUrl(join(root, "core", "dist", "remote", "manifest.js")));
writeFileSync(join(stage, "manifest.json"), JSON.stringify(buildManifest(stage, { version, os, arch: releaseArch }), null, 2));

console.log(`==> archive`);
mkdirSync(outDir, { recursive: true });
const fileName = `${name}-${os}-${releaseArch}.tar.gz`;
run("tar", [...TAR_CLEAN, ...TAR_OWNER, "-czf", join(outDir, fileName), "-C", work, name]);
const digest = sha256(join(outDir, fileName));
const entry = { version, os, arch: releaseArch, path: fileName, sha256: digest };
const keyPath = opt("sign-key", process.env.MELON_RELEASE_KEY);
if (keyPath) entry.sig = edSign(null, Buffer.from(`melon-service|${version}|${os}|${releaseArch}|${digest}`), createPrivateKey(readFileSync(keyPath))).toString("base64url");
const idxPath = join(outDir, "index.json");
const idx = (existsSync(idxPath) ? JSON.parse(readFileSync(idxPath, "utf8")) : []).filter((e) => !(e.version === version && e.os === os && e.arch === releaseArch));
idx.push(entry);
writeFileSync(idxPath, JSON.stringify(idx, null, 2));
rmSync(work, { recursive: true, force: true });
console.log(`\nbuilt ${join(outDir, fileName)} (${(statSync(join(outDir, fileName)).size / 1e6).toFixed(1)} MB)\nsha256 ${digest}${entry.sig ? "\nsigned" : "\nUNSIGNED (pass --sign-key to sign)"}`);


/**
 * bin/melon-service: resolves its own install directory (through `current/bin/melon-service`), exports MELON_CORE_BIN
 * (what a service definition runs), puts `libDir` on LD_LIBRARY_PATH when the build carries one (musl: libstdc++,
 * libgcc_s; the Core takes it back out of its children's environment), and execs the runtime.
 */
function writeLauncher(libDir, exec) {
  console.log(`==> launcher`);
  mkdirSync(join(stage, "bin"), { recursive: true });
  if (os === "windows") {
    writeFileSync(join(stage, "bin", "melon-service.cmd"), `@echo off\r\nset "MELON_CORE_BIN=%~f0"\r\n"%~dp0..\\node\\bin\\node.exe" "%~dp0..\\app\\dist\\cli.js" %*\r\n`);
    writeFileSync(join(stage, "bin", "melon-mcp.cmd"), `@echo off\r\n"%~dp0melon-service.cmd" mcp %*\r\n`);
    return;
  }
  // bin/melon-mcp: the MCP stdio bridge to this machine's Core (docs/AGENT-SESSIONS.md §14.1), what
  // `claude mcp add melon -- …/bin/melon-mcp` and Codex's [mcp_servers.melon] run. Same runtime: `melon-service mcp`.
  writeFileSync(join(stage, "bin", "melon-mcp"), `#!/bin/sh
SELF="$0"
while [ -h "$SELF" ]; do
  D=$(cd "$(dirname "$SELF")" && pwd -P); L=$(readlink "$SELF"); case "$L" in /*) SELF="$L" ;; *) SELF="$D/$L" ;; esac
done
exec "$(cd "$(dirname "$SELF")" && pwd -P)/melon-service" mcp "$@"
`, { mode: 0o755 });
  writeFileSync(join(stage, "bin", "melon-service"), `#!/bin/sh
# Resolve symlinks so \`current/bin/melon-service\` finds its own install directory.
SELF="$0"
while [ -h "$SELF" ]; do
  D=$(cd "$(dirname "$SELF")" && pwd -P); L=$(readlink "$SELF"); case "$L" in /*) SELF="$L" ;; *) SELF="$D/$L" ;; esac
done
DIR=$(cd "$(dirname "$SELF")/.." && pwd -P)
export MELON_CORE_BIN="\${MELON_CORE_BIN:-$DIR/bin/melon-service}"
${os === "linux" ? `# Libraries the runtime needs that the system may lack (musl builds: libstdc++, libgcc_s). The Core takes this back out
# of its children's environment.
if [ -d "$DIR/${libDir}" ]; then
  export MELON_RUNTIME_LIB="$DIR/${libDir}" MELON_SAVED_LD_LIBRARY_PATH="\${LD_LIBRARY_PATH-}"
  export LD_LIBRARY_PATH="$DIR/${libDir}\${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
fi
` : ""}exec ${exec} "$@"
`, { mode: 0o755 });
}

/** Bun's release target for this build: linux x64 uses the baseline CPU build unless --cpu modern. */
function bunTarget() {
  const modern = opt("cpu", "baseline") === "modern";
  if (os === "darwin") return cpu === "arm64" ? "darwin-aarch64" : modern ? "darwin-x64" : "darwin-x64-baseline";
  const c = cpu === "arm64" ? "aarch64" : "x64";
  return `linux-${c}${musl ? "-musl" : ""}${c === "x64" && !modern ? "-baseline" : ""}`;
}

/**
 * The single binary: `bun build --compile` of core/src/cli.ts, cross-compiled from this machine with the pinned Bun
 * runtime of the target (no download by Bun itself), with the target's ripgrep embedded (src/modules/rg.ts unpacks
 * it on first use). `.env` / bunfig.toml autoloading is off: the server runs in people's project folders.
 */
async function stageBun() {
  const { bunFor, hostBun, BUN_VERSION } = await import(pathToUrl(join(root, "tooling", "bun.mjs")));
  const target = bunTarget();
  console.log(`==> Bun ${BUN_VERSION} single binary for bun-${target}`);
  const bun = hostBun();
  const runtimeBin = bunFor(target);
  const assets = join(work, "assets");
  mkdirSync(assets, { recursive: true });
  copyFileSync(await ripgrepFor(os, cpu), join(assets, "melon-rg"));
  chmodSync(join(assets, "melon-rg"), 0o755);
  mkdirSync(join(stage, "libexec"), { recursive: true });
  const out = join(stage, "libexec", "melon-service");
  const tmp = join(work, "bun-tmp");
  mkdirSync(tmp, { recursive: true });
  run(bun, [
    "build", "--compile", `--target=bun-${target}`, `--compile-executable-path=${runtimeBin}`,
    "--minify-syntax", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig",
    // Never loaded under Bun (pty.ts uses Bun.Terminal there), and darwin-only optional addons on other targets.
    "--external", "node-pty", ...(os === "darwin" ? [] : ["--external", "fsevents"]),
    "--define", `MELON_BUILD_VERSION=${JSON.stringify(version)}`,
    `--asset=${join(assets, "melon-rg")}`,
    join(root, "core", "src", "cli.ts"), "--outfile", out,
  ], { cwd: join(root, "core"), env: { ...process.env, TMPDIR: tmp, BUN_INSTALL: join(root, "dist", ".bun-cache", "home"), BUN_INSTALL_CACHE_DIR: join(root, "dist", ".bun-cache", "install") } });
  chmodSync(out, 0o755);
  if (os === "darwin") {
    // Appending the payload invalidates Bun's signature. JavaScriptCore needs JIT under the hardened runtime.
    const id = process.env.MELON_RELEASE_IDENTITY || "-";
    run("codesign", ["--force", "--identifier", "surf.melon.service", "--options", "runtime", ...(id === "-" ? [] : ["--timestamp"]), "--entitlements", join(root, "tooling", "melon.node.entitlements"), "--sign", id, out]);
  }
  if (os === "linux") {
    if (musl) bundleMuslLibs(join(stage, "lib"));
    checkLinuxBinaries([out], "2.17");
  }
  // The binary must at least start on this machine when it can run it (catches a broken bundle before it ships).
  if (os === hostOs && cpu === hostArch()) {
    const v = execFileSync(out, ["version"], { encoding: "utf8", env: { ...process.env, MELON_CORE_VERSION: "", MELON_HOME: join(work, "version-home") } }).trim();
    if (v !== version) throw new Error(`the compiled binary reports version ${v}, expected ${version}`);
  }
  writeLauncher("lib", `"$DIR/libexec/melon-service"`);
}

/** The ripgrep binary for a target: @vscode/ripgrep's platform package (this machine's installed copy, else fetched
 *  from npm and checked against pnpm-lock.yaml). The Linux binaries are static, so glibc and musl builds share them. */
async function ripgrepFor(tOs, tCpu) {
  const rgPkgDir = realpath(join(root, "core", "node_modules", "@vscode", "ripgrep"));
  const rgVer = JSON.parse(readFileSync(join(rgPkgDir, "package.json"), "utf8")).version;
  const rgPkg = `@vscode/ripgrep-${tOs}-${tCpu}`;
  try {
    const local = createRequire(join(rgPkgDir, "package.json")).resolve(`${rgPkg}/bin/rg`);
    if (existsSync(local)) return local;
  } catch {
    /* not this machine's platform */
  }
  const dir = join(work, `rg-${tOs}-${tCpu}`);
  mkdirSync(dir, { recursive: true });
  const tgz = join(dir, execFileSync("npm", ["pack", `${rgPkg}@${rgVer}`, "--silent"], { cwd: dir, encoding: "utf8" }).trim().split("\n").pop());
  checkLockIntegrity(`${rgPkg}@${rgVer}`, tgz);
  run("tar", ["-xzf", tgz, "-C", dir, "--strip-components", "1"]);
  return join(dir, "bin", "rg");
}

/** Download (or reuse from the cache) the target's Node archive and check its SHA-256. */
function fetchNode() {
  const plat = os === "windows" ? "win" : os;
  const suffix = os === "linux" && arch !== cpu ? (musl ? "-musl" : "-glibc-217") : "";
  const file = `node-v${nodeVersion}-${plat}-${cpu}${suffix}.${os === "windows" ? "zip" : "tar.gz"}`;
  // Official nodejs.org has x64 musl; arm64 musl and the glibc-217 build come from Node's unofficial-builds project.
  const base =
    arch === "arm64-musl" || arch === "x64-glibc217"
      ? `https://unofficial-builds.nodejs.org/download/release/v${nodeVersion}`
      : `https://nodejs.org/dist/v${nodeVersion}`;
  let want = NODE_SHA256[nodeVersion]?.[file];
  if (!want) {
    const sums = execFileSync("curl", ["-fsSL", `${base}/SHASUMS256.txt`], { encoding: "utf8" });
    want = sums.split("\n").find((l) => l.endsWith(`  ${file}`))?.split(/\s+/)[0];
    if (!want) throw new Error(`no checksum for ${file} at ${base}`);
  }
  return download(`${base}/${file}`, join(cache, file), want);
}

/** `url` into `dest` unless a file with the right SHA-256 is already there; throws on a mismatch. */
function download(url, dest, want) {
  if (!existsSync(dest) || sha256(dest) !== want) run("curl", ["-fsSL", "--retry", "2", "-o", dest, url]);
  if (sha256(dest) !== want) {
    rmSync(dest, { force: true });
    throw new Error(`${url} failed its checksum`);
  }
  return dest;
}

/** Building for another OS/CPU than this machine: swap the host's platform packages for the target's. */
async function crossTarget() {
  const app = join(stage, "app");
  const store = join(app, "node_modules", ".pnpm");
  const hostTag = `${hostPlatform()}-${hostArch()}`;
  console.log(`==> cross-target ${os}/${arch}: removing ${hostTag} binaries`);
  // Platform packages of the host (provider SDK binaries, ripgrep): drop them and their links.
  for (const d of existsSync(store) ? readdirSync(store) : []) if (d.includes(`-${hostPlatform()}-`) || d.includes(`-${hostTag}@`)) rmSync(join(store, d), { recursive: true, force: true });
  for (const scope of ["@anthropic-ai", "@openai", "@vscode"]) {
    const dir = join(app, "node_modules", scope);
    if (!existsSync(dir)) continue;
    for (const d of readdirSync(dir)) if (d.includes(`-${hostPlatform()}-`)) rmSync(join(dir, d), { recursive: true, force: true });
  }
  // ripgrep for the target (search): its platform package from the npm registry, checked against the lockfile's
  // integrity. The Linux binaries are static, so the glibc and musl builds share them.
  const rgVer = JSON.parse(readFileSync(realpath(join(app, "node_modules", "@vscode", "ripgrep", "package.json")), "utf8")).version;
  const rgOs = os === "windows" ? "win32" : os;
  const rgPkg = `@vscode/ripgrep-${rgOs}-${cpu}`;
  const tgz = join(work, execFileSync("npm", ["pack", `${rgPkg}@${rgVer}`, "--silent"], { cwd: work, encoding: "utf8" }).trim().split("\n").pop());
  checkLockIntegrity(`${rgPkg}@${rgVer}`, tgz);
  const rgDir = join(app, "node_modules", "@vscode", `ripgrep-${rgOs}-${cpu}`);
  mkdirSync(rgDir, { recursive: true });
  run("tar", ["-xzf", tgz, "-C", rgDir, "--strip-components", "1"]);
  cursorSdkBinaries(app, store, rgOs);
}

/** The Cursor SDK (Grok Build) keeps its sandbox and ripgrep in a package per platform: the target's, next to the SDK. */
function cursorSdkBinaries(app, store, targetOs) {
  const sdkDirs = existsSync(store)
    ? readdirSync(store).filter((d) => d.startsWith("@cursor+sdk@")).map((d) => join(store, d, "node_modules", "@cursor"))
    : [];
  const flat = join(app, "node_modules", "@cursor");
  if (!sdkDirs.length && existsSync(join(flat, "sdk"))) sdkDirs.push(flat);
  if (!sdkDirs.length) return;
  const spec = `@cursor/sdk-${targetOs}-${cpu}`;
  const sdk = JSON.parse(readFileSync(join(sdkDirs[0], "sdk", "package.json"), "utf8"));
  // Cursor publishes none for some targets (Windows arm64): the runtime is packaged without it.
  if (!sdk.optionalDependencies?.[spec]) {
    console.log(`==> no ${spec} exists: Grok Build gets no sandbox or search binaries in this runtime`);
    return;
  }
  const version = sdk.version;
  const tgz = join(work, execFileSync("npm", ["pack", `${spec}@${version}`, "--silent"], { cwd: work, encoding: "utf8" }).trim().split("\n").pop());
  checkLockIntegrity(`${spec}@${version}`, tgz);
  for (const scope of sdkDirs) {
    const dir = join(scope, `sdk-${targetOs}-${cpu}`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    run("tar", ["-xzf", tgz, "-C", dir, "--strip-components", "1"]);
  }
}

/** A package tarball must match the integrity pnpm-lock.yaml records for it. */
function checkLockIntegrity(spec, tgz) {
  const lock = readFileSync(join(root, "pnpm-lock.yaml"), "utf8");
  const esc = spec.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const m = new RegExp(`\\n  '?${esc}'?:\\n    resolution: \\{integrity: (sha512-[A-Za-z0-9+/=]+)\\}`).exec(lock);
  if (!m) throw new Error(`${spec} isn't in pnpm-lock.yaml: run pnpm install`);
  const got = "sha512-" + createHash("sha512").update(readFileSync(tgz)).digest("base64");
  if (got !== m[1]) throw new Error(`${spec} doesn't match its pnpm-lock.yaml integrity`);
}

/**
 * node-pty for Linux, compiled with Zig against glibc 2.17 (x64/arm64/x64-glibc217) or musl: one small, stripped
 * pty.node whose only needs are libc (+ libutil, libdl, libpthread on glibc). Zig links its own libc++ statically, so
 * the host's libstdc++ doesn't matter. The deployed copy is rewritten; the repo's install is never touched.
 */
async function linuxNodePty() {
  const ptyDir = join(stage, "app", "node_modules", "node-pty");
  if (!existsSync(ptyDir)) return;
  const real = realpath(ptyDir);
  if (!real.startsWith(realpath(stage) + "/")) throw new Error(`node-pty resolves outside the staging dir (${real})`);
  let napi;
  try {
    napi = dirname(createRequire(join(real, "package.json")).resolve("node-addon-api/package.json"));
  } catch {
    napi = dirname(createRequire(join(realpath(join(root, "core", "node_modules", "node-pty")), "package.json")).resolve("node-addon-api/package.json"));
  }
  const triple = `${cpu === "x64" ? "x86_64" : "aarch64"}-linux-${musl ? "musl" : "gnu.2.17"}`;
  const zig = await zigBinary();
  const out = join(work, "pty-build");
  mkdirSync(out, { recursive: true });
  console.log(`==> node-pty for ${triple} (zig ${ZIG_VERSION})`);
  run(zig, [
    "c++", "-target", triple, "-shared", "-fPIC", "-O2", "-s", "-std=c++17", "-fexceptions",
    ...(musl ? [] : ["-D_FORTIFY_SOURCE=2"]),
    "-DNAPI_CPP_EXCEPTIONS", "-DNODE_GYP_MODULE_NAME=pty", "-DBUILDING_NODE_EXTENSION",
    "-I", join(nodeHome, "include", "node"), "-I", napi,
    join(real, "src", "unix", "pty.cc"),
    ...(musl ? [] : ["-lutil"]),
    "-o", join(out, "pty.node"),
  ], { env: { ...process.env, ZIG_GLOBAL_CACHE_DIR: join(root, "dist", ".zig-cache", "global"), ZIG_LOCAL_CACHE_DIR: join(work, "zig-local") } });
  rmSync(join(real, "build"), { recursive: true, force: true });
  rmSync(join(real, "prebuilds"), { recursive: true, force: true });
  mkdirSync(join(real, "build", "Release"), { recursive: true });
  copyFileSync(join(out, "pty.node"), join(real, "build", "Release", "pty.node"));
}

/** MELON_ZIG, else the pinned Zig for this machine, downloaded once into dist/.zig-cache and checksum-verified. */
async function zigBinary() {
  if (process.env.MELON_ZIG) return process.env.MELON_ZIG;
  const plat = `${hostArch() === "arm64" ? "aarch64" : "x86_64"}-${hostPlatform() === "darwin" ? "macos" : "linux"}`;
  const want = ZIG_SHA256[plat];
  if (!want) throw new Error(`no pinned Zig for ${plat}: set MELON_ZIG`);
  const dir = join(root, "dist", ".zig-cache", `zig-${plat}-${ZIG_VERSION}`);
  if (!existsSync(join(dir, "zig"))) {
    mkdirSync(dirname(dir), { recursive: true });
    const file = `zig-${plat}-${ZIG_VERSION}.tar.xz`;
    const dl = download(`https://ziglang.org/download/${ZIG_VERSION}/${file}`, join(root, "dist", ".zig-cache", file), want);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    run("tar", ["-xJf", dl, "-C", dir, "--strip-components", "1"]);
  }
  return join(dir, "zig");
}

/** Alpine's base image has neither libstdc++ nor libgcc_s, which the musl builds of Node and Bun link: ship them in `lib`. */
function bundleMuslLibs(lib) {
  mkdirSync(lib, { recursive: true });
  for (const l of MUSL_LIBS[cpu]) {
    const dl = download(`${ALPINE}/${l.apk}`, join(cache, `alpine-3.23-${l.apk.replace("/", "-")}`), l.sha256);
    const ex = join(work, "apk-" + l.as);
    mkdirSync(ex, { recursive: true });
    // An .apk is concatenated gzip'd tar segments (signature, control, data): tar reads through them.
    execFileSync("tar", ["-xzf", dl, "-C", ex, l.file], { stdio: ["ignore", "ignore", "pipe"] });
    copyFileSync(join(ex, l.file), join(lib, l.as));
    chmodSync(join(lib, l.as), 0o644);
  }
}

/**
 * What the Linux binaries need from the system, read from their ELF headers: fail the build on a library the target
 * can't be assumed to have (libatomic, which Node 25's Linux build links), or a glibc symbol newer than the target's floor.
 */
function checkLinuxBinaries(candidates, glibcFloor) {
  const floor = musl ? null : glibcFloor;
  const bins = candidates.filter((b) => existsSync(b));
  for (const b of bins) {
    const e = elfInfo(readFileSync(b));
    const glibc = e.versions.filter((v) => /^GLIBC_\d/.test(v)).map((v) => v.slice(6)).sort(cmpDotted).pop() ?? null;
    const label = b.endsWith(".node") ? "pty.node" : b.split("/").pop();
    // musl's loader ignores symbol versions (the unofficial arm64 musl Node carries a stray GLIBC_2.0 one).
    console.log(`    ${label}: needs ${e.needed.join(" ")}${musl ? "" : `; newest glibc symbol ${glibc ?? "none"}`}`);
    const allowed = musl
      ? /^(libc\.so|libc\.musl-\w+\.so\.1|libstdc\+\+\.so\.6|libgcc_s\.so\.1)$/
      : /^(libc\.so\.6|libm\.so\.6|libdl\.so\.2|libpthread\.so\.0|librt\.so\.1|libutil\.so\.1|libstdc\+\+\.so\.6|libgcc_s\.so\.1|ld-linux-[\w-]+\.so\.\d)$/;
    const odd = e.needed.filter((n) => !allowed.test(n));
    if (odd.length) throw new Error(`${label} for linux/${arch} needs ${odd.join(", ")}, which hosts can't be assumed to have${runtime === "node" ? ` (use Node ${DEFAULT_NODE})` : ""}`);
    if (floor && glibc && cmpDotted(glibc, floor) > 0) throw new Error(`${label} for linux/${arch} needs glibc ${glibc}, newer than the target's ${floor}`);
  }
}

/** DT_NEEDED libraries and required symbol versions (.gnu.version_r) of a 64-bit little-endian ELF file. */
function elfInfo(buf) {
  if (buf.readUInt32BE(0) !== 0x7f454c46 || buf[4] !== 2 || buf[5] !== 1) throw new Error("not a 64-bit little-endian ELF file");
  const shoff = Number(buf.readBigUInt64LE(0x28));
  const shentsize = buf.readUInt16LE(0x3a);
  const shnum = buf.readUInt16LE(0x3c);
  const sec = (i) => {
    const o = shoff + i * shentsize;
    return { type: buf.readUInt32LE(o + 4), offset: Number(buf.readBigUInt64LE(o + 0x18)), size: Number(buf.readBigUInt64LE(o + 0x20)), link: buf.readUInt32LE(o + 0x28) };
  };
  const str = (s, off) => buf.toString("latin1", s.offset + off, buf.indexOf(0, s.offset + off));
  const needed = [];
  const versions = new Set();
  for (let i = 0; i < shnum; i++) {
    const s = sec(i);
    if (s.type === 6) {
      // SHT_DYNAMIC: DT_NEEDED (1) entries name libraries in the linked string table.
      const strtab = sec(s.link);
      for (let o = s.offset; o < s.offset + s.size; o += 16) {
        const tag = buf.readBigInt64LE(o);
        if (tag === 0n) break;
        if (tag === 1n) needed.push(str(strtab, Number(buf.readBigUInt64LE(o + 8))));
      }
    } else if (s.type === 0x6ffffffe) {
      // SHT_GNU_verneed: Verneed { version, cnt, file, aux, next } → Vernaux { hash, flags, other, name, next }.
      const strtab = sec(s.link);
      let o = s.offset;
      for (;;) {
        const cnt = buf.readUInt16LE(o + 2);
        let a = o + buf.readUInt32LE(o + 8);
        for (let k = 0; k < cnt; k++) {
          versions.add(str(strtab, buf.readUInt32LE(a + 8)));
          const next = buf.readUInt32LE(a + 12);
          if (!next) break;
          a += next;
        }
        const next = buf.readUInt32LE(o + 12);
        if (!next) break;
        o += next;
      }
    }
  }
  return { needed, versions: [...versions] };
}

function cmpDotted(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

function realpath(p) {
  return realpathSync(p);
}

function pathToUrl(p) { return new URL(`file://${p}`).href; }

/**
 * Licenses of what a single-binary build carries: Bun (with JavaScriptCore/WebKit, LGPL-2.1) and every production npm
 * package of the Core, found by walking the dependency graph from core/package.json.
 */
/** A package's directory, even when its `exports` hide package.json: resolve the entry and walk up to the manifest. */
function pkgDir(req, name) {
  // Either path may land on a nested package.json (e.g. dist/cjs/package.json via `exports`): walk up to the one
  // whose name is the package's.
  let d = null;
  for (const spec of [`${name}/package.json`, name]) {
    try {
      d = dirname(req.resolve(spec));
      break;
    } catch {
      /* hidden by exports, or absent */
    }
  }
  if (!d) {
    // ESM-only `exports` (an "import" condition only) hide the package from require.resolve: look in node_modules.
    for (let up = dirname(req.resolve.paths("x")?.[0] ?? ""); up && up !== dirname(up); up = dirname(up)) {
      const cand = join(up, "node_modules", name, "package.json");
      if (existsSync(cand)) return realpathSync(dirname(cand));
    }
    for (const base of req.resolve.paths(name) ?? []) {
      const cand = join(base, name, "package.json");
      if (existsSync(cand)) return realpathSync(dirname(cand));
    }
    return null; // optional and not installed
  }
  for (; d !== dirname(d); d = dirname(d)) {
    const pj = join(d, "package.json");
    if (existsSync(pj) && JSON.parse(readFileSync(pj, "utf8")).name === name) return realpathSync(d);
  }
  return null;
}

function thirdPartyLicenses() {
  const out = [
    "Third-party software in this Melon Server build",
    "",
    "== Bun (https://bun.sh) ==",
    "MIT License. Bun statically links JavaScriptCore and parts of WebKit, licensed under the GNU Lesser General Public",
    "License v2.1 (LGPL-2.1). The corresponding source, including Bun's modifications, is available at",
    "https://github.com/oven-sh/WebKit and https://github.com/oven-sh/bun; the LGPL text: https://www.gnu.org/licenses/old-licenses/lgpl-2.1.txt",
    "",
  ];
  const seen = new Set();
  const visit = (dir) => {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const id = `${pkg.name}@${pkg.version}`;
    if (seen.has(id)) return;
    seen.add(id);
    const lic = readdirSync(dir).find((f) => /^(licen[cs]e|copying)(\.|$)/i.test(f));
    out.push(`== ${id} (${typeof pkg.license === "string" ? pkg.license : "see below"}) ==`);
    out.push(lic ? readFileSync(join(dir, lic), "utf8").trim() : "(no license file in the package)", "");
    const req = createRequire(join(dir, "package.json"));
    for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
      const d = pkgDir(req, dep);
      if (d) visit(d);
    }
  };
  const core = JSON.parse(readFileSync(join(root, "core", "package.json"), "utf8"));
  const req = createRequire(join(root, "core", "package.json"));
  for (const dep of Object.keys({ ...core.dependencies, ...core.optionalDependencies })) {
    const d = pkgDir(req, dep);
    if (d) visit(d);
  }
  return out.join("\n") + "\n";
}
