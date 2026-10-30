import assert from "node:assert/strict";
import { generateKeyPairSync, sign as nodeSign, createPrivateKey } from "node:crypto";
import { before, test } from "node:test";
import { createApp } from "../src/app.js";
import { controlMessage, recoverMessage, registerMessage } from "../src/control.js";
import { ControlSession, MemoryHub } from "../src/hub.js";
import { createJwtVerifier } from "../src/jwt.js";
import { MemoryStore } from "../src/store.js";
import { createMockIdp, FakeCloudflareApi, type MockIdp } from "../src/testing.js";
import { b64u } from "../src/util.js";

const UUID = "3f2b8c10-aaaa-4bbb-8ccc-1234567890ab";
let idp: MockIdp;
let clock = 1_700_000_000_000;

/** An environment key pair, as the Core holds it (raw base64url public key + signing function). */
function envKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return { pub: b64u(der.subarray(der.length - 32)), sign: (m: string) => b64u(nodeSign(null, Buffer.from(m), createPrivateKey(pem))) };
}

function setup() {
  const store = new MemoryStore();
  const cf = new FakeCloudflareApi();
  cf.clock = () => clock;
  const hub = new MemoryHub();
  const app = createApp({
    store, cf, hub, now: () => clock,
    verifier: createJwtVerifier({ issuer: idp.issuer, audience: idp.audience, jwks: idp.jwks, now: () => Math.floor(clock / 1000) }),
    config: { issuer: idp.issuer, audience: idp.audience, clientId: "melon-client", domain: "connect.test", abandonDays: 30 },
    control: async () => new Response(null, { status: 204 }),
  });
  const call = async (method: string, path: string, o: { token?: string; body?: unknown } = {}) => {
    const r = await app.fetch(new Request(`https://cp.test${path}`, { method, headers: { ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), "content-type": "application/json" }, body: o.body === undefined ? undefined : JSON.stringify(o.body) }));
    return { status: r.status, json: (await r.json().catch(() => null)) as any };
  };
  const register = async (token: string, sub: string, key = envKey(), id = UUID, port = 43117) => {
    const ch = await call("POST", "/v1/environments/challenge", { token });
    return { key, ...(await call("POST", "/v1/environments", { token, body: { environmentId: id, name: "dev box", publicKey: key.pub, nonce: ch.json.nonce, signature: key.sign(registerMessage(id, ch.json.nonce, sub)), localPort: port } })) };
  };
  return { store, cf, hub, app, call, register };
}

before(async () => { idp = await createMockIdp(); });

test("discovery document advertises the OAuth client + IdP endpoints; health is public", async () => {
  const { call } = setup();
  assert.equal((await call("GET", "/healthz")).status, 200);
  const w = await call("GET", "/.well-known/melon-connect");
  assert.equal(w.json.client_id, "melon-client");
  assert.equal(w.json.issuer, idp.issuer);
});

test("authentication: missing, forged, wrong-audience and expired tokens are all refused", async () => {
  const { call } = setup();
  assert.equal((await call("GET", "/v1/environments")).status, 401);
  assert.equal((await call("GET", "/v1/environments", { token: await idp.forged("user_1") })).status, 401);
  assert.equal((await call("GET", "/v1/environments", { token: await idp.token({ aud: "someone-else" }) })).status, 401);
  assert.equal((await call("GET", "/v1/environments", { token: await idp.token({ exp: Math.floor(clock / 1000) - 3600 }) })).status, 401);
  assert.equal((await call("GET", "/v1/environments", { token: await idp.token({ iss: "https://evil.test" }) })).status, 401);
  assert.equal((await call("GET", "/v1/environments", { token: await idp.token({ exp: Math.floor(clock / 1000) + 3600 }) })).status, 200);
});

test("registration: proves env-key possession, provisions tunnel + DNS + stable hostname, is idempotent", async () => {
  const { register, cf, store } = setup();
  const t = await idp.token({ sub: "user_1", exp: Math.floor(clock / 1000) + 3600 });
  const r1 = await register(t, "user_1");
  assert.equal(r1.status, 200);
  assert.match(r1.json.hostname, /^m-[0-9a-f]{16}\.connect\.test$/);
  assert.match(r1.json.tunnelToken, /^tunnel-token-/);
  assert.equal(cf.tunnels.size, 1);
  assert.equal([...cf.tunnels.values()][0]!.ingress?.hostname, r1.json.hostname);
  assert.equal([...cf.tunnels.values()][0]!.ingress?.port, 43117, "ingress points at the Core's loopback port");
  assert.equal(cf.dns.size, 1);
  // Re-registering is idempotent: same hostname, no second tunnel.
  const r2 = await register(t, "user_1", r1.key);
  assert.equal(r2.json.hostname, r1.json.hostname);
  assert.equal(cf.tunnels.size, 1);
  assert.ok((await store.getEnvironment(UUID))!.fingerprint.length === 64);
});

test("registration is replay-proof and key-bound", async () => {
  const { call, register, cf } = setup();
  const t = await idp.token({ sub: "user_1", exp: Math.floor(clock / 1000) + 3600 });
  const key = envKey();
  const ch = await call("POST", "/v1/environments/challenge", { token: t });
  const body = { environmentId: UUID, name: "x", publicKey: key.pub, nonce: ch.json.nonce, signature: key.sign(registerMessage(UUID, ch.json.nonce, "user_1")), localPort: 43117 };
  assert.equal((await call("POST", "/v1/environments", { token: t, body })).status, 200);
  assert.equal((await call("POST", "/v1/environments", { token: t, body })).status, 401, "a nonce is single-use");
  // a signature made by a different key than the one being registered
  const ch2 = await call("POST", "/v1/environments/challenge", { token: t });
  const other = envKey();
  const bad = await call("POST", "/v1/environments", { token: t, body: { ...body, environmentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", nonce: ch2.json.nonce, signature: other.sign(registerMessage("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", ch2.json.nonce, "user_1")) } });
  assert.equal(bad.status, 401);
  // a signature bound to another account's sub can't be replayed under this account
  const ch3 = await call("POST", "/v1/environments/challenge", { token: t });
  const replayed = await call("POST", "/v1/environments", { token: t, body: { ...body, environmentId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", nonce: ch3.json.nonce, signature: key.sign(registerMessage("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", ch3.json.nonce, "user_2")) } });
  assert.equal(replayed.status, 401);
  assert.equal(cf.tunnels.size, 1, "failed registrations provision nothing");
  void register;
});

test("another account cannot take over or even see an environment", async () => {
  const { register, call } = setup();
  const t1 = await idp.token({ sub: "user_1", exp: Math.floor(clock / 1000) + 3600 });
  const t2 = await idp.token({ sub: "user_2", exp: Math.floor(clock / 1000) + 3600 });
  await register(t1, "user_1");
  const takeover = await register(t2, "user_2", envKey());
  assert.equal(takeover.status, 409);
  assert.equal((await call("GET", "/v1/environments", { token: t2 })).json.environments.length, 0);
  const conn = await call("POST", `/v1/environments/${UUID}/connect`, { token: t2, body: { clientPublicKey: envKey().pub } });
  assert.equal(conn.status, 404, "indistinguishable from nonexistent");
  assert.equal((await call("DELETE", `/v1/environments/${UUID}`, { token: t2 })).status, 404);
});

test("connect: control plane asks the ENVIRONMENT for a one-time credential bound to the client key; offline -> 503", async () => {
  const { register, call, hub } = setup();
  const t = await idp.token({ sub: "user_1", exp: Math.floor(clock / 1000) + 3600 });
  const reg = await register(t, "user_1");
  const client = envKey();
  assert.equal((await call("POST", `/v1/environments/${UUID}/connect`, { token: t, body: { clientPublicKey: client.pub } })).json.error.code, "environment_offline");

  // the Core's outbound control channel comes online (challenge/response with the environment key)
  const sent: any[] = [];
  const session = new ControlSession(UUID, reg.key.pub, (m) => sent.push(m));
  hub.sessions.set(UUID, session);
  await session.onMessage({ t: "auth", environmentId: UUID, nonce: sent[0].nonce, signature: reg.key.sign(controlMessage(UUID, sent[0].nonce)) });
  assert.equal(session.authed, true);
  assert.equal((await call("GET", "/v1/environments", { token: t })).json.environments[0].online, true);

  const p = call("POST", `/v1/environments/${UUID}/connect`, { token: t, body: { clientPublicKey: client.pub, deviceName: "laptop" } });
  await new Promise((r) => setTimeout(r, 20));
  const req = sent.find((m) => m.t === "bootstrap.request");
  assert.equal(req.clientPublicKey, client.pub, "credential is requested for exactly this client identity");
  assert.equal(req.sub, "user_1");
  await session.onMessage({ t: "bootstrap.response", id: req.id, token: "one-time-token", expiresAt: clock + 60_000 });
  const res = await p;
  assert.equal(res.status, 200);
  assert.equal(res.json.token, "one-time-token");
  assert.equal(res.json.url, `https://${reg.json.hostname}`);
  assert.equal(res.json.fingerprint.length, 64, "client gets the environment fingerprint to pin");
});

test("a wrong key cannot authenticate the control channel", async () => {
  const sent: any[] = [];
  const session = new ControlSession(UUID, envKey().pub, (m) => sent.push(m));
  const attacker = envKey();
  await session.onMessage({ t: "auth", environmentId: UUID, nonce: sent[0].nonce, signature: attacker.sign(controlMessage(UUID, sent[0].nonce)) });
  assert.equal(session.authed, false);
  assert.equal(sent.at(-1).t, "error");
  await assert.rejects(() => session.request("x", "y", "z"), /offline/);
});

test("provisioning failures roll back: no leaked tunnel or DNS record", async () => {
  for (const stage of ["configure", "dns"] as const) {
    const { register, cf } = setup();
    cf.failNext = stage;
    const t = await idp.token({ sub: "user_1", exp: Math.floor(clock / 1000) + 3600 });
    const r = await register(t, "user_1");
    assert.equal(r.status, 502);
    assert.equal(cf.tunnels.size, 0, `no tunnel leaked after ${stage} failure`);
    assert.equal(cf.dns.size, 0);
  }
});

test("tunnel recovery: a headless host re-provisions with ONLY its environment key (same hostname)", async () => {
  const { register, call, cf } = setup();
  const t = await idp.token({ sub: "user_1", exp: Math.floor(clock / 1000) + 3600 });
  const reg = await register(t, "user_1");
  cf.tunnels.clear(); cf.dns.clear(); // the tunnel was deleted on Cloudflare's side
  const ch = await call("POST", `/v1/environments/${UUID}/recover-challenge`);
  const bad = await call("POST", `/v1/environments/${UUID}/recover`, { body: { nonce: ch.json.nonce, signature: envKey().sign(recoverMessage(UUID, ch.json.nonce)) } });
  assert.equal(bad.status, 401, "a different key cannot recover someone else's environment");
  const ch2 = await call("POST", `/v1/environments/${UUID}/recover-challenge`);
  const ok = await call("POST", `/v1/environments/${UUID}/recover`, { body: { nonce: ch2.json.nonce, signature: reg.key.sign(recoverMessage(UUID, ch2.json.nonce)) } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.hostname, reg.json.hostname, "hostname is stable across recovery");
  assert.equal(cf.tunnels.size, 1);
  assert.equal(cf.dns.size, 1);
});

test("revocation tears down the tunnel + DNS and blocks connect", async () => {
  const { register, call, cf } = setup();
  const t = await idp.token({ sub: "user_1", exp: Math.floor(clock / 1000) + 3600 });
  await register(t, "user_1");
  assert.equal((await call("DELETE", `/v1/environments/${UUID}`, { token: t })).status, 200);
  assert.equal(cf.tunnels.size, 0);
  assert.equal(cf.dns.size, 0);
  assert.equal((await call("POST", `/v1/environments/${UUID}/connect`, { token: t, body: { clientPublicKey: envKey().pub } })).status, 404);
  assert.equal((await call("GET", "/v1/environments", { token: t })).json.environments.length, 0);
});

test("cleanup: abandoned allocations are released (and recoverable); orphaned tunnels are swept; recent ones are not", async () => {
  const { register, app, cf, store, call } = setup();
  const t = await idp.token({ sub: "user_1", exp: Math.floor(clock / 1000) + 3600 });
  const reg = await register(t, "user_1");
  const orphan = await cf.createTunnel("melon-orphan-0000");          // crashed registration
  cf.tunnels.get(orphan.id)!.createdAt = clock - 2 * 3_600_000;
  clock += 40 * 86_400_000;                                           // 40 days pass, the host never came back
  const fresh = await cf.createTunnel("melon-inflight-0000");         // a registration in progress right now
  cf.tunnels.get(fresh.id)!.createdAt = clock - 60_000;
  const r = await app.cleanup();
  assert.equal(r.released.length, 1);
  assert.deepEqual(r.swept, [orphan.id]);
  assert.ok(cf.tunnels.has(fresh.id), "in-flight allocation preserved");
  assert.equal(cf.dns.size, 0);
  const row = (await store.getEnvironment(UUID))!;
  assert.equal(row.tunnelId, null);
  assert.equal(row.hostname, reg.json.hostname, "record kept so the host can recover the same hostname");
  const ch = await call("POST", `/v1/environments/${UUID}/recover-challenge`);
  const rec = await call("POST", `/v1/environments/${UUID}/recover`, { body: { nonce: ch.json.nonce, signature: reg.key.sign(recoverMessage(UUID, ch.json.nonce)) } });
  assert.equal(rec.status, 200);
  assert.equal(rec.json.hostname, reg.json.hostname);
  clock -= 40 * 86_400_000;
});

test("rate limiting protects registration and connect", async () => {
  const { call } = setup();
  const t = await idp.token({ sub: "user_9", exp: Math.floor(clock / 1000) + 3600 });
  let limited = false;
  for (let i = 0; i < 40; i++) if ((await call("POST", "/v1/environments/challenge", { token: t })).status === 429) { limited = true; break; }
  assert.ok(limited);
});
