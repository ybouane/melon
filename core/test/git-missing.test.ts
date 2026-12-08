import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { SpaceStore } from "../src/store/spaceStore.js";
import { gitModule } from "../src/modules/git.js";

test("git.status without a git program says so, not `spawn git ENOENT`", async () => {
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-nogit-"));
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const space = await ctx.store.createSpace({ name: "t", folder: { path: tmpdir() } } as never);
  const savedPath = process.env.PATH;
  process.env.PATH = "";
  try {
    await assert.rejects(
      () => (gitModule(ctx).handlers as Record<string, (p: object) => Promise<unknown>>)["git.status"]!({ spaceId: space.id }),
      (e: Error) => e.message === "Git isn't installed on this computer",
    );
  } finally {
    process.env.PATH = savedPath;
  }
});
