import { describe, expect, it } from "vitest";
import {
  clampColumn,
  filterBranches,
  firstChangedLine,
  groupFiles,
  hunkRows,
  hunkTitle,
  isTooLarge,
  looksBinary,
  neighborKey,
  newBranchName,
  relativeTime,
  splitPath,
  splitRows,
  statusMeta,
  subjectHint,
  wordDiff,
} from "./gitModel.js";
import { fileIconName } from "./gitIcons.js";

const hunk = (lines: ["add" | "del" | "context", string][]) => ({
  header: "@@ -10,3 +20,3 @@ fn()",
  oldStart: 10,
  oldLines: 3,
  newStart: 20,
  newLines: 3,
  lines: lines.map(([kind, content]) => ({ kind, content })),
});

describe("groupFiles", () => {
  it("puts a partly staged file in both lists", () => {
    const g = groupFiles([{ path: "a", index: "modified", worktree: "modified" }]);
    expect(g.staged.map((r) => r.key)).toEqual(["staged:a"]);
    expect(g.unstaged.map((r) => r.key)).toEqual(["unstaged:a"]);
  });
  it("keeps untracked files out of staged", () => {
    const g = groupFiles([{ path: "a", index: "untracked", worktree: "untracked" }]);
    expect(g.staged).toEqual([]);
    expect(g.unstaged[0]?.state).toBe("untracked");
  });
  it("gives conflicts their own list, including both-added", () => {
    const g = groupFiles([
      { path: "a", index: "conflicted", worktree: "conflicted" },
      { path: "b", index: "added", worktree: "added" },
    ]);
    expect(g.conflict.map((r) => r.path)).toEqual(["a", "b"]);
    expect(g.staged).toEqual([]);
    expect(g.unstaged).toEqual([]);
  });
});

describe("hunkRows", () => {
  it("numbers both sides", () => {
    const rows = hunkRows(
      hunk([
        ["context", "a"],
        ["del", "b"],
        ["add", "c"],
        ["context", "d"],
      ]),
    );
    expect(rows.map((r) => [r.oldNo, r.newNo])).toEqual([
      [10, 20],
      [11, undefined],
      [undefined, 21],
      [12, 22],
    ]);
  });
  it("highlights the changed word of a paired line", () => {
    const rows = hunkRows(
      hunk([
        ["del", "const value = 1;"],
        ["add", "const value = 22;"],
      ]),
    );
    expect(rows[0]?.hl).toEqual([14, 15]);
    expect(rows[1]?.hl).toEqual([14, 16]);
  });
  it("leaves an unpaired line alone", () => {
    expect(hunkRows(hunk([["add", "only"]]))[0]?.hl).toBeUndefined();
  });
});

describe("wordDiff", () => {
  it("returns nothing for lines that are unrelated or equal", () => {
    expect(wordDiff("alpha beta", "gamma delta")).toEqual({ a: null, b: null });
    expect(wordDiff("same", "same")).toEqual({ a: null, b: null });
  });
  it("marks only the inserted side of a pure insertion", () => {
    const w = wordDiff("foo(a, b)", "foo(a, x, b)");
    expect(w.a).toBeNull();
    expect(w.b).toEqual([7, 10]);
  });
});

describe("splitRows", () => {
  it("zips del and add runs and pairs context", () => {
    const rows = hunkRows(
      hunk([
        ["context", "a"],
        ["del", "b"],
        ["del", "c"],
        ["add", "d"],
      ]),
    );
    const out = splitRows(rows);
    expect(out.map((r) => [r.l?.content, r.r?.content])).toEqual([
      ["a", "a"],
      ["b", "d"],
      ["c", undefined],
    ]);
  });
});

describe("diff states", () => {
  const file = (lines: ["add" | "del" | "context", string][]) => ({ path: "f", binary: false, hunks: [hunk(lines)] });
  it("flags huge diffs by lines and by size", () => {
    const many = Array.from({ length: 4001 }, () => ["add", "x"] as ["add", string]);
    expect(isTooLarge(file(many))).toBe(true);
    expect(isTooLarge(file([["add", "x".repeat(400_001)]]))).toBe(true);
    expect(isTooLarge(file([["add", "x"]]))).toBe(false);
  });
  it("treats replacement characters as binary", () => {
    expect(looksBinary(file([["add", "ok�"]]))).toBe(true);
    expect(looksBinary(file([["add", "ok"]]))).toBe(false);
  });
  it("opens at the first added line", () => {
    expect(
      firstChangedLine(
        file([
          ["context", "a"],
          ["add", "b"],
        ]),
      ),
    ).toBe(21);
  });
});

describe("formatters", () => {
  it("splits a hunk header", () => {
    expect(hunkTitle("@@ -1,2 +3,4 @@ function foo()")).toEqual({
      range: "@@ -1,2 +3,4 @@",
      section: "function foo()",
    });
    expect(hunkTitle("@@ -1 +1 @@")).toEqual({ range: "@@ -1 +1 @@", section: "" });
  });
  it("splits paths, including untracked folders", () => {
    expect(splitPath("a/b/c.ts")).toEqual({ name: "c.ts", dir: "a/b", isDir: false });
    expect(splitPath("c.ts")).toEqual({ name: "c.ts", dir: "", isDir: false });
    expect(splitPath("a/b/")).toEqual({ name: "b", dir: "a", isDir: true });
  });
  it("writes relative times", () => {
    const now = Date.UTC(2026, 5, 15, 12);
    expect(relativeTime(now - 5_000, now)).toBe("just now");
    expect(relativeTime(now - 5 * 60_000, now)).toBe("5 min ago");
    expect(relativeTime(now - 3 * 3_600_000, now)).toBe("3 hr ago");
    expect(relativeTime(now - 26 * 3_600_000, now)).toBe("yesterday");
    expect(relativeTime(now - 5 * 86_400_000, now)).toBe("5 days ago");
  });
  it("hints on the subject line only", () => {
    expect(subjectHint("short\n" + "x".repeat(200)).tone).toBe("none");
    expect(subjectHint("x".repeat(60)).tone).toBe("ok");
    expect(subjectHint("x".repeat(73)).tone).toBe("over");
  });
  it("maps states and file icons", () => {
    expect(statusMeta("untracked").letter).toBe("U");
    expect(statusMeta("staged").letter).toBe("M");
    expect(fileIconName("src/a.tsx")).toBe("code");
    expect(fileIconName("package.json")).toBe("braces");
    expect(fileIconName("package-lock.json")).toBe("lock");
    expect(fileIconName("Cargo.lock")).toBe("lock");
    expect(fileIconName("assets/")).toBe("folder");
    expect(fileIconName("LICENSE")).toBe("file");
  });
});

describe("lists and sizing", () => {
  const branches = [
    { name: "dev", current: false },
    { name: "main", current: true },
    { name: "feat/x", current: false },
  ];
  it("filters branches, current first", () => {
    expect(filterBranches(branches, "").map((b) => b.name)).toEqual(["main", "dev", "feat/x"]);
    expect(filterBranches(branches, "FEAT").map((b) => b.name)).toEqual(["feat/x"]);
  });
  it("offers a new branch only for a new name", () => {
    expect(newBranchName(branches, "main")).toBeNull();
    expect(newBranchName(branches, "  ")).toBeNull();
    expect(newBranchName(branches, "my fix")).toBe("my-fix");
  });
  it("picks the neighbour of a removed row", () => {
    expect(neighborKey(["a", "b", "c"], "b")).toBe("c");
    expect(neighborKey(["a", "b"], "b")).toBe("a");
    expect(neighborKey(["a"], "a")).toBeNull();
  });
  it("clamps the column", () => {
    expect(clampColumn(100, 1000)).toBe(240);
    expect(clampColumn(900, 1000)).toBe(680);
    expect(clampColumn(400, 500)).toBe(240);
  });
});
