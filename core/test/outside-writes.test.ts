/** A tool page writing outside its Space asks per file; inside, and for the shell, nothing is asked. */
import assert from "node:assert/strict";
import { mkdtemp, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { authorizeOutsideWrite, setConfirm } from "../src/outsideWrites.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";

test("writes outside the Space ask per file", { skip: process.platform === "win32" }, async () => {
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-ow-"));
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const router = new Router(buildModules(ctx));
  await router.init();
  const root = await mkdtemp(join(tmpdir(), "melon-ow-space-"));
  const outside = await mkdtemp(join(tmpdir(), "melon-ow-out-"));
  await symlink(outside, join(root, "link"));
  const { id: spaceId } = await router.dispatch("spaces.create", { name: "ow", folder: { path: root } });
  const asked: string[] = [];
  let answer = false;
  setConfirm(async (m) => (asked.push(m), answer));
  const write = (tool: string | null, path: string, method = "fs.write") => authorizeOutsideWrite(ctx, tool, method, { spaceId, path });
  try {
    await write("editor", "a.txt");
    await write(null, join(outside, "x"));
    assert.equal(asked.length, 0);
    await assert.rejects(write("editor", join(outside, "x")), /outside this Space/);
    await assert.rejects(write("editor", "link/y"), /outside this Space/);
    assert.equal(asked.length, 2);
    answer = true;
    await write("editor", join(outside, "z"));
    await write("editor", join(outside, "z"));
    assert.equal(asked.length, 3, "an allowed file isn't asked about again");
    await write("editor", join(outside, "z"), "fs.delete");
    await write("editor", join(outside, "z"), "fs.delete");
    assert.equal(asked.length, 5, "deleting asks every time");
  } finally {
    setConfirm();
  }
});
