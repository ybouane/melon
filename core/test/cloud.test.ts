/**
 * Melon Cloud client of the Core, without a service: configuration gating, the build proof and clock-skew handling, the
 * single refresh on a 401, recovery words (shared vectors with the Swift package), the hybrid logical clock, the vault's
 * decisions, the RPC surface and its capability gating.
 */
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventBus } from "../src/bus.js";
import { eventAllowed, isAllowed } from "../src/capabilities.js";
import { parseRecoveryWords, recoveryWords, RecoveryWordsError } from "../src/cloud/bip39.js";
import { CloudClient } from "../src/cloud/client.js";
import { normalizeBaseUrl, resolveCloudConfig } from "../src/cloud/config.js";
import { CloudError } from "../src/cloud/errors.js";
import { hlcDevice, observe, tick } from "../src/cloud/hlc.js";
import { CloudAccount } from "../src/cloud/account.js";
import { CloudStore } from "../src/cloud/store.js";
import { decide, deviceWords, vaultWords, opensExistingData, rotationTargets, shouldRequest, verifiedHolders, type VaultHolder } from "../src/cloud/vault.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { cloudModule } from "../src/modules/cloud.js";
import { secretsModule } from "../src/modules/secrets.js";
import { loadOrCreateDevice } from "../src/remote/device.js";
import { SpaceStore } from "../src/store/spaceStore.js";
import { envelopeStatement, newKeyring, sealEnvelope, sealRecord } from "../src/secure/vault.js";
import { displayFingerprint } from "../src/secure/session.js";

delete process.env.MELON_SOCK;
delete process.env.MELON_SECRET_KEY;
const tmp = () => mkdtempSync(join(tmpdir(), "melon-cloud-unit-"));

test("without configuration every cloud feature is off and nothing touches the network", async () => {
  assert.equal(resolveCloudConfig({}), null);
  assert.equal(resolveCloudConfig({ MELON_CLOUD_URL: "https://cloud.example" }), null, "a URL alone isn't a build");
  assert.equal(resolveCloudConfig({ MELON_CLOUD_BUILD_KEY: "k".repeat(40), MELON_CLOUD_VERSION: "1.0.0" }), null, "a key alone has nowhere to go");
  assert.equal(resolveCloudConfig({ MELON_CLOUD_URL: "http://cloud.example", MELON_CLOUD_BUILD_KEY: "k".repeat(40), MELON_CLOUD_VERSION: "1.0.0" }), null, "plain http only to loopback");
  assert.equal(resolveCloudConfig({ MELON_CLOUD_URL: "https://cloud.example", MELON_CLOUD_BUILD_KEY: "short", MELON_CLOUD_VERSION: "1.0.0" }), null);
  assert.deepEqual(resolveCloudConfig({ MELON_CLOUD_URL: "https://cloud.example/x", MELON_CLOUD_BUILD_KEY: "k".repeat(40), MELON_CLOUD_VERSION: "1.0.0" }), {
    baseUrl: "https://cloud.example",
    build: { version: "1.0.0", key: "k".repeat(40) },
    appName: "Melon",
  });
  assert.ok(resolveCloudConfig({ MELON_CLOUD_URL: "http://127.0.0.1:8787", MELON_CLOUD_ALLOW_UNSIGNED: "1" }), "a local melon-cloud may allow unsigned clients");
  assert.equal(resolveCloudConfig({ MELON_CLOUD_URL: "https://cloud.example", MELON_CLOUD_ALLOW_UNSIGNED: "1" }), null, "never unsigned against a remote host");
  assert.equal(normalizeBaseUrl("ftp://x"), null);

  let calls = 0;
  const c = new CloudClient({ config: () => null, fetch: (async () => (calls++, new Response("{}"))) as typeof fetch });
  await assert.rejects(() => c.json("GET", "/v1/health"), (e: CloudError) => e.cloudCode === "not_configured" && e.code === "unavailable");
  assert.equal(calls, 0);

  // The module answers, and every other call says so, without a network.
  const home = tmp();
  try {
    const ctx = createContext(loadConfig({ ...process.env, MELON_HOME: home }), new EventBus(), new SpaceStore(loadConfig({ ...process.env, MELON_HOME: home })));
    const m = cloudModule(ctx, { service: { client: { config: () => null, fetch: (async () => (calls++, new Response("{}"))) as typeof fetch } } });
    const h = m.handlers as unknown as Record<string, (p: unknown) => Promise<any>>;
    assert.equal((await h["cloud.status"]!({})).configured, false);
    await assert.rejects(() => h["cloud.signIn.start"]!({ email: "a@b.co" }), (e: { code?: string }) => e.code === "unavailable");
    await assert.rejects(() => h["cloud.snapshot"]!({ spaces: {} }), (e: { code?: string }) => e.code === "unavailable");
    assert.equal(calls, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("requests carry the build proof; a clock_skew refusal teaches the client the service's clock and the call is repeated", async () => {
  const key = "secret-build-key-0123456789abcdef0123";
  const seen: { path: string; ts: number; sig: string; method: string; auth?: string }[] = [];
  let skewed = true;
  const server = Date.now() + 3_600_000; // the service thinks it's an hour later
  const f = (async (url: URL | string, init: RequestInit) => {
    const u = new URL(url);
    const h = init.headers as Record<string, string>;
    const ts = Number(h["x-melon-timestamp"]);
    seen.push({ path: u.pathname, ts, sig: h["x-melon-signature"]!, method: init.method!, auth: h.authorization });
    const want = createHmac("sha256", key).update(`1.2.3\n${h["x-melon-timestamp"]}\n${init.method}\n${u.pathname}`).digest("hex");
    assert.equal(h["x-melon-signature"], want);
    assert.equal(h["x-melon-version"], "1.2.3");
    if (Math.abs(ts * 1000 - server) > 300_000 && skewed) {
      return new Response(JSON.stringify({ error: { code: "clock_skew", message: "clock" } }), { status: 403, headers: { date: new Date(server).toUTCString() } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
  const c = new CloudClient({ config: () => ({ baseUrl: "https://cloud.example", build: { version: "1.2.3", key }, appName: "Melon" }), fetch: f });
  const r = await c.json<{ ok: boolean }>("GET", "/v1/sync/pull?cursor=1");
  assert.equal(r.ok, true);
  assert.equal(seen.length, 2, "one refusal, one repeat");
  assert.equal(seen[0]!.path, "/v1/sync/pull", "the query string isn't signed");
  assert.ok(Math.abs(seen[1]!.ts * 1000 - server) < 5000, "the repeat is stamped with the service's time");
  skewed = false;
  // A build refusal is never mistaken for a bad token.
  const g = new CloudClient({ config: () => ({ baseUrl: "https://cloud.example", build: { version: "1.2.3", key }, appName: "Melon" }), fetch: (async () => new Response(JSON.stringify({ error: { code: "unsupported_version", message: "update" } }), { status: 426 })) as typeof fetch });
  await assert.rejects(() => g.json("POST", "/v1/auth/start", { body: {} }), (e: CloudError) => e.isBuildRefusal && e.code === "version_mismatch");
  // Unreachable → offline; a rate limit carries Retry-After.
  const off = new CloudClient({ config: () => ({ baseUrl: "https://cloud.example", build: { version: "1", key }, appName: "Melon" }), fetch: (async () => { throw new TypeError("fetch failed"); }) as typeof fetch });
  await assert.rejects(() => off.json("GET", "/v1/health"), (e: CloudError) => e.isOffline);
  const rl = new CloudClient({ config: () => ({ baseUrl: "https://cloud.example", build: { version: "1", key }, appName: "Melon" }), fetch: (async () => new Response("{}", { status: 429, headers: { "retry-after": "7" } })) as typeof fetch });
  await assert.rejects(() => rl.json("POST", "/v1/auth/start", { body: {} }), (e: CloudError) => e.code === "rate_limited" && e.retryAfterMs === 7000 && e.retryable);
});

test("a 401 refreshes the token once and repeats the call; a revoked refresh token signs the device out; sessions live in the secrets store", async () => {
  const home = tmp();
  try {
    const store = new CloudStore(home);
    let access = "tok-1";
    const refreshes: string[] = [];
    let revoke = false;
    const f = (async (url: URL | string, init: RequestInit) => {
      const p = new URL(url).pathname;
      const h = init.headers as Record<string, string>;
      if (p === "/v1/auth/refresh") {
        refreshes.push(JSON.parse(String(init.body)).refreshToken);
        if (revoke) return new Response(JSON.stringify({ error: { code: "token_reused", message: "x" } }), { status: 401 });
        access = `tok-${refreshes.length + 1}`;
        return new Response(JSON.stringify({ accessToken: access, refreshToken: `ref-${refreshes.length + 1}`, expiresIn: 3600, account: { id: "acc_1", email: "a@b.co" }, deviceId: "dev_1" }));
      }
      if (h.authorization !== `Bearer ${access}`) return new Response(JSON.stringify({ error: { code: "invalid_token", message: "bad" } }), { status: 401 });
      return new Response(JSON.stringify({ account: { id: "acc_1", email: "a@b.co" }, devices: [] }));
    }) as typeof fetch;
    const client = new CloudClient({ config: () => ({ baseUrl: "https://cloud.example", build: { version: "1", key: "k".repeat(40) }, appName: "Melon" }), fetch: f });
    store.saveSession({ accessToken: "stale", refreshToken: "ref-1", expiresAt: Date.now() + 3_600_000, accountId: "acc_1", email: "a@b.co", deviceId: "dev_1" });
    assert.ok(!readFileSync(join(home, "secrets.json"), "utf8").includes("ref-1"), "tokens are encrypted at rest");
    const account = new CloudAccount(client, store);
    assert.equal(account.phase, "signedIn");
    await account.info();
    assert.deepEqual(refreshes, ["ref-1"], "one refresh");
    assert.equal(store.session()!.refreshToken, "ref-2", "the rotated refresh token is persisted");
    revoke = true;
    access = "other";
    await assert.rejects(() => account.info(), (e: CloudError) => e.status === 401);
    assert.equal(account.session, null, "a refresh token the service refused ends the session");
    assert.equal(store.session(), null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("recovery words: BIP-39 vectors shared with the Swift package; typing is forgiving, mistakes are named", () => {
  const vectors = JSON.parse(readFileSync(new URL("./fixtures/bip39-vectors.json", import.meta.url), "utf8")) as { entropy: string; words: string }[];
  assert.equal(vectors.length, 8);
  for (const v of vectors) {
    assert.equal(recoveryWords(Buffer.from(v.entropy, "hex")).join(" "), v.words);
    assert.equal(parseRecoveryWords(v.words).toString("hex"), v.entropy);
  }
  const w = vectors[4]!.words.split(" ");
  assert.equal(parseRecoveryWords(w.map((x) => x.toUpperCase()).join("\n  ")).toString("hex"), vectors[4]!.entropy);
  assert.equal(parseRecoveryWords(w.map((x) => x.slice(0, 4)).join(" ")).toString("hex"), vectors[4]!.entropy, "first four letters identify a word");
  assert.throws(() => parseRecoveryWords(w.slice(1).join(" ")), (e: RecoveryWordsError) => e.kind === "wrongCount");
  assert.throws(() => parseRecoveryWords([...w.slice(0, 23), "zzzz"].join(" ")), (e: RecoveryWordsError) => e.kind === "unknownWord");
  const swapped = [...w];
  [swapped[0], swapped[1]] = [swapped[1]!, swapped[0]!];
  assert.throws(() => parseRecoveryWords(swapped.join(" ")), (e: RecoveryWordsError) => e.kind === "badChecksum");
});

test("hybrid logical clock: string-ordered, monotonic, ahead of anything observed", () => {
  const s = { clockMs: 0, clockCounter: 0 };
  const a = tick(s, "dev_a", 1_000);
  const b = tick(s, "dev_a", 1_000);
  const c = tick(s, "dev_a", 999);
  assert.ok(a < b && b < c);
  assert.equal(a, "000000000001000-0000-dev_a");
  observe(s, "000000000009999-0007-dev_b");
  const d = tick(s, "dev_a", 2_000);
  assert.ok(d > "000000000009999-0007-dev_b", "the next write sorts after what was seen");
  assert.equal(hlcDevice(d), "dev_a");
  assert.equal(hlcDevice("000000000000001-0000-dev_-x-y"), "dev_-x-y");
});

test("vault decisions: create / ready / open / request, request cadence, existing-data check, verified holders, rotation targets", () => {
  const k = newKeyring("acc_1", randomBytes(32));
  const env = { epoch: 1, sealed: "AAAA", issuer: "dev_a", sig: "s" };
  const info = { epoch: 1, envelope: env, hasRecovery: true, requests: [], holders: [] };
  assert.equal(decide({ ...info, epoch: null, envelope: null }, null, null).kind, "create");
  assert.equal(decide({ ...info, envelope: null }, k, null).kind, "request");
  assert.equal(decide({ ...info, epoch: 2 }, k, null).kind, "request", "an envelope of an older epoch isn't this device's");
  assert.equal(decide(info, null, null).kind, "open");
  assert.equal(decide(info, k, "different").kind, "open", "a replaced envelope at the same epoch is opened again");
  assert.equal(shouldRequest(null, false), true);
  assert.equal(shouldRequest(Date.now() - 60_000, false), false, "a request is pending");
  assert.equal(shouldRequest(Date.now() - 20 * 60_000, false), true, "expired: ask again");
  assert.equal(shouldRequest(null, true), false, "never after a decline");

  const rec = { collection: "tabs", id: "t1", data: sealRecord(k, "tabs", "t1", { url: "x" }) };
  assert.equal(opensExistingData(k, [rec]), true);
  assert.equal(opensExistingData(newKeyring("acc_1", randomBytes(32)), [rec]), false, "a keyring that opens nothing is refused");
  assert.equal(opensExistingData(k, [{ collection: "tabs", id: "t2", data: null }]), null, "only tombstones: look further");
  assert.equal(opensExistingData(k, [{ ...rec, id: "moved" }]), false, "a record moved to another id doesn't open");

  // verified holders: only envelopes issued by a trusted device with a valid signature count
  const a = loadOrCreateDevice(tmp(), "a");
  const x = loadOrCreateDevice(tmp(), "x");
  const mk = (issuer: { id: string; sign(m: string): string }, deviceId: string, forged = false): VaultHolder => {
    const sealed = sealEnvelope(k, deviceId, Buffer.from(x.encPublicKey, "base64url"));
    const sig = issuer.sign(envelopeStatement("acc_1", deviceId, 1, sealed, issuer.id));
    const hash = Buffer.from(sealed, "base64url");
    return { deviceId, epoch: 1, issuer: issuer.id, sig: forged ? "AAAA" : sig, sealedHash: require_sha(hash) };
  };
  const keys = { dev_a: a.publicKey, dev_x: x.publicKey };
  const ia = { id: "dev_a", sign: (m: string) => a.sign(m) };
  const trusted = verifiedHolders([mk(ia, "dev_b"), mk(ia, "dev_c", true), mk({ id: "dev_z", sign: (m) => x.sign(m) }, "dev_d")], new Set(), "dev_a", "acc_1", keys);
  assert.deepEqual([...trusted].sort(), ["dev_a", "dev_b"], "a forged signature and an untrusted issuer give nothing");
  assert.ok(!verifiedHolders([mk(ia, "dev_b")], new Set(), "dev_a", "acc_1", keys, "dev_b").has("dev_b"), "the removed device is never a target");
  const devices = [
    { id: "dev_a", encPublicKey: "e1" },
    { id: "dev_b", encPublicKey: "e2" },
    { id: "dev_c", encPublicKey: "e3" },
    { id: "dev_d" },
  ];
  const sure: Record<string, string> = { dev_b: "sure-b", dev_c: "e3", dev_x: "ex" };
  const targets = (holders: string[]) => rotationTargets(devices, new Set(holders), { id: "dev_a", enc: "mine" }, (d) => sure[d.id] ?? null, "dev_x");
  assert.deepEqual(targets(["dev_b"]), { dev_a: "mine", dev_b: "sure-b" }, "the key known for sure, never the listed one; a device that never got the key isn't given it");
  assert.deepEqual(targets(["dev_b", "dev_d", "dev_x"]), { dev_a: "mine", dev_b: "sure-b" }, "nothing for a key nobody vouched for, nor the removed device");

  const words = vaultWords(a.publicKey, a.encPublicKey);
  assert.match(words, /^[A-Z2-7]{4} [A-Z2-7]{4} [A-Z2-7]{4}$/);
  assert.notEqual(words, vaultWords(a.publicKey, x.encPublicKey), "a swapped encryption key changes the words");
  assert.notEqual(words, vaultWords(x.publicKey, a.encPublicKey));

  assert.match(deviceWords(a.publicKey), /^[A-Z2-7]{4} [A-Z2-7]{4} [A-Z2-7]{4}$/);
  assert.equal(deviceWords(a.publicKey), displayFingerprint(a.publicKey).split("-").slice(0, 3).join(" ").toUpperCase());
});
import { createHash } from "node:crypto";
const require_sha = (b: Buffer): string => createHash("sha256").update(b).digest("base64url");

test("capability gating: only the shell and the settings origin may call cloud.*; its events stay with the shell", () => {
  for (const m of ["cloud.status", "cloud.signIn.verify", "cloud.vault.recover", "cloud.snapshot", "cloud.sync.pause"]) {
    assert.equal(isAllowed(null, m), true, `${m} for the shell`);
    assert.equal(isAllowed("settings", m), true, `${m} for settings`);
    for (const tool of ["terminal", "editor", "files", "git", "agents", "notes", "browser", "logs", "somethingnew"]) assert.equal(isAllowed(tool, m), false, `${m} for ${tool}`);
  }
  assert.equal(isAllowed("settings", "fs.read"), false, "settings gets nothing else");
  for (const ev of ["cloud.remote", "cloud.status"]) {
    assert.equal(eventAllowed(null, ev), true);
    assert.equal(eventAllowed("settings", ev), false);
    assert.equal(eventAllowed("agents", ev), false);
  }
});

test("melon.* secrets (device keys, cloud session, account key) can't be read over RPC", async () => {
  const home = tmp();
  try {
    const cfg = loadConfig({ ...process.env, MELON_HOME: home });
    const ctx = createContext(cfg, new EventBus(), new SpaceStore(cfg));
    const store = new CloudStore(home);
    store.saveSession({ accessToken: "a", refreshToken: "r", expiresAt: 1, accountId: "acc_1", email: "e@x.co", deviceId: "d" });
    const h = secretsModule(ctx).handlers as unknown as Record<string, (p: unknown) => any>;
    assert.deepEqual(h["secrets.get"]!({ name: "melon.cloud.session" }), { value: null });
    assert.ok(!(h["secrets.list"]!({}) as { names: string[] }).names.includes("melon.cloud.session"));
    assert.ok(store.session(), "still readable by the Core itself");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("module surface: every method is declared, sign-in input is validated, snapshots are ignored until ready", async () => {
  const home = tmp();
  try {
    const cfg = loadConfig({ ...process.env, MELON_HOME: home });
    const bus = new EventBus();
    const events: string[] = [];
    bus.subscribe((e) => events.push(e));
    const ctx = createContext(cfg, bus, new SpaceStore(cfg));
    let calls = 0;
    const fetchStub = (async () => (calls++, new Response(JSON.stringify({ challengeId: "c1" })))) as typeof fetch;
    const m = cloudModule(ctx, { service: { client: { config: () => ({ baseUrl: "https://cloud.example", build: { version: "1", key: "k".repeat(40) }, appName: "Melon" }), fetch: fetchStub } } });
    const names = Object.keys(m.handlers).sort();
    for (const n of ["cloud.status", "cloud.signIn.start", "cloud.signIn.verify", "cloud.signOut", "cloud.devices", "cloud.removeDevice", "cloud.deleteAccount", "cloud.approveDevice", "cloud.vault.state", "cloud.vault.recover", "cloud.snapshot", "cloud.sync.status", "cloud.sync.pause"]) {
      assert.ok(names.includes(n), n);
    }
    const h = m.handlers as unknown as Record<string, (p: unknown) => Promise<any>>;
    await assert.rejects(() => h["cloud.signIn.start"]!({ email: "nope" }), (e: { code?: string }) => e.code === "invalid_params");
    assert.equal(calls, 0, "bad input never reaches the network");
    assert.deepEqual(await h["cloud.signIn.start"]!({ email: " Ada@Example.com " }), { email: "ada@example.com" });
    assert.equal((await h["cloud.status"]!({})).phase, "awaitingCode");
    await assert.rejects(() => h["cloud.signIn.verify"]!({ code: "12" }), /6 digits/);
    // Without a session nothing is diffed: a snapshot isn't queued.
    assert.deepEqual(await h["cloud.snapshot"]!({ ready: false }), { queued: false, ignored: "not ready" });
    assert.deepEqual(await h["cloud.snapshot"]!({ spaces: {} }), { queued: false, ignored: "not ready" });
    assert.equal((await h["cloud.sync.status"]!({})).state, "off");
    m.dispose?.();
    assert.ok(!events.includes("cloud.remote"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
