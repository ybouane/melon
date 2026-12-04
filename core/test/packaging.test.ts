/** Service definitions, versioned/atomic/verified installs, rollback + data preservation, signature policy, route classification, LAN pairing. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign as edSign } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { buildManifest, verifyManifest } from "../src/remote/manifest.js";
import { RemoteRuntime } from "../src/remote/runtime.js";
import { classifyUrl } from "../src/remote/routes.js";
import {
  renderLaunchdPlist,
  renderSchtasksArgs,
  renderSystemdUnit,
  stripNoNewPrivileges,
  renderWinswXml,
  type ServiceSpec,
} from "../src/remote/service.js";
import { EnvironmentSupervisor } from "../src/remote/supervisor.js";
import { installArtifact, releaseMessage, rollback, verifyRelease, type IndexEntry } from "../src/remote/updater.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";
import { loadOrCreateIdentity } from "../src/remote/identity.js";

const spec: ServiceSpec = {
  bin: "/home/u/.melon-service/current/bin/melon-service",
  prefixArgs: [],
  home: "/home/u/.melon-service/data",
  port: 43117,
  logFile: "/home/u/.melon-service/core.log",
  user: "u",
};

test(
  "service definitions: systemd user unit, launchd LaunchAgent, Windows service (WinSW) and logon task",
  () => {
    const unit = renderSystemdUnit(spec);
    assert.match(
      unit,
      /ExecStart=\/home\/u\/\.melon-service\/current\/bin\/melon-service serve --home \/home\/u\/\.melon-service\/data --host 127\.0\.0\.1 --port 43117 --managed service/,
    );
    assert.match(unit, /Restart=on-failure/);
    assert.doesNotMatch(unit, /NoNewPrivileges/, "terminals and agents must be able to sudo");
    assert.match(unit, /WantedBy=default\.target/);
    assert.doesNotMatch(
      unit,
      /--host 0\.0\.0\.0/,
      "services bind loopback unless the operator exposes them explicitly",
    );

    const plist = renderLaunchdPlist(spec);
    assert.match(plist, /<key>Label<\/key><string>dev\.melon\.service<\/string>/);
    assert.match(plist, /<string>--managed<\/string>\s*<string>service<\/string>/);
    assert.match(plist, /<key>KeepAlive<\/key>/);
    execFileSync("plutil", ["-lint", "-"], { input: plist, stdio: ["pipe", "ignore", "ignore"] }); // valid plist (macOS only; skipped elsewhere via catch below)
  },
  { skip: process.platform !== "darwin" ? "plutil is macOS-only" : false },
);

test("windows service + logon task definitions", () => {
  const xml = renderWinswXml({
    ...spec,
    bin: "C:\\Melon\\current\\bin\\melon-service.cmd",
    user: "DOMAIN\\dev",
    winPassword: "p&ss<word>",
  });
  assert.match(xml, /<id>melon-service<\/id>/);
  assert.match(xml, /<username>DOMAIN\\dev<\/username>/);
  assert.match(xml, /<password>p&amp;ss&lt;word&gt;<\/password>/, "credentials are XML-escaped");
  assert.match(xml, /<onfailure action="restart"/);
  assert.doesNotMatch(
    renderWinswXml(spec),
    /<serviceaccount>/,
    "no credentials -> runs under the account configured at install time",
  );
  const args = renderSchtasksArgs(spec);
  assert.deepEqual(args.slice(0, 6), ["/Create", "/F", "/TN", "MelonCore", "/SC", "ONLOGON"]);
});

function makeRelease(dir: string, version: string, files: Record<string, string>) {
  const stage = join(dir, `stage-${version}`, `melon-service-${version}`);
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(join(stage, f, ".."), { recursive: true });
    writeFileSync(join(stage, f), c);
  }
  writeFileSync(
    join(stage, "manifest.json"),
    JSON.stringify(buildManifest(stage, { version, os: "linux", arch: "x64" })),
  );
  const tgz = join(dir, `melon-service-${version}.tar.gz`);
  execFileSync("tar", ["-czf", tgz, "-C", join(dir, `stage-${version}`), `melon-service-${version}`]);
  const entry: IndexEntry = {
    version,
    os: "linux",
    arch: "x64",
    path: tgz,
    sha256: createHash("sha256").update(readFileSync(tgz)).digest("hex"),
  };
  return { tgz, entry };
}

test("versioned installs are atomic, integrity-verified, keep the previous version, and never touch data", async () => {
  const dir = await mkdtemp(join(tmpdir(), "melon-upd-"));
  const root = join(dir, ".melon-service");
  const data = join(root, "data");
  const v1 = makeRelease(dir, "1.0.0", { "bin/melon-service": "#!/bin/sh\necho v1\n", "app/x.js": "1" });
  const v2 = makeRelease(dir, "1.1.0", { "bin/melon-service": "#!/bin/sh\necho v2\n", "app/x.js": "2" });

  const i1 = await installArtifact(root, v1.tgz, v1.entry, { allowUnsigned: true });
  assert.equal(i1.changed, true);
  assert.equal(readlinkSync(join(root, "current")), i1.dir);

  // identity + project data live in <root>/data (outside every version dir)
  const identity = loadOrCreateIdentity(data);
  const idBefore = identity.file.environmentId;
  writeFileSync(join(data, "project.txt"), "keep me");

  const again = await installArtifact(root, v1.tgz, v1.entry, { allowUnsigned: true });
  assert.equal(again.changed, false, "re-installing the current version is a no-op");

  const i2 = await installArtifact(root, v2.tgz, v2.entry, { allowUnsigned: true });
  assert.equal(readlinkSync(join(root, "current")), i2.dir);
  assert.equal(readlinkSync(join(root, "previous")), i1.dir, "previous version kept for rollback");
  assert.equal(loadOrCreateIdentity(data).file.environmentId, idBefore, "environment identity survives the upgrade");
  assert.equal(readFileSync(join(data, "project.txt"), "utf8"), "keep me");
  assert.ok(!existsSync(join(root, ".install.lock")));
  assert.ok(lstatSync(join(root, "current")).isSymbolicLink());
  assert.equal(verifyManifest(i2.dir).ok, true);

  // tampering is detected
  writeFileSync(join(i2.dir, "app", "x.js"), "evil");
  const bad = verifyManifest(i2.dir);
  assert.equal(bad.ok, false);
  assert.match(bad.problems.join(" "), /modified: app\/x\.js/);

  assert.equal(rollback(root), i1.dir);
  assert.equal(readlinkSync(join(root, "current")), i1.dir);
  assert.equal(readlinkSync(join(root, "previous")), i2.dir);
});

test("a corrupted or mismatched download is refused before anything is installed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "melon-upd2-"));
  const root = join(dir, ".melon-service");
  const v = makeRelease(dir, "2.0.0", { "bin/melon-service": "x" });
  await assert.rejects(() => installArtifact(root, v.tgz, { ...v.entry, sha256: "0".repeat(64) }, { allowUnsigned: true }), /checksum mismatch/);
  assert.ok(!existsSync(join(root, "current")), "nothing was activated");
});

test("release signature policy: valid Ed25519 signature required once a release key is configured", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const pub = der.subarray(der.length - 32).toString("base64url");
  const e: IndexEntry = { version: "1.2.3", os: "linux", arch: "x64", path: "x", sha256: "ab".repeat(32) };
  assert.doesNotThrow(() => verifyRelease(e, ""), "unsigned dev builds allowed when no key is provisioned");
  assert.throws(() => verifyRelease(e, pub), /signature/);
  const sig = edSign(null, Buffer.from(releaseMessage(e)), privateKey).toString("base64url");
  assert.doesNotThrow(() => verifyRelease({ ...e, sig }, pub));
  assert.throws(
    () => verifyRelease({ ...e, sig, version: "9.9.9" }, pub),
    /signature/,
    "signature is bound to version/platform/hash",
  );
});

test("route classification: Quick Tunnel, direct, loopback", () => {
  assert.equal(classifyUrl("wss://a-b-c.trycloudflare.com"), "tunnel");
  assert.equal(classifyUrl("ws://192.168.1.20:43118"), "direct");
  assert.equal(classifyUrl("ws://100.101.102.103:43118"), "direct");
  assert.equal(classifyUrl("ws://127.0.0.1:43117"), "local");
});

test("no cloud at all (self-built): direct access -> invitation link -> approval on the host -> encrypted session; tampered links refused; address updates without re-pairing; revocation cuts it", async () => {
  const mk = async (label: string) => {
    const home = await mkdtemp(join(tmpdir(), `melon-lan-${label}-`));
    process.env.MELON_HOME = home;
    delete process.env.MELON_SOCK;
    const config = loadConfig();
    const ctx = createContext(config, new EventBus(), new SpaceStore(config));
    await ctx.store.init();
    const runtime = new RemoteRuntime(ctx, "t");
    const sup = new EnvironmentSupervisor(ctx, { watchNetwork: false, timings: { probeTimeoutMs: 1500 } });
    const router = new Router(buildModules(ctx, { runtime, client: sup }));
    router.interceptor = sup;
    runtime.attachRouter(router);
    await router.init();
    return { runtime, sup, router, ctx };
  };
  const host = await mk("host");
  // Remote access is OFF by default: no listener, nothing reachable.
  assert.equal(host.runtime.server, null);
  const acc = await host.router.dispatch("remote.access", { direct: true, directPort: 0 });
  assert.equal(acc.settings.direct, true);
  assert.ok(acc.endpoint.urls.some((u) => u.kind === "direct"), "LAN addresses in the signed lease");
  const inv = await host.router.dispatch("pairing.invite", { ttlSec: 120 });
  assert.match(inv.link, /^melon:\/\/pair\?v=2&/);
  assert.match(inv.qrSvg, /<svg/);

  // The host's own shell approves the waiting device (as the person would in the prompt).
  host.ctx.bus.subscribe((ev, payload) => {
    if (ev === "pairing.request") void host.router.dispatch("pairing.approve", { requestId: (payload as { requestId: string }).requestId });
  });
  const dev = await mk("dev");
  const summary = await dev.router.dispatch("remote.pair", { url: inv.link, name: "host" });
  assert.equal(summary.state, "connected");
  assert.equal(summary.activeRoute, "direct");
  assert.ok(summary.routes.every((r) => !r.url || r.url.startsWith("ws")), "no TLS to configure: the session is end-to-end encrypted");

  // A link whose identity was tampered with is refused before anything is sent.
  const evil = new URL((await host.router.dispatch("pairing.invite", { ttlSec: 60 })).link);
  evil.searchParams.set("k", host.runtime.identity.file.publicKey.replace(/^./, (c) => (c === "A" ? "B" : "A")));
  await assert.rejects(() => dev.router.dispatch("remote.pair", { url: evil.toString() }), /inconsistent|invalid/i);

  // "Update server address": a link for the SAME server re-points the transport without pairing again.
  const id = summary.environmentId;
  const loop = `ws://127.0.0.1:${host.runtime.directServer!.port}`;
  const upd = await dev.router.dispatch("remote.updateAddress", { environmentId: id, link: loop });
  assert.ok(upd.routes.some((r) => r.url === loop));
  assert.equal(host.runtime.authority.list().filter((d) => !d.revokedAt).length, 1, "no second enrollment");

  // Revoking the device (from the host) cuts the session and blocks reconnection.
  for (const d of await host.router.dispatch("devices.list", {})) await host.router.dispatch("devices.revoke", { deviceId: d.deviceId });
  await new Promise<void>((resolve, reject) => {
    const t0 = Date.now();
    const i = setInterval(() => {
      if (dev.sup.list()[0]!.state !== "connected") {
        clearInterval(i);
        resolve();
      } else if (Date.now() - t0 > 15_000) {
        clearInterval(i);
        reject(new Error("revoked device stayed connected"));
      }
    }, 100);
  });
  await dev.sup.dispose();
  await host.runtime.dispose();
  await host.router.dispose();
  await dev.router.dispose();
  host.ctx.getDb()?.close();
  dev.ctx.getDb()?.close();
});

test("an installed unit loses NoNewPrivileges and keeps everything else", () => {
  const old = renderSystemdUnit(spec).replace(
    "PrivateTmp=no",
    "# Hardening that does not interfere with a development environment\nNoNewPrivileges=yes\nPrivateTmp=no",
  ).replace("--port 43117", "--port 50000");
  const fixed = stripNoNewPrivileges(old);
  assert.doesNotMatch(fixed, /NoNewPrivileges|Hardening that does not/);
  assert.match(fixed, /--port 50000/);
  assert.match(fixed, /PrivateTmp=no/);
  assert.equal(stripNoNewPrivileges(fixed), fixed, "nothing left to change the second time");
});
