/**
 * Remote-server reliability: bounded retries that stop on permanent failures, the version-mismatch path, the installer
 * (host download first, upload only as a fallback, quiet tar, clean errors), and missing-shared-library detection.
 * The installer runs through the REAL ssh code path with the fake `ssh` (test/fixtures/fake-ssh.mjs).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { WebSocketServer } from "ws";
import { RpcError } from "@melon/rpc-protocol";
import {
  backoffDelay,
  classifyRuntimeOutput,
  cleanDetail,
  isPermanentFailure,
  permanent,
} from "../src/remote/failures.js";
import { buildManifest } from "../src/remote/manifest.js";
import { installRuntime, parseMarkers, Tunnel, type RemotePlatform, type RuntimeArtifact } from "../src/remote/ssh.js";
import { EnvironmentLink, DEFAULT_TIMINGS, type EnvRecord } from "../src/remote/link.js";
import { loadOrCreateDevice } from "../src/remote/device.js";
import { authorizeSpaceCall } from "../src/remote/spaceScope.js";
import { WS_SUBPROTOCOL } from "../src/secure/session.js";

const here = dirname(fileURLToPath(import.meta.url));
const coreDir = resolve(here, "..");
let work = "";
let remoteHome = "";
const plat = (): RemotePlatform => ({ os: process.platform === "darwin" ? "darwin" : "linux", arch: "x64", home: remoteHome, sep: "/" });

before(async () => {
  work = await mkdtemp(join(tmpdir(), "melon-reliab-"));
  remoteHome = join(work, "remote-home");
  mkdirSync(remoteHome, { recursive: true });
  process.env.MELON_SSH_BIN = join(here, "fixtures", "fake-ssh.mjs");
  process.env.FAKE_REMOTE_HOME = remoteHome;
  process.env.MELON_HOME = join(work, "local-home");
});
after(() => rmSync(work, { recursive: true, force: true }));

// ── failure classification + backoff ──────────────────────────────────────────────────────────────────────────────
test("backoff is exponential, jittered within ±25%, and capped", () => {
  for (let n = 0; n < 30; n++) {
    const lo = backoffDelay(n, 1000, 30_000, () => 0);
    const hi = backoffDelay(n, 1000, 30_000, () => 1);
    const nominal = Math.min(30_000, 1000 * 2 ** n);
    assert.equal(lo, nominal * 0.75);
    assert.equal(hi, nominal * 1.25);
  }
  assert.ok(backoffDelay(100, 1000, 30_000) <= 37_500);
});

test("permanent vs transient failures", () => {
  assert.equal(isPermanentFailure(new RpcError("permission_denied", "x", { kind: "host-key-changed" })), true);
  assert.equal(isPermanentFailure(new RpcError("unauthenticated", "x", { kind: "ssh-auth" })), true);
  assert.equal(isPermanentFailure(permanent("missing-library", "x")), true);
  assert.equal(isPermanentFailure(new RpcError("unavailable", "x", { kind: "ssh-network" })), false);
  assert.equal(isPermanentFailure(new RpcError("conflict", "x", { kind: "install-busy" })), false);
  assert.equal(isPermanentFailure(new RpcError("internal", "x", { kind: "install-failed", permanent: false })), false);
  assert.equal(isPermanentFailure(new Error("ECONNRESET")), false);
});

test("the owner's Amazon Linux loader error becomes one actionable missing-library failure", () => {
  const out =
    "Amazon Linux 2023 banner: see https://aws.amazon.com/linux/amazon-linux-2023/faq.html\n" +
    "/home/ec2-user/.melon-service/versions/156.0.8078.47-v-74875732038c/node/bin/node: error while loading shared libraries: libatomic.so.1: cannot open shared object file: No such file or directory";
  const e = classifyRuntimeOutput(out, "Webyze")!;
  assert.equal(e.details?.kind, "missing-library");
  assert.equal(e.details?.library, "libatomic.so.1");
  assert.equal(isPermanentFailure(e), true);
  assert.match(e.message, /libatomic\.so\.1 is missing/);
  assert.match(e.message, /dnf install libatomic/);
  assert.doesNotMatch(e.message, /html/);
});

test("glibc / libstdc++ / disk errors are classified; unknown output is not", () => {
  const g = classifyRuntimeOutput("node: /lib64/libc.so.6: version `GLIBC_2.28' not found (required by node)\nx: version `GLIBC_2.34' not found", "h", "2.26")!;
  assert.equal(g.details?.kind, "glibc-too-old");
  assert.equal(g.details?.need, "2.34");
  assert.match(g.message, /glibc 2\.34 or newer \(the server has 2\.26\)/);
  assert.equal(classifyRuntimeOutput("version `GLIBCXX_3.4.30' not found", "h")!.details?.kind, "libstdcxx-too-old");
  assert.equal(classifyRuntimeOutput("tar: write error: No space left on device", "h")!.details?.kind, "disk-full");
  assert.equal(classifyRuntimeOutput("something odd", "h"), null);
});

test("raw tar xattr warnings never reach the person", () => {
  const raw =
    "tar: Ignoring unknown extended header keyword 'LIBARCHIVE.xattr.com.apple.provenance'\n".repeat(50) +
    "tar: Ignoring unknown extended header keyword 'LIBARCHIVE.xattr.com.apple.provenance'";
  assert.equal(cleanDetail(raw), "");
  assert.equal(cleanDetail(raw + "\nMELON-DETAIL tar: Unexpected EOF in archive"), "tar: Unexpected EOF in archive");
});

test("install markers are read from stdout only; banners and motd are ignored", () => {
  const m = parseMarkers("Welcome to Amazon Linux\nMELON-LOCKED\nMELON-FETCH curl\nnoise MELON-OK\nMELON-DETAIL a\nMELON-DETAIL b\n");
  assert.ok(m.has("LOCKED"));
  assert.equal(m.get("FETCH"), "curl");
  assert.equal(m.has("OK"), false);
  assert.deepEqual(m.all("DETAIL"), ["a", "b"]);
});

// ── the installer ─────────────────────────────────────────────────────────────────────────────────────────────────
/** A light runtime archive; `verifyScript` replaces what `melon-service verify` does on the host. */
function artifact(version: string, o: { verifyScript?: string; noBin?: boolean; xattr?: boolean } = {}): RuntimeArtifact {
  const stageRoot = join(work, `stage-${version}`);
  const stage = join(stageRoot, `melon-service-${version}`);
  rmSync(stageRoot, { recursive: true, force: true });
  mkdirSync(join(stage, "bin"), { recursive: true });
  if (!o.noBin) {
    writeFileSync(
      join(stage, "bin", "melon-service"),
      `#!/bin/sh\nif [ "$1" = verify ]; then ${o.verifyScript ?? 'echo "ok"; exit 0'}; fi\nexit 0\n`,
      { mode: 0o755 },
    );
    chmodSync(join(stage, "bin", "melon-service"), 0o755);
  } else writeFileSync(join(stage, "README"), "no launcher\n");
  writeFileSync(join(stage, "manifest.json"), JSON.stringify(buildManifest(stage, { version, os: plat().os, arch: "x64" })));
  if (o.xattr && process.platform === "darwin") execFileSync("xattr", ["-w", "com.apple.provenance", "x", join(stage, "manifest.json")]);
  const file = join(work, `melon-service-${version}.tar.gz`);
  // Like a release built on a Mac before the fix: xattrs included.
  execFileSync("tar", ["-czf", file, "-C", stageRoot, `melon-service-${version}`], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  const sha256 = createHash("sha256").update(readFileSync(file)).digest("hex");
  return { path: file, sha256, version, os: plat().os, arch: "x64" };
}

let server: Server;
let base = "";
const routes = new Map<string, () => { status: number; body: Buffer | string; type?: string }>();
before(async () => {
  server = createServer((req, res) => {
    const r = routes.get(req.url ?? "");
    if (!r) return void res.writeHead(404).end("nope");
    const x = r();
    res.writeHead(x.status, { "content-type": x.type ?? "application/octet-stream" }).end(x.body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => server.close());

let art3: RuntimeArtifact | null = null;
const current = (): string => readlinkSync(join(remoteHome, ".melon-service", "current"));

test("a released runtime is downloaded by the host itself; nothing is uploaded", async () => {
  const art = artifact("9.0.0.1", { xattr: true });
  routes.set("/rt-1.tgz", () => ({ status: 200, body: readFileSync(art.path) }));
  const steps: string[] = [];
  let uploaded = false;
  await installRuntime("host", plat(), { ...art, path: "", url: `${base}/rt-1.tgz` }, {
    onProgress: (m) => steps.push(m),
    uploadFallback: async () => {
      uploaded = true;
      return art.path;
    },
  });
  assert.equal(uploaded, false);
  assert.ok(steps.includes("host downloading the release"), steps.join(" | "));
  assert.match(current(), /versions\/9\.0\.0\.1-/);
  assert.ok(!existsSync(join(remoteHome, ".melon-service", ".install.lock")), "lock released");
  for (const s of steps) assert.doesNotMatch(s, /\bMB\b|upload/i);
});

test("an HTML page instead of the runtime (proxy / Cloudflare) falls back to sending it from this Mac", async () => {
  const art = artifact("9.0.0.2");
  routes.set("/rt-2.tgz", () => ({ status: 200, body: "<!doctype html><html>Attention Required</html>", type: "text/html" }));
  const steps: string[] = [];
  await installRuntime("host", plat(), { ...art, path: "", url: `${base}/rt-2.tgz` }, {
    onProgress: (m) => steps.push(m),
    uploadFallback: async () => art.path,
  });
  assert.ok(steps.some((s) => /web page instead of the file/.test(s)), steps.join(" | "));
  assert.ok(steps.includes("sending the runtime from this Mac"));
  assert.match(current(), /versions\/9\.0\.0\.2-/);
});

test("a failed download (HTTP 404) falls back to upload; with no fallback it is one clear permanent error", async () => {
  const art = (art3 = artifact("9.0.0.3"));
  await installRuntime("host", plat(), { ...art, path: "", url: `${base}/missing.tgz` }, { uploadFallback: async () => art.path });
  assert.match(current(), /versions\/9\.0\.0\.3-/);
  const art4 = artifact("9.0.0.4");
  await assert.rejects(
    installRuntime("host", plat(), { ...art4, path: "", url: `${base}/missing.tgz` }),
    (e: RpcError) => isPermanentFailure(e) && /couldn't download/.test(e.message) && !/curl: \(22\)[\s\S]*curl: \(22\)/.test(e.message),
  );
  assert.match(current(), /versions\/9\.0\.0\.3-/, "a failed install never touches `current`");
});

test("an already unpacked, intact version is just activated (no second download)", async () => {
  const art = art3!; // the same file as before → the same versioned dir, already unpacked
  let hits = 0;
  routes.set("/rt-3.tgz", () => (hits++, { status: 200, body: readFileSync(art.path) }));
  await installRuntime("host", plat(), artifact("9.0.0.2"), {}); // move current elsewhere first
  await installRuntime("host", plat(), { ...art, path: "", url: `${base}/rt-3.tgz` }, {});
  assert.match(current(), /versions\/9\.0\.0\.3-/);
  assert.equal(hits, 0);
});

test("a runtime the host can't load (missing libatomic) is refused with the library named, and not activated", async () => {
  const before = current();
  const art = artifact("9.0.0.5", {
    verifyScript:
      'echo "$0/../node/bin/node: error while loading shared libraries: libatomic.so.1: cannot open shared object file: No such file or directory" >&2; exit 127',
  });
  await assert.rejects(installRuntime("host", plat(), art), (e: RpcError) => {
    assert.equal(e.details?.kind, "missing-library");
    assert.equal(isPermanentFailure(e), true);
    return true;
  });
  assert.equal(current(), before);
  const versions = execFileSync("ls", [join(remoteHome, ".melon-service", "versions")], { encoding: "utf8" });
  assert.doesNotMatch(versions, /9\.0\.0\.5/, "no half-installed version left behind");
});

test("an archive without bin/melon-service fails cleanly (short message, no raw tar output)", async () => {
  const art = artifact("9.0.0.6", { noBin: true });
  await assert.rejects(installRuntime("host", plat(), art), (e: RpcError) => {
    assert.equal(e.details?.kind, "install-failed");
    assert.match(e.message, /incomplete/);
    assert.doesNotMatch(e.message, /Ignoring unknown extended header|MISSING-BIN|MELON-/);
    assert.ok(e.message.length < 260, e.message);
    return true;
  });
});

test("a concurrent installer is reported as busy (transient), not as a failed install", async () => {
  mkdirSync(join(remoteHome, ".melon-service", ".install.lock"), { recursive: true });
  try {
    await assert.rejects(installRuntime("host", plat(), artifact("9.0.0.7")), (e: RpcError) => e.details?.kind === "install-busy" && !isPermanentFailure(e));
  } finally {
    rmSync(join(remoteHome, ".melon-service", ".install.lock"), { recursive: true, force: true });
  }
});

test("ssh refusals during install are permanent (wrong credentials)", async () => {
  await assert.rejects(installRuntime("denied", plat(), artifact("9.0.0.8")), (e: RpcError) => e.details?.kind === "ssh-auth" && isPermanentFailure(e));
});

// ── the SSH -L tunnel gives up ─────────────────────────────────────────────────────────────────────────────────────
test("the ssh tunnel stops at once on a permanent failure and after a bounded number of transient ones", async () => {
  const t = new Tunnel("host", async () => {
    throw permanent("missing-library", "libatomic missing");
  });
  const failed = new Promise<Error>((r) => t.once("failed", r));
  await t.start();
  assert.match((await failed).message, /libatomic/);

  let calls = 0;
  const t2 = new Tunnel(
    "host",
    async () => {
      calls++;
      throw new RpcError("unavailable", "not yet");
    },
    {},
    0,
  );
  const f2 = new Promise<Error>((r) => t2.once("failed", r));
  await t2.start();
  assert.match((await f2).message, /keeps failing/);
  assert.equal(calls, 1);
});

// ── the link: bounded loop, permanent stop, version mismatch ─────────────────────────────────────────────────────
function linkFor(url: string, timings: Partial<typeof DEFAULT_TIMINGS> = {}): EnvironmentLink {
  const home = join(work, `link-${Math.random().toString(36).slice(2)}`);
  mkdirSync(home, { recursive: true });
  const rec: EnvRecord = {
    environmentId: "env-1",
    name: "Box",
    serverId: "ms2_test",
    edPub: "AAAA",
    fingerprint: "",
    deviceId: "",
    routes: [{ id: "d", kind: "direct", priority: 0, enabled: true, url }],
    createdAt: Date.now(),
  };
  return new EnvironmentLink(rec, {
    device: loadOrCreateDevice(home),
    artifactDirs: [],
    sshOptions: () => ({}),
    timings: { ...DEFAULT_TIMINGS, probeTimeoutMs: 400, backoffBaseMs: 20, backoffMaxMs: 60, ...timings },
    net: null,
    coreVersion: "0.0.0-dev",
  });
}

test("an unreachable server is retried a bounded number of times, then the link stops and answers at once", async () => {
  const l = linkFor("ws://127.0.0.1:9", { maxAttempts: 4 });
  const states: string[] = [];
  l.on("state", (s) => states.push(s));
  await assert.rejects(l.ready(10_000), /Couldn't connect to Box/);
  assert.ok(l.halted && !l.halted.permanent);
  const attempts = l.diag.filter((d) => d.level === "warn" && !/stopped retrying/.test(d.message)).length;
  assert.equal(attempts, 5, l.diag.map((d) => d.message).join("\n")); // the first try + maxAttempts retries
  // Tools calling again neither wait nor restart the loop.
  const t0 = Date.now();
  await assert.rejects(l.ready(10_000), /Couldn't connect/);
  assert.ok(Date.now() - t0 < 50);
  assert.equal(l.diag.filter((d) => d.level === "warn").length, attempts + 1);
  // An explicit Connect tries again.
  l.start({ manual: true });
  assert.equal(l.halted, null);
  await l.stop();
});

test("a server speaking another protocol (WebSocket close 4426) stops the loop with a clear version message", async () => {
  const http = createServer((req, res) => {
    if (req.url === "/v2/hello") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ melon: true, serverId: "ms2_test", edPub: "AAAA", protocol: [3] }));
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({ server: http, handleProtocols: (p) => (p.has(WS_SUBPROTOCOL) ? WS_SUBPROTOCOL : false) });
  let connects = 0;
  wss.on("connection", (ws) => {
    connects++;
    ws.once("message", () => ws.close(4426, "version"));
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", () => r()));
  const l = linkFor(`ws://127.0.0.1:${(http.address() as { port: number }).port}`);
  try {
    await assert.rejects(l.ready(10_000), (e: RpcError) => {
      assert.match(e.message, /version this Melon can't talk to/);
      assert.equal(e.details?.kind, "incompatible");
      return true;
    });
    assert.equal(l.halted?.permanent, true);
    assert.equal(connects, 1, "no retry storm against an incompatible server");
  } finally {
    await l.stop();
    wss.close();
    http.close();
  }
});

// ── Space-restricted devices ──────────────────────────────────────────────────────────────────────────────────────
test("a Space-restricted device may read the signed endpoint; an unknown terminal is not_found", async () => {
  const ctx = { runtime: { ptySpaces: new Map<string, string>() } } as never;
  assert.equal(await authorizeSpaceCall(ctx, ["sp1"], "remote.endpoint", {}), null);
  await assert.rejects(authorizeSpaceCall(ctx, ["sp1"], "remote.attest", {}), (e: RpcError) => e.code === "permission_denied");
  await assert.rejects(authorizeSpaceCall(ctx, ["sp1"], "pty.attach", { id: "gone" }), (e: RpcError) => e.code === "not_found");
  // Access to a server is to the whole machine: a device let in through a Space may list and resume the machine's
  // sessions from any folder (owner, 2026-11-23).
  assert.equal(await authorizeSpaceCall(ctx, ["sp1"], "agents.searchSessions", { spaceId: "sp1", scope: "all" }), "sp1");
  assert.equal(await authorizeSpaceCall(ctx, ["sp1"], "agents.importSession", { spaceId: "sp1", scope: "all" }), "sp1");
  // Moving a conversation: from one of its Spaces only to another of them.
  const runs = { runtime: { ptySpaces: new Map(), agentRuns: new Map([["r1", { spaceId: "sp1" }]]), runSpaces: new Map() }, getDb: () => null } as never;
  assert.equal(await authorizeSpaceCall(runs, ["sp1", "sp2"], "agents.move", { threadId: "r1", spaceId: "sp2" }), "sp1");
  await assert.rejects(authorizeSpaceCall(runs, ["sp1"], "agents.move", { threadId: "r1", spaceId: "sp9" }), (e: RpcError) => e.code === "permission_denied");
});

void coreDir;

test("a lease's direct addresses rank by network: LAN, tailnet, IPv6, a mapped port, then the tunnel", () => {
  const l = linkFor("ws://127.0.0.1:9");
  l.applyLease({
    v: 1, serverId: "ms2_test", generation: 1, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, sig: "",
    urls: [
      { kind: "tunnel", url: "wss://x.trycloudflare.com" },
      { kind: "direct", url: "ws://203.0.113.4:43118", via: "mapped" },
      { kind: "direct", url: "ws://[2a01::5]:43118", via: "ipv6" },
      { kind: "direct", url: "ws://studio.tail-abc.ts.net:43118", via: "tailnet" },
      { kind: "direct", url: "ws://192.168.1.20:43118", via: "lan" },
      { kind: "direct", url: "ws://192.168.1.21:43118" }, // an older server: no via, a LAN address
    ],
  });
  const lease = l.rec.routes.filter((r) => r.source === "lease").sort((a, b) => a.priority - b.priority);
  assert.deepEqual(lease.map((r) => r.via ?? r.kind), ["lan", "lan", "tailnet", "ipv6", "mapped", "tunnel"]);
  assert.deepEqual(lease.slice(0, 2).map((r) => r.url).sort(), ["ws://192.168.1.20:43118", "ws://192.168.1.21:43118"]);
});
