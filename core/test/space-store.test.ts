/** Spaces and profiles on disk: changes at the same moment all count, and a damaged list isn't replaced by an empty one. */
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";
import { SpaceStore } from "../src/store/spaceStore.js";

async function store() {
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-store-"));
  const config = loadConfig();
  const s = new SpaceStore(config);
  await s.init();
  return { s, config, index: join(config.profilesDir, "profiles.json") };
}

test("profiles made at the same moment are all kept", async () => {
  const { s } = await store();
  await Promise.all(Array.from({ length: 12 }, (_, i) => s.createProfile(`p${i}`)));
  assert.equal((await s.listProfiles()).length, 13);
});

test("a damaged profile list is read from its copy, and kept aside", async () => {
  const { s, config, index } = await store();
  await s.createProfile("Work");
  await writeFile(index, '[{"id": "ab');
  assert.deepEqual(
    (await s.listProfiles()).map((p) => p.name),
    ["Default", "Work"],
  );
  await new SpaceStore(config).init();
  await s.createProfile("Home");
  assert.deepEqual(
    (await s.listProfiles()).map((p) => p.name),
    ["Default", "Work", "Home"],
  );
  assert.ok((await readdir(config.profilesDir)).some((f) => f.startsWith("profiles.json.damaged-")));
  JSON.parse(await readFile(index, "utf8"));
  await rm(index);
  assert.equal((await s.listProfiles()).length, 3);
});

test("a rename made while Spaces are reordered isn't undone", async () => {
  const { s } = await store();
  const made = [];
  for (let i = 0; i < 6; i++) made.push(await s.createSpace({ name: `s${i}` }));
  for (let round = 0; round < 10; round++) {
    const ids = made.map((m) => m.id as string).sort(() => (round % 2 ? 1 : -1));
    await Promise.all([s.reorderSpaces(ids), ...made.map((m) => s.updateSpace(m.id, { name: `r${round}` }))]);
    assert.ok(
      (await s.listSpaces()).every((x) => x.name === `r${round}`),
      `round ${round}`,
    );
    assert.deepEqual(
      (await s.listSpaces()).map((x) => x.id),
      ids,
    );
  }
});

test("two layouts saved at the same moment are both kept", async () => {
  const { s } = await store();
  const space = await s.createSpace({ name: "A" });
  await Promise.all(["one", "two", "three"].map((n) => s.saveLayout(space.id, n, { n })));
  const layout = (await s.getSpace(space.id))?.layout ?? JSON.parse(await readFile(join(process.env.MELON_HOME!, "spaces", space.id, "layout.json"), "utf8"));
  assert.deepEqual(layout.arrangements.map((a: { name: string }) => a.name), ["one", "two", "three"]);
  assert.equal(layout.active, "three");
});
