/** parseDiffDetail: the Git app's patch parser, including the files parseUnifiedDiff drops. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseDiffDetail, parsePorcelainStatus } from "../src/modules/git.js";

test("keeps a binary file by its header path", () => {
  const out = parseDiffDetail(
    "diff --git a/logo.png b/logo.png\nindex 1..2 100644\nBinary files a/logo.png and b/logo.png differ\n",
  );
  assert.deepEqual(out, [{ path: "logo.png", hunks: [], binary: true }]);
});

test("keeps a pure rename with its old path", () => {
  const out = parseDiffDetail("diff --git a/a.ts b/b.ts\nsimilarity index 100%\nrename from a.ts\nrename to b.ts\n");
  assert.equal(out[0]?.path, "b.ts");
  assert.equal(out[0]?.oldPath, "a.ts");
});

test("reports a deleted file under its real path", () => {
  const out = parseDiffDetail(
    "diff --git a/x.ts b/x.ts\ndeleted file mode 100644\n--- a/x.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n",
  );
  assert.equal(out[0]?.path, "x.ts");
  assert.deepEqual(out[0]?.hunks[0]?.lines, [{ kind: "del", content: "gone" }]);
});

test("a removed line that looks like a file header stays a line", () => {
  const patch =
    "diff --git a/q.sql b/q.sql\n--- a/q.sql\n+++ b/q.sql\n@@ -1,2 +1,2 @@\n--- old comment\n+++ new comment\n keep\n";
  const out = parseDiffDetail(patch);
  assert.equal(out[0]?.path, "q.sql");
  assert.deepEqual(
    out[0]?.hunks[0]?.lines.map((l) => [l.kind, l.content]),
    [
      ["del", "-- old comment"],
      ["add", "++ new comment"],
      ["context", "keep"],
    ],
  );
});

test("skips the no-newline marker and reads several files", () => {
  const patch =
    "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n\\ No newline at end of file\n+y\n\\ No newline at end of file\n" +
    "diff --git a/b b/b\n--- a/b\n+++ b/b\n@@ -1 +1 @@\n-p\n+q\n";
  const out = parseDiffDetail(patch);
  assert.deepEqual(
    out.map((f) => f.path),
    ["a", "b"],
  );
  assert.equal(out[0]?.hunks[0]?.lines.length, 2);
});

test("skips a conflicted file's combined diff", () => {
  const patch = "diff --cc a.ts\nindex 1,2..3\n--- a/a.ts\n+++ b/a.ts\n@@@ -1,1 -1,1 +1,5 @@@\n++<<<<<<< HEAD\n";
  assert.deepEqual(parseDiffDetail(patch), []);
});

test("decodes a quoted non-ASCII path", () => {
  const out = parseDiffDetail('diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"\nBinary files differ\n');
  assert.equal(out[0]?.path, "café.txt");
});

test("drops the tab git adds after a path with spaces", () => {
  const out = parseDiffDetail(
    "diff --git a/new file.txt b/new file.txt\n--- /dev/null\n+++ b/new file.txt\t\n@@ -0,0 +1 @@\n+hi\n",
  );
  assert.equal(out[0]?.path, "new file.txt");
});

test("a branch name with dots is read whole, with and without an upstream", () => {
  const one = (h: string) => parsePorcelainStatus(`## ${h}\0`);
  assert.deepEqual([one("release/1.2").branch, one("release/1.2").upstream], ["release/1.2", undefined]);
  const r = one("release/1.2...origin/release/1.2 [ahead 2, behind 3]");
  assert.deepEqual([r.branch, r.upstream, r.ahead, r.behind], ["release/1.2", "origin/release/1.2", 2, 3]);
  assert.equal(one("No commits yet on v2.0").branch, "v2.0");
  assert.equal(one("HEAD (no branch)").branch, "(detached)");
  assert.equal(one("main...origin/main").branch, "main");
});
