import assert from "node:assert/strict";
import { test } from "node:test";
import * as o from "../src/order.js";

const set = (ids: string) => new Set(ids.split(""));
const list = (ids: string) => ids.split("");

test("a group is permuted only in its own slots", () => {
  assert.deepEqual(o.placingInGroup(list("ca"), list("axbyc"), set("abc")), list("cxayb"));
  assert.deepEqual(o.appendingToGroup("c", list("caxby"), set("abc")), list("axbcy"));
  assert.deepEqual(o.appendingToGroup("c", list("cx"), set("c")), list("cx"));
  assert.deepEqual(o.shownOrder(list("abd"), list("cba")), list("bad"));
});

test("synced positions sort within groups, ties by record id", () => {
  const value: Record<string, number> = { a: 2, b: 1, c: 5, d: 4 };
  const sorted = o.sortedInGroups(
    list("acxbd"),
    (id) => ("ab".includes(id) ? "1" : "2"),
    (id) => value[id],
    (id) => id,
  );
  assert.deepEqual(sorted, list("bdxac"));
  assert.deepEqual(
    o.sortedInGroups(
      list("ba"),
      () => "",
      () => 1,
      (id) => id,
    ),
    list("ab"),
  );
});

test("a dragged tile takes the target's place both ways", () => {
  assert.deepEqual(o.hovering("a", "c", list("abcd")), list("bcad"));
  assert.deepEqual(o.hovering("d", "b", list("abcd")), list("adbc"));
  assert.deepEqual(o.hovering("a", "d", list("abcd")), list("bcda"));
  assert.deepEqual(o.hovering("a", "a", list("ab")), list("ab"));
  assert.equal(o.dropBefore("b", true, list("abcd"), set("c")), "d");
  assert.equal(o.dropBefore("b", false, list("abcd"), set("b")), "c");
  assert.equal(o.dropBefore("d", true, list("abcd"), set("a")), undefined);
});

test("grid hit testing", () => {
  const grid = { columns: 3, count: 4, width: 300, rowHeight: 50 };
  assert.equal(o.gridIndex(grid, 150, 10), 1);
  assert.equal(o.gridIndex(grid, 290, 80), 3);
  assert.equal(o.gridAfter(grid, 290, 80), true);
  assert.equal(o.gridAfter(grid, 110, 10), false);
  assert.equal(o.gridIndex({ ...grid, count: 0 }, 0, 0), undefined);
});

test("pinned folders and tabs mix", () => {
  assert.deepEqual(
    o.pinnedChildren(list("FG"), list("ab"), list("bF")).map((item) => item.id),
    list("bFGa"),
  );
  assert.deepEqual(o.pinnedPlacing(["c"], list("abc"), "a", list("xabc")), list("xcab"));
  assert.deepEqual(o.adopting(list("anbm"), set("nm"), list("bamn")), list("bman"));
  assert.deepEqual(
    o.mergingPositions(
      new Map([
        ["a", 3],
        ["c", 1],
        ["z", 2],
      ]),
      list("abc"),
    ),
    list("cbza"),
  );
});

test("drop zones", () => {
  assert.equal(o.dropZone(5, 30, true), "before");
  assert.equal(o.dropZone(15, 30, true), "middle");
  assert.equal(o.dropZone(16, 30, false), "after");
  assert.equal(o.folderTakesMiddle(true, true), false);
});
