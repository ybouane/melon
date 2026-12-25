/** A Space id is one plain name: it can never reach a folder outside the store. */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { SpaceId } from "@melon/types";
import { SpaceStore } from "../src/store/spaceStore.js";

const home = await mkdtemp(join(tmpdir(), "melon-space-ids-"));
after(() => rm(home, { recursive: true, force: true }));
const config = { home, spacesDir: join(home, "spaces"), profilesDir: join(home, "profiles"), port: 0 };
const store = new SpaceStore(config);
await store.init();

test("an id that is a path is refused, and nothing outside the store is touched", async () => {
  const kept = join(home, "keep");
  await mkdir(kept);
  await writeFile(join(kept, "space.json"), JSON.stringify({ id: "keep", name: "not a Space" }));
  for (const id of ["../keep", "..\\keep", "..", ".", "", ".. ", "...", kept]) {
    assert.equal(await store.getSpace(id as SpaceId), null, JSON.stringify(id));
    await assert.rejects(store.deleteSpace(id as SpaceId), /not found/, JSON.stringify(id));
    await assert.rejects(store.saveLayout(id as SpaceId, "default", {}), /not found/, JSON.stringify(id));
  }
  assert.ok(existsSync(join(kept, "space.json")));
  assert.ok(existsSync(config.profilesDir));
});

test("a reorder returns only the Spaces that moved", async () => {
  const a = await store.createSpace({ name: "a" });
  const b = await store.createSpace({ name: "b" });
  assert.equal((await store.reorderSpaces([a.id, b.id, "../keep"])).length, 2);
  assert.deepEqual(await store.reorderSpaces([a.id, b.id]), []);
  assert.deepEqual((await store.reorderSpaces([b.id, a.id])).map((s) => s.name).sort(), ["a", "b"]);
  assert.deepEqual((await store.listSpaces()).map((s) => s.name), ["b", "a"]);
});
