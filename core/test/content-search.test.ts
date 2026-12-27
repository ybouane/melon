import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { ContentSearches, countTypes, parseMatch, remoteContentCommand, type ContentQuery, type ContentState } from "../src/modules/content-search.js";
import { rgPath } from "../src/modules/rg.js";

const query = (q: Partial<ContentQuery>): ContentQuery => ({
  query: "needle",
  regex: false,
  caseSensitive: false,
  word: false,
  include: [],
  exclude: [],
  ignored: false,
  ...q,
});

function tree(): string {
  const top = mkdtempSync(join(tmpdir(), "melon-grep-"));
  for (const d of ["src/lib", "docs", "out", ".git", ".config"]) mkdirSync(join(top, d), { recursive: true });
  const files: Record<string, string> = {
    "src/a.ts": "const Needle = 1;\nneedles();\n",
    "src/lib/b.js": "// é needle\n",
    "docs/c.md": "a needle here\n",
    "out/d.ts": "needle\n",
    ".config/e.toml": "needle\n",
    ".git/f": "needle\n",
    ".gitignore": "out/\n",
  };
  for (const [f, text] of Object.entries(files)) writeFileSync(join(top, f), text);
  execFileSync("git", ["init", "-q"], { cwd: top });
  return top;
}

async function all(cwd: string, q: ContentQuery): Promise<ContentState> {
  const searches = new ContentSearches();
  const matches: ContentState["matches"] = [];
  try {
    for (;;) {
      const s = await searches.poll("k", () => ({ rg: rgPath(cwd), cwd }), q, matches.length);
      matches.push(...s.matches);
      if (s.done) return { ...s, matches };
    }
  } finally {
    searches.dispose();
  }
}

const paths = (s: ContentState): string[] => [...new Set(s.matches.map((m) => m.path))].sort();

test("finds text in files, leaving out .git and ignored folders", async () => {
  const top = tree();
  try {
    const s = await all(top, query({}));
    assert.deepEqual(paths(s), [".config/e.toml", "docs/c.md", "src/a.ts", "src/lib/b.js"]);
    assert.equal(s.total, 5);
    assert.ok(paths(await all(top, query({ ignored: true }))).includes("out/d.ts"));
    // Marks are string offsets, not ripgrep's byte offsets.
    const b = s.matches.find((m) => m.path === "src/lib/b.js")!;
    assert.equal(b.text.slice(...b.ranges[0]!), "needle");
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

test("case, whole word, types, folders and exclusions", async () => {
  const top = tree();
  try {
    assert.equal((await all(top, query({ query: "Needle", caseSensitive: true }))).total, 1);
    assert.equal((await all(top, query({ word: true, include: [".ts"] }))).total, 1);
    // A type filter doesn't bring back what .gitignore leaves out.
    assert.deepEqual(paths(await all(top, query({ include: [".ts"] }))), ["src/a.ts"]);
    assert.deepEqual(paths(await all(top, query({ include: ["*.ts", ".md"] }))), ["docs/c.md", "src/a.ts"]);
    assert.deepEqual(paths(await all(top, query({ include: ["src"] }))), ["src/a.ts", "src/lib/b.js"]);
    assert.deepEqual(paths(await all(top, query({ include: ["src"], exclude: ["lib"] }))), ["src/a.ts"]);
    assert.deepEqual(paths(await all(top, query({ exclude: [".ts", "docs", "*.toml"] }))), ["src/lib/b.js"]);
    assert.match((await all(top, query({ query: "(", regex: true }))).error ?? "", /regex|unclosed/i);
    assert.equal((await all(top, query({ query: "(" }))).error, undefined);
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

test("a long line is cut around its match, and grep's output is read too", () => {
  const long = parseMatch(`./x.txt:3:${"a".repeat(5000)}needle${"b".repeat(5000)}`, query({}))!;
  assert.equal(long.path, "x.txt");
  assert.equal(long.column, 5001);
  assert.ok(long.text.length <= 240);
  assert.equal(long.text.slice(...long.ranges[0]!), "needle");
});

test("an SSH host gets the query quoted", () => {
  const cmd = remoteContentCommand("/srv/app", "src", query({ query: "it's; rm -rf /" }));
  assert.ok(cmd.includes(`'it'\\''s; rm -rf /'`));
  assert.ok(cmd.includes("command -v rg"));
});

test("counts file types", () => {
  assert.deepEqual(countTypes(["a.ts", "b/c.TS", "d.md", ".env", "Makefile"]), [
    { ext: "ts", count: 2 },
    { ext: "md", count: 1 },
  ]);
});
