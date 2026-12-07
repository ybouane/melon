import assert from "node:assert/strict";
import { test } from "node:test";
import { leaves } from "../src/panes.js";
import { emptyTabs, onScreen, reduce, sidebarOrder, splitLabel, type TabsAction } from "../src/tabs.js";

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

test("a tab in a folder is pinned, sleeps when closed, and leaves with the folder", () => {
  const state = run(open("a"), { type: "folder.new", id: "f", name: "Work", tab: "a" });
  const tab = state.tabs[0]!;
  assert.equal(tab.folder, "f");
  assert.equal(tab.pinned, true);
  assert.equal(reduce(state, { type: "close", id: "a" }).tabs[0]!.asleep, true);
  const gone = reduce(state, { type: "folder.delete", id: "f" });
  assert.equal(gone.folders.length, 0);
  assert.equal(gone.tabs[0]!.folder, undefined);
  assert.equal(gone.tabs[0]!.pinned, true);
  assert.equal(reduce(state, { type: "folder.toggle", id: "f" }).folders[0]!.collapsed, true);
  assert.equal(reduce(state, { type: "folder.set", id: "a" }).tabs[0]!.folder, undefined);
});

test("archiving closes a tab and opening it again brings it back", () => {
  const state = run(open("a", { at: 0 }), open("b"), { type: "archive", id: "a", at: 5 });
  assert.equal(state.tabs.some((t) => t.id === "a"), false);
  assert.equal(state.archive[0]!.url, "u");
  const back = reduce(state, { type: "unarchive", id: "a", tab: "c" });
  assert.equal(back.archive.length, 0);
  assert.equal(back.tabs.some((t) => t.id === "c"), true);
  assert.equal(reduce(state, { type: "archive.clear" }).archive.length, 0);
});

test("a sweep archives only tabs left alone, never the ones in front, pinned or tools", () => {
  const state = run(
    open("a", { at: 0, url: "ua" }),
    open("b", { at: 0, url: "ub" }),
    open("p", { at: 0 }),
    { type: "pin", id: "p", pinned: true },
    open("t", { at: 0, url: "melon://terminal/" }),
    open("fresh", { at: 900 }),
    { type: "select", id: "fresh", at: 900 },
  );
  const swept = reduce(state, { type: "sweep", now: 1000, after: 500 });
  assert.deepEqual(swept.tabs.map((t) => t.id).sort(), ["fresh", "p", "t"]);
  assert.deepEqual(swept.archive.map((a) => a.id).sort(), ["a", "b"]);
});

test("changes from another device add, update and remove tabs and folders", () => {
  let s = reduce(emptyTabs("a"), { type: "open", id: "t1", url: "https://one.test" });
  s = reduce(s, {
    type: "remote",
    tabs: [{ id: "t1", space: "a", url: "https://one.test/x", title: "One" }, { id: "t2", space: "a", url: "https://two.test", title: "Two", pinned: true, folder: "f1", asleep: true }],
    folders: [{ id: "f1", space: "a", name: "Docs" }],
    goneTabs: [],
    goneFolders: [],
  });
  assert.deepEqual(s.tabs.map((t) => t.id), ["t1", "t2"]);
  assert.equal(s.tabs[0]!.url, "https://one.test/x");
  s = reduce(s, { type: "remote", tabs: [], folders: [], goneTabs: ["t1"], goneFolders: ["f1"] });
  assert.deepEqual(s.tabs.map((t) => t.id), ["t2"]);
  assert.equal(s.tabs[0]!.folder, undefined);
  assert.equal(s.folders.length, 0);
});

test("a split from another device joins tabs this device has", () => {
  let s = reduce(reduce(emptyTabs("a"), { type: "open", id: "t1", url: "https://one.test" }), { type: "open", id: "t2", url: "https://two.test" });
  s = reduce(s, { type: "remote", tabs: [], folders: [], goneTabs: [], goneFolders: [], splits: [{ axis: "horizontal", children: [{ tab: "t1" }, { tab: "t2" }], fractions: [0.5, 0.5] }] });
  assert.deepEqual(leaves(s.splits[0]!), ["t1", "t2"]);
  // A split naming a tab this device doesn't have is not taken.
  s = reduce(s, { type: "remote", tabs: [], folders: [], goneTabs: [], goneFolders: [], splits: [{ axis: "vertical", children: [{ tab: "t1" }, { tab: "zz" }], fractions: [0.5, 0.5] }] });
  assert.equal(s.splits.length, 1);
});

test("the Pinned section lists folders (nested, with their tabs) before loose pinned tabs, as macOS", () => {
  const state = run(
    open("a"), open("b"), open("c"), open("d"),
    { type: "pin", id: "a", pinned: true },
    { type: "folder.new", id: "f", name: "F", tab: "b" },
    { type: "folder.new", id: "g", name: "G", tab: "c", parent: "f" },
  );
  assert.deepEqual(sidebarOrder(state).map((t) => t.id), ["c", "b", "a", "d"]);
});

test("a split keeps the name and icon it is given until they are cleared", () => {
  let state = run(open("a"), open("b"), { type: "split", id: "b", target: "a", edge: "right" }, { type: "split.label", id: "a", name: " Docs " });
  assert.deepEqual(splitLabel(state, "b"), { name: "Docs", icon: undefined });
  state = reduce(state, { type: "split.label", id: "b", icon: "📚" });
  assert.deepEqual(splitLabel(state, "a"), { name: "Docs", icon: "📚" });
  state = reduce(reduce(state, { type: "split.label", id: "a", name: "" }), { type: "split.label", id: "a", icon: "" });
  assert.equal(splitLabel(state, "a"), undefined);
});
