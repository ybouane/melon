/**
 * Connections: each server says which Spaces use it, and a server no Space uses (an old Space deleted, a Space moved to
 * another machine) isn't connected at startup until something needs it.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { SpaceStore } from "../src/store/spaceStore.js";
import { EnvironmentSupervisor } from "../src/remote/supervisor.js";

const rec = (id: string, name: string, createdAt: number) => ({
  environmentId: id,
  serverId: id,
  edPub: "AAAA",
  name,
  fingerprint: "",
  deviceId: "",
  routes: [{ id: "tunnel", kind: "tunnel", priority: 20, enabled: true, url: "wss://nowhere.invalid", source: "lease" }],
  createdAt,
});

test("servers list the Spaces that use them; an unused one stays idle at startup", async () => {
  const home = await mkdtemp(join(tmpdir(), "melon-server-use-"));
  process.env.MELON_HOME = home;
  delete process.env.MELON_SOCK;
  mkdirSync(join(home, "environment"), { recursive: true });
  const old = Date.now() - 7 * 86_400_000;
  writeFileSync(join(home, "environment", "environments.json"), JSON.stringify([rec("ms2_used", "Studio", old), rec("ms2_unused", "Old box", old), rec("ms2_new", "Just added", Date.now())]));
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  await ctx.store.createSpace({ name: "Melon", icon: "🍉", folder: { path: "/srv/melon", environmentId: "ms2_used" } } as never);
  const sup = new EnvironmentSupervisor(ctx, { watchNetwork: false, bootstrapService: false });
  try {
    const list = (await sup.handlers["remote.environments"]!({} as never)) as Array<{ environmentId: string; spaces: { name: string }[]; idle?: boolean }>;
    const by = (id: string) => list.find((e) => e.environmentId === id)!;
    assert.deepEqual(by("ms2_used").spaces.map((s) => s.name), ["Melon"]);
    assert.deepEqual(by("ms2_unused").spaces, []);
    assert.equal(by("ms2_unused").idle, true, "no Space uses it: not connected by itself");
    assert.equal(by("ms2_used").idle, undefined);
    assert.equal(by("ms2_new").idle, undefined, "just added: its Space comes next");
    sup.autoconnect();
    await new Promise((r) => setTimeout(r, 300));
    const after = sup.list();
    assert.equal(after.find((e) => e.environmentId === "ms2_unused")!.state, "disconnected", "never started");
    assert.notEqual(after.find((e) => e.environmentId === "ms2_used")!.state, "disconnected", "the used one is being connected");
  } finally {
    await sup.dispose();
    ctx.getDb()?.close();
  }
});
