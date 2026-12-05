import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveInput } from "../src/address.js";

test("addresses open, other text searches", () => {
  assert.equal(resolveInput(" example.com/a?b "), "https://example.com/a?b");
  assert.equal(resolveInput("localhost:3000"), "http://localhost:3000");
  assert.equal(resolveInput("http://x"), "http://x");
  assert.equal(resolveInput("about:blank"), "about:blank");
  assert.equal(resolveInput("what is a pane"), "https://duckduckgo.com/?q=what%20is%20a%20pane");
  assert.equal(resolveInput("javascript:alert(1)"), "https://duckduckgo.com/?q=javascript%3Aalert(1)");
});
