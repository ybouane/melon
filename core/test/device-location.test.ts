/**
 * A Space whose location is a folder on another of the account's devices (docs/REMOTE-PROTOCOL.md §7.1, "location"):
 * that device's own Melon Server (its Mac's Core) hosts it, every other device reaches it through account access.
 *
 * Two Mac Cores, A and B, each with its own server, and a fake Melon Cloud:
 *   - B hosts the Space: the app's cloud session links B's server to the account and it publishes its lease, account
 *     access lists the Space (B is the credential holder, basis local) and remote access is turned on;
 *   - A, the Space's previous host, relinquishes it: once its copy is bound to B's server, A's own server takes the
 *     Space out of its account access (even across a restart, when this run never listed it);
 *   - A then opens the Space on B through the lease and the account proof (no grant), its files are B's, and the
 *     sidebar status names B's server; `remote.accountServers` lists B as online;
 *   - an unresolvable server never shows "connecting" forever: it reports what it waits for.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Space } from "@melon/types";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";
import { RemoteRuntime } from "../src/remote/runtime.js";
import { EnvironmentSupervisor } from "../src/remote/supervisor.js";
import { sealLease, updateEndpoint, type SignedServerEndpoint } from "../src/remote/endpoint.js";
import { verifyMessage } from "../src/remote/crypto.js";
import { accountAccessSeed, leaseKey, newKeyring, type Keyring } from "../src/secure/vault.js";

process.env.MELON_LEASE_RETRY_MS = "100";
process.env.MELON_TUNNEL_HEALTH_MS = "0";
process.env.MELON_LEASE_RETRY_MAX_MS = "400";
process.env.MELON_LINK_RETRY_MS = "100";
delete process.env.MELON_SOCK;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean | Promise<boolean>, ms = 10_000, what = "condition"): Promise<void> => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
};

// ── a fake Melon Cloud: registration, lease publishing, the account's server list ──────────────────────
const cloud = {
  account: "acc_loc",
  url: "",
  tokens: new Map<string, string>(),
  edPubs: new Map<string, string>(),
  /** Every registration body as received (the real cloud stores none of a server's name). */
  registrations: [] as Record<string, unknown>[],
  leases: new Map<string, SignedServerEndpoint>(),
  /** What `GET /v1/servers` hands out instead of the published lease (a reachable address for the test). */
  served: new Map<string, SignedServerEndpoint>(),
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
  if (req.method === "GET" && u.pathname === "/v1/account") return send(200, { account: { id: cloud.account } });
  if (req.method === "POST" && u.pathname === "/v1/servers") {
    if (!verifyMessage(b.edPub, `melon-register/1\n${cloud.account}\n${b.serverId}\n${b.issuedAt}`, b.signature)) return send(403, { error: { message: "bad" } });
    const tok = `mst_${String(b.serverId).slice(4)}.${randomBytes(6).toString("hex")}`;
    cloud.tokens.set(b.serverId, tok);
    cloud.edPubs.set(b.serverId, b.edPub);
    cloud.registrations.push(b);
    return send(200, { serverToken: tok });
  }
  if (req.method === "GET" && u.pathname === "/v1/servers")
    return send(200, {
      servers: [...cloud.edPubs].map(([serverId, edPub]) => ({
        serverId,
        edPub,
        lease: cloud.served.get(serverId) ?? cloud.leases.get(serverId) ?? null,
        registeredAt: 1,
      })),
    });
  const m = /^\/v1\/servers\/([^/]+)\/endpoint$/.exec(u.pathname);
  if (m) {
    const sid = decodeURIComponent(m[1]!);
    if (req.method === "GET") return send(200, { lease: cloud.served.get(sid) ?? cloud.leases.get(sid) ?? null, edPub: cloud.edPubs.get(sid) });
    if (cloud.tokens.get(sid) !== auth) return send(401, { error: { message: "token", code: "invalid_token" } });
    if (req.method === "DELETE") {
      cloud.leases.delete(sid);
      res.writeHead(204).end();
      return;
    }
    cloud.leases.set(sid, b);
    return send(200, { generation: b.generation });
  }
  send(404, { error: { message: "no route" } });
});

let cfdDir = "";
before(async () => {
  cfdDir = await mkdtemp(join(tmpdir(), "melon-loccfd-"));
  const bin = join(cfdDir, "cloudflared");
  writeFileSync(
    bin,
    `#!/bin/sh
n=$(cat "${cfdDir}/n" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${cfdDir}/n"
echo "INF |  https://loc-tunnel-$n.trycloudflare.com  |" >&2
echo "INF Registered tunnel connection connIndex=0 location=test protocol=quic" >&2
exec sleep 3600
`,
  );
  chmodSync(bin, 0o755);
  process.env.MELON_CLOUDFLARED = bin;
  await new Promise<void>((r) => httpCloud.listen(0, "127.0.0.1", () => r()));
  cloud.url = `http://127.0.0.1:${(httpCloud.address() as { port: number }).port}`;
});
after(() => {
  delete process.env.MELON_CLOUDFLARED;
  httpCloud.close();
});

/** A Mac's Core: its own Melon Server (runtime, listening) and the client side (supervisor), as the app runs it. */
async function macCore(label: string, home?: string) {
  process.env.MELON_HOME = home ?? (await mkdtemp(join(tmpdir(), `melon-loc-${label}-`)));
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const runtime = new RemoteRuntime(ctx, "9.9.9-test");
  const sup = new EnvironmentSupervisor(ctx, { watchNetwork: false });
  const router = new Router(buildModules(ctx, { runtime, client: sup }));
  runtime.attachRouter(router);
  router.interceptor = sup;
  const s = await runtime.listen({ host: "127.0.0.1", port: 0 });
  await router.init();
  s.setReady();
  return {
    ctx,
    runtime,
    sup,
    router,
    home: ctx.config.home,
    base: `ws://127.0.0.1:${s.port}`,
    sid: () => runtime.identity.serverId,
    async stop() {
      await sup.dispose();
      await runtime.dispose();
      await router.dispose();
    },
  };
}

const seed = (k: Keyring, serverId: string) => accountAccessSeed(Buffer.from(k.keys[String(k.epoch)]!, "base64url"), serverId).toString("base64url");
const session = (k: Keyring, dk: Buffer, servers: string[], publishLocal: boolean) => ({
  url: cloud.url,
  accessToken: "user-token",
  version: "9.9.9-test",
  buildKey: "k".repeat(40),
  publishLocal,
  discoveryKey: dk.toString("base64url"),
  accountAccess: { epoch: k.epoch, keys: Object.fromEntries(servers.map((s) => [s, seed(k, s)])) },
});

test("a folder on another device: B's own server hosts and publishes it, A relinquishes it and opens it on B with the account proof", async () => {
  const keyring = newKeyring(cloud.account, randomBytes(32));
  const dk = randomBytes(32);
  const B = await macCore("b");
  const A = await macCore("a");
  try {
    const repoA = await mkdtemp(join(tmpdir(), "melon-loc-repo-a-"));
    const repoB = await mkdtemp(join(tmpdir(), "melon-loc-repo-b-"));
    writeFileSync(join(repoA, "where.txt"), "on A\n");
    writeFileSync(join(repoB, "where.txt"), "on B\n");
    const id = randomUUID();

    // A created the Space in one of its folders; available on all the account's devices.
    await A.router.dispatch("spaces.create", { id, name: "macbook", folder: { path: repoA }, sync: { enabled: true, origin: "local", accountAccess: true } } as never);
    await A.router.dispatch("remote.cloudSession", session(keyring, dk, [A.sid(), B.sid()], true) as never);
    await until(() => !!A.runtime.authority.accountAccess()?.spaces.includes(id), 8000, "A's server to list the Space");

    // On B, the person sets the Space to a folder on B: the shell makes B its host (origin local, B's folder).
    await B.router.dispatch("spaces.create", { id, name: "macbook", folder: { path: repoB }, sync: { enabled: true, origin: "local", accountAccess: true } } as never);
    await B.router.dispatch("remote.cloudSession", session(keyring, dk, [B.sid(), A.sid()], true) as never);
    // B's own server: credential holder for its local Space, remote access on, linked to the account and publishing.
    await until(() => !!B.runtime.authority.accountAccess()?.spaces.includes(id), 8000, "B's server to list the Space");
    await until(() => !!B.runtime.settings.tunnel, 8000, "remote access on B");
    await until(() => B.runtime.discoveryStatus().cloud?.sealed === true, 10_000, "B's server linked to the account (sealed)");
    await until(() => !!cloud.leases.get(B.sid())?.box, 10_000, "B's sealed lease in Melon Cloud");
    const acc = B.runtime.authority.accountAccess()!;
    assert.equal(acc.epoch, keyring.epoch);

    // The test's devices reach B directly (the fake tunnel's name doesn't exist): the cloud hands out that lease.
    updateEndpoint(B.home, [{ kind: "direct", url: B.base }]);
    // Sealed like every lease in Melon Cloud: the box carries the addresses AND B's server name, which A reads there
    // (Melon Cloud lists no names).
    cloud.served.set(B.sid(), sealLease((m) => B.runtime.identity.sign(m), B.runtime.publisher.current()!, leaseKey(dk, B.sid()), B.runtime.identity.file.name) as SignedServerEndpoint);
    assert.ok(cloud.registrations.length > 0 && cloud.registrations.every((r) => !("name" in r)), "registrations carry no server name");

    // A relinquishes: its copy now names B's server. A's own server takes the Space out of its account access.
    await A.router.dispatch("spaces.update", {
      id,
      patch: { folder: { path: repoB, environmentId: B.sid(), remoteSpaceId: id }, sync: { enabled: true, origin: "remote", accountAccess: true } },
    } as never);
    await until(() => !A.runtime.authority.accountAccess()?.spaces?.includes(id), 8000, "A's server to drop the Space");

    // A opens it on B: no grant, B's files.
    const got = (await A.router.dispatch("fs.read", { spaceId: id, path: "where.txt" } as never)) as { content: string };
    assert.equal(got.content, "on B\n");
    const row = B.runtime.authority.list().find((d) => d.publicKey === A.sup.deviceIdentity.publicKey)!;
    assert.equal(row.basis, "account");
    assert.deepEqual(row.spaces, [id]);
    // The sidebar names B's server, and B is listed as online.
    await until(async () => {
      const st = (await A.router.dispatch("remote.spaceStatus", {} as never)) as { spaceId: string; state: string; host?: string }[];
      const s = st.find((x) => x.spaceId === id);
      return s?.state === "connected" && s.host === B.runtime.identity.file.name;
    }, 8000, "A's status to say connected to B");
    const servers = (await A.router.dispatch("remote.accountServers", {} as never)) as { serverId: string; name: string; online: boolean }[];
    assert.equal(servers.find((s) => s.serverId === B.sid())?.online, true);
    // The name came from the sealed box: Melon Cloud listed none.
    assert.equal(servers.find((s) => s.serverId === B.sid())?.name, B.runtime.identity.file.name);
  } finally {
    await A.stop();
    await B.stop();
  }
});

test("the previous host drops a moved Space from its account access after a restart too; an unknown server reports what it waits for", async () => {
  const keyring = newKeyring(cloud.account, randomBytes(32));
  const dk = randomBytes(32);
  let A = await macCore("a2");
  const home = A.home;
  const id = randomUUID();
  const repo = await mkdtemp(join(tmpdir(), "melon-loc-repo-c-"));
  await A.router.dispatch("spaces.create", { id, name: "S", folder: { path: repo }, sync: { enabled: true, origin: "local", accountAccess: true } } as never);
  await A.router.dispatch("remote.cloudSession", session(keyring, dk, [A.sid()], false) as never);
  await until(() => !!A.runtime.authority.accountAccess()?.spaces.includes(id), 8000, "A's server to list the Space");
  await A.stop();

  // Restarted, and meanwhile the Space moved to a server A can't find (another device, not registered).
  A = await macCore("a2", home);
  try {
    const other = "ms2_" + "a".repeat(32);
    await A.router.dispatch("spaces.update", { id, patch: { folder: { path: "/elsewhere", environmentId: other, remoteSpaceId: id }, sync: { enabled: true, origin: "remote", accountAccess: true } } } as never);
    await A.router.dispatch("remote.cloudSession", session(keyring, dk, [A.sid()], false) as never);
    await until(() => !A.runtime.authority.accountAccess()?.spaces?.includes(id), 8000, "A's server to drop the moved Space");
    const st = (await A.router.dispatch("remote.spaceStatus", {} as never)) as { spaceId: string; state: string; detail?: string }[];
    const s = st.find((x) => x.spaceId === id)!;
    assert.equal(s.state, "offline");
    assert.match(s.detail ?? "", /Available on all my devices/, "no account key for that server: says how to make it available");
  } finally {
    await A.stop();
  }
});

test("a Space moved to no folder leaves its previous host's account access (after a restart too) and has no connection", async () => {
  const keyring = newKeyring(cloud.account, randomBytes(32));
  const dk = randomBytes(32);
  let A = await macCore("a3");
  const home = A.home;
  const id = randomUUID();
  const repo = await mkdtemp(join(tmpdir(), "melon-loc-repo-d-"));
  await A.router.dispatch("spaces.create", { id, name: "S", folder: { path: repo }, sync: { enabled: true, origin: "local", accountAccess: true } } as never);
  await A.router.dispatch("remote.cloudSession", session(keyring, dk, [A.sid()], false) as never);
  await until(() => !!A.runtime.authority.accountAccess()?.spaces.includes(id), 8000, "A's server to list the Space");
  await A.stop();

  // Restarted, and meanwhile the Space's location became "no folder": device-neutral, its tools run on each device.
  A = await macCore("a3", home);
  try {
    await A.router.dispatch("spaces.update", { id, patch: { folder: null, sync: { enabled: true, origin: "local", accountAccess: true } } } as never);
    await A.router.dispatch("remote.cloudSession", session(keyring, dk, [A.sid()], false) as never);
    await until(() => !A.runtime.authority.accountAccess()?.spaces?.includes(id), 8000, "A's server to drop the Space with no folder");
    const st = (await A.router.dispatch("remote.spaceStatus", {} as never)) as { spaceId: string }[];
    assert.equal(st.find((x) => x.spaceId === id), undefined, "no server, so no connection to show");
  } finally {
    await A.stop();
  }
});
