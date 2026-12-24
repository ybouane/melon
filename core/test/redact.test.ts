/** What leaves a page's log or requests before an agent or a saved report sees it. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { redactText, redactUrl, REMOVED } from "../src/browser/redact.js";

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl";

test("addresses keep their shape and lose their secrets", () => {
  assert.equal(
    redactUrl("https://dana:hunter2@api.example.com/v1/items?page=2&access_token=abc123#top"),
    `https://api.example.com/v1/items?page=2&access_token=${REMOVED}#top`,
  );
  assert.equal(
    redactUrl("https://x.test/cb?code=4%2F0Ab&state=zz&lang=en"),
    `https://x.test/cb?code=${REMOVED}&state=${REMOVED}&lang=en`,
  );
  assert.equal(
    redactUrl("https://x.test/#access_token=abc&expires_in=3600"),
    `https://x.test/#access_token=${REMOVED}&expires_in=3600`,
  );
  assert.equal(redactUrl("https://x.test/reset/9f8e7d6c5b4a"), `https://x.test/reset/${REMOVED}`);
  assert.equal(
    redactUrl(`https://x.test/?next=${encodeURIComponent("https://y.test/?token=abc")}`),
    `https://x.test/?next=${REMOVED}`,
  );
  assert.equal(redactUrl("data:text/plain,secret"), "data:…");
  const plain = "https://cdn.example.com/assets/app.3f2a9c1b.js?v=12";
  assert.equal(redactUrl(plain), plain);
});

test("text loses passwords, headers, tokens and card numbers", () => {
  const gone = (text: string, secret: string) => {
    const out = redactText(text);
    assert.ok(!out.includes(secret), `${text} → ${out}`);
    assert.ok(out.includes(REMOVED), out);
  };
  gone('login failed {"user":"dana","password":"hun\\"ter 2"}', "ter 2");
  gone("password = correct-horse", "correct-horse");
  gone("Cookie: sid=1; theme=dark; other=zzz", "zzz");
  gone("Authorization: Basic ZGFuYTpodW50ZXIy", "ZGFuYTpodW50ZXIy");
  gone("sent Bearer abcdefgh12345678", "abcdefgh12345678");
  gone(`token was ${JWT}!`, JWT);
  gone(`x ${JWT}`, "eyJzdWIi");
  gone(`using ${["sk", "ant", "api03", "abcdefghijklmnop1234"].join("-")}`, "abcdefghijklmnop1234");
  gone(`using ${["sk", "live", "abcdefghijklmnop1234"].join("_")}`, "abcdefghijklmnop1234");
  gone("ghp_abcdefghijklmnopqrst123456", "ghp_abcdef");
  gone("AKIAIOSFODNN7EXAMPLE", "AKIAIOSFODNN7EXAMPLE");
  gone("paid with 4242 4242 4242 4242", "4242 4242");
  gone("id aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0dF", "aB3dE6gH9jK2");
  gone("GET https://x.test/a?api_key=zzz failed", "zzz");
  gone("-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----", "MIIE");
});

test("ordinary errors stay readable", () => {
  for (const s of [
    "TypeError: Cannot read properties of undefined (reading 'map')",
    "at render (https://app.test/static/js/main.4c1f0a2b.js:12:3456)",
    "GET https://app.test/api/orders/1234567 404 (Not Found)",
    "Order 1234567890123 has no state; error code: 42",
    "commit 9ad723d4c0ffee9ad723d4c0ffee9ad723d4c0ff",
  ])
    assert.equal(redactText(s), s);
});
