/**
 * A Melon Server reports its own addresses to Melon Cloud once it is linked to an account (docs/REMOTE-PROTOCOL.md §7–8,
 * SYNC-E2E §6), with a fake Melon Cloud and a fake `cloudflared` (no network):
 *   - a new tunnel host name is published at once, with a higher generation; a dead tunnel is restarted and its new name
 *     published; an empty address set is never published (the last good lease stays) and turning remote access off
 *     takes the lease down;
 *   - the cloud being down → retried with backoff (not 30 minutes later); a rejected credential → `rejected` (no retry
 *     storm), shown in the status and announced to connected devices;
 *   - a restarted server keeps publishing with the stored credential, no client connected;
 *   - a device with credentials on a server (set up like SSH bootstrap) links it with no Space shared, sealed with the
 *     server's lease key, retrying while the cloud is unreachable, and links it again when the cloud rejects the old token.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext, type CoreContext } from "../src/ctx.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";
import { RemoteRuntime } from "../src/remote/runtime.js";
import { EnvironmentSupervisor } from "../src/remote/supervisor.js";
import { registerServer } from "../src/remote/cloud.js";
import { checkLease, openSealedLease, sealedLeaseName, type SignedServerEndpoint } from "../src/remote/endpoint.js";
import { leaseKey, openLeaseUrls } from "../src/secure/vault.js";
import { verifyMessage } from "../src/remote/crypto.js";
import { canon } from "../src/secure/session.js";

process.env.MELON_LEASE_RETRY_MS = "100";
// The fake tunnels' host names don't exist: no public-URL health checks (they would restart tunnels in a slow run).
process.env.MELON_TUNNEL_HEALTH_MS = "0";
process.env.MELON_LEASE_RETRY_MAX_MS = "400";
process.env.MELON_LINK_RETRY_MS = "100";
process.env.MELON_CLOUD_VERSION = "9.9.9-test";
process.env.MELON_CLOUD_BUILD_KEY = "k".repeat(40);
delete process.env.MELON_SOCK;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean | Promise<boolean>, ms = 10_000, what = "condition"): Promise<void> => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
};

// ── a fake Melon Cloud ──────────────────────────────────────────────────────────────────────────────
type Put = { serverId: string; token: string; lease: SignedServerEndpoint; at: number; status: number };
const cloud = {
  mode: "ok" as "ok" | "down",
  account: "acc_test",
  tokens: new Map<string, string>(), // serverId → current server token
  edPubs: new Map<string, string>(),
  leases: new Map<string, SignedServerEndpoint>(),
  puts: [] as Put[],
  deletes: [] as { serverId: string; at: number }[],
  registrations: [] as { serverId: string; at: number; body: Record<string, unknown> }[],
  failedRegistrations: 0,
  downHits: 0,
  url: "",
  /** Another registration elsewhere rotated the token: the server's copy stops working. */
  rotate(serverId: string): void {
    this.tokens.set(serverId, `mst_${serverId.slice(4)}.${randomBytes(8).toString("hex")}`);
  },
  okPuts(serverId: string): Put[] {
    return this.puts.filter((p) => p.serverId === serverId && p.status === 200);
  },
};
const body = (req: IncomingMessage): Promise<any> =>
  new Promise((r) => {
    let s = "";
    req.on("data", (d) => (s += d));
    req.on("end", () => r(s ? JSON.parse(s) : null));
  });
const httpCloud = createServer(async (req, res) => {
  const u = new URL(req.url ?? "/", "http://x");
  const auth = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
  const send = (status: number, j: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(j));
  };
  const b = await body(req);
  if (cloud.mode === "down") {
    cloud.downHits++;
    if (req.method === "POST") cloud.failedRegistrations++;
    if (req.method === "PUT") cloud.puts.push({ serverId: "", token: auth, lease: b, at: Date.now(), status: 503 });
    return send(503, { error: { message: "Melon Cloud is down (test)" } });
  }
  if (req.method === "GET" && u.pathname === "/v1/account") return send(200, { account: { id: cloud.account } });
  if (req.method === "POST" && u.pathname === "/v1/servers") {
    const msg = `melon-register/1\n${cloud.account}\n${b.serverId}\n${b.issuedAt}`;
    if (!verifyMessage(b.edPub, msg, b.signature)) return send(403, { error: { message: "bad statement", code: "invalid_signature" } });
    cloud.rotate(b.serverId);
    cloud.edPubs.set(b.serverId, b.edPub);
    cloud.registrations.push({ serverId: b.serverId, at: Date.now(), body: b });
    return send(200, { serverToken: cloud.tokens.get(b.serverId) });
  }
  const m = /^\/v1\/servers\/([^/]+)\/endpoint$/.exec(u.pathname);
  if (m) {
    const sid = decodeURIComponent(m[1]!);
    if (cloud.tokens.get(sid) !== auth) {
      if (req.method === "PUT") cloud.puts.push({ serverId: sid, token: auth, lease: b, at: Date.now(), status: 401 });
      return send(401, { error: { message: "a valid server token is required", code: "invalid_token" } });
    }
    if (req.method === "DELETE") {
      cloud.leases.delete(sid);
      cloud.deletes.push({ serverId: sid, at: Date.now() });
      res.writeHead(204).end();
      return;
    }
    const cur = cloud.leases.get(sid);
    const l = b as SignedServerEndpoint;
    // The real cloud verifies the signature (over `box` for a sealed lease) and refuses older generations.
    // …and, like it, takes only sealed leases (addresses in the clear: 400 sealed_lease_required).
    if (!l.box) {
      cloud.puts.push({ serverId: sid, token: auth, lease: l, at: Date.now(), status: 400 });
      return send(400, { error: { message: "only sealed leases are accepted", code: "sealed_lease_required" } });
    }
    const { sig, ...rest } = l;
    if (!verifyMessage(cloud.edPubs.get(sid) ?? "", `melon-endpoint/1\n${canon(rest)}`, sig)) return send(403, { error: { message: "bad lease signature" } });
    if (cur && (l.generation < cur.generation || (l.generation === cur.generation && l.issuedAt < cur.issuedAt))) {
      cloud.puts.push({ serverId: sid, token: auth, lease: l, at: Date.now(), status: 409 });
      return send(409, { error: { message: "a newer lease is already published", code: "stale" } });
    }
    cloud.leases.set(sid, l);
    cloud.puts.push({ serverId: sid, token: auth, lease: l, at: Date.now(), status: 200 });
    return send(200, { generation: l.generation });
  }
  send(404, { error: { message: "no route" } });
});

// ── a fake cloudflared: a fresh trycloudflare host name per start, then it stays up until killed ───────────────────
let cfdDir = "";
async function fakeCloudflared(): Promise<string> {
  cfdDir = await mkdtemp(join(tmpdir(), "melon-pubcfd-"));
  const bin = join(cfdDir, "cloudflared");
  writeFileSync(
    bin,
    `#!/bin/sh
n=$(cat "${cfdDir}/n" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${cfdDir}/n"
echo "INF Requesting new quick Tunnel on trycloudflare.com..." >&2
echo "INF |  https://pub-tunnel-$n.trycloudflare.com  |" >&2
echo "INF Registered tunnel connection connIndex=0 location=test protocol=quic" >&2
exec sleep 3600
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

async function serverCore(home?: string) {
  process.env.MELON_HOME = home ?? (await mkdtemp(join(tmpdir(), "melon-pubsrv-")));
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const runtime = new RemoteRuntime(ctx, "9.9.9-test");
  const router = new Router(buildModules(ctx, { runtime, client: null }));
  runtime.attachRouter(router);
  const s = await runtime.listen({ host: "127.0.0.1", port: 0 });
  await router.init();
  s.setReady();
  const events: any[] = [];
  ctx.bus.subscribe((ev, p) => {
    if (ev === "remote.server") events.push(p);
  });
  return {
    ctx,
    runtime,
    router,
    events,
    home: ctx.config.home,
    base: `ws://127.0.0.1:${s.port}`,
    async stop() {
      await runtime.dispose();
      await router.dispose();
    },
  };
}
type ServerCore = Awaited<ReturnType<typeof serverCore>>;

const tunnelUrlOf = (l: SignedServerEndpoint, key?: Buffer): string | undefined =>
  (l.box ? openSealedLease(l, key!)?.urls : l.urls)?.find((u) => u.kind === "tunnel")?.url;

before(async () => {
  process.env.MELON_CLOUDFLARED = await fakeCloudflared();
  await new Promise<void>((r) => httpCloud.listen(0, "127.0.0.1", () => r()));
  cloud.url = `http://127.0.0.1:${(httpCloud.address() as { port: number }).port}`;
});
after(() => {
  delete process.env.MELON_CLOUDFLARED;
  httpCloud.close();
});

// ── the server side ─────────────────────────────────────────────────────────────────────────────────

let S: ServerCore;
let key: Buffer;
const sidS = () => S.runtime.identity.serverId;

test("a linked server publishes every new tunnel host name at once (higher generation); a dead tunnel is restarted and its new name published", async () => {
  S = await serverCore();
  const r = S.runtime;
  // Linked the way a desktop does it: the server's statement, registered with the account, the credential handed over.
  const { serverToken } = await registerServer(cloud.url, "user-token", r.attest(cloud.account));
  key = leaseKey(randomBytes(32), sidS());
  await r.setCloudDiscovery({ url: cloud.url, serverToken, leaseKey: key.toString("base64url"), account: cloud.account });
  assert.equal(r.discoveryStatus().state, "idle", "no address yet: nothing published");
  assert.equal(cloud.okPuts(sidS()).length, 0);

  await r.configure({ tunnel: true });
  // Direct addresses follow the tunnel and may be published a moment before it is up: wait for the tunnel's.
  await until(() => cloud.okPuts(sidS()).some((p) => !!tunnelUrlOf(p.lease, key)), 10_000, "the first tunnel address in the cloud");
  const first = cloud.okPuts(sidS()).filter((p) => !!tunnelUrlOf(p.lease, key)).at(-1)!;
  assert.ok(first.lease.box, "published sealed: Melon Cloud doesn't see the address");
  assert.equal((first.lease as { urls?: unknown }).urls, undefined);
  const url1 = tunnelUrlOf(first.lease, key)!;
  assert.match(url1, /^wss:\/\/pub-tunnel-\d+\.trycloudflare\.com$/);
  const opened = openSealedLease(first.lease, key)!;
  assert.equal(checkLease(opened, r.identity.file.publicKey, undefined, Date.now(), key).ok, true);
  // The server's name travels only inside the box: the published body never carries it in the clear, and a device with
  // the account keyring reads it there (any other key reads nothing).
  const name = r.identity.file.name;
  assert.ok(name);
  assert.equal(JSON.stringify(first.lease).includes(name), false, "no plaintext server name in the published lease");
  assert.equal(sealedLeaseName(first.lease, key), name);
  assert.deepEqual(openLeaseUrls(key, first.lease.serverId, first.lease.generation, first.lease.box!), { urls: opened.urls, name });
  assert.equal(sealedLeaseName(first.lease, randomBytes(32)), null);
  // (The fake cloud records a PUT as it arrives; the server's status changes once it has read the answer.)
  await until(() => r.discoveryStatus().state === "ok", 5000, "status ok");

  // The tunnel dies (a crash, or the health check gave up on it): it comes back with a new host name, published at once.
  const n0 = cloud.okPuts(sidS()).length;
  r.tunnel.restart("test: tunnel died");
  // (While it restarts, the direct addresses alone are published: no dead tunnel name is left in the cloud.)
  const newTunnel = (p: { lease: unknown }) => { const u = tunnelUrlOf(p.lease as never, key); return !!u && u !== url1; };
  await until(() => cloud.okPuts(sidS()).slice(n0).some(newTunnel), 15_000, "the new host name in the cloud");
  const next = cloud.okPuts(sidS()).slice(n0).find(newTunnel)!;
  const url2 = tunnelUrlOf(next.lease, key)!;
  assert.notEqual(url2, url1);
  assert.ok(next.lease.generation > first.lease.generation, "higher generation");
  assert.equal(r.tunnel.url && r.tunnel.url.replace("https:", "wss:"), url2);
  const upAt = r.tunnel.status.since!;
  assert.ok(next.at - upAt < 2000, `published right when the tunnel came up (${next.at - upAt} ms)`);
  // While it was down, nothing empty was published: clients kept the last good lease.
  assert.ok(cloud.okPuts(sidS()).every((p) => (openSealedLease(p.lease, key)?.urls.length ?? 0) > 0));
  const statusFile = (): any => JSON.parse(readFileSync(join(S.home, "environment", "discovery-status.json"), "utf8"));
  await until(() => statusFile().state === "ok" && statusFile().lastPublished?.generation === next.lease.generation, 5000, "the status file to follow");
  const st = statusFile();
  assert.equal(JSON.stringify(st).includes(key.toString("base64url")), false, "the status file holds no secrets");
});

test("Melon Cloud down: publishing is retried with backoff and lands as soon as it is back", async () => {
  const r = S.runtime;
  cloud.mode = "down";
  const failedBefore = cloud.puts.filter((p) => p.status === 503).length;
  const n0 = cloud.okPuts(sidS()).length;
  r.tunnel.restart("test: new host name while the cloud is down");
  await until(() => cloud.puts.filter((p) => p.status === 503).length >= failedBefore + 3, 15_000, "several retries");
  assert.equal(r.discoveryStatus().state, "retrying");
  assert.ok(r.discoveryStatus().lastError?.message);
  assert.ok(r.discoveryStatus().nextRetryAt);
  const st = JSON.parse(readFileSync(join(S.home, "environment", "discovery-status.json"), "utf8"));
  assert.equal(st.state, "retrying");
  cloud.mode = "ok";
  // The lease that lands carries the new tunnel name (a direct-only one may land first while the tunnel comes up).
  const current = (p: { lease: unknown }) => !!r.tunnel.url && tunnelUrlOf(p.lease as never, key) === r.tunnel.url.replace("https:", "wss:");
  await until(() => cloud.okPuts(sidS()).slice(n0).some(current), 15_000, "the retry to land");
  await until(() => r.discoveryStatus().state === "ok", 2000, "status ok");
});

test("a rejected credential stops the retries, shows in the status, and is announced to connected devices", async () => {
  const r = S.runtime;
  cloud.rotate(sidS()); // the registration was replaced elsewhere: this server's token no longer works
  r.tunnel.restart("test: new host name with a dead token");
  await until(() => r.discoveryStatus().state === "rejected", 15_000, "rejected");
  const attempts = cloud.puts.filter((p) => p.serverId === sidS() && p.status === 401).length;
  await sleep(1200);
  assert.equal(cloud.puts.filter((p) => p.serverId === sidS() && p.status === 401).length, attempts, "no retry storm");
  assert.ok(S.events.some((e) => e.discovery?.state === "rejected"), "remote.server {discovery: rejected} went out");
  // Linking again (what a device with credentials does on that event) gets it publishing at once.
  const { serverToken } = await registerServer(cloud.url, "user-token", r.attest(cloud.account));
  const n0 = cloud.okPuts(sidS()).length;
  await r.setCloudDiscovery({ url: cloud.url, serverToken, leaseKey: key.toString("base64url"), account: cloud.account });
  await until(() => cloud.okPuts(sidS()).length > n0, 5000, "publishing again");
  await until(() => r.discoveryStatus().state === "ok", 5000, "status ok");
});

test("a restarted server keeps publishing by itself (restored credential and tunnel, no client connected)", async () => {
  const home = S.home;
  const sid = sidS();
  const before = cloud.okPuts(sid).at(-1)!;
  await S.stop();
  assert.equal(cloud.deletes.filter((d) => d.serverId === sid).length, 0, "a shutdown doesn't take the lease down");
  S = await serverCore(home);
  assert.equal(S.runtime.identity.serverId, sid);
  // The last tunnel name published before, and the first one after (direct-only leases may come between).
  const tunnelOf = (p: { lease: unknown }) => tunnelUrlOf(p.lease as never, key);
  const oldUrl = cloud.okPuts(sid).slice(0, cloud.okPuts(sid).indexOf(before) + 1).map(tunnelOf).filter(Boolean).at(-1);
  const fresh = () => cloud.okPuts(sid).slice(cloud.okPuts(sid).indexOf(before) + 1).find((p) => p.lease.generation > before.lease.generation && !!tunnelOf(p));
  await until(() => !!fresh(), 15_000, "a publish after the restart");
  const after = fresh()!;
  assert.equal(after.token, before.token, "the stored server credential");
  assert.notEqual(tunnelOf(after), oldUrl, "the restarted tunnel's new host name");
  assert.equal(S.runtime.discoveryStatus().cloud?.account, cloud.account);
});

test("turning remote access off takes the lease down (no dead address left in the cloud); on again publishes", async () => {
  const r = S.runtime;
  const sid = sidS();
  await r.configure({ tunnel: false });
  await until(() => cloud.deletes.some((d) => d.serverId === sid), 5000, "the lease to be unpublished");
  assert.equal(cloud.leases.has(sid), false);
  const n0 = cloud.okPuts(sid).length;
  await r.configure({ tunnel: true });
  await until(() => cloud.okPuts(sid).length > n0, 10_000, "published again");
  await S.stop();
});

test("a server linked without the account's lease key publishes nothing (it takes down a lease it had, once)", async () => {
  const U = await serverCore();
  try {
    const r = U.runtime;
    const sid = r.identity.serverId;
    const { serverToken } = await registerServer(cloud.url, "user-token", r.attest(cloud.account));
    await r.setCloudDiscovery({ url: cloud.url, serverToken, account: cloud.account });
    const d0 = cloud.deletes.filter((d) => d.serverId === sid).length;
    await r.configure({ tunnel: true });
    await until(() => cloud.deletes.filter((d) => d.serverId === sid).length > d0, 10_000, "the old lease taken down");
    await new Promise((res) => setTimeout(res, 600));
    assert.equal(cloud.puts.filter((p) => p.serverId === sid).length, 0, "no lease sent at all, so no address in the clear");
    assert.equal(cloud.deletes.filter((d) => d.serverId === sid).length, d0 + 1, "taken down once, not on every refresh");
    await r.configure({ tunnel: false });
  } finally {
    await U.stop();
  }
});

// ── the client side: linking ────────────────────────────────────────────────────────────────────────

async function clientCore() {
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-pubcli-"));
  const config = loadConfig();
  const ctx: CoreContext = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const sup = new EnvironmentSupervisor(ctx, { watchNetwork: false, timings: { probeTimeoutMs: 1500, backoffBaseMs: 100, backoffMaxMs: 500 } });
  const router = new Router(buildModules(ctx, { runtime: null, client: sup }));
  router.interceptor = sup;
  await router.init();
  return {
    ctx,
    sup,
    router,
    async stop() {
      await sup.dispose();
      await router.dispose();
    },
  };
}

test("a server set up with credentials (SSH-style enrollment) gets linked with no Space shared, sealed, retried while the cloud is down, and re-linked after a rejection", async () => {
  const srv = await serverCore();
  const cli = await clientCore();
  const sid = srv.runtime.identity.serverId;
  try {
    // What SSH bootstrap does: a pre-approved invitation bound to this device's key, full access (a credential holder).
    const inv = srv.runtime.invite({ preApproved: true, scopes: ["*"], boundKey: cli.sup.deviceIdentity.publicKey, createdBy: "ssh-bootstrap" });
    const link = `${inv.link}&u=${encodeURIComponent(srv.base)}`;
    const summary = await cli.sup.pairUrl(link, "Server");
    assert.equal(summary.state, "connected");
    assert.equal((await cli.ctx.store.listSpaces()).length, 0, "no Space at all");

    // Signed in without the account keyring and no synced Space: addresses would go to the cloud in the clear → not linked.
    cli.sup.setCloud({ base: cloud.url, token: "user-token", discoveryKey: null });
    await sleep(600);
    assert.equal(cloud.registrations.filter((x) => x.serverId === sid).length, 0);
    assert.equal(srv.runtime.discoveryStatus().cloud, null);

    // With the keyring (its discovery key) — and Melon Cloud unreachable at first: retried until it is back.
    cloud.mode = "down";
    const dk = randomBytes(32);
    const hits0 = cloud.downHits;
    cli.sup.setCloud({ base: cloud.url, token: "user-token-2", discoveryKey: dk });
    await until(() => cloud.downHits >= hits0 + 3, 10_000, "the link attempt to be retried");
    assert.equal(srv.runtime.discoveryStatus().cloud, null);
    cloud.mode = "ok";
    await until(() => cloud.registrations.some((x) => x.serverId === sid), 10_000, "the server registered to the account");
    // The registration is the server's statement alone: no name (it is sealed in the server's lease box).
    const reg = cloud.registrations.find((x) => x.serverId === sid)!;
    assert.deepEqual(Object.keys(reg.body).sort(), ["edPub", "issuedAt", "serverId", "signature"]);
    assert.equal(JSON.stringify(reg.body).includes(srv.runtime.identity.file.name), false);
    await until(() => srv.runtime.discoveryStatus().cloud !== null, 5000, "the server holding its credential");
    const st = srv.runtime.discoveryStatus();
    assert.equal(st.cloud!.account, cloud.account);
    assert.equal(st.cloud!.sealed, true);
    assert.equal(srv.runtime.settings.publish, true);

    // A reconnect doesn't register it again (no token churn across the account's devices).
    const regs = cloud.registrations.filter((x) => x.serverId === sid).length;
    await cli.sup.syncServerDiscovery(summary.environmentId);
    assert.equal(cloud.registrations.filter((x) => x.serverId === sid).length, regs);

    // It publishes by itself, sealed with the lease key this device derives from the account's discovery key.
    await srv.runtime.configure({ tunnel: true });
    await until(() => cloud.okPuts(sid).length >= 1, 10_000, "the server's first lease");
    const k = leaseKey(dk, sid);
    assert.match(tunnelUrlOf(cloud.okPuts(sid).at(-1)!.lease, k)!, /^wss:\/\/pub-tunnel-\d+\.trycloudflare\.com$/);
    // The sealed lease names the server for a device holding the keyring (and only for it).
    assert.equal(sealedLeaseName(cloud.okPuts(sid).at(-1)!.lease, k), srv.runtime.identity.file.name);
    assert.equal(JSON.stringify(cloud.okPuts(sid).at(-1)!.lease).includes(srv.runtime.identity.file.name), false);

    // The cloud rejects its token (registered again elsewhere): the server says so, this device links it again.
    cloud.rotate(sid);
    const n0 = cloud.okPuts(sid).length;
    srv.runtime.tunnel.restart("test: new host name, dead token");
    await until(() => cloud.registrations.filter((x) => x.serverId === sid).length > regs, 10_000, "re-registered after the rejection");
    await until(() => cloud.okPuts(sid).length > n0, 10_000, "publishing again with the new token");
    await until(() => srv.runtime.discoveryStatus().state === "ok", 3000, "status ok");
  } finally {
    await cli.stop();
    await srv.stop();
  }
  assert.ok(existsSync(join(srv.home, "environment", "discovery-status.json")));
});

test("the Mac's own server: the app's cloud session links it (sealed) without waiting for Melon Cloud, retrying while it is down", async () => {
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-pubmac-"));
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const runtime = new RemoteRuntime(ctx, "9.9.9-test");
  const sup = new EnvironmentSupervisor(ctx, { watchNetwork: false });
  const router = new Router(buildModules(ctx, { runtime, client: sup }));
  runtime.attachRouter(router);
  router.interceptor = sup;
  await router.init();
  try {
    cloud.mode = "down";
    const hits0 = cloud.downHits;
    const t0 = Date.now();
    const dk = randomBytes(32);
    const out = (await router.dispatch("remote.cloudSession", { url: cloud.url, accessToken: "user-token", version: "9.9.9-test", publishLocal: false, discoveryKey: dk.toString("base64url") } as never)) as { discovery: boolean };
    assert.equal(out.discovery, true);
    assert.ok(Date.now() - t0 < 1000, "the shell isn't kept waiting on Melon Cloud");
    await until(() => cloud.downHits >= hits0 + 3, 10_000, "retries while the cloud is down");
    cloud.mode = "ok";
    await until(() => runtime.discoveryStatus().cloud?.sealed === true, 10_000, "this Mac's server linked");
    assert.equal(runtime.discoveryStatus().cloud!.account, cloud.account);
    // The same session again (token refresh, Core restart of the shell): no new registration.
    const regs = cloud.registrations.length;
    await router.dispatch("remote.cloudSession", { url: cloud.url, accessToken: "user-token", version: "9.9.9-test", publishLocal: false, discoveryKey: dk.toString("base64url") } as never);
    await sleep(500);
    assert.equal(cloud.registrations.length, regs);
    // Signing out stops publishing and forgets the credential.
    await router.dispatch("remote.cloudSession", { signedOut: true } as never);
    assert.equal(runtime.discoveryStatus().cloud, null);
  } finally {
    cloud.mode = "ok";
    await sup.dispose();
    await runtime.dispose();
    await router.dispose();
  }
});

test("a sink holding a newer lease (409 stale, restored server state) makes the generation jump past it once", async () => {
  const { LeasePublisher } = await import("../src/remote/discovery.js");
  const { RpcError } = await import("@melon/rpc-protocol");
  const { generateEd25519, signMessage } = await import("../src/remote/crypto.js");
  const kp = generateEd25519();
  let state = { generation: 3, urls: [{ kind: "tunnel" as const, url: "wss://a.trycloudflare.com" }], updatedAt: 0 };
  const got: number[] = [];
  let conflicts = 0;
  const pub = new LeasePublisher({
    serverId: "ms2_test",
    sign: (m) => signMessage(kp.privateKeyPem, m),
    state: () => state,
    bumpGeneration: () => {
      state = { ...state, generation: Math.max(state.generation + 1, Math.floor(Date.now() / 1000)) };
    },
  });
  pub.addSink({
    name: "t",
    async publish(l) {
      if (l.generation < 1000) {
        conflicts++;
        throw new RpcError("conflict", "a newer lease is already published");
      }
      got.push(l.generation);
    },
    async unpublish() {},
  });
  await pub.settled();
  assert.equal(conflicts, 1);
  assert.equal(got.length, 1);
  assert.ok(got[0]! >= Math.floor(Date.now() / 1000) - 5);
  pub.dispose();
});
