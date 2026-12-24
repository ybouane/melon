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
import { Updater, releaseMessage, packageManagerHint, shellJob, APPLY_SCRIPT_SH, APPLY_APPIMAGE_SH } from "../src/appupdate/updater.js";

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

test("Linux: the helper installs what was staged, and nothing that was changed since", async (t) => {
  if (spawnSync("sha256sum", ["--version"]).error) return t.skip("no sha256sum here");
  const gone = String(spawnSync("sh", ["-c", "exit 0"]).pid); // a process that has ended
  const arm = async (kind: "folder" | "image") => {
    const file = kind === "folder" ? tarOf("158.0.1.1-0.9.50") : Buffer.from("new image");
    const r = { version: "158.0.1.1-0.9.50", url: `${base}/Melon.tgz`, size: file.length, sha256: createHash("sha256").update(file).digest("hex") };
    release = { ...r, sig: edSign(null, Buffer.from(releaseMessage(r, "linux", "arm64")), privateKey).toString("base64url") };
    tarball = file;
    const root = mkdtempSync(join(work, "it's a swap-"));
    const app = join(root, "melon");
    mkdirSync(app);
    writeFileSync(join(app, "chrome"), "old");
    writeFileSync(join(app, "version.txt"), "158.0.1.1-0.9.48");
    const image = join(root, "Melon.AppImage");
    writeFileSync(image, "old image");
    let run = (): number | null => null;
    const updater = new Updater({
      appDir: app, home: join(root, "home"), feed: base, pubkey, arch: "arm64", os: "linux", parentPid: Number(gone), packageHint: () => undefined,
      ...(kind === "image" ? { appImage: image } : {}),
      launch: (script, job) => (run = () => spawnSync("bash", [script, job], { stdio: "ignore" }).status),
    });
    await updater.check();
    assert.equal(updater.state.phase, "ready", updater.state.error);
    return { app, image, stage: kind === "folder" ? join(root, ".Melon-update-158.0.1.1-0.9.50") : `${image}.melon-update`, run: () => run() };
  };
  const version = (app: string) => readFileSync(join(app, "version.txt"), "utf8");

  const good = await arm("folder");
  assert.equal(good.run(), 0);
  assert.equal(version(good.app), "158.0.1.1-0.9.50");

  const changed = await arm("folder");
  writeFileSync(join(changed.stage, "chrome"), "#!/bin/sh\nsomething else\n");
  assert.equal(changed.run(), 1);
  assert.equal(version(changed.app), "158.0.1.1-0.9.48", "the installed Melon stays");
  assert.ok(!existsSync(changed.stage));

  const added = await arm("folder");
  writeFileSync(join(added.stage, "extra.so"), "x");
  assert.equal(added.run(), 1);
  assert.equal(version(added.app), "158.0.1.1-0.9.48");

  const image = await arm("image");
  assert.equal(image.run(), 0);
  assert.equal(readFileSync(image.image, "utf8"), "new image");
  const badImage = await arm("image");
  writeFileSync(badImage.stage, "not it");
  assert.equal(badImage.run(), 1);
  assert.equal(readFileSync(badImage.image, "utf8"), "old image");
});

test("the release key comes with the program, never from the environment", async () => {
  release = signed();
  process.env.MELON_RELEASE_PUBKEY = pubkey;
  try {
    const { app, root } = install();
    const make = () => new Updater({ appDir: app, home: join(root, "home"), arch: "arm64", os: "windows", launch: () => {} });
    writeFileSync(join(app, "update.json"), JSON.stringify({ feed: base }));
    const official = make();
    await official.check();
    assert.match(official.state.error!, /isn't signed/);
    writeFileSync(join(app, "update.json"), JSON.stringify({ feed: base, pubkey }));
    const fork = make();
    await fork.check();
    assert.equal(fork.state.phase, "ready", fork.state.error);
  } finally {
    delete process.env.MELON_RELEASE_PUBKEY;
  }
});
