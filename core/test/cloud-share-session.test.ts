/**
 * A shell without cloud code of its own (Windows, Linux) hands the Core its Melon Cloud session through
 * `cloud.sessionMaterial` + `remote.cloudSession` (apps/shell-ui Sync.ts `useCloudSession`). Against a LOCAL melon-cloud
 * (test/support/local-cloud.ts): sign in, create the vault, hand the session over, and the account's servers are listed
 * and this computer's own server is linked. Skipped without the sibling melon-cloud checkout.
 */
import assert from "node:assert/strict";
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
import { EnvironmentSupervisor } from "../src/remote/supervisor.js";
import { startLocalCloud } from "./support/local-cloud.js";

delete process.env.MELON_SOCK;
delete process.env.MELON_SECRET_KEY;

test("cloud.sessionMaterial feeds remote.cloudSession: discovery, account servers, sign-out", { timeout: 120_000 }, async (t) => {
  const cloud = await startLocalCloud();
  if (!cloud) return t.skip("no local melon-cloud");
  process.env.MELON_CLOUD_URL = cloud.base;
  process.env.MELON_CLOUD_VERSION = cloud.version;
  process.env.MELON_CLOUD_BUILD_KEY = cloud.buildKey;
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-sessmat-"));
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const runtime = new RemoteRuntime(ctx, "9.9.9-test");
  const sup = new EnvironmentSupervisor(ctx, { watchNetwork: false });
  const router = new Router(buildModules(ctx, { runtime, client: sup }));
  runtime.attachRouter(router);
  router.interceptor = sup;
  await router.init();
  const call = <T>(m: string, p: object = {}) => router.dispatch(m as never, p as never) as Promise<T>;
  try {
    assert.deepEqual(await call("cloud.sessionMaterial"), { signedIn: false });
    const email = `win-${Date.now()}@example.com`;
    await call("cloud.signIn.start", { email });
    await call("cloud.signIn.verify", { code: cloud.codeFor(email) });
    await call("cloud.vault.setup.prepare");
    await call("cloud.vault.setup", { saved: true });
    const sid = runtime.identity.serverId;
    const m = await call<Record<string, any>>("cloud.sessionMaterial", { serverIds: [sid, "not-a-server"] });
    assert.equal(m.signedIn, true);
    assert.equal(m.url, cloud.base);
    assert.equal(m.version, cloud.version);
    assert.equal(typeof m.accessToken, "string");
    assert.equal(Buffer.from(m.discoveryKey, "base64url").length, 32);
    assert.deepEqual(Object.keys(m.accountAccess.keys), [sid]);
    assert.ok(Object.keys(m.notesKeys).length >= 1);
    // Before the hand-over: nothing discovered, nothing published.
    const out = await call<{ discovery: boolean }>("remote.cloudSession", {
      url: m.url, accessToken: m.accessToken, version: m.version, buildKey: m.buildKey, publishLocal: true,
      discoveryKey: m.discoveryKey, accountAccess: m.accountAccess, notesKeys: m.notesKeys, notesSpaces: [], deviceId: m.deviceId,
    });
    assert.equal(out.discovery, true);
    const end = Date.now() + 15_000;
    while (runtime.discoveryStatus().cloud?.sealed !== true && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    assert.equal(runtime.discoveryStatus().cloud?.sealed, true, "this computer's server is linked to the account");
    const servers = await call<{ serverId: string }[]>("remote.accountServers");
    assert.ok(Array.isArray(servers));
    await call("remote.cloudSession", { signedOut: true });
    assert.equal(runtime.discoveryStatus().cloud, null);
    await call("cloud.signOut");
    assert.deepEqual(await call("cloud.sessionMaterial"), { signedIn: false });
  } finally {
    await sup.dispose();
    await runtime.dispose();
    await router.dispose();
    await cloud.close();
  }
});
