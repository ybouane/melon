/** A language server that crashes is started again with the documents that are open; one that keeps crashing is left alone. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { lspModule } from "../src/modules/lsp.js";

const dir = mkdtempSync(join(tmpdir(), "melon-lsp-"));
const log = join(dir, "log");
// A stand-in for typescript-language-server: remembers its documents, and dies on the word CRASH or on `definition`.
writeFileSync(
  join(dir, "typescript-language-server"),
  `#!/usr/bin/env node
const fs = require("fs"); const docs = new Map(); let buf = Buffer.alloc(0);
fs.appendFileSync(${JSON.stringify(log)}, "start\\n");
const send = (m) => { const b = JSON.stringify({ jsonrpc: "2.0", ...m }); process.stdout.write("Content-Length: " + Buffer.byteLength(b) + "\\r\\n\\r\\n" + b); };
process.stdin.on("data", (d) => { buf = Buffer.concat([buf, d]);
  for (;;) { const i = buf.indexOf("\\r\\n\\r\\n"); if (i < 0) return; const n = Number(/Content-Length: (\\d+)/.exec(buf.subarray(0, i))[1]);
    if (buf.length < i + 4 + n) return; const m = JSON.parse(buf.subarray(i + 4, i + 4 + n)); buf = buf.subarray(i + 4 + n);
    const doc = m.params && m.params.textDocument;
    if (m.method === "initialize") send({ id: m.id, result: { capabilities: { hoverProvider: true } } });
    if (m.method === "textDocument/didOpen") { if (docs.has(doc.uri)) fs.appendFileSync(${JSON.stringify(log)}, "opened twice\\n"); docs.set(doc.uri, doc.text); }
    if (m.method === "textDocument/didClose") docs.delete(doc.uri);
    if (m.method === "textDocument/didChange") docs.set(doc.uri, m.params.contentChanges[0].text);
    if (m.method === "textDocument/definition" || [...docs.values()].some((t) => t.includes("CRASH"))) process.exit(1);
    if (m.method === "textDocument/hover") send({ id: m.id, result: { contents: docs.get(doc.uri) ?? "not open" } });
  } });
`,
  { mode: 0o755 },
);
process.env.PATH = `${dir}${delimiter}${process.env.PATH}`;
const starts = () => readFileSync(log, "utf8").split("\n").filter((l) => l === "start").length;

test("open documents come back after a crash, and crashing over and over stops", { skip: process.platform === "win32" }, async () => {
  const space = { id: "s", folder: { path: dir } };
  const m = lspModule({ requireSpace: async () => space, spaceRoot: () => dir, resolveInSpace: (_: unknown, p: string) => join(dir, p), bus: { emit() {}, subscribe: () => () => {} } } as never);
  const h = m.handlers as unknown as Record<string, (p: unknown) => Promise<{ ok?: boolean; contents?: string } | null>>;
  const at = (path: string, more = {}) => ({ spaceId: "s", path, languageId: "typescript", ...more });
  const ask = (path: string, what: string) => h["lsp.request"]!(at(path, { method: `textDocument/${what}`, params: {} }));
  try {
    await h["lsp.open"]!(at("a.ts", { text: "A" }));
    await h["lsp.open"]!(at("b.ts", { text: "B" }));
    await h["lsp.change"]!(at("a.ts", { version: 2, text: "A, unsaved" }));
    assert.equal((await ask("a.ts", "hover"))?.contents, "A, unsaved");
    assert.equal(await ask("a.ts", "definition"), null); // crashes it
    assert.equal((await ask("a.ts", "hover"))?.contents, "A, unsaved");
    assert.equal((await ask("b.ts", "hover"))?.contents, "B");
    await h["lsp.open"]!(at("b.ts", { text: "B again" }));
    assert.equal((await ask("b.ts", "hover"))?.contents, "B again");
    assert.ok(!readFileSync(log, "utf8").includes("opened twice"));
    assert.equal(starts(), 2);

    await h["lsp.change"]!(at("a.ts", { version: 3, text: "CRASH" }));
    for (let i = 0; i < 12; i++) {
      await ask("b.ts", "hover");
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(starts() <= 6, `started ${starts()} times`);
  } finally {
    await m.dispose?.();
  }
});
