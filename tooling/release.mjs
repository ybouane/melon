#!/usr/bin/env node
/**
 * Build, sign and publish a Melon release: the app and the melon-core runtimes released with it (same version).
 *
 *   node tooling/release.mjs                    # version = the engine's Chromium version (156.0.8078.47)
 *   node tooling/release.mjs --suffix a         # a re-release on the same Chromium (156.0.8078.47-a)
 *   node tooling/release.mjs --notes notes.md --channel beta
 *   node tooling/release.mjs --dry-run          # build + sign everything, upload nothing
 *   node tooling/release.mjs --skip-build       # upload what dist/release/<version>/ already holds
 *   node tooling/release.mjs --print-pubkey     # the release key's public half (pinned in the app + melon-core)
 *
 * Melon Cloud runs the release: `prepare` mints this version's build key (an official build needs it, or the cloud
 * refuses that version), `POST /v1/releases` hands out presigned upload URLs for the R2 bucket behind
 * updates.melon.surf, and `publish` makes the release visible to update checks once every file is in place.
 * Every artifact is signed here with the offline Ed25519 release key; clients refuse anything it didn't sign.
 *
 * Configuration lives outside the repository in ~/.melon-release/config.json:
 *   { "cloudUrl": "https://melon.surf", "cloudPubkey": "<announcement key, npm run pubkey in melon-cloud>",
 *     "releaseToken": "<RELEASE_TOKEN from melon-cloud's .env>",
 *     "signingKey": "~/.melon-release/release-ed25519.pem",
 *     "coreTargets": [{ "os": "darwin", "arch": "arm64" }, { "os": "linux", "arch": "x64", "nativeHost": "SideProjects" }],
 *     "releaseIdentity": "Developer ID Application: … (TEAMID)" }   // optional; dev-signed without it
 */
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, sign as edSign } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const flag = (k) => argv.includes("--" + k);
const opt = (k, d) => { const i = argv.indexOf("--" + k); return i >= 0 ? argv[i + 1] : d; };
const tilde = (p) => p.replace(/^~(?=\/)/, homedir());
const run = (cmd, args, o = {}) => execFileSync(cmd, args, { stdio: "inherit", cwd: root, ...o });
const sha256 = (p) => new Promise((res, rej) => {
  const h = createHash("sha256");
  createReadStream(p).on("data", (c) => h.update(c)).on("error", rej).on("end", () => res(h.digest("hex")));
});

const cfgPath = join(homedir(), ".melon-release", "config.json");
const cfg = existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, "utf8")) : {};
const keyPath = tilde(cfg.signingKey ?? "~/.melon-release/release-ed25519.pem");
if (!existsSync(keyPath)) throw new Error(`no release signing key at ${keyPath}`);
const key = createPrivateKey(readFileSync(keyPath));
const der = createPublicKey(key).export({ type: "spki", format: "der" });
const pubkey = der.subarray(der.length - 32).toString("base64url");
if (flag("print-pubkey")) { console.log(pubkey); process.exit(0); }

const dry = flag("dry-run");
const cloud = (cfg.cloudUrl ?? "https://melon.surf").replace(/\/+$/, "");
const need = (k) => { if (!cfg[k]) throw new Error(`set "${k}" in ${cfgPath}`); return cfg[k]; };
const suffix = opt("suffix", "");
const version = execFileSync(join(root, "tooling", "melon-version.sh"), { encoding: "utf8", env: { ...process.env, MELON_VERSION_SUFFIX: suffix } }).trim();
const channel = opt("channel", "stable");
const notes = opt("notes") ? readFileSync(opt("notes"), "utf8") : undefined;
const targets = cfg.coreTargets ?? [{ os: "darwin", arch: "arm64" }];
const out = join(root, "dist", "release", version);
const appArch = "arm64";
const appZip = join(out, `Melon-${version}-darwin-${appArch}.zip`);
console.log(`==> Melon ${version} (${channel})${dry ? " — dry run" : ""}`);

async function api(method, path, body) {
  const res = await fetch(`${cloud}${path}`, {
    method,
    headers: { authorization: `Bearer ${need("releaseToken")}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status} ${text.slice(0, 400)}`);
  return text ? JSON.parse(text) : {};
}

const signFor = (product, os, arch, digest) =>
  edSign(null, Buffer.from(`${product}|${version}|${os}|${arch}|${digest}`), key).toString("base64url");

// ── build ─────────────────────────────────────────────────────────────────────────────────────────────────────
if (!flag("skip-build")) {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const buildKey = dry && !cfg.releaseToken ? null : (await api("POST", "/v1/releases/prepare", { version })).buildKey;
  if (!dry && !buildKey) throw new Error("the cloud returned no build key");

  console.log("==> web tools");
  run("npm", ["run", "build"], { cwd: join(root, "apps", "browser-chrome") });
  for (const t of targets) {
    console.log(`==> melon-core ${version} ${t.os}/${t.arch}`);
    const args = [join(root, "tooling", "package-core.mjs"), "--out", out, "--os", t.os, "--arch", t.arch, "--sign-key", keyPath];
    if (t.nativeHost) args.push("--native-host", t.nativeHost);
    run("node", args, { env: { ...process.env, MELON_CORE_VERSION: version } });
  }
  const mine = join(out, `melon-core-${version}-darwin-${appArch}.tar.gz`);
  if (!existsSync(mine)) throw new Error(`the app bundles melon-core darwin/${appArch}: add it to coreTargets`);

  console.log("==> app");
  const appPath = join(out, "Melon.app");
  run(join(root, "tooling", "build-app.sh"), [], {
    env: {
      ...process.env,
      MELON_OFFICIAL: buildKey ? "1" : "0",
      MELON_BUNDLE_CORE: "1",
      MELON_VERSION: version,
      MELON_APP_PATH: appPath,
      MELON_CORE_ARTIFACT: mine,
      MELON_CLOUD_URL: cloud,
      MELON_CLOUD_PUBKEY: cfg.cloudPubkey ?? "",
      MELON_CLOUD_BUILD_KEY: buildKey ?? "",
      MELON_RELEASE_PUBKEY: pubkey,
      MELON_CHANNEL: channel,
      ...(cfg.releaseIdentity ? { MELON_RELEASE_IDENTITY: cfg.releaseIdentity } : {}),
    },
  });
  if (cfg.releaseIdentity && cfg.notaryProfile) {
    console.log("==> notarizing");
    const z = join(out, "notarize.zip");
    run("ditto", ["-c", "-k", "--keepParent", appPath, z]);
    run("xcrun", ["notarytool", "submit", z, "--keychain-profile", cfg.notaryProfile, "--wait"]);
    run("xcrun", ["stapler", "staple", appPath]);
    rmSync(z, { force: true });
  }
  // ditto keeps the framework's symlinks, permissions and code signatures intact (zip(1) would not).
  run("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", appPath, appZip], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  rmSync(appPath, { recursive: true, force: true });
}

// ── sign + describe ───────────────────────────────────────────────────────────────────────────────────────────
const coreFiles = [];
for (const f of readdirSync(out).filter((n) => n.startsWith(`melon-core-${version}-`) && n.endsWith(".tar.gz"))) {
  const [, os, arch] = /-(linux|darwin|windows)-(x64|arm64)\.tar\.gz$/.exec(f) ?? [];
  if (!os) continue;
  const p = join(out, f);
  const digest = await sha256(p);
  coreFiles.push({ path: p, os, arch, name: f, size: statSync(p).size, sha256: digest, sig: signFor("melon-core", os, arch, digest) });
}
if (!existsSync(appZip)) throw new Error(`missing ${appZip}`);
const appDigest = await sha256(appZip);
const appFiles = [{ path: appZip, os: "darwin", arch: appArch, name: basename(appZip), size: statSync(appZip).size, sha256: appDigest, sig: signFor("melon", "darwin", appArch, appDigest) }];
for (const f of [...coreFiles, ...appFiles]) console.log(`    ${f.name}  ${(f.size / 1e6).toFixed(1)} MB  ${f.sha256.slice(0, 16)}…`);
if (dry) { console.log(`==> dry run: built + signed in ${out}; nothing uploaded`); process.exit(0); }

// ── upload + publish (melon-core first: an app must never be offered before the runtime it pins hosts to) ─────
async function release(product, files) {
  const strip = ({ path, ...f }) => f;
  const { uploads } = await api("POST", "/v1/releases", { product, version, channel, notes, files: files.map(strip) });
  for (const u of uploads) {
    const f = files.find((x) => x.name === u.name);
    if (!f) throw new Error(`the cloud asked for an unknown file ${u.name}`);
    console.log(`==> uploading ${f.name}`);
    const h = Object.entries(u.headers ?? {}).flatMap(([k, v]) => ["-H", `${k}: ${v}`]);
    run("curl", ["-fS", "--retry", "3", "--progress-bar", "-X", "PUT", ...h, "-T", f.path, u.url, "-o", "/dev/null"]);
  }
  await api("POST", `/v1/releases/${product}/${encodeURIComponent(version)}/publish`);
  console.log(`==> published ${product} ${version}`);
}
await release("melon-core", coreFiles);
await release("melon", appFiles);
console.log(`\nMelon ${version} is live on the ${channel} channel. Running copies pick it up within the hour.`);
