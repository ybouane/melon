import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventBus } from "../src/bus.js";
import { gitModule, parsePorcelainStatus } from "../src/modules/git.js";

test("a branch name with dots is read whole, with and without an upstream", () => {
  const plain = parsePorcelainStatus("## release/1.2\0");
  assert.equal(plain.branch, "release/1.2");
  assert.equal(plain.upstream, undefined);
  const tracked = parsePorcelainStatus("## release/1.2...origin/release/1.2 [ahead 1, behind 2]\0");
  assert.equal(tracked.branch, "release/1.2");
  assert.equal(tracked.upstream, "origin/release/1.2");
  assert.equal(tracked.ahead, 1);
  assert.equal(tracked.behind, 2);
});

async function repo() {
  const dir = await mkdtemp(join(tmpdir(), "melon-discard-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" });
  g("init", "-q");
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "t");
  await writeFile(join(dir, "a.txt"), "one\n");
  await writeFile(join(dir, "b.txt"), "two\n");
  g("add", "-A");
  g("commit", "-qm", "init");
  const space = { id: "s1", folder: { path: dir } };
  const git = gitModule({ bus: new EventBus(), requireSpace: async () => space } as never);
  const call = (method: string, params: object) => git.handlers![method]!({ spaceId: "s1", ...params } as never) as Promise<never>;
  return { dir, g, call };
}

test("discarding edited and new files together restores the edits and removes the new ones", async () => {
  const { dir, call } = await repo();
  await writeFile(join(dir, "a.txt"), "edited\n");
  await writeFile(join(dir, "new.txt"), "new\n");
  await writeFile(join(dir, "b.txt"), "kept edit\n");
  await call("git.discard", { paths: ["a.txt", "new.txt"] });
  assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "one\n");
  await assert.rejects(stat(join(dir, "new.txt")));
  assert.equal(await readFile(join(dir, "b.txt"), "utf8"), "kept edit\n");
});

test("a discard that can't restore deletes nothing and says why", async () => {
  const { dir, g, call } = await repo();
  g("checkout", "-qb", "other");
  await writeFile(join(dir, "a.txt"), "theirs\n");
  g("commit", "-qam", "theirs");
  g("checkout", "-q", "-");
  await writeFile(join(dir, "a.txt"), "ours\n");
  g("commit", "-qam", "ours");
  assert.throws(() => g("merge", "-q", "other"));
  await writeFile(join(dir, "new.txt"), "new\n");
  await assert.rejects(call("git.discard", { paths: ["a.txt", "new.txt"] }), /unmerged/);
  assert.equal(await readFile(join(dir, "new.txt"), "utf8"), "new\n");
});

test("status asked for while one is running reflects a change made before the call", async () => {
  const { dir, call } = await repo();
  const first = call("git.status", {});
  await writeFile(join(dir, "later.txt"), "x\n");
  const [a, b] = await Promise.all([call("git.status", {}), call("git.status", {})]);
  await first;
  assert.equal(a, b, "one shared read");
  assert.ok((a as { files: { path: string }[] }).files.some((f) => f.path === "later.txt"));
});
