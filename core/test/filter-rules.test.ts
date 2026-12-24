import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { refreshRules, rulesFileOf } from "../src/blocklist.js";
import {
  buildRules,
  CLICK_IDS,
  filterRules,
  FIRST_RULE_ID,
  MAX_RULES,
  parseFilter,
  SITE_OFF,
} from "../src/filter-rules.js";

test("filters become rules that say the same", () => {
  assert.deepEqual(parseFilter("||ads.example^$third-party"), {
    priority: 1,
    action: { type: "block" },
    condition: { domainType: "thirdParty", requestDomains: ["ads.example"] },
  });
  assert.deepEqual(parseFilter("/banner/*/ad.$image,domain=news.example|~blog.news.example")?.condition, {
    initiatorDomains: ["news.example"],
    excludedInitiatorDomains: ["blog.news.example"],
    resourceTypes: ["image"],
    urlFilter: "/banner/*/ad.",
  });
  assert.deepEqual(parseFilter("||cdn.example/track.$~script")?.condition, {
    excludedResourceTypes: ["main_frame", "script"],
    urlFilter: "||cdn.example/track.",
  });
  const ok = parseFilter("@@||cdn.example/ads.js$script,domain=shop.example");
  assert.equal(ok?.action.type, "allow");
  assert.ok(ok!.priority > parseFilter("||cdn.example/ads.js")!.priority);
  assert.equal(parseFilter("@@||shop.example^$document")?.action.type, "allowAllRequests");
});

test("what a list may not do, or the engine can't, is left out", () => {
  for (const line of [
    "",
    "! comment",
    "[Adblock Plus 2.0]",
    "example.com##.ad",
    "example.com#@#.ad",
    "example.com#?#div",
    "/ads[0-9]+/",
    "||evil.example^$popup",
    "||evil.example^$document",
    "||a.example^$redirect=noop.js",
    "||a.example^$csp=script-src 'none'",
    "||a.example^$removeparam=x",
    "||a.example^$domain=~google.*",
    "*",
    "|",
    "a",
    "/x/",
    "||пример.example^",
    "@@$domain=a.example",
  ])
    assert.equal(parseFilter(line), null, line);
});

test("domains blocked alike share one rule; what lets through comes first", () => {
  const rules = filterRules(["||b.example^\n||a.example^\n||c.example^$script", "||a.example^\n@@||a.example/ok.js"]);
  assert.deepEqual(
    rules.map((r) => [r.action.type, r.condition.requestDomains ?? r.condition.urlFilter]),
    [
      ["allow", "||a.example/ok.js"],
      ["block", ["a.example", "b.example"]],
      ["block", ["c.example"]],
    ],
  );
});

test("a list can only block or let through, never more rules than the engine takes, under a site's own switch", () => {
  const rules = buildRules([Array.from({ length: 40_000 }, (_, i) => `||x.example/banner${i}.`).join("\n")]);
  assert.equal(rules.length, MAX_RULES);
  assert.equal(new Set(rules.map((r) => r.id)).size, rules.length);
  assert.equal(rules[0]!.id, FIRST_RULE_ID);
  const own = rules.filter((r) => r.action.type === "redirect" || r.action.type === "modifyHeaders");
  assert.equal(own.length, 2);
  assert.ok(rules.every((r) => r.action.type === "modifyHeaders" || r.priority < SITE_OFF));
  // Names that carry meaning for a page, or only a campaign's name, are never taken off.
  for (const keep of ["utm_source", "mkt_tok", "s", "t", "si", "ref", "irclickid"])
    assert.ok(!CLICK_IDS.includes(keep), keep);
});

test("the rules file is there without a network, and keeps a feed's last list when it fails", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "melon-rules-"));
  const file = rulesFileOf(path.join(dir, "ads.txt"));
  assert.equal(path.basename(file), "ads.rules.json");
  const read = () => JSON.parse(fs.readFileSync(file, "utf8")) as { condition: { requestDomains?: string[] } }[];
  let answer = () => new Response("down", { status: 503 });
  const fake = (async () => answer()) as unknown as typeof fetch;
  try {
    assert.equal(await refreshRules(file, ["https://l.test/x"], fake), 2);
    answer = () => new Response("! EasyList\n||ads.example^\nexample.com##.ad\n");
    assert.equal(await refreshRules(file, ["https://l.test/x"], fake), 3);
    answer = () => new Response("<html>Sign in to the Wi-Fi</html>");
    await refreshRules(file, ["https://l.test/x"], fake);
    assert.deepEqual(read()[2]!.condition.requestDomains, ["ads.example"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
