import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { diffSince, snapshotTree } from "../src/modules/checkpoint.js";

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

test("a non-repo folder yields no checkpoint", async () => {
  assert.equal(await snapshotTree(await mkdtemp(join(tmpdir(), "melon-norepo-"))), null);
});
