import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanLink } from "../src/links.js";

test("trackers go, everything else keeps its exact text", () => {
  assert.equal(
    cleanLink("https://a.test/p%20q?q=a+b%2F&utm_source=x&UTM_medium=y&fbclid=1#frag"),
    "https://a.test/p%20q?q=a+b%2F#frag",
  );
  assert.equal(cleanLink("HTTP://A.test?gclid=1"), "HTTP://A.test");
});

test("site parameters only go on their site", () => {
  assert.equal(cleanLink("https://youtu.be/id?si=abc&t=4"), "https://youtu.be/id?t=4");
  assert.equal(cleanLink("https://x.com/a?s=20"), "https://x.com/a");
  assert.equal(cleanLink("https://box.com/a?s=20"), "https://box.com/a?s=20");
  assert.equal(cleanLink("https://www.amazon.co.uk/d?pf_rd_p=1&k=2"), "https://www.amazon.co.uk/d?k=2");
});

test("other text is returned untouched", () => {
  for (const raw of [
    "mailto:a@b.test?utm_source=x",
    "https://a.test/#/route?utm_source=x",
    "https://a.test/?&q=1",
    "not a url",
    "",
  ]) {
    assert.equal(cleanLink(raw), raw);
  }
});
