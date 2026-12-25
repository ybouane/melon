import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { diffSince, isPinned, pinTree, restoreTree, snapshotTree } from "../src/modules/checkpoint.js";

test("checkpoint diffs a turn without touching the user's index or stash", async () => {
  const repo = await mkdtemp(join(tmpdir(), "melon-ckpt-repo-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
  g("init", "-q");
  g("config", "user.email", "t@t");
  g("config", "user.name", "t");
  await writeFile(join(repo, "a.txt"), "one\n");
  g("add", ".");
  g("commit", "-qm", "init");
  await writeFile(join(repo, ".gitignore"), "ignored.log\n");
  const before = (await snapshotTree(repo))!;
  assert.ok(before);
  assert.equal(await diffSince(repo, before), "");
  await writeFile(join(repo, "a.txt"), "one\ntwo\n");
  await writeFile(join(repo, "new.ts"), "export {};\n");
  await writeFile(join(repo, "ignored.log"), "x");
  const diff = await diffSince(repo, before);
  assert.match(diff, /\+two/);
  assert.match(diff, /new file mode/);
  assert.doesNotMatch(diff, /ignored\.log/);
  assert.equal(g("stash", "list").trim(), "");
  assert.equal(g("diff", "--cached", "--name-only").trim(), "", "the real index is untouched");
});

test("a plain folder is checkpointed through a shadow repo, without creating .git in the project", async () => {
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-home-"));
  const dir = await mkdtemp(join(tmpdir(), "melon-norepo-"));
  await writeFile(join(dir, "a.txt"), "one\n");
  const before = await snapshotTree(dir);
  assert.ok(before, "a checkpoint exists");
  await writeFile(join(dir, "a.txt"), "two\n");
  await mkdir(join(dir, "node_modules"));
  await writeFile(join(dir, "node_modules", "x.js"), "skipped");
  const diff = await diffSince(dir, before);
  assert.match(diff, /\+two/);
  assert.doesNotMatch(diff, /node_modules/);
  await assert.rejects(stat(join(dir, ".git")), "no .git in the user's folder");
  await pinTree(dir, "r", before);
  assert.deepEqual(await restoreTree(dir, before), ["a.txt"]);
  assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "one\n");
});

test("restoreTree undoes a turn: removes new files, restores edits and deletions, spares ignored files", async () => {
  const repo = await mkdtemp(join(tmpdir(), "melon-ckpt-restore-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
  g("init", "-q");
  g("config", "user.email", "t@t");
  g("config", "user.name", "t");
  await writeFile(join(repo, "a.txt"), "one\n");
  await writeFile(join(repo, "b.txt"), "keep\n");
  await writeFile(join(repo, ".gitignore"), "ignored.log\n");
  g("add", ".");
  g("commit", "-qm", "init");
  const before = (await snapshotTree(repo))!;
  await pinTree(repo, "run1", before);
  assert.ok(await isPinned(repo, "run1", before));
  assert.equal(await isPinned(repo, "run2", before), false, "another run can't use this checkpoint");
  await writeFile(join(repo, "a.txt"), "changed\n");
  await writeFile(join(repo, "new.ts"), "x\n");
  await writeFile(join(repo, "ignored.log"), "mine");
  g("rm", "-q", "-f", "b.txt");
  const paths = await restoreTree(repo, before);
  assert.deepEqual(paths.sort(), ["a.txt", "b.txt", "new.ts"]);
  assert.equal(await readFile(join(repo, "a.txt"), "utf8"), "one\n");
  assert.equal(await readFile(join(repo, "b.txt"), "utf8"), "keep\n");
  await assert.rejects(stat(join(repo, "new.ts")));
  assert.equal(await readFile(join(repo, "ignored.log"), "utf8"), "mine");
  assert.equal(await diffSince(repo, before), "", "back to the checkpoint");
});

test("a snapshot that reuses the last one's index matches one taken from nothing", async () => {
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-home-"));
  const repo = await mkdtemp(join(tmpdir(), "melon-ckpt-kept-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
  g("init", "-q");
  await mkdir(join(repo, "d"));
  await writeFile(join(repo, "a.txt"), "one\n");
  await writeFile(join(repo, "d", "b.txt"), "two\n");
  await writeFile(join(repo, "local.env"), "x\n");
  const kept = join(process.env.MELON_HOME, "checkpoints", "index");
  const both = async (what: string): Promise<void> => {
    const warm = await snapshotTree(repo);
    await rm(kept, { recursive: true, force: true });
    assert.ok(warm, what);
    assert.equal(warm, await snapshotTree(repo), what);
  };
  assert.ok(await snapshotTree(repo));
  assert.equal((await readdir(kept)).length, 1, "it left its index");
  await writeFile(join(repo, "a.txt"), "ONE\n"); // same size, same instant
  await both("an edit");
  await rm(join(repo, "d"), { recursive: true });
  await writeFile(join(repo, "d"), "now a file\n");
  await both("a folder that became a file");
  await writeFile(join(repo, ".gitignore"), "local.env\n");
  await both("a file ignored since");
  g("prune", "--expire=now");
  await both("objects cleaned up");
  const [name] = await readdir(kept);
  await writeFile(join(kept, `${name}.lock`), "");
  await both("a lock left behind");
});
