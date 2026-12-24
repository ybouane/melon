import assert from "node:assert/strict";
import { test } from "node:test";
import { leaves } from "../src/panes.js";
import { containerItems, emptyTabs, onScreen, reduce, sidebarOrder, splitLabel, type TabsAction, type TabsState } from "../src/tabs.js";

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
  assert.equal(gone.tabs.length, 0);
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
  const nothing = { type: "remote" as const, tabs: [], folders: [], goneTabs: [], goneFolders: [] };
  s = reduce(s, { ...nothing, splitGroups: [{ members: ["t1", "t2"], tree: { vertical: false, children: [{ tab: "t2" }, { tab: "t1" }], fractions: [0.4, 0.6] } }] });
  assert.deepEqual(leaves(s.splits[0]!), ["t2", "t1"]);
  // A split naming only one tab this device has is not taken.
  s = reduce(s, { ...nothing, splitGroups: [{ members: ["t1", "zz"] }] });
  assert.deepEqual(leaves(s.splits[0]!), ["t2", "t1"]);
  s = reduce(s, { ...nothing, unsplit: ["t1"] });
  assert.equal(s.splits.length, 0);
});

test("another device's order applies, and a move made here that was not sent yet stays", () => {
  const remote = { type: "remote" as const, folders: [], goneTabs: [], goneFolders: [] };
  let s = emptyTabs("a");
  for (const id of ["a1", "a2", "a3"]) s = reduce(s, { type: "open", id, url: `https://${id}.test` });
  const tab = (id: string) => ({ ...s.tabs.find((t) => t.id === id)! });
  // The other device moved a3 to the top.
  s = reduce(s, { ...remote, tabs: [tab("a3")], orders: { a1: 1, a2: 2, a3: 0.5 } });
  assert.deepEqual(s.tabs.map((t) => t.id), ["a3", "a1", "a2"]);
  // Here a2 goes first; the other device renames a1 before that is sent.
  s = reduce(s, { type: "reorder", id: "a2", before: "a3", favorite: false });
  s = reduce(s, { ...remote, tabs: [{ ...tab("a1"), name: "One" }], orders: { a1: 1, a2: 2, a3: 0.5 } });
  assert.deepEqual(s.tabs.map((t) => t.id), ["a2", "a3", "a1"]);
});

test("a pinned tab placed above a folder stays there, and another device's mix is shown", () => {
  let s = emptyTabs("a");
  for (const id of ["p1", "p2"]) s = reduce(reduce(s, { type: "open", id, url: "u" }), { type: "pin", id, pinned: true });
  s = reduce(s, { type: "folder.new", id: "f", name: "F" });
  // A new folder comes after the tabs pinned so far, as on macOS.
  assert.deepEqual(containerItems(s, "a"), ["p1", "p2", "f"]);
  s = reduce(s, { type: "pinned.place", ids: ["f"], before: "p1" });
  assert.deepEqual(containerItems(s, "a"), ["f", "p1", "p2"]);
  s = reduce(s, { type: "pinned.place", ids: ["p2"], before: "f" });
  assert.deepEqual(containerItems(s, "a"), ["p2", "f", "p1"]);
  // Agreed so far: p2, f, p1. The other device then moved p2 to the end; only its record changes.
  const tabs = [{ ...s.tabs.find((t) => t.id === "p2")! }];
  s = reduce(s, { type: "remote", tabs, folders: [], goneTabs: [], goneFolders: [], orders: { p2: 4, f: 2, p1: 3 } });
  assert.deepEqual(containerItems(s, "a"), ["f", "p1", "p2"]);
});

test("a loaded page that is hidden takes another device's address when it is next shown", () => {
  let s = reduce(reduce(emptyTabs("a"), { type: "open", id: "t1", url: "https://one.test" }), { type: "open", id: "t2", url: "https://two.test" });
  const move = (id: string) => ({ ...s.tabs.find((t) => t.id === id)!, url: `https://${id}.test/next` });
  s = reduce(s, { type: "remote", tabs: [move("t1"), move("t2")], folders: [], goneTabs: [], goneFolders: [], loaded: ["t1", "t2"] });
  const [t1, t2] = s.tabs;
  assert.equal(t1!.url, "https://one.test");
  assert.equal(t1!.syncedUrl, "https://t1.test/next");
  assert.equal(t2!.url, "https://two.test");
  // On screen: the page isn't swapped under the person, but the address is remembered for the next time it is shown.
  assert.equal(t2!.syncedUrl, "https://t2.test/next");
  assert.equal(t2!.held, true);
});

test("a tab another device moved says so: hidden at once, on screen once it has been left", () => {
  let s = reduce(reduce(emptyTabs("a"), { type: "open", id: "t1", url: "https://one.test/" }), { type: "open", id: "t2", url: "https://two.test/" });
  s = reduce(reduce(s, { type: "update", id: "t1", title: "One", icon: "data:one" }), { type: "update", id: "t2", title: "Two" });
  const moved = (id: string, title: string) => ({ ...s.tabs.find((t) => t.id === id)!, url: `https://${id}.other.test/`, title });
  s = reduce(s, { type: "remote", tabs: [moved("t1", "One moved"), moved("t2", "Two moved")], folders: [], goneTabs: [], goneFolders: [], loaded: ["t1", "t2"] });
  assert.deepEqual(s.tabs.map((t) => t.title), ["One moved", "Two"]);
  // The hidden page is stale: what it reports no longer names the tab, nor moves it.
  const before = s;
  s = reduce(s, { type: "update", id: "t1", url: "https://one.test/", title: "One (3)" });
  assert.equal(s, before);
  s = reduce(s, { type: "release", id: "t2" });
  assert.equal(s.tabs[1]!.title, "Two moved");
  assert.equal(s.tabs[1]!.syncedUrl, "https://t2.other.test/");
  // Shown again: it goes there.
  s = reduce(s, { type: "update", id: "t2", url: "https://t2.other.test/" });
  assert.equal(s.tabs[1]!.syncedUrl, undefined);
  assert.equal(s.tabs[1]!.url, "https://t2.other.test/");
});

test("a page navigated here while another device's address waits keeps this computer's", () => {
  let s = reduce(emptyTabs("a"), { type: "open", id: "t", url: "https://one.test/" });
  s = reduce(s, { type: "remote", tabs: [{ ...s.tabs[0]!, url: "https://elsewhere.test/" }], folders: [], goneTabs: [], goneFolders: [], loaded: ["t"] });
  s = reduce(s, { type: "update", id: "t", url: "https://here.test/" });
  assert.deepEqual([s.tabs[0]!.url, s.tabs[0]!.syncedUrl, s.tabs[0]!.held], ["https://here.test/", undefined, undefined]);
});

test("a page that reports the same thing again changes nothing", () => {
  const s = reduce(reduce(emptyTabs("a"), { type: "open", id: "t", url: "https://one.test/" }), { type: "update", id: "t", title: "One" });
  assert.equal(reduce(s, { type: "update", id: "t", url: "https://one.test/", title: "One" }), s);
});

test("a tab another device took to another Space is no longer what the old one shows", () => {
  let s = reduce(reduce(emptyTabs("a"), { type: "open", id: "t1", url: "https://one.test/" }), { type: "open", id: "t2", url: "https://two.test/" });
  s = reduce(s, { type: "remote", tabs: [{ ...s.tabs[1]!, space: "b" }], folders: [], goneTabs: [], goneFolders: [] });
  assert.equal(s.active.a, "t1");
});

test("a tab whose folder arrives later is in it then", () => {
  let s = emptyTabs("a");
  const tab = { id: "t", space: "a", url: "https://one.test/", title: "One", pinned: true, folder: "f" };
  s = reduce(s, { type: "remote", tabs: [tab], folders: [], goneTabs: [], goneFolders: [] });
  assert.deepEqual(containerItems(s, "a"), ["t"]);
  s = reduce(s, { type: "remote", tabs: [], folders: [{ id: "f", space: "a", name: "F" }], goneTabs: [], goneFolders: [] });
  assert.deepEqual(containerItems(s, "a", "f"), ["t"]);
});

test("the Pinned section lists folders (nested, with their tabs) before loose pinned tabs, as macOS", () => {
  const state = run(
    open("a"), open("b"), open("c"), open("d"),
    { type: "folder.new", id: "f", name: "F", tab: "b" },
    { type: "folder.new", id: "g", name: "G", tab: "c", parent: "f" },
    { type: "pin", id: "a", pinned: true },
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

test("pinning, unpinning and folders move a tab where macOS puts it", () => {
  const line = (s: TabsState, parent?: string) => containerItems(s, s.space, parent);
  const today = (s: TabsState) => s.tabs.filter((t) => !t.pinned && !t.favorite).map((t) => t.id);
  let s = run(open("a"), open("b"), open("c"), open("d"), { type: "pin", id: "c", pinned: true }, { type: "pin", id: "a", pinned: true });
  assert.deepEqual(line(s), ["c", "a"]);
  s = reduce(s, { type: "folder.new", id: "f", name: "Work" });
  s = reduce(s, { type: "pinned.place", ids: ["f"], before: "a" });
  assert.deepEqual(line(s), ["c", "f", "a"]);
  s = reduce(reduce(s, { type: "folder.set", id: "c", folder: "f" }), { type: "folder.set", id: "b", folder: "f" });
  assert.deepEqual(line(s, "f"), ["c", "b"]);
  s = reduce(s, { type: "folder.set", id: "c" });
  assert.deepEqual(line(s), ["f", "c", "a"]);
  s = reduce(s, { type: "pin", id: "a", pinned: false });
  assert.deepEqual(today(s), ["a", "d"]);
  s = reduce(s, { type: "folder.delete", id: "f" });
  assert.deepEqual(s.tabs.map((t) => t.id).sort(), ["a", "c", "d"]);
});

test("a tab opened from a link goes right under its opener, after the ones opened from it before", () => {
  const ids = (s: ReturnType<typeof run>) => s.tabs.map((t) => t.id).join("");
  const base = run(open("a"), open("b"), open("c"));
  const one = reduce(base, open("x", { from: "a", siblings: [], background: true }));
  assert.equal(ids(one), "axbc");
  const two = reduce(one, open("y", { from: "a", siblings: ["x"], background: true }));
  assert.equal(ids(two), "axybc");
  // Unknown opener: the end, as before.
  assert.equal(ids(reduce(base, open("z", { from: "gone" }))), "abcz");
});

test("a link opened from a Favorite or Pinned tab starts the Space's list", () => {
  const base = run(open("p"), open("a"), open("b"), { type: "reorder", id: "p", favorite: true });
  const next = reduce(base, open("x", { from: "p", siblings: [] }));
  assert.deepEqual(next.tabs.map((t) => t.id), ["p", "x", "a", "b"].filter((id) => next.tabs.some((t) => t.id === id)).sort((l, r) => next.tabs.findIndex((t) => t.id === l) - next.tabs.findIndex((t) => t.id === r)));
  const order = next.tabs.map((t) => t.id);
  assert.ok(order.indexOf("x") < order.indexOf("a") && order.indexOf("x") < order.indexOf("b"));
});

test("a mini app that reported its address while loading takes its name once it has one", () => {
  const url = "melon://notes/?note=n_1";
  const loading = run(open("n", { url }), { type: "update", id: "n", url, title: url } as TabsAction);
  const named = reduce(loading, { type: "update", id: "n", url, title: "Notes" } as TabsAction);
  assert.equal(named.tabs[0].title, "Notes");
  const reloading = reduce(run(open("a", { url: "melon://agents/?run=r" }), { type: "update", id: "a", url: "melon://agents/?run=r", title: "Fix the login bug" } as TabsAction), { type: "update", id: "a", url: "melon://agents/?run=r", title: "melon://agents/?run=r" } as TabsAction);
  assert.equal(reloading.tabs[0].title, "Fix the login bug");
});

test("closing a favorite tab puts it to sleep instead of removing it", () => {
  const state = run(open("a"), { type: "favorite", id: "a", favorite: true });
  const closed = reduce(state, { type: "close", id: "a" });
  assert.equal(closed.tabs.length, 1);
  assert.equal(closed.tabs[0]!.asleep, true);
  const forced = reduce(closed, { type: "close", id: "a", force: true });
  assert.equal(forced.tabs.length, 0);
});
