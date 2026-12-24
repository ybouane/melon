/**
 * Account access (docs/ACCOUNT-ACCESS.md): every device of the account (it holds the keyring) may open the Spaces a
 * server's account access lists, by proving the account access key in the handshake. Covers admission by proof, wrong and
 * stale epochs, re-keying after a device left the account, narrow-only changes by non-credential devices, turning a Space
 * off (account/grant rows revoked, ssh rows kept), SSH enrollment that never expires, the v4 → v5 migration, and an
 * end-to-end run with two Cores (the server applies the setting as credential holder; a fresh device that only has the
 * keyring finds the server through the cloud and opens the Space with no grant).
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { RpcError, Scope } from "@melon/rpc-protocol";
import type { Space } from "@melon/types";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext, type CoreContext } from "../src/ctx.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";
import { RemoteRuntime } from "../src/remote/runtime.js";
import { EnvironmentSupervisor } from "../src/remote/supervisor.js";
import { loadOrCreateDevice, type DeviceIdentity } from "../src/remote/device.js";
import { EnvironmentClient } from "../src/remote/connection.js";
import { AuditLog } from "../src/remote/audit.js";
import { ACCOUNT_DEVICE_SCOPES, DEFAULT_DEVICE_SCOPES, DeviceAuthority } from "../src/remote/authority.js";
import { openDb, openSqlite } from "../src/remote/db.js";
import { updateEndpoint } from "../src/remote/endpoint.js";
import { generateEd25519 } from "../src/remote/crypto.js";
import { accountAccessKey, accountAccessSeed, newKeyring, rotate, type Keyring } from "../src/secure/vault.js";

let ctx: CoreContext;
let runtime: RemoteRuntime;
let router: Router;
let base: string;
let A: Space;
let B: Space;
let keyring: Keyring;

const sid = () => runtime.identity.serverId;
const pin = () => ({ serverId: sid(), edPub: runtime.identity.file.publicKey });
const resetLimits = () => {
  for (const ip of ["127.0.0.1", "::ffff:127.0.0.1", "::1"]) runtime.authority.unknownLimiter.reset(ip);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean | Promise<boolean>, ms = 6000, what = "condition"): Promise<void> => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
};
const newDevice = async (label: string) => loadOrCreateDevice(await mkdtemp(join(tmpdir(), `melon-acct-${label}-`)), label);
const keyFor = (k: Keyring, epoch?: number) => {
  const a = accountAccessKey(k, sid(), epoch)!;
  return { epoch: a.epoch, sign: (m: Buffer) => a.sign(m) };
};
async function connect(dev: DeviceIdentity, account?: { epoch: number; sign(m: Buffer): string }): Promise<EnvironmentClient> {
  resetLimits();
  const c = new EnvironmentClient({ target: { baseUrl: base }, pin: pin(), device: dev, ...(account ? { account } : {}) });
  await c.connect();
  return c;
}
const reason = async (p: Promise<unknown>): Promise<string | undefined> => {
  try {
    await p;
    return "connected";
  } catch (e) {
    return ((e as RpcError).details?.reason as string | undefined) ?? (e as Error).message;
  }
};
const rowOf = (edPub: string) => runtime.authority.list().find((d) => d.publicKey === edPub)!;
const setAccess = (k: Keyring, spaces: string[]) =>
  runtime.authority.setAccountAccess({ epoch: k.epoch, accessPub: accountAccessKey(k, sid())!.publicKey, spaces }, { kind: "local" });

before(async () => {
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-acct-server-"));
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  runtime = new RemoteRuntime(ctx, "9.9.9-test");
  router = new Router(buildModules(ctx, { runtime, client: null }));
  runtime.attachRouter(router);
  const s = await runtime.listen({ host: "127.0.0.1", port: 0 });
  await router.init();
  s.setReady();
  base = `ws://127.0.0.1:${s.port}`;
  const repoA = await mkdtemp(join(tmpdir(), "melon-acct-a-"));
  const repoB = await mkdtemp(join(tmpdir(), "melon-acct-b-"));
  await writeFile(join(repoA, "a.txt"), "in A\n");
  A = await router.dispatch("spaces.create", { name: "A", folder: { path: repoA } });
  B = await router.dispatch("spaces.create", { name: "B", folder: { path: repoB } });
  keyring = newKeyring("acc_test", randomBytes(32));
});
after(async () => {
  await runtime.dispose();
  await router.dispose();
});

test("admission by proof: an unknown device holding the keyring gets an account row for the listed Spaces, no admin", async () => {
  setAccess(keyring, [A.id]);
  const dev = await newDevice("phone");
  const c = await connect(dev, keyFor(keyring));
  try {
    const row = rowOf(dev.publicKey);
    assert.equal(row.basis, "account");
    assert.equal(row.accountEpoch, keyring.epoch);
    assert.deepEqual(row.spaces, [A.id]);
    for (const s of ["admin", "secrets", "ports", "devices", "*"] as Scope[]) assert.ok(!row.scopes.includes(s), s);
    assert.deepEqual(ACCOUNT_DEVICE_SCOPES.includes("devices"), false);
    // It works in its Space, not in the other one.
    const got = await c.call<{ content: string }>("fs.read", { spaceId: A.id, path: "a.txt" });
    assert.equal(got.content, "in A\n");
    await assert.rejects(c.call("fs.tree", { spaceId: B.id, dir: "" }), (e: RpcError) => e.code === "permission_denied");
    const g = await c.call<{ access: { spaces: string[] }; caller: { basis: string; credential: boolean } }>("account.access.get", {});
    assert.deepEqual(g.caller, { basis: "account", credential: false });
    assert.deepEqual(g.access.spaces, [A.id]);
  } finally {
    c.close();
  }
  // Next time it is admitted by key alone (same epoch).
  const again = await connect(dev);
  again.close();
});

test("wrong key, wrong epoch, no account access: refused with a coarse unknown-device", async () => {
  setAccess(keyring, [A.id]);
  const other = newKeyring("acc_other", randomBytes(32)); // another account's keyring
  assert.equal(await reason(connect(await newDevice("stranger"), keyFor(other))), "unknown-device");
  const k2 = rotate(keyring);
  assert.equal(await reason(connect(await newDevice("future"), keyFor(k2))), "unknown-device", "epoch 2 isn't the server's epoch");
  const forged = { epoch: keyring.epoch, sign: () => randomBytes(64).toString("base64url") };
  assert.equal(await reason(connect(await newDevice("forger"), forged)), "unknown-device");
  runtime.authority.clearAccountAccess({ kind: "local" });
  assert.equal(await reason(connect(await newDevice("late"), keyFor(keyring))), "unknown-device");
  // Rate limits: repeated bad proofs from one source end in rate-limited.
  setAccess(keyring, [A.id]);
  let last: string | undefined;
  for (let i = 0; i < 25; i++) {
    const c = new EnvironmentClient({ target: { baseUrl: base }, pin: pin(), device: await newDevice(`spam${i}`), account: keyFor(other) });
    last = await reason(c.connect());
    if (last === "rate-limited") break;
  }
  assert.equal(last, "rate-limited");
  resetLimits();
});

test("rotation: a new epoch closes account sessions; the removed device (old epoch only) can't get back in, the others can", async () => {
  runtime.authority.clearAccountAccess({ kind: "local" });
  setAccess(keyring, [A.id]);
  const stay = await newDevice("stay");
  const removed = await newDevice("removed");
  const cs = await connect(stay, keyFor(keyring));
  const cr = await connect(removed, keyFor(keyring));
  let closed = 0;
  cs.once("close", () => closed++);
  cr.once("close", () => closed++);
  const k2 = rotate(keyring);
  setAccess(k2, [A.id]);
  await until(() => closed === 2, 4000, "account sessions to close");
  assert.equal(await reason(connect(removed)), "unknown-device", "by key alone: stale epoch");
  assert.equal(await reason(connect(removed, keyFor(keyring))), "unknown-device", "an old-epoch proof");
  const back = await connect(stay, keyFor(k2));
  assert.equal(rowOf(stay.publicKey).accountEpoch, 2);
  back.close();
  // A credential holder can't roll it back to the old epoch.
  assert.throws(() => setAccess(keyring, [A.id]), /epoch 2/);
  keyring = k2;
});

test("account devices may only narrow: no widening, no re-keying; removing a Space revokes rows left with none", async () => {
  runtime.authority.clearAccountAccess({ kind: "local" });
  setAccess(keyring, [A.id, B.id]);
  const dev = await newDevice("narrower");
  const c = await connect(dev, keyFor(keyring));
  const pub = accountAccessKey(keyring, sid())!.publicKey;
  try {
    const denied = (e: RpcError) => e.code === "permission_denied";
    await assert.rejects(c.call("account.access.set", { epoch: keyring.epoch, accessPub: pub, spaces: [A.id, B.id, "ghost"] }), denied);
    const k3 = rotate(keyring);
    await assert.rejects(c.call("account.access.set", { epoch: k3.epoch, accessPub: accountAccessKey(k3, sid())!.publicKey, spaces: [A.id] }), denied);
    // The narrowing form can't widen by construction.
    const r = await c.call<{ access: { spaces: string[] } }>("account.access.remove", { spaces: [B.id, "not-listed"] });
    assert.deepEqual(r.access.spaces, [A.id]);
    assert.deepEqual(runtime.authority.accountAccess()!.spaces, [A.id]);
  } finally {
    c.close();
  }
  assert.deepEqual(rowOf(dev.publicKey).spaces, [A.id]);
  // A grant for one Space may not take other Spaces out.
  setAccess(keyring, [A.id, B.id]);
  const phone = await newDevice("granted");
  runtime.authority.preauthorize({ edPub: phone.publicKey, name: "granted" }, { scopes: [...DEFAULT_DEVICE_SCOPES], spaces: [B.id] }, "test");
  const g = await connect(phone);
  try {
    await assert.rejects(g.call("account.access.remove", { spaces: [A.id] }), (e: RpcError) => e.code === "permission_denied");
    await g.call("account.access.remove", { spaces: [B.id] });
  } finally {
    g.close();
  }
  assert.ok(rowOf(phone.publicKey).revokedAt, "its only Space left account access: revoked");
});

test("a device's call without params is still that device's, not this computer's", async () => {
  setAccess(keyring, [A.id, B.id]);
  const limited = await newDevice("limited");
  runtime.authority.preauthorize({ edPub: limited.publicKey, name: "limited" }, { scopes: [...DEFAULT_DEVICE_SCOPES], spaces: [B.id] }, "test");
  const g = await connect(limited);
  try {
    assert.notEqual((await g.call<{ caller: { basis: string } }>("account.access.get", undefined as never)).caller.basis, "local");
    await assert.rejects(g.call("account.access.clear", undefined as never), (e: RpcError) => e.code === "permission_denied");
    assert.ok(runtime.authority.accountAccess(), "account access is still on");
  } finally {
    g.close();
  }
});

test("turning account access off revokes account and grant rows, keeps ssh-enrolled devices; an account proof brings auto-revoked rows back", async () => {
  runtime.authority.clearAccountAccess({ kind: "local" });
  setAccess(keyring, [A.id]);
  const acct = await newDevice("acct");
  (await connect(acct, keyFor(keyring))).close();
  const granted = await newDevice("grant");
  runtime.authority.preauthorize({ edPub: granted.publicKey, name: "grant" }, { scopes: [...DEFAULT_DEVICE_SCOPES], spaces: [A.id] }, "test");
  // SSH enrollment: a pre-approved invitation bound to the device's key (what `pair --new-device --bind` makes).
  const mac = await newDevice("mac");
  const inv = runtime.invite({ preApproved: true, boundKey: mac.publicKey, scopes: ["*"], createdBy: "admin-cli" });
  resetLimits();
  const cm = new EnvironmentClient({ target: { baseUrl: base }, pin: pin(), device: mac, invite: { id: inv.id, secret: Buffer.from(inv.secret, "base64url") } });
  await cm.connect();
  assert.equal(rowOf(mac.publicKey).basis, "ssh");
  const g = await cm.call<{ caller: { credential: boolean } }>("account.access.get", {});
  assert.equal(g.caller.credential, true);
  // The credential holder turns it off.
  await cm.call("account.access.clear", {});
  assert.equal(runtime.authority.accountAccess(), null);
  assert.ok(rowOf(acct.publicKey).revokedAt);
  assert.ok(rowOf(granted.publicKey).revokedAt);
  assert.ok(!rowOf(mac.publicKey).revokedAt && !cm.closed, "the ssh device keeps its access");
  // On again (by the credential holder): the account device's proof brings its row back.
  const pub = accountAccessKey(keyring, sid())!.publicKey;
  await cm.call("account.access.set", { epoch: keyring.epoch, accessPub: pub, spaces: [A.id] });
  (await connect(acct, keyFor(keyring))).close();
  assert.ok(!rowOf(acct.publicKey).revokedAt);
  // …but a device someone revoked on purpose stays out.
  runtime.authority.revoke(rowOf(acct.publicKey).deviceId, "test");
  assert.equal(await reason(connect(acct, keyFor(keyring))), "revoked");
  cm.close();
});

test("ssh enrollment doesn't expire; auth refresh (older clients) is harmless and restores a row an older server downgraded", async () => {
  const home = await mkdtemp(join(tmpdir(), "melon-acct-sweep-"));
  const db = openDb(home);
  let now = Date.now();
  const a = new DeviceAuthority({ db, audit: new AuditLog(home), now: () => now });
  const k1 = generateEd25519().publicKey;
  const k2 = generateEd25519().publicKey;
  db.prepare("INSERT INTO devices(id,name,public_key,scopes,created_at,last_seen_at,basis,ssh_proven_at) VALUES('m1','Mac 1',?,'[\"*\"]',?,?,'ssh',?)").run(k1, now, now, now);
  // Mac 2 was downgraded to an account device by a server of the 14-day era.
  db.prepare("INSERT INTO devices(id,name,public_key,scopes,created_at,last_seen_at,basis,account_epoch,spaces) VALUES('m2','Mac 2',?,'[\"fs\"]',?,?,'account',0,'[\"S1\"]')").run(k2, now, now);
  const kr = newKeyring("acc_s", randomBytes(32));
  a.setAccountAccess({ epoch: 1, accessPub: accountAccessKey(kr, "ms2_x")!.publicKey, spaces: ["S1"] }, { kind: "local" });
  // A year without any SSH contact: still a credential holder.
  now += 365 * 24 * 3600_000;
  const m1 = a.info("m1")!;
  assert.equal(m1.basis, "ssh");
  assert.ok(!m1.revokedAt);
  assert.deepEqual(m1.scopes, ["*"]);
  // An older client still calls `auth refresh`: harmless for an ssh row…
  assert.equal(a.refreshSsh(k1).refreshed, true);
  assert.equal(a.info("m1")!.basis, "ssh");
  // …and it brings a downgraded row back to ssh (it just proved its SSH login).
  assert.equal(a.refreshSsh(k2).refreshed, true);
  assert.equal(a.info("m2")!.basis, "ssh");
  assert.deepEqual(a.info("m2")!.scopes, ["*"]);
  assert.equal(a.refreshSsh(generateEd25519().publicKey).refreshed, false, "unknown key: nothing enrolled");
  // A device someone revokes after the system had (an `ssh-expired` row from an older server): the explicit decision
  // sticks, so an account proof can't bring it back.
  db.prepare("UPDATE devices SET revoked_at=?, revoke_reason='ssh-expired' WHERE id='m1'").run(now);
  a.revoke("m1", "test");
  assert.equal((db.prepare("SELECT revoke_reason FROM devices WHERE id='m1'").get() as { revoke_reason: string }).revoke_reason, "explicit");
  db.close();
});

test("schema v4 → v5: SSH-enrolled rows become ssh (proven now), everything else grant; revoked rows stay explicit", async () => {
  const h = await mkdtemp(join(tmpdir(), "melon-acct-mig-"));
  const v4 = openDb(h);
  v4.exec("DROP TABLE account_access");
  for (const c of ["basis", "account_epoch", "ssh_proven_at", "revoke_reason"]) v4.exec(`ALTER TABLE devices DROP COLUMN ${c}`);
  v4.prepare("UPDATE meta SET value='4' WHERE key='schema'").run();
  const ins = v4.prepare("INSERT INTO devices(id,name,public_key,scopes,created_at,last_seen_at,revoked_at,platform,approved_by,spaces) VALUES(?,?,?,?,1,1,?,?,?,?)");
  ins.run("mac", "Mac", generateEd25519().publicKey, '["*"]', null, "darwin", "admin-cli", null);
  ins.run("qr-phone", "iPhone", generateEd25519().publicKey, '["*"]', null, "ios", "admin-cli", null);
  ins.run("phone", "Phone", generateEd25519().publicKey, '["fs"]', null, "ios", "d1", '["S"]');
  ins.run("old", "Old", generateEd25519().publicKey, '["*"]', 5, "darwin", "legacy", null);
  v4.close();
  const t0 = Date.now();
  const db = openDb(h);
  const row = (id: string) => db.prepare("SELECT * FROM devices WHERE id=?").get(id);
  assert.equal(db.prepare("SELECT value FROM meta WHERE key='schema'").get().value, "6");
  assert.equal(row("mac").basis, "ssh");
  assert.ok(row("mac").ssh_proven_at >= t0);
  assert.equal(row("qr-phone").basis, "grant", "a phone enrolled from a shell's QR can't refresh over SSH");
  assert.equal(row("phone").basis, "grant");
  assert.equal(row("old").basis, "grant");
  assert.equal(row("old").revoke_reason, "explicit");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM account_access").get().n, 0);
  db.close();
  openSqlite(":memory:").close();
});

test("end to end: the server's own Core applies the setting; a fresh device with only the keyring opens the Space with no grant", async () => {
  // A second Core = the server's own app (credential holder for its local Spaces), sharing this server.
  const serverSup = new EnvironmentSupervisor(ctx, { watchNetwork: false });
  serverSup.attachLocalServer({
    serverId: sid(),
    authority: runtime.authority,
    ensureReachable: async () => {
      if (!runtime.settings.tunnel && !runtime.settings.direct) await runtime.configure({ tunnel: true });
    },
  });
  runtime.authority.clearAccountAccess({ kind: "local" });
  // Rotations above moved the keyring on: use the current one.
  const seed = (k: Keyring, serverId: string) => accountAccessSeed(Buffer.from(k.keys[String(k.epoch)]!, "base64url"), serverId).toString("base64url");
  await router.dispatch("spaces.update", { id: A.id, patch: { sync: { enabled: true, accountAccess: true } } } as never);
  serverSup.setAccountAccess({ epoch: keyring.epoch, keys: { [sid()]: seed(keyring, sid()) } });
  await until(() => !!runtime.authority.accountAccess()?.spaces.includes(A.id), 5000, "the server to list A");
  assert.ok(!runtime.authority.accountAccess()!.spaces.includes(B.id), "a local folder is off by default");
  // The account's devices reach this server through its tunnel: setting account access turns remote access on.
  await until(() => !!runtime.settings.tunnel, 5000, "remote access (tunnel) to be on");

  // Melon Cloud (mocked): the account's servers with their key and lease. It never decides access.
  updateEndpoint(ctx.config.home, [{ kind: "direct", url: base }]);
  const lease = runtime.publisher.current();
  const cloud = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const body =
      u.pathname === "/v1/servers"
        ? { servers: [{ serverId: sid(), name: "Server", edPub: runtime.identity.file.publicKey, lease }] }
        : u.pathname === `/v1/servers/${sid()}/endpoint`
          ? { lease, edPub: runtime.identity.file.publicKey }
          : null;
    res.writeHead(body ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(body ?? { error: { message: "no" } }));
  });
  await new Promise<void>((r) => cloud.listen(0, "127.0.0.1", () => r()));
  const cloudUrl = `http://127.0.0.1:${(cloud.address() as { port: number }).port}`;

  // The fresh device: its own Core and home, nothing paired.
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-acct-client-"));
  const config2 = loadConfig();
  const ctx2 = createContext(config2, new EventBus(), new SpaceStore(config2));
  await ctx2.store.init();
  const sup2 = new EnvironmentSupervisor(ctx2, { watchNetwork: false });
  const router2 = new Router(buildModules(ctx2, { runtime: null, client: sup2 }));
  router2.interceptor = sup2;
  await router2.init();
  try {
    resetLimits();
    await router2.dispatch("remote.cloudSession", {
      url: cloudUrl,
      accessToken: "tok",
      version: "9.9.9-test",
      buildKey: "k".repeat(40),
      publishLocal: false,
      accountAccess: { epoch: keyring.epoch, keys: { [sid()]: seed(keyring, sid()) } },
    } as never);
    // The synced copy of A, as the shell creates it from the encrypted record (server id + server Space id).
    const copy = await router2.dispatch("spaces.create", {
      name: "A",
      folder: { path: A.folder!.path, environmentId: sid(), remoteSpaceId: A.id },
      sync: { enabled: true, origin: "remote", accountAccess: true },
    } as never) as Space;
    const got = (await router2.dispatch("fs.read", { spaceId: copy.id, path: "a.txt" } as never)) as { content: string };
    assert.equal(got.content, "in A\n");
    // A name an older Melon Cloud lists in the clear ("Server" above) is never used: names come from sealed leases only.
    const listed = await sup2.accountServers();
    assert.equal(listed.find((s) => s.serverId === sid())?.name, "Melon Server");
    const row = rowOf(sup2.deviceIdentity.publicKey);
    assert.equal(row.basis, "account");
    assert.deepEqual(row.spaces, [A.id]);

    // The copy's person switches it off: the copy narrows the server itself; the device is signed out.
    await router2.dispatch("spaces.update", { id: copy.id, patch: { sync: { enabled: true, origin: "remote", accountAccess: false } } } as never);
    await until(() => !runtime.authority.accountAccess()?.spaces.includes(A.id), 5000, "A to leave account access");
    assert.ok(rowOf(sup2.deviceIdentity.publicKey).revokedAt);

    // Its owner switches it back on. The copy, still "off" because it hasn't heard, applies its Spaces again (another
    // Space on that server changes): it doesn't take A out a second time.
    const access = runtime.authority.accountAccess();
    runtime.authority.setAccountAccess(
      { epoch: keyring.epoch, accessPub: accountAccessKey(keyring, sid())!.publicKey, spaces: [...(access?.spaces ?? []), A.id, B.id] },
      { kind: "local" },
    );
    const other = (await router2.dispatch("spaces.create", {
      name: "B",
      folder: { path: B.folder!.path, environmentId: sid(), remoteSpaceId: B.id },
      sync: { enabled: true, origin: "remote", accountAccess: true },
    } as never)) as Space;
    await writeFile(join(B.folder!.path, "b.txt"), "in B\n");
    await router2.dispatch("fs.read", { spaceId: other.id, path: "b.txt" } as never);
    await router2.dispatch("spaces.update", { id: other.id, patch: { name: "B2" } } as never);
    await new Promise((r) => setTimeout(r, 2500));
    assert.ok(runtime.authority.accountAccess()?.spaces.includes(A.id), "a copy's old switch-off isn't sent again");

    // Switched on and off again on the copy: that is a new switch-off, and it is sent.
    await router2.dispatch("spaces.update", { id: copy.id, patch: { sync: { enabled: true, origin: "remote", accountAccess: true } } } as never);
    await new Promise((r) => setTimeout(r, 1500));
    await router2.dispatch("spaces.update", { id: copy.id, patch: { sync: { enabled: true, origin: "remote", accountAccess: false } } } as never);
    await until(() => !runtime.authority.accountAccess()?.spaces.includes(A.id), 8000, "A to leave account access again");

    // Removing a device from the account: the server's own Core revokes its key on its server.
    const r = await serverSup.accountDeviceRemoved(sup2.deviceIdentity.publicKey);
    assert.deepEqual(r.pending, []);
  } finally {
    await sup2.dispose();
    await router2.dispose();
    await serverSup.dispose();
    cloud.close();
  }
});
