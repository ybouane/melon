/** `within` on the fs reads keeps a previewed page's assets inside a folder, links followed. */
import assert from "node:assert/strict";
import { mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";

test("fs.read with within refuses a link that leaves the folder", { skip: process.platform === "win32" }, async () => {
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-fw-"));
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const router = new Router(buildModules(ctx));
  await router.init();
  const root = await mkdtemp(join(tmpdir(), "melon-fw-space-"));
  const outside = await mkdtemp(join(tmpdir(), "melon-fw-out-"));
  await writeFile(join(outside, "key"), "secret");
  await writeFile(join(root, "a.css"), "body{}");
  await symlink(join(outside, "key"), join(root, "logo.css"));
  const space = await router.dispatch("spaces.create", { name: "fw", folder: { path: root } });
  const spaceId = space.id;
  assert.equal((await router.dispatch("fs.read", { spaceId, path: "a.css", within: "." })).content, "body{}");
  await assert.rejects(router.dispatch("fs.read", { spaceId, path: "logo.css", within: "." }), /escapes/);
  await assert.rejects(router.dispatch("fs.readBase64", { spaceId, path: join(outside, "key"), within: "." }), /escapes/);
  await assert.rejects(router.dispatch("fs.readRange", { spaceId, path: "logo.css", offset: 0, length: 10, within: "." }), /escapes/);
  assert.equal((await router.dispatch("fs.readRange", { spaceId, path: "a.css", offset: 0, length: 10, within: "." })).held, true);
  assert.equal((await router.dispatch("fs.readRange", { spaceId, path: "a.css", offset: 0, length: 10 })).held, undefined);
});
