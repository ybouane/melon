import assert from "node:assert/strict";
import { test } from "node:test";
import { leaves } from "../src/panes.js";
import { emptyTabs, onScreen, reduce, type TabsAction } from "../src/tabs.js";

const run = (...actions: TabsAction[]) => actions.reduce(reduce, emptyTabs("s"));
const open = (id: string, extra: object = {}): TabsAction => ({ type: "open", id, url: "u", ...extra });
const shown = (state: ReturnType<typeof run>) => {
  const tree = onScreen(state);
  return tree ? leaves(tree).join("") : "";
};

test("closing picks the next tab, then the previous", () => {
  const state = run(open("a"), open("b"), open("c"), { type: "select", id: "b" });
  const closed = reduce(state, { type: "close", id: "b" });
  assert.equal(shown(closed), "c");
  assert.equal(shown(reduce(closed, { type: "close", id: "c" })), "a");
  assert.equal(shown(run(open("a"), { type: "close", id: "a" })), "");
});

test("background tabs keep the focus where it is, and Spaces keep their own", () => {
  const state = run(open("a"), open("b", { background: true }), open("x", { space: "t" }));
  assert.equal(shown(state), "a");
  assert.equal(shown(reduce(state, { type: "space", space: "t" })), "x");
  assert.equal(reduce(state, { type: "select", id: "x" }).space, "t");
});

test("splits show together and dissolve when one tab is left", () => {
  const state = run(open("a"), open("b"), { type: "split", id: "b", target: "a", edge: "right" });
  assert.equal(shown(state), "ab");
  const closed = reduce(state, { type: "close", id: "b" });
  assert.equal(shown(closed), "a");
  assert.equal(closed.splits.length, 0);
  const other = run(open("a"), open("x", { space: "t" }), { type: "split", id: "x", target: "a", edge: "left" });
  assert.equal(other.splits.length, 0);
});

test("a divider moves within limits", () => {
  const state = run(open("a"), open("b"), { type: "split", id: "b", target: "a", edge: "right" });
  const sizes = (delta: number) => {
    const tree = onScreen(reduce(state, { type: "resize", path: [0], delta }));
    assert.ok(tree && !("tab" in tree));
    return tree.fractions.map((f) => f.toFixed(2));
  };
  assert.deepEqual(sizes(0.2), ["0.70", "0.30"]);
  assert.deepEqual(sizes(2), ["0.90", "0.10"]);
  assert.deepEqual(sizes(-2), ["0.10", "0.90"]);
});

const two = () => run(open("a"), open("b"));

test("a pinned tab sleeps when closed and wakes at its home address", () => {
  let state = run(open("a"), open("b"), { type: "pin", id: "b", pinned: true });
  state = reduce(state, { type: "update", id: "b", url: "https://b.test/deep" });
  state = reduce(state, { type: "close", id: "b" });
  assert.equal(state.tabs.find((t) => t.id === "b")?.asleep, true);
  assert.equal(state.tabs.find((t) => t.id === "b")?.url, "u");
  assert.equal(state.active.s, "a");
  state = reduce(state, { type: "select", id: "b" });
  assert.equal(state.tabs.find((t) => t.id === "b")?.asleep, undefined);
  assert.equal(state.active.s, "b");
});

test("a pinned tab closed with force is removed", () => {
  const state = reduce(reduce(two(), { type: "pin", id: "b", pinned: true }), { type: "close", id: "b", force: true });
  assert.equal(state.tabs.some((t) => t.id === "b"), false);
});
