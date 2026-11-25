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
});
