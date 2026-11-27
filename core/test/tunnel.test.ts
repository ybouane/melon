/**
 * Cloudflare Quick Tunnel transport. Unit tests use a fake `cloudflared` (no network): URL parsing, supervision with
 * restart + backoff, hostname rotation bumping the persisted endpoint generation, and one tunnel at a time.
 * `MELON_TEST_REAL_TUNNEL=1` also runs a real Quick Tunnel (trycloudflare.com) and a full secure session through it.
 */
import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";
import { RemoteRuntime } from "../src/remote/runtime.js";
import { QuickTunnel } from "../src/remote/tunnel.js";
import { loadEndpointState } from "../src/remote/endpoint.js";
import { EnvironmentClient } from "../src/remote/connection.js";
import { loadOrCreateDevice } from "../src/remote/device.js";

// These tests are about the tunnel: servers here publish it alone (direct addresses would rightly win).
process.env.MELON_DIRECT_FOLLOWS_TUNNEL = "0";

/** A cloudflared stand-in: prints a fresh quick-tunnel URL (counter in a file), registers, then lives or dies. */
async function fakeCloudflared(dir: string, lifeMs: number): Promise<string> {
  const bin = join(dir, "cloudflared");
  writeFileSync(
    bin,
    `#!/bin/sh
n=$(cat "${dir}/n" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${dir}/n"
echo "$@" >> "${dir}/args"
echo "INF Requesting new quick Tunnel on trycloudflare.com..." >&2
echo "INF |  https://fake-tunnel-$n.trycloudflare.com  |" >&2
echo "INF Registered tunnel connection connIndex=0 location=test protocol=quic" >&2
sleep ${lifeMs / 1000}
exit 1
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

const until = async (cond: () => boolean, ms: number, what: string) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

test("quick tunnel: parses the URL, restarts after a crash with backoff, reports each new host name", async () => {
  const dir = await mkdtemp(join(tmpdir(), "melon-cfd-"));
  const bin = await fakeCloudflared(dir, 0.4 * 1000);
  const t = new QuickTunnel({ home: dir, port: () => 4242, binary: async () => bin, maxBackoffMs: 300, healthMs: 0 });
  const urls: string[] = [];
  t.on("url", (u: string) => urls.push(u));
  t.start();
  await until(() => urls.length >= 2, 10_000, "a restart with a new host name");
  assert.equal(urls[0], "https://fake-tunnel-1.trycloudflare.com");
  assert.equal(urls[1], "https://fake-tunnel-2.trycloudflare.com");
  assert.ok(t.status.restarts >= 1);
  await t.stop();
  assert.equal(t.status.state, "stopped");
  const args = (await import("node:fs")).readFileSync(join(dir, "args"), "utf8").split("\n")[0]!;
  assert.match(args, /tunnel --no-autoupdate --config \S+cloudflared-quick\.yml --url http:\/\/127\.0\.0\.1:4242/);
});

test("a server's tunnel restart bumps the endpoint generation and re-signs its lease (no re-pairing)", async () => {
  const home = await mkdtemp(join(tmpdir(), "melon-tunsrv-"));
  const dir = await mkdtemp(join(tmpdir(), "melon-cfd2-"));
  process.env.MELON_CLOUDFLARED = await fakeCloudflared(dir, 600);
  process.env.MELON_HOME = home;
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const runtime = new RemoteRuntime(ctx, "t");
  const router = new Router(buildModules(ctx, { runtime, client: null }));
  runtime.attachRouter(router);
  await router.init();
  try {
    await runtime.configure({ tunnel: true });
    // Host name 1 (generation 1), the tunnel dies (its dead name leaves the set: 2), host name 2 (3).
    await until(() => loadEndpointState(home).generation >= 3 && loadEndpointState(home).urls.length > 0, 15_000, "two tunnel host names");
    const lease = runtime.endpoint();
    assert.equal(lease.serverId, runtime.identity.serverId);
    assert.ok(lease.generation >= 3);
    assert.match(lease.urls[0]!.url, /^wss:\/\/fake-tunnel-\d+\.trycloudflare\.com$/);
    assert.equal((await import("../src/remote/endpoint.js")).checkLease(lease, runtime.identity.file.publicKey).ok, true);
  } finally {
    delete process.env.MELON_CLOUDFLARED;
    await runtime.dispose();
    await router.dispose();
  }
});

test("REAL Cloudflare Quick Tunnel: public URL, then a full Noise session through Cloudflare", { skip: !process.env.MELON_TEST_REAL_TUNNEL }, async () => {
  const home = await mkdtemp(join(tmpdir(), "melon-realtun-"));
  process.env.MELON_HOME = home;
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const runtime = new RemoteRuntime(ctx, "t");
  const router = new Router(buildModules(ctx, { runtime, client: null }));
  runtime.attachRouter(router);
  await router.init();
  try {
    await runtime.configure({ tunnel: true });
    await until(() => !!runtime.tunnel.url, 60_000, "a trycloudflare.com URL");
    const url = runtime.endpoint().urls.find((u) => u.kind === "tunnel")!.url;
    assert.match(url, /^wss:\/\/[a-z0-9-]+\.trycloudflare\.com$/);
    const dev = loadOrCreateDevice(await mkdtemp(join(tmpdir(), "melon-realdev-")), "phone");
    const inv = runtime.authority.createInvitation({ preApproved: true, createdBy: "admin-cli" });
    // DNS for a brand-new trycloudflare host can take a few seconds to resolve everywhere.
    let c: EnvironmentClient | null = null;
    for (let i = 0; i < 20 && !c; i++) {
      const attempt = new EnvironmentClient({ target: { baseUrl: url }, pin: { serverId: runtime.identity.serverId, edPub: runtime.identity.file.publicKey }, device: dev, invite: i === 0 || !runtime.authority.byKey(dev.publicKey) ? { id: inv.id, secret: inv.secret } : undefined, connectTimeoutMs: 15_000 });
      try {
        await attempt.connect();
        c = attempt;
      } catch {
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
    assert.ok(c, "connected through the quick tunnel");
    const info = await c!.call<{ serverId: string }>("remote.info", {});
    assert.equal(info.serverId, runtime.identity.serverId);
    c!.close();
  } finally {
    await runtime.dispose();
    await router.dispose();
  }
});
