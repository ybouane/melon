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

test("reordering Spaces tells about the ones that moved, not all of them", async () => {
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-order-"));
  const config = loadConfig();
  const bus = new EventBus();
  const ctx = createContext(config, bus, new SpaceStore(config));
  await ctx.store.init();
  const router = new Router(buildModules(ctx));
  try {
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push((await router.dispatch("spaces.create", { name: `S${i}` })).id);
    await router.dispatch("spaces.reorder", { order: ids });
    const told: string[] = [];
    bus.subscribe((e, p) => {
      if (e === "space.updated") told.push((p as { space: { id: string } }).space.id);
    });
    const next = [ids[1]!, ids[0]!, ...ids.slice(2)];
    await router.dispatch("spaces.reorder", { order: next });
    assert.deepEqual(told.sort(), [ids[0], ids[1]].sort());
    assert.deepEqual(
      (await router.dispatch("spaces.list", {})).map((s) => s.id).filter((id) => ids.includes(id)),
      next,
    );
    told.length = 0;
    await router.dispatch("spaces.reorder", { order: next });
    assert.deepEqual(told, []);
  } finally {
    await router.dispose();
  }
});
