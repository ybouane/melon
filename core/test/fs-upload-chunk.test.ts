/** fs.uploadChunk: pieces land at their offsets, offset 0 starts the file afresh. */
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";

test("fs.uploadChunk writes a file in pieces", async () => {
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-up-"));
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const router = new Router(buildModules(ctx));
  await router.init();
  const dir = await mkdtemp(join(tmpdir(), "melon-up-dir-"));
  const space = await router.dispatch("spaces.create", { name: "up", folder: { path: dir } });
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  const path = ".melon/attachments/x.txt";
  assert.deepEqual(await router.dispatch("fs.uploadChunk", { spaceId: space.id, path, dataBase64: b64("hello "), offset: 0 }), { bytes: 6 });
  await router.dispatch("fs.uploadChunk", { spaceId: space.id, path, dataBase64: b64("world"), offset: 6, final: true });
  assert.equal(await readFile(join(dir, path), "utf8"), "hello world");
  // An upload that stops halfway leaves the file that was there as it was (the pieces wait in `<path>.melon-part`).
  await router.dispatch("fs.uploadChunk", { spaceId: space.id, path, dataBase64: b64("half"), offset: 0 });
  assert.equal(await readFile(join(dir, path), "utf8"), "hello world");
  // Starting again replaces the old file instead of writing over its start.
  await router.dispatch("fs.uploadChunk", { spaceId: space.id, path, dataBase64: b64("hi"), offset: 0, final: true });
  assert.equal(await readFile(join(dir, path), "utf8"), "hi");
  await assert.rejects(router.dispatch("fs.uploadChunk", { spaceId: space.id, path, dataBase64: b64("x"), offset: -1 }));
});
