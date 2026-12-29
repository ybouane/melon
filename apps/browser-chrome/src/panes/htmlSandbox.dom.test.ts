// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { assetPaths, HTML_PREVIEW_CSP, HTML_PREVIEW_WEB_CSP, isLocalRef, MAX_ASSET_BYTES, previewHelper, readInPieces, sandboxedHtml } from "./htmlSandbox.js";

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
        from: "index.html",
        dataUrl: async ({ path }) => (path === "p.png" ? "data:image/png;base64,AA==" : null),
        text: async ({ path }) => (path === "a.css" ? "body{color:red}" : path === "app.js" ? "1+1" : null),
      },
    );
    expect(out).toContain("body{color:red}");
    expect(out).toContain("data:image/png;base64,AA==");
    expect(out).toContain("https://cdn.test/i.png");
    expect(out).toContain("1+1");
    expect(out).not.toContain('src="app.js"');
  });
  it("fetches a large file in pieces, only when the read was held to the folder", async () => {
    const file = "0123456789";
    const read = (held: boolean, size = file.length) => async (offset: number) => ({ dataBase64: btoa(file.slice(offset, offset + 4)), size, held });
    expect(await readInPieces(read(true))).toBe(btoa(file));
    expect(await readInPieces(read(false))).toBeNull();
    expect(await readInPieces(read(true, MAX_ASSET_BYTES + 1))).toBeNull();
  });
  it("tells local references from URLs", () => {
    expect(isLocalRef("a/b.png")).toBe(true);
    for (const ref of ["/abs.png", "~/a.png", "file:///a.png", "C:\\a.png", "https://x.test/a.png", "//x.test/a.png", "data:image/png;base64,AA==", "#top"])
      expect(isLocalRef(ref)).toBe(false);
  });
  it("keeps a page's files inside the Space, or inside its own folder outside it", () => {
    expect(assetPaths("../img/a.png", "site/pages/index.html")).toEqual([{ path: "site/img/a.png", within: "." }]);
    expect(assetPaths("../../a.png", "site/index.html")).toEqual([]);
    expect(assetPaths("a.png", "/tmp/out/index.html")).toEqual([{ path: "/tmp/out/a.png", within: "/tmp/out" }]);
    expect(assetPaths("../a.png", "/tmp/out/index.html")).toEqual([]);
    expect(assetPaths(".git/x.css", "index.html", "style")).toEqual([]);
    expect(assetPaths("../.ssh/id.png", "a/index.html")).toEqual([]);
    expect(assetPaths("a.png", undefined)).toEqual([]);
  });
  it("looks for a /path from the page's folder up, never from the computer's root", () => {
    expect(assetPaths("/img/a.png", "web/docs/index.html").map((a) => a.path)).toEqual([
      "web/docs/img/a.png", "web/docs/public/img/a.png", "web/img/a.png", "web/public/img/a.png", "img/a.png", "public/img/a.png", "/img/a.png",
    ]);
    expect(assetPaths("/etc/a.png", "/tmp/out/index.html").map((a) => a.path)).toEqual(["/tmp/out/etc/a.png", "/tmp/out/public/etc/a.png", "/etc/a.png"]);
    // The full path is only read inside the page's own folder.
    expect(assetPaths("/etc/a.png", "/tmp/out/index.html").every((a) => a.within === "/tmp/out")).toBe(true);
    expect(assetPaths("/../a.png", "index.html")).toEqual([]);
    expect(assetPaths("//host.test/a.png", "index.html")).toEqual([]);
  });
  it("takes scripts from the page's folder or below only", () => {
    expect(assetPaths("../lib/app.js", "site/pages/index.html", "script")).toEqual([]);
    expect(assetPaths("js/app.js", "site/index.html", "script")).toEqual([{ path: "site/js/app.js", within: "." }]);
    expect(assetPaths("/config.js", "site/index.html", "script").map((a) => a.path)).toEqual(["site/config.js", "site/public/config.js"]);
  });
  it("fills in CSS pictures and fonts, srcset, and /paths", async () => {
    const files: Record<string, string> = { "web/img/a.png": "data:A", "web/css/b.png": "data:B", "web/docs/c.woff2": "data:C" };
    const out = await sandboxedHtml(
      `<link rel="stylesheet" href="/css/s.css"><style>@font-face{src:url('c.woff2')}</style><div style="background:url(/img/a.png)"></div><img srcset="/img/a.png 1x, //cdn.test/i.png 2x">`,
      {
        from: "web/docs/index.html",
        dataUrl: async ({ path }) => files[path] ?? null,
        text: async ({ path }) => (path === "web/css/s.css" ? "p{background:url(b.png)}" : null),
      },
    );
    expect(out).toContain("p{background:url(data:B)}");
    expect(out).toContain("src:url(data:C)");
    expect(out).toContain('style="background:url(data:A)"');
    expect(out).toContain('srcset="data:A 1x, https://cdn.test/i.png 2x"');
  });
  it("reads only files of the kind the tag takes", async () => {
    const asked: string[] = [];
    const ask = async ({ path }: { path: string }) => (asked.push(path), null);
    await sandboxedHtml(
      '<img src="key.pem"><img src="ok.png?v=1"><script src=".env"></script><script src="notes.txt"></script><link rel="stylesheet" href="secrets.json">',
      { from: "index.html", dataUrl: ask, text: ask },
    );
    expect(asked).toEqual(["ok.png"]);
  });
  it("reads a full path or a file:// address only inside the folder it is held to", () => {
    expect(assetPaths("file:///Users/me/site/a%20b.png", "index.html")).toEqual([{ path: "/Users/me/site/a b.png", within: ".", absolute: true }]);
    expect(assetPaths("C:\\site\\a.png", "index.html")).toEqual([{ path: "C:/site/a.png", within: ".", absolute: true }]);
    expect(assetPaths("file:///C:/site/a.png", "index.html")).toEqual([{ path: "C:/site/a.png", within: ".", absolute: true }]);
    expect(assetPaths("file:///Users/me/app.js", "web/index.html", "script")).toEqual([{ path: "/Users/me/app.js", within: "web", absolute: true }]);
    expect(assetPaths("file:///Users/me/.ssh/a.png", "index.html")).toEqual([]);
    expect(assetPaths("file:///Users/me/key.pem", "index.html")).toEqual([]);
  });
  it("finds the files a link may name, of any kind", () => {
    expect(assetPaths("about.html#team", "site/index.html", "link")).toEqual([{ path: "site/about.html", within: "." }]);
    expect(assetPaths("docs/", "index.html", "link")).toEqual([]);
    expect(assetPaths("https://x.test/a", "index.html", "link")).toEqual([]);
    expect(assetPaths(".env", "index.html", "link")).toEqual([]);
  });
  it("opens the web to scripts and data over https only, when allowed", async () => {
    const out = await sandboxedHtml('<script src="//cdn.test/a.js"></script><a href="#x">x</a><a href="b.html">b</a>', undefined, { web: true });
    expect(out).toContain("connect-src https: wss: data: blob:");
    expect(out).toContain('src="https://cdn.test/a.js"');
    expect(out).toContain('<a href="#x">');
    expect(out).toContain('<a href="b.html" target="_blank">');
    expect(HTML_PREVIEW_WEB_CSP).not.toMatch(/(script|connect)-src[^;]*\shttp:/);
    expect(HTML_PREVIEW_WEB_CSP).toContain("frame-src 'none'");
  });
  it("puts the helper ahead of the page's own scripts, and it parses", async () => {
    const out = await sandboxedHtml("<head><script>window.page=1</script></head>", undefined, { token: "secret-token" });
    expect(out.indexOf("secret-token")).toBeLessThan(out.indexOf("window.page=1"));
    expect(out.indexOf("Content-Security-Policy")).toBeLessThan(out.indexOf("secret-token"));
    expect(() => new Function(previewHelper("t"))).not.toThrow();
  });
});
