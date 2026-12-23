import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseBlocklist, refreshBlocklist } from "../src/blocklist.js";

describe("blocklist", () => {
  it("parses hosts-file and plain-domain lines, keeping malware IPs, dropping junk", () => {
    const hosts = parseBlocklist(
      [
        "# comment",
        "127.0.0.1 localhost",
        "0.0.0.0 Evil.Example.com  # trailing",
        "phish.test",
        "not a host!",
        "",
        "printer.local",
        "1.2.3.4",
      ].join("\n"),
    );
    assert.deepEqual(hosts.sort(), ["1.2.3.4", "evil.example.com", "phish.test"]);
  });

  it("never blocks a shared platform whole, only a listed page host under it", () => {
    const hosts = parseBlocklist("gravatar.com\n0.0.0.0 sites.google.com\nchlapaz.wordpress.com\nwordpress.com\nevil.example\n");
    assert.deepEqual(hosts.sort(), ["chlapaz.wordpress.com", "evil.example"]);
  });

  it("merges feeds, tolerates a failing one, and writes atomically", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "melon-bl-"));
    const file = path.join(dir, "sub", "hosts.txt");
    const fake = (async (url: string) => {
      if (url.includes("bad")) return new Response("nope", { status: 500 });
      return new Response(
        url.includes("a") ? "a.example.com\nshared.example.com" : "b.example.com\nshared.example.com",
      );
    }) as unknown as typeof fetch;
    const n = await refreshBlocklist(file, ["https://a.test/x", "https://bad.test/y", "https://b.test/z"], fake);
    assert.equal(n, 3);
    const body = fs.readFileSync(file, "utf8");
    assert.match(body, /a\.example\.com/);
    assert.match(body, /b\.example\.com/);
    assert.ok(!fs.readdirSync(path.dirname(file)).some((f) => f.endsWith(".tmp")));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a feed that fails, or comes back as something else, keeps what it last had", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "melon-bl-"));
    const file = path.join(dir, "hosts.txt");
    const many = Array.from({ length: 3000 }, (_, i) => `h${i}.bad.example`).join("\n");
    let a = () => new Response(many);
    const fake = (async (url: string) => (url.includes("a.test") ? a() : new Response("b.example.com"))) as unknown as typeof fetch;
    const feeds = ["https://a.test/x", "https://b.test/y"];
    assert.equal(await refreshBlocklist(file, feeds, fake), 3001);
    for (const answer of [() => new Response("x", { status: 500 }), () => new Response("captive.portal.example"), () => new Response(""), () => new Response(Array.from({ length: 20_000 }, (_, i) => `w${i}.example`).join("\n"))]) {
      a = answer;
      assert.equal(await refreshBlocklist(file, feeds, fake), 3001);
      assert.match(fs.readFileSync(file, "utf8"), /h2999\.bad\.example/);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("keeps the previous list when every feed fails", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "melon-bl-"));
    const file = path.join(dir, "hosts.txt");
    fs.writeFileSync(file, "old.example.com\n");
    const failing = (async () => new Response("x", { status: 503 })) as unknown as typeof fetch;
    assert.equal(await refreshBlocklist(file, ["https://x.test"], failing), 0);
    assert.equal(fs.readFileSync(file, "utf8"), "old.example.com\n");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
