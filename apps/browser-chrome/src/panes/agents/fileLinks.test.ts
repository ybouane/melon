import { describe, expect, it } from "vitest";
import { fileTarget, resolveAgainst } from "./markdown.js";

describe("file links in agent prose", () => {
  it("are relative to the conversation's folder, not the Space's", () => {
    expect(fileTarget("src/a.ts:12")).toEqual({ path: "src/a.ts", line: 12 });
    expect(resolveAgainst("src/a.ts", "/repo/app")).toBe("/repo/app/src/a.ts");
    expect(resolveAgainst("../lib/./b.ts", "/repo/app/")).toBe("/repo/lib/b.ts");
    expect(resolveAgainst("/abs/c.ts", "/repo")).toBe("/abs/c.ts");
    expect(resolveAgainst("src/a.ts", null)).toBe("src/a.ts");
  });
  it("keep a home-relative folder home-relative, and leave absolute and ~ links as they are", () => {
    expect(resolveAgainst("src/a.ts", "~/proj")).toBe("~/proj/src/a.ts");
    expect(resolveAgainst("../b.ts", "~/proj/app/")).toBe("~/proj/b.ts");
    expect(resolveAgainst("a.ts", "~")).toBe("~/a.ts");
    expect(resolveAgainst("~/x.md", "/repo")).toBe("~/x.md");
    expect(fileTarget("/Users/me/repo/a.ts#L3")).toEqual({ path: "/Users/me/repo/a.ts", line: 3 });
    expect(fileTarget("file:///Users/me/a%20b.ts")).toEqual({ path: "/Users/me/a b.ts" });
  });
});
