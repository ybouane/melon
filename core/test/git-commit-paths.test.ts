/** git.commit and git.discard with `paths`: exactly those files, whatever else is going on in the repository. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";

async function setup() {
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-gd-"));
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const router = new Router(buildModules(ctx));
  await router.init();
  const repo = await mkdtemp(join(tmpdir(), "melon-gd-repo-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: repo, encoding: "utf8", stdio: "pipe" });
  g("init", "-q", "-b", "main");
  g("config", "user.email", "t@t");
  g("config", "user.name", "t");
  for (const f of ["a.txt", "b.txt", "star.txt"]) await writeFile(join(repo, f), "old\n");
  g("add", ".");
  g("commit", "-qm", "init");
  const space = await router.dispatch("spaces.create", { name: "gd", folder: { path: repo } });
  const read = (f: string) => (existsSync(join(repo, f)) ? readFileSync(join(repo, f), "utf8") : null);
  return { repo, g, read, discard: (paths: string[]) => router.dispatch("git.discard", { spaceId: space.id, paths }) };
}

test("git.discard of edited, deleted and new files together puts the first two back and removes the last", async () => {
  const { repo, g, read, discard } = await setup();
  await writeFile(join(repo, "a.txt"), "edited\n");
  g("rm", "-q", "--cached", "b.txt");
  g("add", "b.txt");
  execFileSync("rm", [join(repo, "b.txt")]);
  await writeFile(join(repo, "new.txt"), "new\n");
  await mkdir(join(repo, "dir"));
  await writeFile(join(repo, "dir", "n.txt"), "new\n");
  await writeFile(join(repo, "keep.txt"), "mine\n");
  await discard(["new.txt", "a.txt", "b.txt", "dir/"]);
  assert.deepEqual(["a.txt", "b.txt", "new.txt", "dir/n.txt", "keep.txt"].map(read), ["old\n", "old\n", null, null, "mine\n"]);
});

test("git.discard takes a path as a name, and nothing at all as nothing", async () => {
  const { repo, read, discard } = await setup();
  await writeFile(join(repo, "a.txt"), "edited\n");
  await writeFile(join(repo, "*.txt"), "odd name\n");
  await writeFile(join(repo, "new.txt"), "new\n");
  await discard([]);
  assert.deepEqual(["a.txt", "*.txt", "new.txt"].map(read), ["edited\n", "odd name\n", "new\n"]);
  await discard(["*.txt"]);
  assert.deepEqual(["a.txt", "*.txt", "new.txt"].map(read), ["edited\n", null, "new\n"]);
});

test("git.discard that can't put an edit back says so and deletes nothing", async () => {
  const { repo, g, read, discard } = await setup();
  g("checkout", "-qb", "other");
  await writeFile(join(repo, "a.txt"), "theirs\n");
  g("commit", "-qam", "theirs");
  g("checkout", "-q", "main");
  await writeFile(join(repo, "a.txt"), "ours\n");
  g("commit", "-qam", "ours");
  assert.throws(() => g("merge", "other"));
  await writeFile(join(repo, "new.txt"), "new\n");
  await assert.rejects(discard(["a.txt", "new.txt"]), /unmerged/);
  assert.equal(read("new.txt"), "new\n");
});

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
