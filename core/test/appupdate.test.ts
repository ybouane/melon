/** Melon's own update on Windows: a signed release is looked up, downloaded, verified and unpacked beside the program. */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as edSign } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Updater, releaseMessage, packageManagerHint, shellJob, APPLY_SCRIPT, APPLY_SCRIPT_SH, APPLY_APPIMAGE_SH } from "../src/appupdate/updater.js";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const der = publicKey.export({ type: "spki", format: "der" });
const pubkey = der.subarray(der.length - 32).toString("base64url");

const work = mkdtempSync(join(tmpdir(), "melon-update-"));
const zipOf = (version: string, name = "Melon") => {
  const dir = join(work, `pkg-${version}`);
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "chrome.exe"), "program");
  writeFileSync(join(dir, name, "version.txt"), version);
  const zip = join(work, `${version}.zip`);
  execFileSync("zip", ["-qr", zip, name], { cwd: dir });
  return readFileSync(zip);
};

let server: Server;
let base = "";
const zip = zipOf("158.0.1.1-0.9.50");
const sha = createHash("sha256").update(zip).digest("hex");
let release: Record<string, unknown> | null = null;
let tarball: Buffer = Buffer.alloc(0);
const signed = (over: Record<string, unknown> = {}) => {
  const r = { version: "158.0.1.1-0.9.50", url: `${base}/Melon.zip`, size: zip.length, sha256: sha, ...over };
  return { ...r, sig: edSign(null, Buffer.from(releaseMessage(r as never, "windows", "arm64")), privateKey).toString("base64url") };
};

before(async () => {
  server = createServer((req, res) => {
    if (req.url?.startsWith("/v1/updates/melon")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ update: release }));
    } else if (req.url === "/Melon.zip") res.end(zip);
    else if (req.url === "/Melon.tgz") res.end(tarball);
    else res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

function install(version = "158.0.1.1-0.9.48") {
  const root = mkdtempSync(join(work, "install-"));
  const app = join(root, "Melon");
  mkdirSync(app);
  writeFileSync(join(app, "chrome.exe"), "old");
  writeFileSync(join(app, "version.txt"), version);
  const launched: string[] = [];
  const updater = new Updater({ appDir: app, home: join(root, "home"), feed: base, pubkey, arch: "arm64", os: "windows", launch: (_s, job) => launched.push(job) });
  return { app, root, updater, launched };
}

test("a build without a feed or a version has updates off", () => {
  const u = new Updater({ appDir: mkdtempSync(join(work, "bare-")), home: work });
  assert.equal(u.state.phase, "unavailable");
});

test("a newer signed release is downloaded, verified, unpacked and the swap armed", async () => {
  release = signed();
  const { updater, root, launched } = install();
  await updater.check();
  assert.equal(updater.state.phase, "ready");
  assert.ok(existsSync(join(root, ".Melon-update-158.0.1.1-0.9.50", "chrome.exe")));
  assert.equal(launched.length, 1);
  assert.match(readFileSync(launched[0]!, "utf8"), /\.Melon-update-158\.0\.1\.1-0\.9\.50/);
});

test("a release of the same or an older version is ignored", async () => {
  release = signed();
  const { updater } = install("158.0.1.1-0.9.50");
  await updater.check();
  assert.equal(updater.state.phase, "idle");
  assert.equal(updater.state.release, undefined);
});

test("a release signed with another key, or whose bytes differ, is refused", async () => {
  const other = generateKeyPairSync("ed25519").privateKey;
  const r = signed();
  release = { ...r, sig: edSign(null, Buffer.from(releaseMessage(r as never, "windows", "arm64")), other).toString("base64url") };
  const a = install();
  await a.updater.check();
  assert.equal(a.updater.state.phase, "error");
  assert.match(a.updater.state.error!, /isn't signed/);
  release = signed({ sha256: "0".repeat(64) });
  const b = install();
  await b.updater.check();
  assert.equal(b.updater.state.phase, "error");
  assert.match(b.updater.state.error!, /damaged/);
  assert.equal(b.launched.length, 0);
});

test("a download that is not the advertised version is refused", async () => {
  release = signed({ version: "158.0.1.1-0.9.51" });
  const { updater } = install();
  await updater.check();
  assert.equal(updater.state.phase, "error");
  assert.match(updater.state.error!, /isn't Melon/);
});

test("with auto-download off the release is only offered", async () => {
  release = signed();
  const { updater, launched } = install();
  updater.setAutoDownload(false);
  await updater.check();
  assert.equal(updater.state.phase, "idle");
  assert.equal(updater.state.release?.version, "158.0.1.1-0.9.50");
  assert.equal(launched.length, 0);
});

// ── A swap that failed ──

test("a later run reuses the download only if it still matches the signed release", async () => {
  release = signed();
  const { updater, app, root, launched } = install();
  await updater.check();
  const pkg = join(root, ".Melon-update-158.0.1.1-0.9.50.pkg");
  assert.ok(existsSync(pkg));
  let downloads = 0;
  const again = () =>
    new Updater({ appDir: app, home: join(root, "home"), feed: base, pubkey, arch: "arm64", os: "windows", launch: (_s, j) => launched.push(j), fetchImpl: ((u: string, i?: RequestInit) => (String(u).endsWith(".zip") && downloads++, fetch(u, i))) as typeof fetch });
  // What was unpacked while it waited is thrown away.
  writeFileSync(join(root, ".Melon-update-158.0.1.1-0.9.50", "chrome.exe"), "tampered");
  const second = again();
  await second.check();
  assert.equal(second.state.phase, "ready");
  assert.equal(downloads, 0);
  assert.equal(readFileSync(join(root, ".Melon-update-158.0.1.1-0.9.50", "chrome.exe"), "utf8"), "program");
  // Same size, other bytes: fetched again.
  writeFileSync(pkg, Buffer.alloc(zip.length, 1));
  const third = again();
  await third.check();
  assert.equal(third.state.phase, "ready");
  assert.equal(downloads, 1);
  // A release with a bad signature is refused even though the package is right there.
  release = { ...signed(), sig: "AAAA" };
  const fourth = again();
  await fourth.check();
  assert.equal(fourth.state.phase, "error");
});

test("a failed swap is shown until that version runs, and the helper is started again on restart", async () => {
  release = signed();
  const { app, root } = install();
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "update-failed.json"), '\uFEFF{"version":"158.0.1.1-0.9.50","reason":"in-use"}\r\n');
  const launched: string[] = [];
  const make = () => new Updater({ appDir: app, home, feed: base, pubkey, arch: "arm64", os: "windows", launch: (_s, j) => launched.push(j) });
  const updater = make();
  assert.match(updater.state.failure ?? "", /another program is using/);
  await updater.check();
  assert.equal(updater.state.phase, "ready");
  updater.apply(true);
  assert.equal(launched.length, 2);
  assert.ok(existsSync(join(home, "update-restart.flag")));
  writeFileSync(join(app, "version.txt"), "158.0.1.1-0.9.50");
  assert.equal(make().state.failure, undefined);
  assert.equal(existsSync(join(home, "update-failed.json")), false);
  assert.equal(existsSync(join(root, ".Melon-update-158.0.1.1-0.9.50.pkg")), false);
  assert.equal(existsSync(join(root, ".Melon-update-158.0.1.1-0.9.50")), false);
});

test("the Windows helper retries the rename, records a failure and stops no program", () => {
  assert.match(APPLY_SCRIPT, /function Move-Folder/);
  assert.match(APPLY_SCRIPT, /update-failed\.json/);
  assert.doesNotMatch(APPLY_SCRIPT, /Stop-Process|taskkill/);
});

// ── Linux: a tar.gz of a folder with the program `chrome`, swapped by a shell script ──
const tarOf = (version: string) => {
  const dir = join(work, `lin-${version}`);
  mkdirSync(join(dir, "melon"), { recursive: true });
  writeFileSync(join(dir, "melon", "chrome"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(dir, "melon", "version.txt"), version);
  const file = join(work, `${version}.tar.gz`);
  execFileSync("tar", ["-czf", file, "-C", dir, "melon"]);
  return readFileSync(file);
};

test("Linux: a newer signed tarball is unpacked beside the program and the swap script armed with the browser's arguments", async () => {
  const tar = tarOf("158.0.1.1-0.9.50");
  const r = { version: "158.0.1.1-0.9.50", url: `${base}/Melon.tgz`, size: tar.length, sha256: createHash("sha256").update(tar).digest("hex") };
  release = { ...r, sig: edSign(null, Buffer.from(releaseMessage(r, "linux", "arm64")), privateKey).toString("base64url") };
  tarball = tar;
  const root = mkdtempSync(join(work, "lin-install-"));
  const app = join(root, "melon");
  mkdirSync(app);
  writeFileSync(join(app, "chrome"), "old");
  writeFileSync(join(app, "version.txt"), "158.0.1.1-0.9.48");
  const launched: string[][] = [];
  const updater = new Updater({ appDir: app, home: join(root, "home"), feed: base, pubkey, arch: "arm64", os: "linux", parentPid: process.pid, packageHint: () => undefined, launch: (s, j) => launched.push([s, j]) });
  await updater.check();
  assert.equal(updater.state.phase, "ready");
  assert.ok(existsSync(join(root, ".Melon-update-158.0.1.1-0.9.50", "chrome")));
  assert.equal(readFileSync(join(root, ".Melon-update-158.0.1.1-0.9.50", "version.txt"), "utf8"), "158.0.1.1-0.9.50");
  assert.match(launched[0]![0], /apply-update\.sh$/);
  const job = readFileSync(launched[0]![1], "utf8");
  assert.match(job, /^APP='[^']*melon'$/m);
  assert.match(job, /^STAGE='[^']*\.Melon-update-158\.0\.1\.1-0\.9\.50'$/m);
  assert.match(job, /^ARGS=\(/m);
});

test("Linux: an AppImage is replaced as one file: downloaded beside itself, verified, and swapped by the helper", async () => {
  const img = Buffer.from("#!/bin/sh\nnew appimage\n");
  const r = { version: "158.0.1.1-0.9.50", url: `${base}/Melon.tgz`, size: img.length, sha256: createHash("sha256").update(img).digest("hex") };
  release = { ...r, sig: edSign(null, Buffer.from(releaseMessage(r, "linux", "arm64")), privateKey).toString("base64url") };
  tarball = img;
  const root = mkdtempSync(join(work, "lin-ai-"));
  const app = join(root, "mnt", "opt", "melon");
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, "chrome"), "old");
  writeFileSync(join(app, "version.txt"), "158.0.1.1-0.9.48");
  const file = join(root, "Melon.AppImage");
  writeFileSync(file, "old image");
  const launched: string[][] = [];
  const updater = new Updater({ appDir: app, home: join(root, "home"), feed: base, pubkey, arch: "arm64", os: "linux", appImage: file, parentPid: process.pid, packageHint: () => undefined, launch: (s, j) => launched.push([s, j]) });
  await updater.check();
  assert.equal(updater.state.phase, "ready");
  assert.equal(readFileSync(`${file}.melon-update`, "utf8"), img.toString());
  assert.equal(readFileSync(file, "utf8"), "old image");
  const job = readFileSync(launched[0]![1], "utf8");
  assert.match(job, /^TARGET='[^']*Melon\.AppImage'$/m);
  assert.match(APPLY_APPIMAGE_SH, /mv -f "\$STAGE" "\$TARGET"/);
  assert.match(job, new RegExp(`^SHA256='${r.sha256}'$`, "m"));
});

test("Linux: an AppImage that changed while it waited is not installed", (t) => {
  if (process.platform === "win32" || spawnSync("sha256sum", ["--version"]).error) return t.skip("no sha256sum");
  const root = mkdtempSync(join(work, "lin-swap-"));
  const script = join(root, "apply.sh");
  writeFileSync(script, APPLY_APPIMAGE_SH);
  const swap = (staged: string) => {
    const [stage, target, job] = ["stage", "Melon.AppImage", "job.sh"].map((n) => join(root, n)) as [string, string, string];
    writeFileSync(target, "old");
    writeFileSync(stage, staged, { mode: 0o755 });
    const sha256 = createHash("sha256").update("checked").digest("hex");
    writeFileSync(job, shellJob({ PARENT: "999999", APP: join(root, "none"), STAGE: stage, FLAG: join(root, "flag"), VERSION: "1", TARGET: target, SHA256: sha256 }, []));
    execFileSync("bash", [script, job], { stdio: "ignore" });
    return readFileSync(target, "utf8");
  };
  assert.equal(swap("tampered"), "old");
  assert.equal(existsSync(join(root, "stage")), false);
  assert.equal(swap("checked"), "checked");
});

test("Linux: an rpm-owned install is told to use dnf", () => {
  if (process.platform === "win32") return;
  const run = ((cmd: string) => (cmd === "rpm" ? { status: 0, stdout: "melon-159.0.8154.108-1.0.15.aarch64\n" } : { status: 1, stdout: "" })) as never;
  assert.match(packageManagerHint("/opt/melon", run) ?? "", /dnf/);
});

test("Linux: an install owned by a package manager is only told about, never downloaded", async () => {
  release = signed();
  const root = mkdtempSync(join(work, "lin-pkg-"));
  const app = join(root, "melon");
  mkdirSync(app);
  writeFileSync(join(app, "chrome"), "old");
  writeFileSync(join(app, "version.txt"), "158.0.1.1-0.9.48");
  const launched: string[] = [];
  const updater = new Updater({ appDir: app, home: join(root, "home"), feed: base, pubkey, arch: "arm64", os: "linux", packageHint: () => "Update with apt.", launch: (_s, j) => launched.push(j) });
  assert.equal(updater.state.managed, "Update with apt.");
  await updater.check();
  assert.equal(updater.state.phase, "idle");
  assert.equal(updater.state.release?.version, "158.0.1.1-0.9.50");
  assert.equal(launched.length, 0);
  await assert.rejects(updater.download(updater.state.release as never), /apt/);
});

test("Linux: dpkg ownership of /opt/melon/chrome is what marks a package install", () => {
  const owned = ((cmd: string) => ({ status: 0, stdout: "melon: /opt/melon/chrome\n", cmd })) as never;
  const other = ((cmd: string) => ({ status: 1, stdout: "", cmd })) as never;
  if (process.platform === "win32") return;
  assert.match(packageManagerHint("/opt/melon", owned) ?? "", /apt/);
  assert.equal(packageManagerHint("/opt/melon", other), undefined);
  assert.equal(packageManagerHint("/home/me/melon", owned), undefined);
});

test("Linux: the helper's job file quotes every value for the shell", () => {
  const out = shellJob({ APP: "/home/it's me/melon" }, ["--user-data-dir=/a b", "it's"]);
  assert.equal(out, "APP='/home/it'\\''s me/melon'\nARGS=('--user-data-dir=/a b' 'it'\\''s')\n");
  assert.match(APPLY_SCRIPT_SH, /mv "\$STAGE" "\$APP"/);
});
