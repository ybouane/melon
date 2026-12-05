import assert from "node:assert/strict";
import { test } from "node:test";
import * as p from "../src/panes.js";

const show = (n: p.PaneNode): string => ("tab" in n ? n.tab : `${n.axis[0]}[${n.children.map(show).join(",")}]`);
const ab = p.split("horizontal", [p.leaf("A"), p.leaf("B")], [3, 1]);

test("sizes are normalized, and equal when they do not match", () => {
  assert.deepEqual(p.normalized([3, 1], 2), [0.75, 0.25]);
  assert.deepEqual(p.normalized([1], 2), [0.5, 0.5]);
  assert.deepEqual(p.normalized([0, 0], 2), [0.5, 0.5]);
});

test("a drop along the axis joins the row; across it nests", () => {
  assert.equal(show(p.splitInserting(ab, "B", "C", "right")), "h[A,B,C]");
  assert.equal(show(p.splitInserting(ab, "A", "C", "left")), "h[C,A,B]");
  assert.equal(show(p.splitInserting(ab, "A", "C", "bottom")), "h[v[A,C],B]");
  assert.equal(show(p.splitInserting(p.leaf("A"), "A", "B", "top")), "v[B,A]");
  assert.equal(show(p.splittingLeaf(ab, "B", "C", "right")), "h[A,h[B,C]]");
  assert.equal(show(p.splitInserting(ab, "missing", "C", "left")), "h[A,B]");
});

test("appending follows the requested axis", () => {
  assert.equal(show(p.appending(undefined, "A", "horizontal")), "A");
  assert.equal(show(p.appending(ab, "C", "horizontal", 1)), "h[A,C,B]");
  assert.equal(show(p.appending(ab, "C", "horizontal", 99)), "h[A,B,C]");
  assert.equal(show(p.appending(ab, "C", "vertical")), "v[h[A,B],C]");
  assert.equal(show(p.appending(p.leaf("A"), "B", "vertical", 0)), "v[B,A]");
});

test("flattening keeps the picture and makes the limits count", () => {
  const nested = p.split("horizontal", [ab, p.leaf("C")]);
  const flat = p.flattened(nested);
  assert.equal(show(flat), "h[A,B,C]");
  assert.ok(!("tab" in flat));
  assert.deepEqual(flat.fractions, [0.375, 0.125, 0.5]);
  const five = p.split("horizontal", ["A", "B", "C", "D", "E"].map(p.leaf));
  assert.equal(p.withinLimits(five), false);
  assert.equal(p.withinLimits(nested), true);
});

test("removing collapses and keeps the remaining proportions", () => {
  const three = p.split("horizontal", ["A", "B", "C"].map(p.leaf), [0.5, 0.25, 0.25]);
  const two = p.removing(three, "C");
  assert.ok(two && !("tab" in two));
  assert.deepEqual(
    two.fractions.map((f) => f.toFixed(3)),
    ["0.667", "0.333"],
  );
  assert.equal(show(p.removing(ab, "A")!), "B");
  assert.equal(p.removing(p.leaf("A"), "A"), undefined);
});

test("transposing and remapping keep the shape", () => {
  assert.equal(show(p.transposed(ab)), "v[A,B]");
  assert.equal(
    show(
      p.remapped(
        ab,
        new Map([
          ["A", "X"],
          ["B", "Y"],
        ]),
      )!,
    ),
    "h[X,Y]",
  );
  assert.equal(p.remapped(ab, new Map([["A", "X"]])), undefined);
});

test("saved layouts round-trip and drop closed tabs", () => {
  const grid = p.splitInserting(ab, "A", "C", "bottom");
  const saved = JSON.parse(JSON.stringify(p.toSaved(grid))) as p.SavedPane;
  assert.deepEqual(p.fromSaved(saved, new Set(["A", "B", "C"])), grid);
  assert.equal(show(p.fromSaved(saved, new Set(["A", "B"]))!), "h[A,B]");
  assert.equal(p.fromSaved(saved, new Set()), undefined);
});
