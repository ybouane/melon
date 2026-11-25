import { describe, expect, it } from "vitest";
import type { NoteNode } from "@melon/types";
import { ancestors, buildTree, computeMove, descendantIds, orderBetween, visibleRows, type TreeItem } from "./tree.js";

const S = "space1";
let t = 0;
function node(
  id: string,
  parentId: string | null,
  order: number,
  kind: "folder" | "note" = "note",
  spaceId = S,
): NoteNode {
  return { id, spaceId, parentId, kind, title: id, icon: null, order, createdAt: ++t, updatedAt: t };
}
const ids = (list: TreeItem[]): unknown[] =>
  list.map((i) => (i.children.length ? [i.node.id, ids(i.children)] : i.node.id));

describe("buildTree", () => {
  it("sorts siblings by order, then id", () => {
    const tree = buildTree([node("c", null, 2), node("b", null, 1), node("a", null, 2), node("d", null, 0.5)]);
    expect(ids(tree)).toEqual(["d", "b", "a", "c"]);
  });

  it("nests under folders", () => {
    const tree = buildTree([node("f", null, 1, "folder"), node("x", "f", 2), node("y", "f", 1), node("z", null, 2)]);
    expect(ids(tree)).toEqual([["f", ["y", "x"]], "z"]);
  });

  it("shows orphans at the root: missing parent, a note as parent, another Space, itself", () => {
    const tree = buildTree(
      [
        node("gone", "nope", 1),
        node("n", null, 2),
        node("under-note", "n", 3),
        node("f2", null, 4, "folder", "other"),
        node("cross", "f2", 5),
        node("self", "self", 6, "folder"),
      ],
      S,
    );
    expect(ids(tree)).toEqual(["gone", "n", "under-note", "cross", "self"]);
  });

  it("cuts a loop at its smallest id, whatever the input order", () => {
    const a = node("a", "c", 1, "folder");
    const b = node("b", "a", 1, "folder");
    const c = node("c", "b", 1, "folder");
    const leaf = node("leaf", "c", 1);
    for (const input of [
      [a, b, c, leaf],
      [c, b, a, leaf],
      [leaf, b, c, a],
    ]) {
      expect(ids(buildTree(input))).toEqual([["a", [["b", [["c", ["leaf"]]]]]]]);
    }
  });

  it("cuts a loop hanging below a tail", () => {
    // t -> x -> y -> x (t is not in the loop)
    const tree = buildTree([node("y", "x", 1, "folder"), node("x", "y", 1, "folder"), node("t", "x", 2)]);
    expect(ids(tree)).toEqual([["x", ["y", "t"]]]);
  });

  it("visible rows follow expansion", () => {
    const tree = buildTree([node("f", null, 1, "folder"), node("x", "f", 1), node("z", null, 2)]);
    expect(visibleRows(tree, new Set()).map((r) => r.item.node.id)).toEqual(["f", "z"]);
    const rows = visibleRows(tree, new Set(["f"]));
    expect(rows.map((r) => [r.item.node.id, r.depth, r.parentId])).toEqual([
      ["f", 0, null],
      ["x", 1, "f"],
      ["z", 0, null],
    ]);
  });

  it("descendants and ancestors", () => {
    const nodes = [node("f", null, 1, "folder"), node("g", "f", 1, "folder"), node("x", "g", 1), node("y", "f", 2)];
    const tree = buildTree(nodes);
    expect(descendantIds(tree, "f").sort()).toEqual(["g", "x", "y"]);
    expect(ancestors(nodes, "x").map((n) => n.id)).toEqual(["f", "g"]);
  });
});

describe("orderBetween", () => {
  it("takes the midpoint, or steps past an end", () => {
    expect(orderBetween(1, 2)).toBe(1.5);
    expect(orderBetween(undefined, 2)).toBe(1);
    expect(orderBetween(3, undefined)).toBe(4);
    expect(orderBetween(undefined, undefined)).toBe(1);
    expect(orderBetween(-1, -0.5)).toBe(-0.75);
  });
  it("keeps splitting without collisions for a long while", () => {
    let lo = 1;
    const hi = 2;
    for (let i = 0; i < 40; i++) {
      const m = orderBetween(lo, hi);
      expect(m).toBeGreaterThan(lo);
      expect(m).toBeLessThan(hi);
      lo = m;
    }
  });
});

describe("computeMove", () => {
  const nodes = [
    node("a", null, 1),
    node("b", null, 2),
    node("f", null, 3, "folder"),
    node("f1", "f", 1),
    node("f2", "f", 2),
    node("c", null, 4),
  ];
  const tree = buildTree(nodes);

  it("before / after a sibling: the midpoint", () => {
    expect(computeMove(tree, "c", "b", "before")).toEqual({ parentId: null, order: 1.5 });
    expect(computeMove(tree, "a", "b", "after")).toEqual({ parentId: null, order: 2.5 });
    expect(computeMove(tree, "c", "a", "before")).toEqual({ parentId: null, order: 0 });
    expect(computeMove(tree, "a", "c", "after")).toEqual({ parentId: null, order: 5 });
  });

  it("into a folder (at its end) and out of it", () => {
    expect(computeMove(tree, "a", "f", "inside")).toEqual({ parentId: "f", order: 3 });
    expect(computeMove(tree, "f1", "a", "after")).toEqual({ parentId: null, order: 1.5 });
    expect(computeMove(tree, "a", "f1", "before")).toEqual({ parentId: "f", order: 0 });
  });

  it("refuses impossible or no-op moves", () => {
    expect(computeMove(tree, "a", "a", "before")).toBeNull();
    expect(computeMove(tree, "f", "f1", "after")).toBeNull(); // into its own subtree
    expect(computeMove(tree, "a", "b", "inside")).toBeNull(); // a note isn't a folder
    expect(computeMove(tree, "a", "b", "before")).toBeNull(); // already there
    expect(computeMove(tree, "b", "a", "after")).toBeNull();
    expect(computeMove(tree, "f2", "f", "inside")).toBeNull(); // already last in it
  });
});
