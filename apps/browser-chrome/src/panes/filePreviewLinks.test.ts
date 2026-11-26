import { describe, expect, it } from "vitest";
import { resolveFromFile } from "./filePreview.js";

describe("resolveFromFile", () => {
  it("resolves against the open file's folder (absolute file path)", () => {
    expect(resolveFromFile("setup.md", "/Users/me/repo/docs/README.md")).toBe("/Users/me/repo/docs/setup.md");
    expect(resolveFromFile("./img/a.png", "/Users/me/repo/docs/README.md")).toBe("/Users/me/repo/docs/img/a.png");
    expect(resolveFromFile("../src/index.ts", "/Users/me/repo/docs/README.md")).toBe("/Users/me/repo/src/index.ts");
  });
  it("resolves against the open file's folder (Space-relative file path)", () => {
    expect(resolveFromFile("guide.md", "docs/README.md")).toBe("docs/guide.md");
    expect(resolveFromFile("../CHANGELOG.md", "docs/README.md")).toBe("CHANGELOG.md");
    expect(resolveFromFile("other.md", "README.md")).toBe("other.md");
  });
  it("keeps absolute and home paths", () => {
    expect(resolveFromFile("/etc/hosts", "docs/README.md")).toBe("/etc/hosts");
    expect(resolveFromFile("~/notes.md", "/a/b.md")).toBe("~/notes.md");
  });
});
