/**
 * Melon Remote foundation: identity persistence, pairing (one-time / replay / wrong env / bound key / brute force),
 * scoped sessions, revocation, renewal, HTTP + WebSocket RPC with deadlines/cancel/replay, TLS pinning, typed errors.
 */
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { RpcError } from "@melon/rpc-protocol";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";
import { RemoteRuntime } from "../src/remote/runtime.js";
import { loadOrCreateDevice } from "../src/remote/device.js";
import { EnvironmentClient, fetchIdentity, pairDevice, openSession } from "../src/remote/connection.js";
import { httpJson } from "../src/remote/http.js";
import { generateEd25519, signMessage } from "../src/remote/crypto.js";
import { pairProofMessage } from "../src/remote/auth.js";
import { verifyRotation } from "../src/remote/identity.js";

let home: string;
let clientHome: string;
let runtime: RemoteRuntime;
let router: Router;
let base: string;
let repo: string;

before(async () => {
  home = await mkdtemp(join(tmpdir(), "melon-env-"));
  clientHome = await mkdtemp(join(tmpdir(), "melon-dev-"));
  repo = await mkdtemp(join(tmpdir(), "melon-envrepo-"));
  await writeFile(join(repo, "hello.txt"), "hello remote\n");
  process.env.MELON_HOME = home;
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  runtime = new RemoteRuntime(ctx, "9.9.9-test");
  router = new Router(buildModules(ctx, { runtime, client: null }));
  runtime.attachRouter(router);
  const s = await runtime.listen({ host: "127.0.0.1", port: 0 });
  await router.init();
  s.setReady();
  base = `http://127.0.0.1:${s.port}`;
});
after(async () => {
  await runtime.dispose();
  await router.dispose();
});

const resetLimits = () => {
  for (const ip of ["127.0.0.1", "::ffff:127.0.0.1", "::1"]) {
    runtime.auth.pairLimiter.reset(ip);
    runtime.auth.sessionLimiter.reset(ip);
  }
};
const pin = () => ({ environmentId: runtime.identity.file.environmentId, fingerprint: runtime.identity.fingerprint });

test("identity: persistent id + key, public identity endpoint, health/ready", async () => {
  const id = await fetchIdentity({ baseUrl: base });
  assert.equal(id.environmentId, runtime.identity.file.environmentId);
  assert.equal(id.protocol.version, 1);
  assert.ok(id.capabilities.includes("agents.durable"));
  assert.equal((await httpJson(`${base}/v1/health`)).json.ok, true);
  assert.equal((await httpJson(`${base}/v1/ready`)).status, 200);
  // A second RemoteRuntime over the same home keeps the SAME environment id + key (survives restart).
  const config = loadConfig();
  const ctx2 = createContext(config, new EventBus(), new SpaceStore(config));
  const rt2 = new RemoteRuntime(ctx2, "x");
  assert.equal(rt2.identity.file.environmentId, id.environmentId);
  assert.equal(rt2.identity.fingerprint, id.fingerprint);
  rt2.db.close();
});

test("unauthenticated access is refused: reachable port != authorization", async () => {
  const r = await httpJson(`${base}/v1/rpc`, { method: "POST", body: { method: "spaces.list", params: {} } });
  assert.equal(r.status, 401);
  assert.equal(r.json.error.code, "unauthenticated");
  const forged = await httpJson(`${base}/v1/rpc`, {
    method: "POST",
    token: "m1.eyJ9.abc",
    body: { method: "spaces.list", params: {} },
  });
  assert.equal(forged.status, 401);
  // A caller-supplied origin header grants nothing on the remote transport.
  const spoof = await fetch(`${base}/v1/rpc`, {
    method: "POST",
    headers: { "x-melon-origin": "melon://app", "content-type": "application/json" },
    body: JSON.stringify({ method: "spaces.list", params: {} }),
  });
  assert.equal(spoof.status, 401);
});

test("pairing: one-time token, key proof, replay + wrong-environment + wrong-key + expiry rejected", async () => {
  const dev = loadOrCreateDevice(clientHome, "test-laptop");
  const { token } = runtime.auth.createPairingToken({ ttlSec: 60 });
  const ok = await pairDevice({ baseUrl: base }, pin(), token, dev);
  assert.ok(ok.deviceId && ok.session.token);

  // Replay of the same token (even with a valid proof from another key) fails.
  const other = generateEd25519();
  const replay = await httpJson(`${base}/v1/pair`, {
    method: "POST",
    body: {
      token,
      devicePublicKey: other.publicKey,
      deviceName: "evil",
      environmentId: pin().environmentId,
      proof: signMessage(other.privateKeyPem, pairProofMessage(pin().environmentId, token, other.publicKey)),
    },
  });
  assert.equal(replay.status, 401);

  // Wrong environment id.
  const t2 = runtime.auth.createPairingToken({}).token;
  const wrongEnv = await httpJson(`${base}/v1/pair`, {
    method: "POST",
    body: {
      token: t2,
      devicePublicKey: other.publicKey,
      deviceName: "x",
      environmentId: "00000000-0000-0000-0000-000000000000",
      proof: signMessage(
        other.privateKeyPem,
        pairProofMessage("00000000-0000-0000-0000-000000000000", t2, other.publicKey),
      ),
    },
  });
  assert.equal(wrongEnv.json.error.code, "environment_mismatch");

  // Proof signed with a different key than the one being registered.
  const t3 = runtime.auth.createPairingToken({}).token;
  const forgedProof = await httpJson(`${base}/v1/pair`, {
    method: "POST",
    body: {
      token: t3,
      devicePublicKey: other.publicKey,
      deviceName: "x",
      environmentId: pin().environmentId,
      proof: dev.sign(pairProofMessage(pin().environmentId, t3, other.publicKey)),
    },
  });
  assert.equal(forgedProof.status, 401);

  // Token bound to a specific client identity can't be used by anyone else.
  const bound = runtime.auth.createPairingToken({ bindDevicePublicKey: dev.publicKey }).token;
  const stolen = await httpJson(`${base}/v1/pair`, {
    method: "POST",
    body: {
      token: bound,
      devicePublicKey: other.publicKey,
      deviceName: "thief",
      environmentId: pin().environmentId,
      proof: signMessage(other.privateKeyPem, pairProofMessage(pin().environmentId, bound, other.publicKey)),
    },
  });
  assert.equal(stolen.status, 401);

  // Pairing never reveals which check failed (same error for unknown token).
  const unknown = await httpJson(`${base}/v1/pair`, {
    method: "POST",
    body: {
      token: "nope",
      devicePublicKey: other.publicKey,
      deviceName: "x",
      environmentId: pin().environmentId,
      proof: signMessage(other.privateKeyPem, pairProofMessage(pin().environmentId, "nope", other.publicKey)),
    },
  });
  assert.equal(unknown.json.error.message, "pairing failed");
});

test("pairing tokens expire", async () => {
  resetLimits();
  const dev2 = loadOrCreateDevice(await mkdtemp(join(tmpdir(), "melon-dev2-")), "expiring");
  const { token } = runtime.auth.createPairingToken({ ttlSec: 5 });
  // Force expiry by rewinding the stored row.
  runtime.db
    .prepare("UPDATE pairing_tokens SET expires_at = ? WHERE hash IS NOT NULL AND used_at IS NULL")
    .run(Date.now() - 1000);
  await assert.rejects(
    () => pairDevice({ baseUrl: base }, pin(), token, dev2),
    (e: RpcError) => e.code === "unauthenticated",
  );
});

test("brute force: repeated bad pairing attempts lock the client out", async () => {
  const bad = generateEd25519();
  const attempt = () =>
    httpJson(`${base}/v1/pair`, {
      method: "POST",
      body: {
        token: "guess" + Math.random(),
        devicePublicKey: bad.publicKey,
        deviceName: "x",
        environmentId: pin().environmentId,
        proof: signMessage(bad.privateKeyPem, pairProofMessage(pin().environmentId, "g", bad.publicKey)),
      },
    });
  let limited = false;
  for (let i = 0; i < 12; i++) {
    const r = await attempt();
    if (r.status === 429) {
      limited = true;
      break;
    }
  }
  assert.ok(limited, "expected rate limiting after repeated failures");
  resetLimits();
});

test("session: device re-authenticates by key challenge (no pairing token), nonce is single-use", async () => {
  const dev = loadOrCreateDevice(await mkdtemp(join(tmpdir(), "melon-dev3-")), "phone");
  const { token } = runtime.auth.createPairingToken({});
  const paired = await pairDevice({ baseUrl: base }, pin(), token, dev);
  const s = await openSession({ baseUrl: base }, paired.deviceId, pin().environmentId, dev);
  assert.ok(s.token);
  // Replay a captured challenge response → denied.
  const ch = (await httpJson(`${base}/v1/session/challenge`, { method: "POST", body: { deviceId: paired.deviceId } }))
    .json.result;
  const sig = dev.sign(`melon-session|${pin().environmentId}|${paired.deviceId}|${ch.nonce}`);
  assert.equal(
    (
      await httpJson(`${base}/v1/session`, {
        method: "POST",
        body: { deviceId: paired.deviceId, nonce: ch.nonce, signature: sig },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await httpJson(`${base}/v1/session`, {
        method: "POST",
        body: { deviceId: paired.deviceId, nonce: ch.nonce, signature: sig },
      })
    ).status,
    401,
  );
  resetLimits();
});

test("scoped RPC over HTTP: allowed scopes work, others get permission_denied; typed errors + deadlines", async () => {
  const dev = loadOrCreateDevice(await mkdtemp(join(tmpdir(), "melon-dev4-")), "scoped");
  const { token } = runtime.auth.createPairingToken({ scopes: ["spaces", "fs"] });
  const p = await pairDevice({ baseUrl: base }, pin(), token, dev);
  const call = (method: string, params: unknown, extra: object = {}) =>
    httpJson(`${base}/v1/rpc`, { method: "POST", token: p.session.token, body: { method, params, ...extra } });
  const created = await call("spaces.create", { name: "Remote", folder: { path: repo } });
  assert.equal(created.status, 200);
  const spaceId = created.json.result.id;
  const tree = await call("fs.tree", { spaceId, dir: "." });
  assert.ok(tree.json.result.some((e: { name: string }) => e.name === "hello.txt"));
  const denied = await call("git.status", { spaceId });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.error.code, "permission_denied");
  const adminDenied = await call("remote.devices", {});
  assert.equal(adminDenied.json.error.code, "permission_denied");
  const nf = await call("fs.read", { spaceId: "nope", path: "x" });
  assert.equal(nf.json.error.code, "not_found");
  const missing = await call("does.notExist", {});
  assert.equal(missing.json.error.code, "permission_denied"); // unknown prefix needs admin scope — never reveals handlers
  const escape = await call("fs.read", { spaceId, path: "../../etc/passwd" });
  assert.equal(escape.json.error.code, "permission_denied");
});

test("websocket: hello/welcome, RPC, deadlines, cancellation, sequenced events + replay, revocation closes socket", async () => {
  const dev = loadOrCreateDevice(await mkdtemp(join(tmpdir(), "melon-dev5-")), "ws");
  const { token } = runtime.auth.createPairingToken({});
  const p = await pairDevice({ baseUrl: base }, pin(), token, dev);
  const c = new EnvironmentClient({
    target: { baseUrl: base },
    pin: pin(),
    deviceId: p.deviceId,
    device: dev,
    heartbeatMs: 500,
  });
  const events: { event: string; seq: number }[] = [];
  c.on("event", (event, _p, seq) => events.push({ event, seq }));
  await c.connect();
  const space = await c.call<{ id: string }>("spaces.create", { name: "WsSpace", folder: { path: repo } });
  assert.ok(space.id);
  assert.ok(events.some((e) => e.event === "space.updated" && e.seq > 0));
  const read = await c.call<{ content: string }>("fs.read", { spaceId: space.id, path: "hello.txt" });
  assert.equal(read.content, "hello remote\n");

  // deadline: a tiny deadline on a slow-ish call surfaces deadline_exceeded
  await assert.rejects(
    () => c.call("search.query", { spaceId: space.id, query: "hello" }, { deadlineMs: 0.001 }),
    (e: RpcError) => e.code === "deadline_exceeded",
  );
  // cancellation
  const ac = new AbortController();
  const pending = c.call("fs.tree", { spaceId: space.id, dir: "." }, { signal: ac.signal });
  ac.abort();
  await assert.rejects(pending, (e: RpcError) => e.code === "cancelled");

  // Replay: reconnect with the last seq → only newer events delivered; gap=false
  const last = c.lastSeq;
  c.close();
  const c2 = new EnvironmentClient({
    target: { baseUrl: base },
    pin: pin(),
    deviceId: p.deviceId,
    device: dev,
    resumeFromSeq: last,
    epoch: c.epoch,
  });
  const replayed: string[] = [];
  let gap = false;
  c2.on("event", (e) => replayed.push(e));
  c2.on("gap", () => (gap = true));
  // Produce an event while disconnected-from-c2 (c is closed): create a space through HTTP.
  await router.dispatch("spaces.create", { name: "WhileAway", folder: { path: repo } });
  await c2.connect();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(gap, false);
  assert.ok(replayed.includes("space.updated"), "missed event replayed after resume");

  // Revocation closes the live socket and blocks re-auth.
  const closed = new Promise<string>((r) => c2.on("close", r));
  runtime.revokeDevice(p.deviceId);
  await closed;
  await assert.rejects(
    () => openSession({ baseUrl: base }, p.deviceId, pin().environmentId, dev),
    (e: RpcError) => e.code === "unauthenticated" || e.code === "rate_limited",
  );
  const old = await httpJson(`${base}/v1/rpc`, {
    method: "POST",
    token: c2.sessionInfo!.token,
    body: { method: "spaces.list", params: {} },
  });
  assert.equal(old.status, 401);
});

test("session renewal extends access; sessions are bound to the environment key", async () => {
  const dev = loadOrCreateDevice(await mkdtemp(join(tmpdir(), "melon-dev6-")), "renew");
  const { token } = runtime.auth.createPairingToken({});
  const p = await pairDevice({ baseUrl: base }, pin(), token, dev);
  const r = await httpJson(`${base}/v1/session/renew`, { method: "POST", token: p.session.token });
  assert.equal(r.status, 200);
  assert.notEqual(r.json.result.sessionId, p.session.sessionId);
  const use = await httpJson(`${base}/v1/rpc`, {
    method: "POST",
    token: r.json.result.token,
    body: { method: "spaces.list", params: {} },
  });
  assert.equal(use.status, 200);
});

test("key rotation: pinned clients follow a signed rotation; old sessions die", async () => {
  const before = runtime.identity.fingerprint;
  const idBefore = runtime.identity.file.environmentId;
  const dev = loadOrCreateDevice(await mkdtemp(join(tmpdir(), "melon-dev7-")), "rot");
  const p = await pairDevice({ baseUrl: base }, pin(), runtime.auth.createPairingToken({}).token, dev);
  runtime.rotateKeys();
  assert.notEqual(runtime.identity.fingerprint, before);
  assert.equal(runtime.identity.file.environmentId, idBefore);
  const doc = await fetchIdentity({ baseUrl: base });
  assert.ok(verifyRotation(before, doc), "rotation chain verifies against the old pin");
  assert.equal(verifyRotation("0".repeat(64), doc), false);
  assert.equal(
    (
      await httpJson(`${base}/v1/rpc`, {
        method: "POST",
        token: p.session.token,
        body: { method: "spaces.list", params: {} },
      })
    ).status,
    401,
  );
  // Re-authenticating with the device key still works (device authorization survives key rotation).
  const s = await openSession({ baseUrl: base }, p.deviceId, idBefore, dev);
  assert.ok(s.token);
});

test("environment mismatch: a client pinned to another environment refuses this route", async () => {
  const dev = loadOrCreateDevice(await mkdtemp(join(tmpdir(), "melon-dev8-")), "mm");
  await assert.rejects(
    () =>
      pairDevice(
        { baseUrl: base },
        { environmentId: "11111111-1111-1111-1111-111111111111", fingerprint: pin().fingerprint },
        "x",
        dev,
      ),
    (e: RpcError) => e.code === "environment_mismatch",
  );
});

test("never silently downgrade: plaintext http to a non-loopback address is refused; https needs a pin", async () => {
  await assert.rejects(
    () => fetchIdentity({ baseUrl: "http://192.168.1.50:8788" }),
    (e: RpcError) => e.code === "permission_denied",
  );
  await assert.rejects(
    () => fetchIdentity({ baseUrl: "https://192.168.1.50:8788" }),
    (e: RpcError) => e.code === "permission_denied",
  );
});

test("tcp bridge: a ports-scoped device cannot tunnel back into the authenticated server itself", async () => {
  resetLimits();
  const { WebSocket } = await import("ws");
  const dev = loadOrCreateDevice(await mkdtemp(join(tmpdir(), "melon-dev-tcp-")), "tunneler");
  const { token } = runtime.auth.createPairingToken({ scopes: ["ports"] });
  const paired = await pairDevice({ baseUrl: base }, pin(), token, dev);
  const status = await new Promise<number>((resolve) => {
    const ws = new WebSocket(`${base.replace("http", "ws")}/v1/tcp?port=${new URL(base).port}`, {
      headers: { authorization: `Bearer ${paired.session.token}` },
    });
    ws.on("unexpected-response", (_r, res) => resolve(res.statusCode ?? 0));
    ws.on("open", () => (ws.close(), resolve(101)));
    ws.on("error", () => resolve(-1));
  });
  assert.equal(status, 403);
  resetLimits();
});

test("exposure requires TLS: non-loopback plaintext refused; TLS server pins its certificate", async () => {
  await assert.rejects(() => runtime.listen({ host: "0.0.0.0", port: 0, tls: false }), /without TLS/);
  const s = await runtime.listen({ host: "127.0.0.1", port: 0, tls: true });
  s.setReady();
  const url = `https://127.0.0.1:${s.port}`;
  const tlsFp = s.identity().tlsFingerprint!;
  assert.ok(tlsFp);
  const id = await fetchIdentity({ baseUrl: url, tlsFingerprint: tlsFp });
  assert.equal(id.environmentId, pin().environmentId);
  await assert.rejects(
    () => fetchIdentity({ baseUrl: url, tlsFingerprint: "0".repeat(64) }),
    /fingerprint mismatch|unavailable/i,
  );
  const dev = loadOrCreateDevice(await mkdtemp(join(tmpdir(), "melon-dev9-")), "tls");
  const p = await pairDevice(
    { baseUrl: url, tlsFingerprint: tlsFp },
    pin(),
    runtime.auth.createPairingToken({}).token,
    dev,
  );
  const c = new EnvironmentClient({
    target: { baseUrl: url, tlsFingerprint: tlsFp },
    pin: pin(),
    deviceId: p.deviceId,
    device: dev,
  });
  await c.connect();
  assert.ok(Array.isArray(await c.call("spaces.list", {})));
  c.close();
});

test("remote.* host handlers: pairing URL + QR, devices list, audit log written", async () => {
  const r = await router.dispatch("remote.pairingCreate", { ttlSec: 60 });
  assert.match(r.url, /^melon-pair:\/\//);
  assert.match(r.qrSvg, /<svg/);
  const u = new URL(r.url);
  assert.equal(u.searchParams.get("e"), pin().environmentId);
  const devices = await router.dispatch("remote.devices", {});
  assert.ok(devices.length >= 1);
  const { readFileSync } = await import("node:fs");
  const log = readFileSync(runtime.audit.path, "utf8");
  assert.match(log, /"event":"pair.ok"/);
  assert.match(log, /"event":"device.revoked"/);
});
