/**
 * Vault v1 (docs/SYNC-E2E.md): records, opaque ids, envelopes, recovery and leases — behaviour, attacks a compromised
 * cloud could try, and the shared vectors (core/test/fixtures/vault-vectors.json) the Swift package must match.
 * `MELON_WRITE_VAULT_VECTORS=1` regenerates the vectors file.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { x25519FromPrivate, x25519Generate } from "../src/secure/noise.js";
import {
  anchorOf,
  authorityKey,
  checkRecordProof,
  continuesAnchor,
  deviceKeyStatement,
  recordProof,
  selfStatement,
  envelopeStatement,
  isSealed,
  leaseKey,
  newKeyring,
  opaqueId,
  openEnvelope,
  openLeaseUrls,
  openRecord,
  openRecovery,
  rotate,
  sealEnvelope,
  sealLeaseUrls,
  sealRecord,
  sealRecovery,
  recoveryKeyPair,
  withNewRecovery,
  accountAccessKey,
  accountProofMessage,
  openDeviceProfile,
  openJoinProfile,
  paddedLength,
  sealDeviceProfile,
  sealJoinProfile,
  type Keyring,
} from "../src/secure/vault.js";

const FIXTURE = new URL("./fixtures/vault-vectors.json", import.meta.url);

test("records: round trip, and anything a cloud could tamper with fails closed", () => {
  const k = newKeyring("acc_1", randomBytes(32));
  const data = { name: "Acme", folderPath: "/Users/me/acme", ssh: "devbox" };
  const s = sealRecord(k, "spaces", "sp1", data);
  assert.ok(isSealed(s));
  assert.ok(!JSON.stringify(s).includes("Acme") && !JSON.stringify(s).includes("acme"), "nothing readable");
  assert.deepEqual(openRecord(k, "spaces", "sp1", s), data);
  assert.equal(openRecord(k, "spaces", "sp2", s), null, "moved to another id");
  assert.equal(openRecord(k, "tabs", "sp1", s), null, "moved to another kind");
  assert.equal(openRecord(newKeyring("acc_1", randomBytes(32)), "spaces", "sp1", s), null, "another account key");
  const bad = { ...s, c: Buffer.from(s.c, "base64url").map((b, i) => (i === 0 ? b ^ 1 : b)).toString("base64url") };
  assert.equal(openRecord(k, "spaces", "sp1", bad), null, "tampered");
  assert.equal(openRecord(k, "spaces", "sp1", { ...s, e: 9 }), null, "unknown epoch");
  assert.equal(openRecord(k, "spaces", "sp1", { name: "plain" }), null, "not sealed");
});

test("rotation: new writes use the new epoch, old records still open, a removed device's old keyring can't read new ones", () => {
  const k1 = newKeyring("acc_1", randomBytes(32));
  const old = sealRecord(k1, "tabs", "t1", { url: "https://a" });
  const k2 = rotate(k1);
  const fresh = sealRecord(k2, "tabs", "t2", { url: "https://b" });
  assert.equal(fresh.e, 2);
  assert.deepEqual(openRecord(k2, "tabs", "t1", old), { url: "https://a" });
  assert.equal(openRecord(k1, "tabs", "t2", fresh), null, "the removed device only has epoch 1");
  assert.equal(opaqueId(k1, "history", "https://x"), opaqueId(k2, "history", "https://x"), "ids are stable across epochs");
});

test("opaque ids: stable per account, different per account and per kind, reveal nothing", () => {
  const k = newKeyring("acc_1", randomBytes(32));
  const a = opaqueId(k, "history", "https://bank.example/login");
  assert.equal(a, opaqueId(k, "history", "https://bank.example/login"));
  assert.notEqual(a, opaqueId(newKeyring("acc_1", randomBytes(32)), "history", "https://bank.example/login"));
  assert.notEqual(a, opaqueId(k, "prefs", "https://bank.example/login"));
  assert.match(a, /^[A-Za-z0-9_-]{32}$/);
});

test("envelopes: only the addressed device opens them, for that account, device and epoch", () => {
  const k = newKeyring("acc_1", randomBytes(32));
  const dev = x25519Generate();
  const sealed = sealEnvelope(k, "dev_phone", dev.publicKey);
  assert.deepEqual(openEnvelope(sealed, dev.privateKey, "acc_1", "dev_phone", 1), k);
  assert.equal(openEnvelope(sealed, x25519Generate().privateKey, "acc_1", "dev_phone", 1), null, "another device's key");
  assert.equal(openEnvelope(sealed, dev.privateKey, "acc_1", "dev_laptop", 1), null, "re-addressed to another device");
  assert.equal(openEnvelope(sealed, dev.privateKey, "acc_2", "dev_phone", 1), null, "another account");
  assert.equal(openEnvelope(sealed, dev.privateKey, "acc_1", "dev_phone", 2), null, "replayed into another epoch");
  assert.match(envelopeStatement("acc_1", "dev_phone", 1, sealed, "dev_desk"), /^melon-envelope\/1\n\{"accountId":"acc_1","deviceId":"dev_phone","epoch":1,"issuer":"dev_desk","sealedHash":"[A-Za-z0-9_-]{43}"\}$/);
});

test("recovery: only the recovery key opens it, yet any device can re-seal it (a removed device can't undo a rotation)", () => {
  const r = randomBytes(32);
  const k = newKeyring("acc_1", r);
  const box = sealRecovery(k);
  assert.deepEqual(openRecovery(box, r, "acc_1"), k);
  assert.equal(openRecovery(box, randomBytes(32), "acc_1"), null);
  assert.equal(openRecovery(box, r, "acc_2"), null);
  assert.equal(openRecovery({ ...box, e: 2 }, r, "acc_1"), null, "relabelled epoch");
  // After a rotation, a device re-seals for the new epoch with only what the keyring holds (no recovery key needed).
  const k2 = rotate(k);
  assert.deepEqual(openRecovery(sealRecovery(k2), r, "acc_1"), k2);
  // A new recovery key: a new epoch whose keyring names the new public key; the old words stop working for it.
  const r2 = randomBytes(32);
  const k3 = withNewRecovery(k2, r2);
  assert.equal(k3.epoch, 3);
  assert.deepEqual(openRecovery(sealRecovery(k3), r2, "acc_1"), k3);
  assert.equal(openRecovery(sealRecovery(k3), r, "acc_1"), null);
  assert.equal(recoveryKeyPair(r2).publicKey.toString("base64url"), k3.recoveryPublicKey);
});

test("leases: a server's own key hides its addresses; other servers' keys and generations don't open it", () => {
  const dk = randomBytes(32);
  const urls = [{ kind: "tunnel", url: "wss://a-b-c.trycloudflare.com" }];
  const key = leaseKey(dk, "ms2_aaaa");
  const box = sealLeaseUrls(key, "ms2_aaaa", 3, urls);
  assert.ok(!JSON.stringify(box).includes("trycloudflare"));
  assert.deepEqual(openLeaseUrls(key, "ms2_aaaa", 3, box), urls);
  assert.equal(openLeaseUrls(leaseKey(dk, "ms2_bbbb"), "ms2_aaaa", 3, box), null);
  assert.equal(openLeaseUrls(key, "ms2_aaaa", 4, box), null, "bound to its generation");
});

test("padding: sealed sizes fall in buckets; a padded record opens anywhere JSON does; huge records stay under the limit", () => {
  const k = newKeyring("acc_pad", randomBytes(32));
  const sizes = [1, 10, 200, 300].map((n) => Buffer.from(sealRecord(k, "tabs", "t", { url: "x".repeat(n) }).c, "base64url").length - 16);
  assert.deepEqual(sizes, [256, 256, 256, 512]);
  assert.equal(paddedLength(4097), 8192);
  assert.equal(paddedLength(47_999), 48_000);
  assert.equal(paddedLength(60_000), 60_000, "too big to pad: left as is");
  const data = { url: "https://example.com/é", title: "x".repeat(5000) };
  const rec = sealRecord(k, "tabs", "t", data);
  assert.equal(Buffer.from(rec.c, "base64url").length - 16, 8192);
  assert.deepEqual(openRecord(k, "tabs", "t", rec), data);
  // The largest record a client would push still fits Melon Cloud's 64 KB limit once padded and sealed.
  const big = sealRecord(k, "tabs", "t", { t: "y".repeat(46_000) });
  assert.ok(Buffer.byteLength(JSON.stringify(big)) <= 64 * 1024);
});

test("device profiles: sealed with the account key for the device list; HPKE to each device for a key request", () => {
  const k = newKeyring("acc_prof", randomBytes(32));
  const p = { name: "Alice's MacBook Pro", platform: "mac" };
  const sealed = sealDeviceProfile(k, "dev_a", p);
  assert.ok(!JSON.stringify(sealed).includes("Alice"));
  assert.deepEqual(openDeviceProfile(k, "dev_a", sealed), p);
  assert.equal(openDeviceProfile(k, "dev_b", sealed), null, "bound to its device");
  assert.equal(openRecord(k, "prefs", "dev_a", sealed), null, "not a record of a sync collection");
  assert.equal(openDeviceProfile(newKeyring("acc_prof", randomBytes(32)), "dev_a", sealed), null);
  // A rotated keyring still opens a profile sealed under the old epoch; a new one is sealed under the new epoch.
  const k2 = rotate(k);
  assert.deepEqual(openDeviceProfile(k2, "dev_a", sealed), p);
  assert.equal(sealDeviceProfile(k2, "dev_a", p).e, 2);

  const holder = x25519Generate();
  const j = sealJoinProfile(holder.publicKey, "acc_prof", "dev_new", "dev_holder", { name: "iPhone", platform: "ios" });
  assert.deepEqual(openJoinProfile(j, holder.privateKey, "acc_prof", "dev_new", "dev_holder"), { name: "iPhone", platform: "ios" });
  assert.equal(openJoinProfile(j, holder.privateKey, "acc_prof", "dev_new", "dev_other"), null, "bound to its recipient");
  assert.equal(openJoinProfile(j, holder.privateKey, "acc_prof", "dev_evil", "dev_holder"), null, "bound to its sender");
  assert.equal(openJoinProfile(j, x25519Generate().privateKey, "acc_prof", "dev_new", "dev_holder"), null);
  assert.equal(Buffer.from(j, "base64url").length, 32 + 256 + 16, "padded: the length doesn't tell the name's");
  // Names are cleaned on open: control characters out, bounded.
  const weird = sealJoinProfile(holder.publicKey, "a", "f", "t", { name: "Bad\u0007Name" + "x".repeat(200), platform: "MAC OS!" });
  const o = openJoinProfile(weird, holder.privateKey, "a", "f", "t")!;
  assert.equal(o.name.length, 80);
  assert.ok(!o.name.includes("\u0007"));
  assert.equal(o.platform, "");
});

// ── shared vectors ────────────────────────────────────────────────────────────────────────────────────

function makeVectors() {
  const b = (n: number, fill: number) => Buffer.alloc(n, fill);
  const recoveryKey = b(32, 8);
  const keyring: Keyring = { v: 1, epoch: 2, keys: { "1": b(32, 1).toString("base64url"), "2": b(32, 2).toString("base64url") }, idKey: b(32, 3).toString("base64url"), discoveryKey: b(32, 4).toString("base64url"), accountId: "acc_vectors", recoveryPublicKey: recoveryKeyPair(recoveryKey).publicKey.toString("base64url") };
  const recipient = x25519FromPrivate(b(32, 5));
  const records = [
    { collection: "spaces", id: "space-1", data: { name: "Acme", accent: "#2f7a4e", order: 0, folderPath: "/Users/me/acme" }, nonce: b(12, 6) },
    { collection: "tabs", id: "tab-1", data: { spaceId: "space-1", url: "https://example.com/é?q=1", title: "Example — “quotes”", pinned: false }, nonce: b(12, 7) },
  ].map((r) => ({ ...r, nonce: r.nonce.toString("base64url"), sealed: sealRecord(keyring, r.collection, r.id, r.data, r.nonce) }));
  const profile = { name: "Alice’s MacBook Pro", platform: "mac" };
  return {
    note: "Generated by core/test/vault.test.ts (MELON_WRITE_VAULT_VECTORS=1). Records, recovery and leases use fixed nonces: outputs must match byte for byte. The envelope, the recovery box and joinProfile use a random HPKE ephemeral: they must OPEN with recipientPrivateKey / recoveryKey; recovery.publicKey must match exactly. Records, deviceProfile and the lease box are padded (SYNC-E2E §2); legacyRecords were sealed before padding and must still open.",
    keyring,
    records,
    opaqueIds: [
      { collection: "history", naturalKey: "https://example.com/a?b=c", id: opaqueId(keyring, "history", "https://example.com/a?b=c") },
      { collection: "passwords", naturalKey: "default\nhttps://example.com\nme@example.com", id: opaqueId(keyring, "passwords", "default\nhttps://example.com\nme@example.com") },
    ],
    envelope: {
      deviceId: "dev_phone",
      recipientPrivateKey: recipient.privateKey.toString("base64url"),
      recipientPublicKey: recipient.publicKey.toString("base64url"),
      sealed: sealEnvelope(keyring, "dev_phone", recipient.publicKey),
    },
    recovery: { recoveryKey: recoveryKey.toString("base64url"), publicKey: keyring.recoveryPublicKey, box: sealRecovery(keyring) },
    accountAccess: { serverId: "ms2_vectorsvectorsvectorsvectors", epoch: 2, publicKey: accountAccessKey(keyring, "ms2_vectorsvectorsvectorsvectors")!.publicKey, epoch1PublicKey: accountAccessKey(keyring, "ms2_vectorsvectorsvectorsvectors", 1)!.publicKey },
    lease: { serverId: "ms2_vectorsvectorsvectorsvectors", generation: 7, urls: [{ kind: "tunnel", url: "wss://x-y.trycloudflare.com" }], nonce: b(12, 10).toString("base64url") },
    deviceProfile: { deviceId: "dev_mac", profile, nonce: b(12, 11).toString("base64url"), sealed: sealDeviceProfile(keyring, "dev_mac", profile, b(12, 11)) },
    joinProfile: {
      accountId: "acc_vectors",
      from: "dev_new",
      to: "dev_phone",
      recipientPrivateKey: recipient.privateKey.toString("base64url"),
      profile: { name: "iPad", platform: "ios" },
      sealed: sealJoinProfile(recipient.publicKey, "acc_vectors", "dev_new", "dev_phone", { name: "iPad", platform: "ios" }),
    },
    proofs: makeProofs(keyring, profile, b),
  };
}

/** The statements a key holder signs (§4a): deterministic. */
function makeProofs(keyring: Keyring, profile: { name: string; platform: string }, b: (n: number, fill: number) => Buffer) {
  const edPub = b(32, 12).toString("base64url");
  const encPub = b(32, 13).toString("base64url");
  const record = { collection: "tabs", id: "tab-1", hlc: "000001800000000-0001-dev_mac", data: { v: 2, e: 2, box: "AAAA" } };
  return {
    deviceKeyStatement: deviceKeyStatement("acc_vectors", "dev_mac", encPub),
    encPublicKey: encPub,
    authorityPublicKey: authorityKey(keyring)!.publicKey,
    selfStatement: selfStatement("acc_vectors", "dev_mac", 2, "c2VhbGVk"),
    selfSealed: "c2VhbGVk",
    record,
    recordProof: recordProof(keyring, record.collection, record.id, record.hlc, record.data),
    tombstoneProof: recordProof(keyring, record.collection, record.id, record.hlc, null),
    profileWithKeys: { edPub, encPub, nonce: b(12, 14).toString("base64url"), sealed: sealDeviceProfile(keyring, "dev_mac", { ...profile, edPub, encPub }, b(12, 14)) },
  };
}

test("continuity, proofs and authority: only a key holder can write them", () => {
  const k = newKeyring("acc_p", randomBytes(32));
  const k2 = rotate(k);
  const a = anchorOf(k);
  assert.ok(continuesAnchor(a, k) && continuesAnchor(a, k2), "a rotation continues the key");
  assert.ok(!continuesAnchor(a, newKeyring("acc_p", randomBytes(32))), "a new vault doesn't");
  assert.ok(!continuesAnchor(anchorOf(k2), k), "nor does a keyring that lost an epoch");
  const proof = recordProof(k, "tabs", "t", "h", null);
  assert.equal(checkRecordProof(k2, "tabs", "t", "h", null, proof), "ok");
  assert.equal(checkRecordProof(k, "tabs", "t", "h2", null, proof), "bad");
  assert.equal(checkRecordProof(k, "tabs", "t", "h", null, undefined), "none");
  assert.equal(checkRecordProof(k, "tabs", "t", "h", null, recordProof(k2, "tabs", "t", "h", null)), "none", "an epoch not held");
  assert.notEqual(authorityKey(k2)!.publicKey, authorityKey(k)!.publicKey);
});

test("shared vectors match (deterministic parts) and open (envelope)", () => {
  if (process.env.MELON_WRITE_VAULT_VECTORS) {
    const v = makeVectors() as ReturnType<typeof makeVectors> & { legacyRecords?: unknown };
    // Records sealed before padding (2026-11-23): kept so every reader keeps opening them.
    const prev = JSON.parse(readFileSync(FIXTURE, "utf8"));
    v.legacyRecords = prev.legacyRecords ?? prev.records;
    const lk = leaseKey(Buffer.from(v.keyring.discoveryKey, "base64url"), v.lease.serverId);
    (v.lease as Record<string, unknown>).leaseKey = lk.toString("base64url");
    (v.lease as Record<string, unknown>).box = sealLeaseUrls(lk, v.lease.serverId, v.lease.generation, v.lease.urls, Buffer.from(v.lease.nonce, "base64url"));
    writeFileSync(FIXTURE, JSON.stringify(v, null, 1) + "\n");
  }
  const v = JSON.parse(readFileSync(FIXTURE, "utf8"));
  const k = v.keyring as Keyring;
  for (const r of v.records) {
    assert.deepEqual(sealRecord(k, r.collection, r.id, r.data, Buffer.from(r.nonce, "base64url")), r.sealed, `${r.collection}/${r.id}`);
    assert.deepEqual(openRecord(k, r.collection, r.id, r.sealed), r.data);
  }
  for (const r of v.legacyRecords) assert.deepEqual(openRecord(k, r.collection, r.id, r.sealed), r.data, `legacy ${r.collection}/${r.id}`);
  assert.deepEqual(v.proofs, makeProofs(k, v.deviceProfile.profile, (n, fill) => Buffer.alloc(n, fill)));
  assert.deepEqual(sealDeviceProfile(k, v.deviceProfile.deviceId, v.deviceProfile.profile, Buffer.from(v.deviceProfile.nonce, "base64url")), v.deviceProfile.sealed);
  assert.deepEqual(openDeviceProfile(k, v.deviceProfile.deviceId, v.deviceProfile.sealed), v.deviceProfile.profile);
  const jp = v.joinProfile;
  assert.deepEqual(openJoinProfile(jp.sealed, Buffer.from(jp.recipientPrivateKey, "base64url"), jp.accountId, jp.from, jp.to), jp.profile);
  for (const o of v.opaqueIds) assert.equal(opaqueId(k, o.collection, o.naturalKey), o.id);
  assert.deepEqual(openEnvelope(v.envelope.sealed, Buffer.from(v.envelope.recipientPrivateKey, "base64url"), k.accountId, v.envelope.deviceId, k.epoch), k);
  assert.equal(recoveryKeyPair(Buffer.from(v.recovery.recoveryKey, "base64url")).publicKey.toString("base64url"), v.recovery.publicKey);
  assert.deepEqual(openRecovery(v.recovery.box, Buffer.from(v.recovery.recoveryKey, "base64url"), k.accountId), k);
  const lk = leaseKey(Buffer.from(k.discoveryKey, "base64url"), v.lease.serverId);
  assert.equal(lk.toString("base64url"), v.lease.leaseKey);
  assert.deepEqual(sealLeaseUrls(lk, v.lease.serverId, v.lease.generation, v.lease.urls, Buffer.from(v.lease.nonce, "base64url")), v.lease.box);
  assert.equal(accountAccessKey(k, v.accountAccess.serverId)!.publicKey, v.accountAccess.publicKey);
  assert.equal(accountAccessKey(k, v.accountAccess.serverId, 1)!.publicKey, v.accountAccess.epoch1PublicKey);
});

test("sealed leases: the cloud gets no addresses, a device with the key gets a lease that verifies; a forged box doesn't", async () => {
  const { generateEd25519, signMessage } = await import("../src/remote/crypto.js");
  const { signLease, sealLease, openSealedLease, checkLease } = await import("../src/remote/endpoint.js");
  const { serverIdOf } = await import("../src/secure/session.js");
  const ed = generateEd25519();
  const sid = serverIdOf(ed.publicKey);
  const sign = (m: string) => signMessage(ed.privateKeyPem, m);
  const key = leaseKey(randomBytes(32), sid);
  const plain = signLease(sign, sid, 5, [{ kind: "tunnel", url: "wss://p-q.trycloudflare.com" }]);
  const sealed = sealLease(sign, plain, key);
  assert.ok(!JSON.stringify(sealed).includes("trycloudflare"));
  const opened = openSealedLease(sealed, key)!;
  assert.deepEqual(opened.urls, plain.urls);
  assert.deepEqual(checkLease(opened, ed.publicKey, undefined, Date.now(), key), { ok: true });
  assert.equal(checkLease(opened, ed.publicKey).ok, false, "a sealed lease never verifies without the key");
  assert.equal(openSealedLease(sealed, randomBytes(32)), null, "another key");
  // A cloud swapping in its own box (without the key) can't produce one that opens.
  const evil = { ...sealed, box: sealLeaseUrls(randomBytes(32), sid, 5, [{ kind: "tunnel", url: "wss://evil.trycloudflare.com" }]) };
  assert.equal(openSealedLease(evil, key), null);
  // Forged urls next to a genuine box: refused, the urls must be exactly what the box opens to.
  assert.equal(checkLease({ ...sealed, urls: [{ kind: "tunnel", url: "wss://evil.trycloudflare.com" }] }, ed.publicKey, undefined, Date.now(), key).ok, false);
});

test("sealed leases carry the server's name: only a device with the key reads it; bare-list boxes still open", async () => {
  const { generateEd25519, signMessage } = await import("../src/remote/crypto.js");
  const { signLease, sealLease, openSealedLease, checkLease, sealedLeaseName, LEASE_NAME_MAX } = await import("../src/remote/endpoint.js");
  const { serverIdOf } = await import("../src/secure/session.js");
  const ed = generateEd25519();
  const sid = serverIdOf(ed.publicKey);
  const sign = (m: string) => signMessage(ed.privateKeyPem, m);
  const key = leaseKey(randomBytes(32), sid);
  const plain = signLease(sign, sid, 7, [{ kind: "tunnel", url: "wss://n-m.trycloudflare.com" }]);
  const sealed = sealLease(sign, plain, key, "ns528943.ip-198-27-65.net");
  assert.ok(!JSON.stringify(sealed).includes("ns528943"), "the cloud doesn't see the name");
  assert.equal(sealedLeaseName(sealed, key), "ns528943.ip-198-27-65.net");
  assert.equal(sealedLeaseName(sealed, randomBytes(32)), null);
  assert.equal(sealedLeaseName(sealed, null), null);
  // The addresses open and verify as before (the name is inside the signed box).
  const opened = openSealedLease(sealed, key)!;
  assert.deepEqual(opened.urls, plain.urls);
  assert.deepEqual(checkLease(opened, ed.publicKey, undefined, Date.now(), key), { ok: true });
  // A box from an older server (bare address list): addresses open, no name.
  const legacy = sealLease(sign, plain, key);
  assert.deepEqual(openLeaseUrls(key, sid, 7, legacy.box!), plain.urls);
  assert.equal(sealedLeaseName(legacy, key), null);
  assert.deepEqual(openSealedLease(legacy, key)!.urls, plain.urls);
  // Names are cleaned: control characters dropped, trimmed, capped.
  assert.equal(sealedLeaseName(sealLease(sign, plain, key, ` a\u0007b${"x".repeat(200)} `), key)!.length, LEASE_NAME_MAX);
  assert.equal(sealedLeaseName(sealLease(sign, plain, key, "   "), key), null);
  // A box of 2026-11-21 (`{urls, spaces}`): addresses open, no name.
  const old = { ...sealed, box: sealLeaseUrls(key, sid, 7, { urls: plain.urls, spaces: ["s"] }) };
  assert.deepEqual(openSealedLease(old, key)!.urls, plain.urls);
  assert.equal(sealedLeaseName(old, key), null);
});

test("account access key: every device derives the same key per server and epoch; a removed device can't derive the next one", async () => {
  const { verifyMessage } = await import("../src/remote/crypto.js");
  const k = newKeyring("acc_1", randomBytes(32));
  const a = accountAccessKey(k, "ms2_a")!;
  assert.equal(a.publicKey, accountAccessKey(JSON.parse(JSON.stringify(k)), "ms2_a")!.publicKey, "deterministic");
  assert.notEqual(a.publicKey, accountAccessKey(k, "ms2_b")!.publicKey, "per server");
  const h2 = randomBytes(32);
  const sig = a.sign(accountProofMessage(h2, "devKey"));
  assert.ok(verifyMessage(a.publicKey, accountProofMessage(h2, "devKey"), sig));
  assert.ok(!verifyMessage(a.publicKey, accountProofMessage(h2, "otherDev"), sig), "bound to the device key");
  assert.ok(!verifyMessage(a.publicKey, accountProofMessage(randomBytes(32), "devKey"), sig), "bound to the handshake");
  const k2 = rotate(k);
  assert.notEqual(accountAccessKey(k2, "ms2_a")!.publicKey, a.publicKey, "a new epoch, a new key");
  assert.equal(accountAccessKey(k, "ms2_a", 2), null, "the old keyring can't derive epoch 2");
});
