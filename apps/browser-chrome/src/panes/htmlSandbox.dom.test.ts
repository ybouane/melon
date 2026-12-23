// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { HTML_PREVIEW_CSP, isLocalRef, pageAssetPath, sandboxedHtml } from "./htmlSandbox.js";

describe("htmlSandbox", () => {
  it("puts the policy first and keeps connections shut", async () => {
    const out = await sandboxedHtml("<html><head><title>x</title></head><body>hi</body></html>");
    expect(out.indexOf("Content-Security-Policy")).toBeLessThan(out.indexOf("<title>"));
    expect(HTML_PREVIEW_CSP).toContain("connect-src 'none'");
  });
  it("drops refreshes, base and a page's own policy", async () => {
    const out = await sandboxedHtml(
      '<head><meta http-equiv="refresh" content="0;url=https://x.test"><base href="https://x.test/"><meta http-equiv="Content-Security-Policy" content="default-src *"></head>',
    );
    expect(out).not.toContain("refresh");
    expect(out).not.toContain("<base");
    expect(out).not.toContain("default-src *");
  });
  it("inlines local files and leaves web ones", async () => {
    const out = await sandboxedHtml(
      '<link rel="stylesheet" href="a.css"><img src="./p.png"><img src="https://cdn.test/i.png"><script src="app.js"></script>',
      {
        dataUrl: async (r) => (r === "./p.png" ? "data:image/png;base64,AA==" : null),
        text: async (r) => (r === "a.css" ? "body{color:red}" : r === "app.js" ? "1+1" : null),
      },
    );
    expect(out).toContain("body{color:red}");
    expect(out).toContain("data:image/png;base64,AA==");
    expect(out).toContain("https://cdn.test/i.png");
    expect(out).toContain("1+1");
    expect(out).not.toContain('src="app.js"');
  });
  it("asks only for the page's own project's assets", () => {
    for (const f of ["a.css", "docs/img/p.png", "assets/app.mjs"]) expect(pageAssetPath(f, "docs/index.html")).toBe(f);
    for (const f of ["/Users/me/a.css", "~/a.css", "../a.css", ".git/a.js", "docs/.env.js", ".env", "id_rsa", "notes.txt", "C:/a.css"])
      expect(pageAssetPath(f, "docs/index.html"), f).toBeNull();
    expect(pageAssetPath("/tmp/x/img/p.png", "/tmp/x/index.html")).toBe("/tmp/x/img/p.png");
    for (const f of ["/tmp/y/p.png", "/tmp/x/../y/p.png", "/tmp/x/.h/p.png"]) expect(pageAssetPath(f, "/tmp/x/index.html"), f).toBeNull();
    expect(pageAssetPath("a.css", undefined)).toBeNull();
  });
  it("tells local references from URLs", () => {
    expect(isLocalRef("a/b.png")).toBe(true);
    expect(isLocalRef("/abs.png")).toBe(true);
    expect(isLocalRef("https://x.test/a.png")).toBe(false);
    expect(isLocalRef("//x.test/a.png")).toBe(false);
    expect(isLocalRef("data:image/png;base64,AA==")).toBe(false);
    expect(isLocalRef("#top")).toBe(false);
  });
});
