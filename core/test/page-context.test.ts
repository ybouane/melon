import assert from "node:assert/strict";
import { test } from "node:test";
import { injectPageContext, pageContext } from "../src/sync/server.js";

test("page context: only a well-formed Space id and theme are kept", () => {
  assert.deepEqual(pageContext('{"spaceId":"e119c33a-416d","theme":"dark","x":1}'), { spaceId: "e119c33a-416d", theme: "dark" });
  assert.deepEqual(pageContext('{"spaceId":"</script>","theme":"blue"}'), {});
  assert.equal(pageContext("not json"), null);
  assert.equal(pageContext(undefined), null);
});

test("page context: set in the page before its own scripts", () => {
  const html = '<!doctype html><html><head><meta charset="UTF-8"></head><body><script src="/a.js"></script></body></html>';
  const out = injectPageContext(html, { spaceId: "s1", theme: "light" });
  const tag = out.indexOf("window.__melonContext");
  assert.ok(tag > out.indexOf("<head>") && tag < out.indexOf('src="/a.js"'), out);
  assert.match(out, /dataset\.theme="light"/);
});

test("page context: the inline script carries the nonce the page's CSP allows, and nothing else inline runs", async () => {
  const { toolPageCsp } = await import("../src/sync/server.js");
  const out = injectPageContext("<html><head></head></html>", { spaceId: "s1" }, "abc123");
  assert.match(out, /<script nonce="abc123">window\.__melonContext/);
  const csp = toolPageCsp("abc123");
  assert.match(csp, /script-src 'self' blob: 'wasm-unsafe-eval' 'nonce-abc123'/);
  assert.doesNotMatch(csp, /unsafe-inline|[^-]'unsafe-eval'| 'unsafe-eval'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /base-uri 'none'/);
  assert.match(csp, /form-action 'none'/);
});
