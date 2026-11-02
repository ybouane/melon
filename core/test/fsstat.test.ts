/** fs.stat over SSH: the remote output is parsed by hand, so every shape it can take is pinned here. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRemoteStat } from "../src/modules/remote-fs.js";

test("parseRemoteStat reads a writable file", () => {
  assert.deepEqual(parseRemoteStat("file\nw\n120\n1700000000\n"), {
    exists: true,
    kind: "file",
    writable: true,
    size: 120,
    mtime: 1_700_000_000_000,
  });
});

test("parseRemoteStat reads a read-only directory with no size", () => {
  const s = parseRemoteStat("dir\nr\n\n1700000000\n");
  assert.equal(s.kind, "dir");
  assert.equal(s.writable, false);
  assert.equal(s.size, undefined);
});

test("parseRemoteStat tolerates wc's padding and a missing mtime", () => {
  const s = parseRemoteStat("file\nw\n     42\n\n");
  assert.equal(s.size, 42);
  assert.equal(s.mtime, undefined);
});

test("parseRemoteStat treats anything else as missing", () => {
  assert.deepEqual(parseRemoteStat("missing\n"), { exists: false });
  assert.deepEqual(parseRemoteStat(""), { exists: false });
});
