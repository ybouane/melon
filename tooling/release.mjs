#!/usr/bin/env node
/**
 * Build, sign and publish a Melon release: the app and the melon-core runtimes released with it (same version).
 *
 *   node tooling/release.mjs                    # version = the engine's Chromium version (156.0.8078.47)
 *   node tooling/release.mjs --suffix a         # a re-release on the same Chromium (156.0.8078.47-a)
 *   node tooling/release.mjs --notes notes.md --channel beta
 *   node tooling/release.mjs --dry-run          # build + sign everything, upload nothing
 *   node tooling/release.mjs --skip-build       # upload what dist/release/<version>/ already holds
 *   node tooling/release.mjs --promote          # also issue it now (normally done from melon.surf/admin)
 *   node tooling/release.mjs --print-pubkey     # the release key's public half (pinned in the app + melon-core)
 *
 * Melon Cloud runs the release: `prepare` mints this version's build key (an official build needs it, or the cloud
 * refuses that version), `POST /v1/releases` hands out presigned upload URLs for the R2 bucket behind
 * updates.melon.surf. The upload only STAGES the release: installed apps see nothing until the update is issued
 * from the admin panel (melon.surf/admin ▸ Releases), which re-verifies every file before switching, or here with
 * --promote. Every artifact is signed here with the offline Ed25519 release key; clients refuse anything it didn't sign.
 * The app ships twice: a zip the updater installs, and a notarized DMG the website offers for download.
 *
 * Configuration lives outside the repository in ~/.melon-release/config.json:
 *   { "cloudUrl": "https://melon.surf", "cloudPubkey": "<announcement key, npm run pubkey in melon-cloud>",
 *     "releaseToken": "<RELEASE_TOKEN from melon-cloud's .env>",
 *     "signingKey": "~/.melon-release/release-ed25519.pem",
 *     "coreTargets": [{ "os": "darwin", "arch": "arm64" }, { "os": "linux", "arch": "x64", "nativeHost": "SideProjects" }],
 *     "releaseIdentity": "Developer ID Application: … (TEAMID)",   // optional; dev-signed without it
 *     "notaryProfile": "melon-notary" }   // a `xcrun notarytool store-credentials` profile (tooling/release-mac.sh makes one)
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
const appDmg = join(out, `Melon-${version}-darwin-${appArch}.dmg`);
const notaryProfile = process.env.MELON_NOTARY_PROFILE || cfg.notaryProfile;
// Apple's ticket service sometimes times out while stapling (error 68) after notarization succeeded: retry the staple.
const staple = (p) => {
  for (let i = 1; ; i++) {
    try { return run("xcrun", ["stapler", "staple", p]); } catch (e) {
      if (i === 3) throw e;
      execFileSync("sleep", ["60"]);
    }
  }
};
const notarize = (p) => {
  run("xcrun", ["notarytool", "submit", p, "--keychain-profile", notaryProfile, "--wait"]);
  staple(p);
};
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
  archiveSymbols(appPath);
  const notarized = !!(cfg.releaseIdentity && notaryProfile);
  if (notarized) {
    console.log("==> notarizing the app");
    const z = join(out, "notarize.zip");
    run("ditto", ["-c", "-k", "--keepParent", appPath, z]);
    run("xcrun", ["notarytool", "submit", z, "--keychain-profile", notaryProfile, "--wait"]);
    staple(appPath);
    rmSync(z, { force: true });
  } else if (channel === "stable" && !dry && !flag("allow-unsigned")) {
    throw new Error(`stable releases must be signed and notarized: set releaseIdentity + notaryProfile in ${cfgPath}`);
  }
  // ditto keeps the framework's symlinks, permissions and code signatures intact (zip(1) would not).
  run("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", appPath, appZip], { env: { ...process.env, COPYFILE_DISABLE: "1" } });

  console.log("==> disk image");
  const stage = join(out, "dmg");
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage);
  run("ditto", [appPath, join(stage, "Melon.app")]);
  run("ln", ["-s", "/Applications", join(stage, "Applications")]);
  run("hdiutil", ["create", "-volname", "Melon", "-srcfolder", stage, "-fs", "APFS", "-format", "ULFO", "-ov", appDmg]);
  rmSync(stage, { recursive: true, force: true });
  if (notarized) {
    run("codesign", ["--force", "--timestamp", "--sign", cfg.releaseIdentity, appDmg]);
    console.log("==> notarizing the disk image");
    notarize(appDmg);
  }
  rmSync(appPath, { recursive: true, force: true });
}

// The engine ships stripped. Keep this release's debug symbols (matched by UUID to the framework in the app) so crash
// reports from it can be symbolicated later: tooling/symbolicate-crash.mjs looks here.
function archiveSymbols(app) {
  const uuidOf = (p) => /UUID: ([0-9A-F-]+) \(arm64\)/.exec(execFileSync("dwarfdump", ["--uuid", p], { encoding: "utf8" }))?.[1];
  const dsym = join(root, "engine", "ungoogled-chromium-macos", "build", "src", "out", "Default", "Melon.dSYM");
  const fw = join(app, "Contents", "Frameworks", "Melon.framework", "Versions", "C", "Melon");
  try {
    const want = uuidOf(fw);
    if (!want || !existsSync(dsym) || uuidOf(dsym) !== want) {
      console.warn(`!! no matching Melon.dSYM for framework ${want ?? "?"}: crashes in this release can't be symbolicated`);
      return;
    }
    const dir = join(homedir(), ".melon-release", "symbols", version);
    mkdirSync(dir, { recursive: true });
    console.log(`==> symbols: Melon.dSYM (${want}) -> ${dir}`);
    run("ditto", ["-c", "-k", "--keepParent", dsym, join(dir, `Melon-${want}.dSYM.zip`)]);
  } catch (e) {
    console.warn(`!! symbols not archived: ${e.message}`);
  }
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
const appFiles = [{ path: appZip, kind: "update", os: "darwin", arch: appArch, name: basename(appZip), size: statSync(appZip).size, sha256: appDigest, sig: signFor("melon", "darwin", appArch, appDigest) }];
if (existsSync(appDmg)) {
  const d = await sha256(appDmg);
  appFiles.push({ path: appDmg, kind: "installer", os: "darwin", arch: appArch, name: basename(appDmg), size: statSync(appDmg).size, sha256: d, sig: signFor("melon", "darwin", appArch, d) });
}
for (const f of [...coreFiles, ...appFiles]) console.log(`    ${f.name}  ${(f.size / 1e6).toFixed(1)} MB  ${f.sha256.slice(0, 16)}…`);
if (dry) { console.log(`==> dry run: built + signed in ${out}; nothing uploaded`); process.exit(0); }

// ── upload + stage; --promote also publishes (melon-core first: an app must never be offered before the runtime
// it pins hosts to). Without it the release waits for "Issue update" in melon.surf/admin. ─────────────────────────
const promote = flag("promote");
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
  if (promote) {
    await api("POST", `/v1/releases/${product}/${encodeURIComponent(version)}/publish`);
    console.log(`==> published ${product} ${version}`);
  } else console.log(`==> staged ${product} ${version}`);
}
await release("melon-core", coreFiles);
await release("melon", appFiles);
console.log(promote
  ? `\nMelon ${version} is live on the ${channel} channel. Running copies pick it up within the hour.`
  : `\nMelon ${version} is staged. Installed apps still see the current version: issue the update from ${cloud}/admin.`);
