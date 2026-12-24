/**
 * Melon Server v2 foundation, end to end over real WebSockets and real Noise sessions:
 * identity persistence (and never regenerating silently), admission (unknown devices, administrative enrollment,
 * invitations: single use, replay, expiry, bound keys, brute force, concurrent use), approval (approve / deny / narrow),
 * live authorization (scopes, Spaces, revocation closes live sessions), impostor and changed-key servers, event resume,
 * TCP forwards, signed endpoint leases (forged / stale / wrong server), and the v3 → v4 schema migration.
 */
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { connect as tcp, createServer } from "node:net";
import { WebSocket } from "ws";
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
import { loadOrCreateDevice, type DeviceIdentity } from "../src/remote/device.js";
import { EnvironmentClient, probeHello } from "../src/remote/connection.js";
import { IdentityUnavailableError, loadOrCreateIdentity } from "../src/remote/identity.js";
import { generateEd25519, signMessage } from "../src/remote/crypto.js";
import { checkLease, signLease, updateEndpoint, loadEndpointState } from "../src/remote/endpoint.js";
import { CacheDiscovery } from "../src/remote/discovery.js";
import { parsePairLink } from "../src/remote/pairlink.js";
import { openDb, openSqlite } from "../src/remote/db.js";
import { deleteSecret } from "../src/secrets-store.js";
import { serverIdOf, WS_PATH, WS_SUBPROTOCOL } from "../src/secure/session.js";

let home: string;
let runtime: RemoteRuntime;
let router: Router;
let base: string;
let repo: string;

before(async () => {
  home = await mkdtemp(join(tmpdir(), "melon-srv-"));
  repo = await mkdtemp(join(tmpdir(), "melon-srvrepo-"));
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
  base = `ws://127.0.0.1:${s.port}`;
});
after(async () => {
  await runtime.dispose();
  await router.dispose();
});

const devices: DeviceIdentity[] = [];
async function newDevice(name = "dev"): Promise<DeviceIdentity> {
  const d = loadOrCreateDevice(await mkdtemp(join(tmpdir(), "melon-dev-")), name);
  devices.push(d);
  return d;
}
const pin = () => ({ serverId: runtime.identity.serverId, edPub: runtime.identity.file.publicKey });
const resetLimits = () => {
  for (const ip of ["127.0.0.1", "::ffff:127.0.0.1", "::1"]) runtime.authority.unknownLimiter.reset(ip);
};

async function connect(device: DeviceIdentity, o: { invite?: { id: string; secret: Buffer }; pin?: { serverId: string; edPub: string }; base?: string; resumeFromSeq?: number; epoch?: string } = {}) {
  const c = new EnvironmentClient({ target: { baseUrl: o.base ?? base }, pin: o.pin ?? pin(), device, invite: o.invite, resumeFromSeq: o.resumeFromSeq, epoch: o.epoch, connectTimeoutMs: 8000 });
  await c.connect();
  return c;
}

/** Enroll a device the administrative way (SSH bootstrap / `melon-service pair --new-device`). */
async function enrolled(name = "desktop", scopes?: string[]) {
  const d = await newDevice(name);
  const inv = runtime.authority.createInvitation({ preApproved: true, scopes: (scopes ?? ["*"]) as never, boundKey: d.publicKey, createdBy: "ssh-bootstrap" });
  const c = await connect(d, { invite: { id: inv.id, secret: inv.secret } });
  return { d, c };
}

const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "ok";
  } catch (e) {
    return (e as RpcError).code ?? (e as Error).message;
  }
};

test("identity: server id derived from the key, persistent across restarts; /v2/hello; health", async () => {
  const id = runtime.identity;
  assert.equal(id.serverId, serverIdOf(id.file.publicKey));
  assert.match(id.serverId, /^ms2_[a-z2-7]{32}$/);
  assert.ok(await probeHello(base, id.serverId) >= 0);
  assert.equal(await code(probeHello(base, "ms2_" + "a".repeat(32))), "environment_mismatch");
  const again = loadOrCreateIdentity(home);
  assert.equal(again.serverId, id.serverId);
  assert.equal(again.session().static.publicKey.toString("base64url"), id.file.staticKey);
});

test("a server whose key can't be read refuses to start instead of minting a new identity", async () => {
  const h = await mkdtemp(join(tmpdir(), "melon-lost-"));
  const first = loadOrCreateIdentity(h);
  deleteSecret(h, "melon.environment.privateKey");
  assert.throws(() => loadOrCreateIdentity(h), IdentityUnavailableError);
  assert.ok(first.serverId);
});

test("requests nobody signed in for can't end the server: a bad target, an oversized frame, a reset mid-upgrade", async () => {
  const port = Number(new URL(base).port);
  const raw = (text: string, reset = false) =>
    new Promise<string>((done) => {
      let got = "";
      const s = tcp(port, "127.0.0.1", () => {
        s.write(text);
        if (reset) s.resetAndDestroy();
      });
      s.on("data", (d) => (got += d));
      s.on("error", () => {});
      s.on("close", () => done(got));
    });
  const ws = "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n";
  for (const target of ["//", "http://", "//:x", "http://[", "/\\\\["]) {
    assert.match(await raw(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`), /^HTTP\/1\.1 40[04]/, target);
    assert.match(await raw(`GET ${target} HTTP/1.1\r\nHost: x\r\n${ws}\r\n`), /^HTTP\/1\.1 40[04]/, target);
  }
  for (let i = 0; i < 20; i++) await raw(`GET /nope HTTP/1.1\r\nHost: x\r\n${ws}\r\n`, true);
  const big = new WebSocket(base + WS_PATH, WS_SUBPROTOCOL);
  await new Promise<void>((done) => {
    big.on("open", () => big.send(Buffer.alloc(100_000)));
    big.on("error", () => {});
    big.on("close", () => done());
  });
  const hello = await fetch(`http://127.0.0.1:${port}/v2/hello`);
  assert.equal(hello.status, 200);
});

test("an event goes to another device only when it's listed: what sync decrypted stays here", async () => {
  const { c } = await enrolled("watcher");
  const seen: string[] = [];
  const { bus } = runtime.ctx;
  c.on("event", (event) => seen.push(event));
  for (const e of ["cloud.remote", "cloud.status", "agentMcp.pairing", "ssh.passwordRequest", "remote.status", "made.up", "toString"]) bus.emit(e as never, { changes: ["hunter2"] } as never);
  bus.emit("space.removed", { id: "gone" } as never);
  for (let i = 0; i < 50 && !seen.includes("space.removed"); i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(seen, ["space.removed"]);
  c.close();
});

test("a reminder names a task, so it only goes to a device that may see tasks", async () => {
  const seen: Record<string, string[]> = { spaces: [], tasks: [] };
  const watch = async (name: string, scopes: string[]) => {
    const { c } = await enrolled(name, scopes);
    c.on("event", (_event, payload) => seen[name]!.push((payload as { title: string }).title));
    return c;
  };
  const a = await watch("spaces", ["spaces"]);
  const b = await watch("tasks", ["spaces", "tasks"]);
  runtime.ctx.bus.emit("notify", { level: "info", title: "Reminder", body: "Call Dana", scope: "tasks" });
  runtime.ctx.bus.emit("notify", { level: "info", title: "News" });
  for (let i = 0; i < 50 && !(seen.spaces!.includes("News") && seen.tasks!.includes("News")); i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(seen, { spaces: ["News"], tasks: ["Reminder", "News"] });
  a.close();
  b.close();
});

test("reaching the port authorizes nothing: an unknown device is denied", async () => {
  resetLimits();
  const d = await newDevice("stranger");
  assert.equal(await code(connect(d)), "unauthenticated");
});

test("administrative enrollment: pre-approved, bound to the key, then the device reconnects by key alone", async () => {
  const { d, c } = await enrolled("mac");
  const spaces = await c.call<unknown[]>("spaces.list", {});
  assert.ok(Array.isArray(spaces));
  c.close();
  const again = await connect(d); // no invitation: the device row admits it
  assert.ok(Array.isArray(await again.call("spaces.list", {})));
  again.close();
  const row = runtime.authority.byKey(d.publicKey)!;
  assert.equal(row.approvedBy, "ssh-bootstrap");
  assert.equal(row.clientId, d.id);
});

test("invitations: single use, replay refused, bound key enforced, expiry, brute force burns the invitation", async () => {
  resetLimits();
  const a = await newDevice("a");
  const inv = runtime.authority.createInvitation({ preApproved: true, createdBy: "admin-cli" });
  const ca = await connect(a, { invite: { id: inv.id, secret: inv.secret } });
  ca.close();
  // Replay by another device with the same id + secret.
  resetLimits();
  assert.equal(await code(connect(await newDevice("b"), { invite: { id: inv.id, secret: inv.secret } })), "unauthenticated");
  // Bound to another key.
  resetLimits();
  const bound = runtime.authority.createInvitation({ preApproved: true, boundKey: generateEd25519().publicKey, createdBy: "admin-cli" });
  assert.equal(await code(connect(await newDevice("c"), { invite: { id: bound.id, secret: bound.secret } })), "unauthenticated");
  // Brute force: 5 wrong secrets burn it, then the right one fails too.
  const target = runtime.authority.createInvitation({ preApproved: true, createdBy: "admin-cli" });
  for (let i = 0; i < 5; i++) {
    resetLimits();
    assert.equal(await code(connect(await newDevice(`g${i}`), { invite: { id: target.id, secret: Buffer.alloc(16, i) } })), "unauthenticated");
  }
  resetLimits();
  assert.equal(await code(connect(await newDevice("late"), { invite: { id: target.id, secret: target.secret } })), "unauthenticated");
});

test("an expired invitation is refused", async () => {
  resetLimits();
  const inv = runtime.authority.createInvitation({ preApproved: true, ttlSec: 30, createdBy: "admin-cli" });
  runtime.db.prepare("UPDATE invitations SET expires_at=? WHERE id=?").run(Date.now() - 1, inv.id);
  assert.equal(await code(connect(await newDevice("x"), { invite: { id: inv.id, secret: inv.secret } })), "unauthenticated");
});

test("two devices racing for one invitation: exactly one gets in", async () => {
  resetLimits();
  const inv = runtime.authority.createInvitation({ preApproved: true, createdBy: "admin-cli" });
  const [r1, r2] = await Promise.all([
    code(connect(await newDevice("r1"), { invite: { id: inv.id, secret: inv.secret } }).then((c) => c.close())),
    code(connect(await newDevice("r2"), { invite: { id: inv.id, secret: inv.secret } }).then((c) => c.close())),
  ]);
  assert.deepEqual([r1, r2].sort(), ["ok", "unauthenticated"]);
});

test("approval: the new device waits; an authorized device sees the request and approves (narrowing scopes)", async () => {
  resetLimits();
  const { c: admin } = await enrolled("approver");
  const requests: { requestId: string; name: string }[] = [];
  admin.on("event", (ev, payload) => ev === "pairing.request" && requests.push(payload as never));
  const inv = await admin.call<{ link: string; preApproved: boolean }>("pairing.invite", { scopes: ["spaces", "fs", "pty"] });
  assert.equal(inv.preApproved, false, "no pre-approved invitations over the network");
  const pl = parsePairLink(inv.link);
  assert.equal(pl.serverId, runtime.identity.serverId);
  const phone = await newDevice("phone");
  let pending = false;
  const c = new EnvironmentClient({ target: { baseUrl: base }, pin: { serverId: pl.serverId, edPub: pl.edPub }, device: phone, invite: pl.invite });
  c.on("pending", () => (pending = true));
  const connecting = c.connect();
  for (let i = 0; i < 50 && !requests.length; i++) await new Promise((r) => setTimeout(r, 40));
  assert.equal(pending, true);
  assert.equal(requests[0]?.name, "phone");
  const approved = await admin.call<{ deviceId: string; scopes: string[] }>("pairing.approve", { requestId: requests[0]!.requestId, scopes: ["spaces", "fs"] });
  await connecting;
  assert.deepEqual(approved.scopes.sort(), ["fs", "spaces"]);
  assert.ok(Array.isArray(await c.call("spaces.list", {})));
  assert.equal(await code(c.call("pty.list", {})), "permission_denied", "narrowed: no terminal access");
  assert.equal(await code(c.call("devices.list", {})), "permission_denied", "approved devices can't manage devices unless granted");
  // The approval is attributed to the approving device's row in the authorization table (and the audit log).
  const approverRow = runtime.authority.byKey(devices.find((d) => d.name === "approver")!.publicKey)!;
  assert.equal(runtime.authority.byKey(phone.publicKey)!.approvedBy, approverRow.deviceId);
  c.close();
  admin.close();
});

test("approval: a declined device is told so and stays unauthorized", async () => {
  resetLimits();
  const { c: admin } = await enrolled("approver2");
  const inv = runtime.authority.createInvitation({ createdBy: "local" });
  const dev = await newDevice("declined");
  const p = code(connect(dev, { invite: { id: inv.id, secret: inv.secret } }));
  let req;
  for (let i = 0; i < 50 && !(req = runtime.authority.pendingRequests()[0]); i++) await new Promise((r) => setTimeout(r, 40));
  await admin.call("pairing.deny", { requestId: req!.requestId });
  assert.equal(await p, "unauthenticated");
  assert.equal(runtime.authority.byKey(dev.publicKey), undefined);
  admin.close();
});

test("revocation closes the device's live session at once and keeps it out", async () => {
  resetLimits();
  const { d, c } = await enrolled("doomed", ["spaces"]);
  const closed = new Promise<string>((r) => c.once("close", r));
  runtime.authority.revoke(runtime.authority.byKey(d.publicKey)!.deviceId, "test");
  assert.match(await closed, /revoked|4401/);
  resetLimits();
  assert.equal(await code(connect(d)), "unauthenticated");
});

test("permissions are read live: narrowing a device applies to its very next call", async () => {
  const { d, c } = await enrolled("narrowed", ["spaces", "fs"]);
  assert.equal(await code(c.call("spaces.list", {})), "ok");
  runtime.authority.setPermissions(runtime.authority.byKey(d.publicKey)!.deviceId, { scopes: ["fs"] as never }, "test");
  assert.equal(await code(c.call("spaces.list", {})), "permission_denied");
  c.close();
});

test("Space-restricted devices only reach their Space", async () => {
  const sp = await router.dispatch("spaces.create" as never, { name: "Granted", folder: { path: repo } } as never) as { id: string };
  const other = await router.dispatch("spaces.create" as never, { name: "Other", folder: { path: repo } } as never) as { id: string };
  const { c } = await enrolled("restricted", ["spaces", "fs"]);
  const row = runtime.authority.list().find((x) => x.name === "restricted")!;
  runtime.authority.setPermissions(row.deviceId, { scopes: ["spaces", "fs"] as never, spaces: [sp.id] }, "test");
  const c2 = await connect(devices.find((x) => x.name === "restricted")!);
  const list = await c2.call<{ id: string }[]>("spaces.list", {});
  assert.deepEqual(list.map((x) => x.id), [sp.id]);
  assert.equal(await code(c2.call("spaces.get", { id: other.id })), "permission_denied");
  c.close();
  c2.close();
});

test("an impostor server (other identity) is refused, and a changed key is never accepted", async () => {
  // A second runtime with its own identity on another port, contacted with OUR server's pin.
  const h2 = await mkdtemp(join(tmpdir(), "melon-impostor-"));
  const prev = process.env.MELON_HOME;
  process.env.MELON_HOME = h2;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const imp = new RemoteRuntime(ctx, "x");
  const r2 = new Router(buildModules(ctx, { runtime: imp, client: null }));
  imp.attachRouter(r2);
  const s = await imp.listen({ host: "127.0.0.1", port: 0 });
  s.setReady();
  process.env.MELON_HOME = prev;
  const { d } = await enrolled("victim");
  const impBase = `ws://127.0.0.1:${s.port}`;
  // Same id we expect, different key: the Noise prologue binds the id, so the impostor can't even finish message 2.
  assert.equal(await code(connect(d, { base: impBase })), "environment_mismatch");
  // The impostor's real id with OUR pinned key (a "changed key" under that id): reported, never accepted.
  const e = await connect(d, { base: impBase, pin: { serverId: imp.identity.serverId, edPub: runtime.identity.file.publicKey } }).catch((x) => x as RpcError);
  assert.equal((e as RpcError).details?.kind, "key-changed");
  await imp.dispose();
  await r2.dispose();
});

test("event resume: a reconnect replays what it missed after its last sequence", async () => {
  const { d, c } = await enrolled("resumer", ["spaces", "notes"]);
  let last = 0;
  c.on("event", (_e, _p, seq) => (last = Math.max(last, seq)));
  const sp = await c.call<{ id: string }>("spaces.create", { name: "Resume" }).catch(() => null);
  void sp;
  const epoch = c.epoch;
  c.close();
  const sp2 = (await router.dispatch("spaces.create" as never, { name: "While away" } as never)) as { id: string };
  const seen: unknown[] = [];
  const c2 = new EnvironmentClient({ target: { baseUrl: base }, pin: pin(), device: d, resumeFromSeq: last, epoch });
  c2.on("event", (ev, payload) => seen.push([ev, payload]));
  await c2.connect();
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(seen.some(([ev, p]) => String(ev).startsWith("space") && JSON.stringify(p).includes(sp2.id)), "missed event replayed");
  c2.close();
});

test("revoking a device closes its port forwards at once", async () => {
  const accepted: import("node:net").Socket[] = [];
  const srv = (await import("node:net")).createServer((s) => void accepted.push(s.on("error", () => {})));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const { c, device: dev } = await enrolled("revoked-forwarder");
  await c.openForward((srv.address() as { port: number }).port, { onData: () => {}, onClose: () => {} });
  const gone = new Promise<void>((r) => accepted[0]!.on("close", () => r()));
  runtime.authority.revoke(runtime.authority.list().find((d) => d.name === "revoked-forwarder")!.deviceId, "test");
  void dev;
  await Promise.race([gone, new Promise((_, no) => setTimeout(() => no(new Error("the forward outlived the device")), 3000))]);
  c.close();
  srv.close();
});

test("TCP port forward as a stream channel (ports scope), and never back into the server itself", async () => {
  const echo = createServer((s) => s.pipe(s));
  await new Promise<void>((r) => echo.listen(0, "127.0.0.1", () => r()));
  const port = (echo.address() as { port: number }).port;
  const { c } = await enrolled("forwarder");
  const got: Buffer[] = [];
  const fw = await c.openForward(port, { onData: (b) => got.push(b), onClose: () => {} });
  fw.write(Buffer.from("ping through the tunnel"));
  for (let i = 0; i < 50 && Buffer.concat(got).length < 23; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(Buffer.concat(got).toString(), "ping through the tunnel");
  fw.close();
  assert.equal(await code(c.openForward(runtime.server!.port, { onData: () => {}, onClose: () => {} })), "unavailable");
  c.close();
  echo.close();
});

test("signed endpoint leases: verified against the pinned key; forged, wrong-server, stale and expired ones refused", () => {
  const ed = generateEd25519();
  const sid = serverIdOf(ed.publicKey);
  const sign = (m: string) => signMessage(ed.privateKeyPem, m);
  const l1 = signLease(sign, sid, 3, [{ kind: "tunnel", url: "wss://a-b.trycloudflare.com" }]);
  assert.deepEqual(checkLease(l1, ed.publicKey), { ok: true });
  // A compromised discovery provider re-signs with its own key / edits the URL.
  const evil = generateEd25519();
  assert.equal((checkLease({ ...l1, sig: signMessage(evil.privateKeyPem, "x") }, ed.publicKey) as { reason: string }).reason, "bad-signature");
  assert.equal((checkLease({ ...l1, urls: [{ kind: "tunnel", url: "wss://evil.trycloudflare.com" }] }, ed.publicKey) as { reason: string }).reason, "bad-signature");
  assert.equal((checkLease(signLease((m) => signMessage(evil.privateKeyPem, m), serverIdOf(evil.publicKey), 9, l1.urls), ed.publicKey) as { reason: string }).reason, "wrong-server");
  assert.equal((checkLease(l1, ed.publicKey, { generation: 4, issuedAt: 0 }) as { reason: string }).reason, "stale");
  assert.equal((checkLease(signLease(sign, sid, 3, l1.urls, Date.now() - 3 * 3600_000), ed.publicKey) as { reason: string }).reason, "expired");
  assert.equal((checkLease({ ...l1, urls: [{ kind: "tunnel", url: "javascript:alert(1)" }] }, ed.publicKey) as { reason: string }).reason, "malformed");
});

test("the client's lease cache only moves forward and only accepts leases for the pinned key", async () => {
  const h = await mkdtemp(join(tmpdir(), "melon-cache-"));
  const cache = new CacheDiscovery(h);
  const ed = generateEd25519();
  const sid = serverIdOf(ed.publicKey);
  const sign = (m: string) => signMessage(ed.privateKeyPem, m);
  const seen: number[] = [];
  await cache.subscribe(sid, (l) => seen.push(l.generation));
  assert.equal(cache.offer(ed.publicKey, signLease(sign, sid, 2, [{ kind: "tunnel", url: "wss://two.trycloudflare.com" }])), null);
  assert.equal(cache.offer(ed.publicKey, signLease(sign, sid, 1, [{ kind: "tunnel", url: "wss://old.trycloudflare.com" }])), "stale");
  assert.equal(cache.offer(generateEd25519().publicKey, signLease(sign, sid, 5, [])), "wrong-server");
  assert.equal(cache.offer(ed.publicKey, signLease(sign, sid, 3, [{ kind: "tunnel", url: "wss://three.trycloudflare.com" }])), null);
  assert.deepEqual(seen, [2, 3]);
  assert.equal(new CacheDiscovery(h).newest(sid)?.generation, 3, "persisted");
});

test("endpoint generation bumps only when the address set changes, and survives restarts", async () => {
  const h = await mkdtemp(join(tmpdir(), "melon-gen-"));
  const a = [{ kind: "tunnel" as const, url: "wss://one.trycloudflare.com" }];
  assert.equal(updateEndpoint(h, a).state.generation, 1);
  assert.equal(updateEndpoint(h, a).changed, false);
  assert.equal(updateEndpoint(h, [{ kind: "tunnel", url: "wss://two.trycloudflare.com" }]).state.generation, 2);
  assert.equal(loadEndpointState(h).generation, 2);
});

test("schema v3 → v4: existing devices are kept (marked legacy), bearer tables dropped, migration is atomic", async () => {
  const h = await mkdtemp(join(tmpdir(), "melon-mig-"));
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(h, "environment"), { recursive: true });
  const old = openSqlite(join(h, "environment", "state.db"));
  old.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES('schema','3');
    CREATE TABLE devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, public_key TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, revoked_at INTEGER, spaces TEXT);
    CREATE TABLE pairing_tokens (hash TEXT PRIMARY KEY, scopes TEXT NOT NULL, bind_key TEXT, label TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, spaces TEXT);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, device_id TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER);
    CREATE TABLE agent_sessions (run_id TEXT PRIMARY KEY, space_id TEXT NOT NULL, adapter TEXT NOT NULL, model TEXT NOT NULL, provider_session TEXT, state TEXT NOT NULL, run_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, interrupted INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE agent_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, ts INTEGER NOT NULL, event_json TEXT NOT NULL);
    INSERT INTO devices VALUES('d1','Old Mac','${generateEd25519().publicKey}','["*"]',1,1,NULL,NULL);`);
  old.close();
  const db = openDb(h);
  assert.equal(db.prepare("SELECT value FROM meta WHERE key='schema'").get().value, "6");
  assert.equal(db.prepare("SELECT approved_by FROM devices WHERE id='d1'").get().approved_by, "legacy");
  assert.equal(db.prepare("SELECT basis FROM devices WHERE id='d1'").get().basis, "grant");
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name IN ('sessions','pairing_tokens')").all().length, 0);
  db.close();
});
