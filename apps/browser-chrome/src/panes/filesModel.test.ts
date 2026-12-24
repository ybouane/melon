import { describe, expect, it } from "vitest";
import type { FsEntry } from "@melon/types";
import {
  canMoveInto,
  clampQuickLook,
  cleanRelPath,
  crumbsFor,
  dirtyFolders,
  duplicateName,
  errorText,
  familyOf,
  fitCrumbs,
  flattenTree,
  formatBytes,
  formatModified,
  gridColumnCount,
  highlightParts,
  kindLabel,
  nameProblem,
  navBack,
  navCurrent,
  navForward,
  navInit,
  navPush,
  nextSort,
  parentOf,
  readFileBlob,
  READ_CHUNK,
  joinPath,
  resolveTyped,
  toSpacePath,
  aboveRoot,
  rangeBetween,
  remapPaths,
  sanitizePrefs,
  sortEntries,
  stemEnd,
  topLevelPaths,
  typeAheadMatch,
  QUICKLOOK_MAX,
  QUICKLOOK_MIN,
  baseName,
  filesTitle,
} from "./filesModel.js";

const file = (name: string, extra: Partial<FsEntry> = {}): FsEntry => ({ path: name, name, kind: "file", ...extra });
const dir = (name: string, extra: Partial<FsEntry> = {}): FsEntry => ({ path: name, name, kind: "dir", ...extra });

describe("paths", () => {
  it("finds parents with . as the root", () => {
    expect(parentOf("a")).toBe(".");
    expect(parentOf("a/b/c.ts")).toBe("a/b");
    expect(parentOf("/var")).toBe("/");
    expect(parentOf("/")).toBe("/");
    expect(parentOf("/var/projects")).toBe("/var");
    expect(joinPath("/", "etc")).toBe("/etc");
    expect(toSpacePath("/var/projects/x", "/var/projects")).toBe("x");
    expect(toSpacePath("/var/projects", "/var/projects/")).toBe(".");
    expect(toSpacePath("/var/other", "/var/projects")).toBe("/var/other");
    expect(aboveRoot("/var/projects")).toBe("/var");
    expect(aboveRoot("/")).toBe(null);
    expect(aboveRoot("~")).toBe(null);
    expect(aboveRoot("C:\\Users\\a\\proj")).toBe("C:/Users/a");
    expect(aboveRoot("C:\\Users")).toBe("C:/");
    expect(aboveRoot("C:\\")).toBe(null);
    expect(aboveRoot("\\\\server\\share")).toBe(null);
    expect(toSpacePath("C:/Users/a/proj/src/x.ts", "C:\\Users\\a\\proj")).toBe("src/x.ts");
    expect(toSpacePath("C:/Users/a/proj", "C:\\Users\\a\\proj")).toBe(".");
    expect(toSpacePath("C:/", "C:\\Users\\a\\proj")).toBe("C:/");
    expect(toSpacePath("C:/Users/a", "C:\\Users\\a\\proj")).toBe("C:/Users/a");
  });
  it("tidies typed destinations", () => {
    expect(cleanRelPath("  ./a/b/ ")).toBe("a/b");
    expect(cleanRelPath("./")).toBe(".");
  });
  it("remaps a renamed subtree only", () => {
    expect([...remapPaths(["a", "a/x", "ab"], "a", "z")]).toEqual(["z", "z/x", "ab"]);
  });
  it("keeps only the top of each selected subtree", () => {
    expect(topLevelPaths(["a", "a/b", "a/b/c", "d/e"])).toEqual(["a", "d/e"]);
    expect(topLevelPaths(["/Users/x/a", "/Users/x/a/b", "/tmp/f"])).toEqual(["/Users/x/a", "/tmp/f"]); // absolute paths used to loop forever
    expect(topLevelPaths(["~/a", "~/a/b", "C:/d/e"])).toEqual(["~/a", "C:/d/e"]);
  });
  it("refuses moves onto itself, into its subtree, or to where it already is", () => {
    expect(canMoveInto("a", "a")).toBe(false);
    expect(canMoveInto("a", "a/b")).toBe(false);
    expect(canMoveInto("a/x", "a")).toBe(false);
    expect(canMoveInto("x", ".")).toBe(false);
    expect(canMoveInto("a/x", ".")).toBe(true);
    expect(canMoveInto("a", "ab")).toBe(true);
  });
});

describe("sortEntries", () => {
  const list = [
    file("b10.txt", { size: 5, mtime: 2 }),
    dir("zeta"),
    file("b2.txt", { size: 9, mtime: 1 }),
    dir("alpha"),
  ];
  it("puts folders first and sorts names naturally", () => {
    expect(sortEntries(list, { key: "name", dir: "asc" }).map((e) => e.name)).toEqual([
      "alpha",
      "zeta",
      "b2.txt",
      "b10.txt",
    ]);
  });
  it("keeps folders first when descending", () => {
    expect(sortEntries(list, { key: "name", dir: "desc" }).map((e) => e.name)).toEqual([
      "zeta",
      "alpha",
      "b10.txt",
      "b2.txt",
    ]);
  });
  it("sorts by size and sinks entries with no size", () => {
    const withUnknown = [...list, file("unknown.txt")];
    expect(sortEntries(withUnknown, { key: "size", dir: "desc" }).map((e) => e.name)).toEqual([
      "alpha",
      "zeta",
      "b2.txt",
      "b10.txt",
      "unknown.txt",
    ]);
    expect(sortEntries(withUnknown, { key: "size", dir: "asc" }).at(-1)?.name).toBe("unknown.txt");
  });
  it("orders git changes by what needs attention", () => {
    const states: Record<string, "modified" | "conflicted"> = { "b2.txt": "modified", "c.txt": "conflicted" };
    const sorted = sortEntries(
      [file("a.txt"), file("b2.txt"), file("c.txt")],
      { key: "git", dir: "asc" },
      (p) => states[p],
    );
    expect(sorted.map((e) => e.name)).toEqual(["c.txt", "b2.txt", "a.txt"]);
  });
  it("flips the same column and gives dates and sizes newest/biggest first", () => {
    expect(nextSort({ key: "name", dir: "asc" }, "name")).toEqual({ key: "name", dir: "desc" });
    expect(nextSort({ key: "name", dir: "asc" }, "modified")).toEqual({ key: "modified", dir: "desc" });
    expect(nextSort({ key: "size", dir: "desc" }, "git")).toEqual({ key: "git", dir: "asc" });
  });
});

describe("flattenTree", () => {
  const children = {
    ".": [dir("src"), file("readme.md")],
    src: [
      { path: "src/lib", name: "lib", kind: "dir" as const },
      { path: "src/a.ts", name: "a.ts", kind: "file" as const },
    ],
  };
  const order = (e: FsEntry[]) => e;
  it("only walks expanded folders", () => {
    expect(flattenTree(".", children, new Set(), order).map((r) => r.key)).toEqual(["src", "readme.md"]);
  });
  it("indents children under their parent", () => {
    const rows = flattenTree(".", children, new Set(["src"]), order);
    expect(rows.map((r) => [r.key, r.depth])).toEqual([
      ["src", 0],
      ["src/lib", 1],
      ["src/a.ts", 1],
      ["readme.md", 0],
    ]);
  });
  it("shows a loading row for an expanded folder that hasn't arrived", () => {
    const rows = flattenTree(".", children, new Set(["src", "src/lib"]), order);
    expect(rows[2]).toMatchObject({ t: "loading", depth: 2 });
  });
});

describe("fitCrumbs", () => {
  it("keeps everything when it fits", () => {
    expect(fitCrumbs([50, 50, 50], 200)).toEqual({ head: [0, 1, 2], hidden: [], tail: [] });
  });
  it("hides the middle, keeping the root and the current folder", () => {
    expect(fitCrumbs([50, 50, 50, 50, 50], 140, 28)).toEqual({ head: [0], hidden: [1, 2, 3], tail: [4] });
  });
  it("restores parents nearest the current folder first", () => {
    expect(fitCrumbs([50, 50, 50, 50, 50], 190, 28)).toEqual({ head: [0], hidden: [1, 2], tail: [3, 4] });
  });
  it("never hides when there are only two segments", () => {
    expect(fitCrumbs([500, 500], 100)).toEqual({ head: [0, 1], hidden: [], tail: [] });
  });
  it("builds crumbs from a path, naming the root", () => {
    expect(crumbsFor("a/b", "Melon")).toEqual([
      { path: ".", label: "Melon" },
      { path: "a", label: "a" },
      { path: "a/b", label: "b" },
    ]);
    expect(crumbsFor(".", "Melon")).toHaveLength(1);
  });
});

describe("navigation history", () => {
  it("walks back and forward", () => {
    let h = navPush(navPush(navInit("."), "a"), "a/b");
    h = navBack(h);
    expect(navCurrent(h)).toBe("a");
    h = navForward(h);
    expect(navCurrent(h)).toBe("a/b");
  });
  it("drops forward history on a new step and ignores re-entering", () => {
    let h = navPush(navPush(navInit("."), "a"), "b");
    h = navPush(navBack(h), "c");
    expect(h.stack).toEqual([".", "a", "c"]);
    expect(navPush(h, "c")).toBe(h);
  });
  it("stops at the ends", () => {
    const h = navInit(".");
    expect(navBack(h)).toBe(h);
    expect(navForward(h)).toBe(h);
  });
});

describe("selection and keyboard", () => {
  it("selects a range either way, falling back to the target", () => {
    expect(rangeBetween(["a", "b", "c", "d"], "c", "a")).toEqual(["a", "b", "c"]);
    expect(rangeBetween(["a"], "gone", "a")).toEqual(["a"]);
  });
  const rows = ["apple", "avocado", "banana"].map((n) => ({ path: n, name: n }));
  it("cycles on a repeated letter and wraps", () => {
    expect(typeAheadMatch(rows, "a", "apple")).toBe("avocado");
    expect(typeAheadMatch(rows, "a", "avocado")).toBe("apple");
  });
  it("keeps the current row while a longer buffer matches", () => {
    expect(typeAheadMatch(rows, "av", "avocado")).toBe("avocado");
    expect(typeAheadMatch(rows, "BAN", null)).toBe("banana");
    expect(typeAheadMatch(rows, "x", null)).toBeNull();
  });
  it("counts grid columns from the computed template", () => {
    expect(gridColumnCount("120px 120px 120px")).toBe(3);
    expect(gridColumnCount("")).toBe(1);
  });
});

describe("names", () => {
  it("preselects the stem", () => {
    expect(stemEnd("a.test.ts")).toBe(6);
    expect(stemEnd(".env")).toBe(4);
    expect(stemEnd("Makefile")).toBe(8);
  });
  it("finds a free copy name", () => {
    expect(duplicateName("a.ts", new Set())).toBe("a copy.ts");
    expect(duplicateName("a.ts", new Set(["a copy.ts", "a copy 2.ts"]))).toBe("a copy 3.ts");
    expect(duplicateName("dir", new Set(["dir copy"]))).toBe("dir copy 2");
  });
  it("explains unusable names", () => {
    expect(nameProblem("")).toBeTruthy();
    expect(nameProblem("a/b")).toBeTruthy();
    expect(nameProblem("a/b", true)).toBeNull();
    expect(nameProblem("../b", true)).toBeTruthy();
    expect(nameProblem("ok.txt")).toBeNull();
  });
  it("classifies families", () => {
    expect(familyOf({ name: "x", kind: "dir" })).toBe("folder");
    expect(familyOf({ name: "x.PNG", kind: "file" })).toBe("image");
    expect(familyOf({ name: "Makefile", kind: "file" })).toBe("file");
    expect(kindLabel({ name: "x.ts", kind: "file" })).toBe("TS source code");
    expect(kindLabel({ name: "LICENSE", kind: "file" })).toBe("File");
  });
});

describe("display", () => {
  it("formats sizes", () => {
    expect(formatBytes(undefined)).toBe("");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(50 * 1024)).toBe("50 KB");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3.0 MB");
  });
  it("formats recent times relatively", () => {
    const now = new Date(2026, 5, 15, 12, 0, 0).getTime();
    expect(formatModified(undefined, now)).toBe("");
    expect(formatModified(now - 5_000, now)).toBe("Just now");
    expect(formatModified(now - 5 * 60_000, now)).toBe("5 min ago");
    expect(formatModified(now - 3 * 3_600_000, now)).toMatch(/^Today, /);
    expect(formatModified(now - 24 * 3_600_000, now)).toMatch(/^Yesterday, /);
    expect(formatModified(new Date(2024, 0, 2).getTime(), now)).toMatch(/2024/);
  });
  it("cleans RPC errors", () => {
    expect(errorText(new Error("Error: nope"))).toBe("nope");
    expect(errorText("Error: Error: nope")).toBe("nope");
    expect(errorText("")).toBe("Something went wrong.");
  });
  it("highlights a substring, then a fuzzy match, else nothing", () => {
    expect(highlightParts("FilesPane.tsx", "pane")).toEqual([
      { text: "Files", hit: false },
      { text: "Pane", hit: true },
      { text: ".tsx", hit: false },
    ]);
    expect(highlightParts("abc", "ac")).toEqual([
      { text: "a", hit: true },
      { text: "b", hit: false },
      { text: "c", hit: true },
    ]);
    expect(highlightParts("abc", "z")).toEqual([{ text: "abc", hit: false }]);
    expect(highlightParts("abc", "ac", false)).toEqual([{ text: "abc", hit: false }]);
  });
});

describe("prefs", () => {
  it("coerces junk to defaults", () => {
    expect(sanitizePrefs(null).view).toBe("list");
    const p = sanitizePrefs({
      view: "tiles",
      sort: { key: "color", dir: "up" },
      quickLook: "yes",
      quickLookWidth: 9999,
    });
    expect(p).toEqual({
      view: "list",
      sort: { key: "name", dir: "asc" },
      quickLook: false,
      quickLookWidth: QUICKLOOK_MAX,
    });
  });
  it("keeps valid values and clamps the panel width", () => {
    const p = sanitizePrefs({ view: "grid", sort: { key: "size", dir: "desc" }, quickLook: true, quickLookWidth: 400 });
    expect(p).toEqual({ view: "grid", sort: { key: "size", dir: "desc" }, quickLook: true, quickLookWidth: 400 });
    expect(clampQuickLook(10)).toBe(QUICKLOOK_MIN);
  });
});

describe("git folders", () => {
  it("marks every ancestor of a change", () => {
    expect([...dirtyFolders(["a/b/c.ts", "a/d.ts", "e.ts"])].sort()).toEqual(["a", "a/b"]);
  });
});

describe("readFileBlob", () => {
  const file = new Uint8Array(9 * 1024 * 1024 + 123).map((_, i) => i % 251);
  const b64 = (u: Uint8Array) => { let s = ""; for (const x of u) s += String.fromCharCode(x); return btoa(s); };
  const calls: { offset: number; length: number }[] = [];
  const client = {
    call: async (_m: string, p: { offset: number; length: number }) => {
      calls.push(p);
      return { dataBase64: b64(file.subarray(p.offset, p.offset + p.length)), size: file.length };
    },
  } as never;
  it("reads a file bigger than one message in pieces, all of it, in order", async () => {
    calls.length = 0;
    const r = await readFileBlob(client, "s", "big.mov");
    expect(r.size).toBe(file.length);
    expect(calls.length).toBe(3);
    // Compared byte by byte: `toEqual` walks a typed array this size for tens of seconds.
    const got = new Uint8Array(await r.blob.arrayBuffer());
    expect(got.length).toBe(file.length);
    expect(got.every((v, i) => v === file[i])).toBe(true);
  });
  it("stops at a limit (a type check reads only the start)", async () => {
    calls.length = 0;
    const r = await readFileBlob(client, "s", "big.bin", { limit: READ_CHUNK });
    expect(calls.length).toBe(1);
    expect(r.blob.size).toBe(READ_CHUNK);
    expect(r.size).toBe(file.length);
  });
});

import { sameNameSuggestions } from "./filesModel.js";
describe("same-name suggestions", () => {
  it("offers the same file elsewhere first, then other extensions, never itself", () => {
    const found = ["src/lib/limits.ts", "old/limits.ts", "src/limits.tsx", "src/limits.test.ts", "src/upload.ts", "limits"];
    expect(sameNameSuggestions("src/limits.ts", found)).toEqual(["src/lib/limits.ts", "old/limits.ts", "src/limits.tsx", "src/limits.test.ts", "limits"]);
    expect(sameNameSuggestions("src/lib/limits.ts", ["src/lib/limits.ts"])).toEqual([]);
  });
});

describe("Windows folder paths", () => {
  it("names a folder by its last part", () => {
    expect(baseName("C:\\Users\\a\\proj")).toBe("proj");
    expect(baseName("\\\\server\\share\\docs")).toBe("docs");
    expect(baseName("/w/a\\b")).toBe("a\\b");
    expect(filesTitle("C:\\Users\\someone\\Documents\\projects\\proj", "proj")).toBe("…/projects/proj");
  });
});

describe("a typed destination", () => {
  it("is relative to the folder shown unless it is absolute or under home", () => {
    expect(resolveTyped("lib", "src")).toBe("src/lib");
    expect(resolveTyped("./lib/", "src")).toBe("src/lib");
    expect(resolveTyped("..", "src/lib")).toBe("src");
    expect(resolveTyped("..", "src")).toBe(".");
    expect(resolveTyped("..", ".")).toBe("..");
    expect(resolveTyped("../../x", "src")).toBe("../x");
    expect(resolveTyped("..", "/w")).toBe("/");
    expect(resolveTyped("/etc//hosts", "src")).toBe("/etc/hosts");
    expect(resolveTyped("~", "src")).toBe("~");
    expect(resolveTyped("~/Documents/", "src")).toBe("~/Documents");
    expect(resolveTyped("   ", "src")).toBeNull();
  });
  it("accepts what gets pasted", () => {
    expect(resolveTyped("'/a/My Folder'", ".")).toBe("/a/My Folder");
    expect(resolveTyped("/a/My\\ Folder\\ \\(1\\)", ".")).toBe("/a/My Folder (1)");
    expect(resolveTyped("file:///a/My%20Folder", ".")).toBe("/a/My Folder");
  });
  it("handles Windows paths", () => {
    expect(resolveTyped("C:\\Users\\a", ".", true)).toBe("C:/Users/a");
    expect(resolveTyped("d:", ".")).toBe("d:/");
    expect(resolveTyped("..\\b", "C:/Users/a", true)).toBe("C:/Users/b");
    expect(parentOf("C:/Users")).toBe("C:/");
    expect(parentOf("C:/")).toBe("C:/");
    expect(crumbsFor("C:/Users", "x").map((c) => c.path)).toEqual(["C:/", "C:/Users"]);
  });
});
