/** git.commit with `paths`: commits exactly those files, leaves other staged work staged. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";

test("git.commit with paths commits only those files", async () => {
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-gc-"));
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const router = new Router(buildModules(ctx));
  await router.init();
  const repo = await mkdtemp(join(tmpdir(), "melon-gc-repo-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
  g("init", "-q");
  g("config", "user.email", "t@t");
  g("config", "user.name", "t");
  await writeFile(join(repo, "base.txt"), "x\n");
  g("add", ".");
  g("commit", "-qm", "init");
  const space = await router.dispatch("spaces.create", { name: "gc", folder: { path: repo } });
  await writeFile(join(repo, "mine.txt"), "agent\n"); // untracked: must be staged by the commit
  await writeFile(join(repo, "theirs.txt"), "user\n");
  g("add", "theirs.txt"); // the user's own staged work
  await router.dispatch("git.commit", { spaceId: space.id, message: "Add mine", paths: ["mine.txt"] });
  assert.deepEqual(g("show", "--name-only", "--format=", "HEAD").trim().split("\n"), ["mine.txt"]);
  assert.equal(g("diff", "--cached", "--name-only").trim(), "theirs.txt", "the user's staged file stays staged");
});
