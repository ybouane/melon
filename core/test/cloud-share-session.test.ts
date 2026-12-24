/**
 * A shell without cloud code of its own (Windows, Linux) has the Core use its Melon Cloud session through
 * `cloud.shareSession` (apps/shell-ui Sync.ts `useCloudSession`). Against a LOCAL melon-cloud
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

test("cloud.shareSession feeds remote.cloudSession, and hands no key back: discovery, account servers, sign-out", { timeout: 120_000 }, async (t) => {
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
    assert.deepEqual(await call("cloud.shareSession"), { signedIn: false });
    const email = `win-${Date.now()}@example.com`;
    await call("cloud.signIn.start", { email });
    await call("cloud.signIn.verify", { code: cloud.codeFor(email) });
    await call("cloud.vault.setup.prepare");
    await call("cloud.vault.setup", { saved: true });
    const sid = runtime.identity.serverId;
    const answer = await call("cloud.shareSession", { publishLocal: true, serverIds: [sid, "not-a-server"], notesSpaces: [] });
    assert.deepEqual(answer, { signedIn: true }, "no token, no key");
    const end = Date.now() + 15_000;
    while (runtime.discoveryStatus().cloud?.sealed !== true && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    assert.equal(runtime.discoveryStatus().cloud?.sealed, true, "this computer's server is linked to the account");
    const servers = await call<{ serverId: string }[]>("remote.accountServers");
    assert.ok(Array.isArray(servers));
    await call("cloud.signOut");
    assert.deepEqual(await call("cloud.shareSession"), { signedIn: false });
    assert.equal(runtime.discoveryStatus().cloud, null, "signing out takes the session back");
  } finally {
    await sup.dispose();
    await runtime.dispose();
    await router.dispose();
    await cloud.close();
  }
});
