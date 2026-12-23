// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { assetPath, HTML_PREVIEW_CSP, isLocalRef, sandboxedHtml } from "./htmlSandbox.js";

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
  it("tells local references from URLs", () => {
    expect(isLocalRef("a/b.png")).toBe(true);
    for (const ref of ["/abs.png", "~/a.png", "file:///a.png", "C:\\a.png", "https://x.test/a.png", "//x.test/a.png", "data:image/png;base64,AA==", "#top"])
      expect(isLocalRef(ref)).toBe(false);
  });
  it("keeps a page's files inside the Space, or inside its own folder outside it", () => {
    expect(assetPath("../img/a.png", "site/pages/index.html")).toEqual({ path: "site/img/a.png", within: "." });
    expect(assetPath("../../a.png", "site/index.html")).toBeNull();
    expect(assetPath("a.png", "/tmp/out/index.html")).toEqual({ path: "/tmp/out/a.png", within: "/tmp/out" });
    expect(assetPath("../a.png", "/tmp/out/index.html")).toBeNull();
    expect(assetPath(".git/x.css", "index.html")).toBeNull();
    expect(assetPath("../.ssh/id.png", "a/index.html")).toBeNull();
    expect(assetPath("a.png", undefined)).toBeNull();
  });
  it("reads only files of the kind the tag takes", async () => {
    const asked: string[] = [];
    const ask = async (ref: string) => (asked.push(ref), null);
    await sandboxedHtml(
      '<img src="key.pem"><img src="ok.png?v=1"><script src=".env"></script><script src="notes.txt"></script><link rel="stylesheet" href="secrets.json">',
      { dataUrl: ask, text: ask },
    );
    expect(asked).toEqual(["ok.png"]);
  });
});
