/** A language server that crashes: the request it died on returns, and the next one gets the open documents back. */
import assert from "node:assert/strict";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { EventBus } from "../src/bus.js";
import { lspModule } from "../src/modules/lsp.js";

// Stands in for gopls: hover answers with the document's text, completion kills the process.
const FAKE = `#!/usr/bin/env node
let buf = Buffer.alloc(0);
const docs = new Map();
const send = (m) => { const s = JSON.stringify({ jsonrpc: "2.0", ...m }); process.stdout.write("Content-Length: " + Buffer.byteLength(s) + "\\r\\n\\r\\n" + s); };
process.stdin.on("data", (d) => {
  buf = Buffer.concat([buf, d]);
  for (;;) {
    const head = buf.indexOf("\\r\\n\\r\\n");
    if (head < 0) return;
    const n = Number(/Content-Length: (\\d+)/.exec(buf.subarray(0, head).toString())[1]);
    if (buf.length < head + 4 + n) return;
    const m = JSON.parse(buf.subarray(head + 4, head + 4 + n).toString());
    buf = buf.subarray(head + 4 + n);
    const doc = m.params?.textDocument;
    if (m.method === "initialize") send({ id: m.id, result: { capabilities: { hoverProvider: true } } });
    else if (m.method === "textDocument/didOpen") docs.set(doc.uri, doc.text);
    else if (m.method === "textDocument/didChange") docs.set(doc.uri, m.params.contentChanges[0].text);
    else if (m.method === "textDocument/hover") send({ id: m.id, result: { contents: docs.get(doc.uri) ?? "unknown document" } });
    else if (m.method === "textDocument/completion") process.exit(1);
  }
});
`;

test("a crashed language server is started again with the open documents, and nothing hangs", { skip: process.platform === "win32" }, async () => {
  const bin = await mkdtemp(join(tmpdir(), "melon-lsp-bin-"));
  const dir = await mkdtemp(join(tmpdir(), "melon-lsp-"));
  await writeFile(join(bin, "gopls"), FAKE);
  await chmod(join(bin, "gopls"), 0o755);
  process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
  const space = { id: "s1", folder: { path: dir } };
  const lsp = lspModule({ bus: new EventBus(), requireSpace: async () => space, spaceRoot: () => dir, resolveInSpace: (_s: unknown, p: string) => join(dir, p) } as never);
  const call = (method: string, params: object) => lsp.handlers![method]!({ spaceId: "s1", path: "a.go", languageId: "go", ...params } as never) as Promise<never>;
  const hover = async () => ((await call("lsp.request", { method: "textDocument/hover", params: {} })) as { contents: string } | null)?.contents;
  try {
    await call("lsp.open", { text: "first" });
    assert.equal(await hover(), "first");
    await call("lsp.change", { version: 2, text: "typed" });
    assert.equal(await call("lsp.request", { method: "textDocument/completion", params: {} }), null, "answered, though it died");
    await new Promise((r) => setTimeout(r, 200));
    await call("lsp.change", { version: 3, text: "typed after the crash" });
    assert.equal(await hover(), "typed after the crash");
  } finally {
    await lsp.dispose?.();
  }
});
