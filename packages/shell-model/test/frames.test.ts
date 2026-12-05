import assert from "node:assert/strict";
import { test } from "node:test";
import { paneFrames } from "../src/frames.js";
import { leaf, split } from "../src/panes.js";

test("panes and dividers fill the area exactly", () => {
  const tree = split("horizontal", [leaf("a"), split("vertical", [leaf("b"), leaf("c")]), leaf("d")]);
  const { panes, dividers } = paneFrames(tree, { x: 10, y: 20, width: 316, height: 108 }, 8);
  assert.deepEqual(
    panes.map((p) => [p.tab, p.x, p.y, p.width, p.height]),
    [
      ["a", 10, 20, 100, 108],
      ["b", 118, 20, 100, 50],
      ["c", 118, 78, 100, 50],
      ["d", 226, 20, 100, 108],
    ],
  );
  assert.deepEqual(
    dividers.map((d) => d.path),
    [[0], [1, 0], [1]],
  );
});

test("uneven sizes lose no pixel", () => {
  const tree = split("horizontal", [leaf("a"), leaf("b"), leaf("c")]);
  const { panes } = paneFrames(tree, { x: 0, y: 0, width: 100, height: 10 }, 0);
  assert.equal(
    panes.reduce((sum, p) => sum + p.width, 0),
    100,
  );
});
