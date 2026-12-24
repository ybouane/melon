import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addressToShare,
  askAbout,
  matchQuick,
  quickLink,
  quickURL,
  quickWord,
  readQuick,
  SELECTION_MAX,
} from "../src/quick.js";

const list = readQuick([
  { word: "GH", kind: "link", value: "github.com/search?q=%s" },
  { word: "docs", kind: "link", value: "https://docs.example/" },
  { word: "t", kind: "command", value: "terminal" },
  { word: "sig", kind: "text", value: "Best,\nDana" },
  { word: "gh", kind: "text", value: "second one loses" },
  { word: "bad", kind: "link", value: "javascript:alert(1)" },
  { word: "x", kind: "nope", value: "y" },
  "junk",
]);

test("words are kept when usable", () => {
  assert.deepEqual(
    list.map((q) => q.word),
    ["gh", "docs", "t", "sig"],
  );
  for (const w of ["two words", "a.com", "", "task", "note", "a/b", "x".repeat(30)])
    assert.equal(quickWord(w), null, w);
  assert.deepEqual(readQuick({}), []);
});

test("only websites, and what's typed can't choose the site", () => {
  for (const u of [
    "javascript:alert(1)",
    "melon://terminal/?command=x",
    "file:///etc",
    "https://%s/",
    "https://%s.example/",
    "https://a:b@x.test/",
    "data:text/html,x",
  ])
    assert.equal(quickLink(u), null, u);
  assert.equal(quickLink("localhost:3000/%s"), "http://localhost:3000/%s");
  assert.equal(quickLink("http://intra/%s"), "http://intra/%s");
});

test("a word opens, fills in, or stays out of the way", () => {
  const go = (t: string) => {
    const m = matchQuick(t, list);
    return m && quickURL(m.quick, m.rest);
  };
  assert.equal(go("gh a&b $& c"), "https://github.com/search?q=a%26b%20%24%26%20c");
  assert.equal(go("GH"), "https://github.com");
  assert.equal(go("docs"), "https://docs.example/");
  assert.equal(matchQuick("docs for react", list), null);
  assert.equal(matchQuick("t shirts", list), null);
  assert.equal(matchQuick("ghost", list), null);
});

test("a question about a page carries its address and nothing private", () => {
  assert.equal(
    addressToShare("https://u:p@x.test/watch?v=abc&access_token=zz&email=d%40e.f#frag"),
    "https://x.test/watch?v=abc",
  );
  assert.equal(
    askAbout("Who wrote it?", { title: "Post", url: "https://x.test/p" }),
    "Who wrote it?\n\nPost\nhttps://x.test/p",
  );
  const about = askAbout("", { title: "Post", url: "https://x.test/p" }, "a".repeat(SELECTION_MAX + 5));
  assert.ok(about.startsWith("Explain this."));
  assert.ok(!about.includes("x.test"));
  assert.ok(about.length < SELECTION_MAX + 50);
});
