import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventBus } from "../src/bus.js";
import { searchModule } from "../src/modules/search.js";

test("search.files lists a folder once while a name is typed, and again after a file is added", async () => {
  const home = await mkdtemp(join(tmpdir(), "melon-search-home-"));
  const dir = await mkdtemp(join(tmpdir(), "melon-search-"));
  await writeFile(join(dir, "alpha.txt"), "a");
  const bus = new EventBus();
  const space = { id: "s1", folder: { path: dir }, noteFolders: [] };
  const search = searchModule({ bus, config: { home }, requireSpace: async () => space } as never);
  await search.init?.();
  const files = () => search.handlers!["search.files"]!({ spaceId: "s1", query: "al" } as never) as Promise<string[]>;
  assert.deepEqual(await files(), ["alpha.txt"]);
  await writeFile(join(dir, "also.txt"), "b");
  assert.deepEqual(await files(), ["alpha.txt"], "the same listing");
  bus.emit("fs.changed", { spaceId: "s1" as never, event: { t: "add", path: "also.txt" } as never });
  assert.deepEqual((await files()).sort(), ["alpha.txt", "also.txt"]);
  await search.dispose?.();
});
