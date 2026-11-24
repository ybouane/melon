import { describe, expect, it } from "vitest";
import { parsePatch } from "../gitModel.js";
import { samePath } from "./TurnChanges.js";

const PATCH = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1..2 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,3 +1,3 @@",
  " keep",
  "--- a removed line that looks like a header",
  "+++ an added line that looks like a header",
  " keep",
  "diff --git a/new.md b/new.md",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/new.md",
  "@@ -0,0 +1 @@",
  "+hello",
].join("\n");

describe("a turn's diff", () => {
  it("splits into files, and a changed line that looks like a header stays in its hunk", () => {
    const files = parsePatch(PATCH);
    expect(files.map((f) => f.path)).toEqual(["src/a.ts", "new.md"]);
    expect(files[0]!.hunks[0]!.lines.map((l) => l.kind)).toEqual(["context", "del", "add", "context"]);
    expect(files[1]!.hunks[0]!.lines).toEqual([{ kind: "add", content: "hello" }]);
  });
  it("matches a repo-relative path to an absolute one", () => {
    expect(samePath("src/a.ts", "/Users/me/p/src/a.ts")).toBe(true);
    expect(samePath("a.ts", "src/b.ts")).toBe(false);
  });
});
