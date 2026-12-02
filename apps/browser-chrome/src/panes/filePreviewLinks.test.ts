// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { renderMarkdown, resolveFromFile } from "./filePreview.js";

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

describe("Markdown images", () => {
  it("leaves a project image for the preview to read, relative to the file", () => {
    const html = renderMarkdown("![shot](img/a.png)");
    expect(html).toContain('data-local-src="img/a.png"');
    expect(html).not.toMatch(/\ssrc=/);
  });
  it("keeps web and data images as they are", () => {
    expect(renderMarkdown("![x](https://example.com/a.png)")).toContain('src="https://example.com/a.png"');
    expect(renderMarkdown("![x](data:image/png;base64,AAAA)")).toContain('src="data:image/png;base64,AAAA"');
  });
});
