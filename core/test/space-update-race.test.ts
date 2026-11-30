/** Two updates of one Space at once (its folder and its sync settings) both stick: neither writes back a stale Space. */
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";
import { SpaceStore } from "../src/store/spaceStore.js";

test("concurrent updates of one Space don't undo each other", async () => {
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-space-race-"));
  delete process.env.MELON_SOCK;
  const store = new SpaceStore(loadConfig());
  await store.init();
  const sp = await store.createSpace({ name: "Melon" } as never);
  for (let i = 0; i < 20; i++) {
    await Promise.all([
      store.updateSpace(sp.id, { folder: { path: `/tmp/melon-${i}` } } as never),
      store.updateSpace(sp.id, { sync: { enabled: true, accountAccess: true } } as never),
      store.updateSpace(sp.id, { name: `Melon ${i}` } as never),
    ]);
    const now = await store.getSpace(sp.id);
    assert.equal(now?.folder?.path, `/tmp/melon-${i}`, "the folder stays");
    assert.equal((now as { sync?: { accountAccess?: boolean } }).sync?.accountAccess, true);
    assert.equal(now?.name, `Melon ${i}`);
  }
});
