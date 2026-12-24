/** What keeps Melon's files, notes and calls to those who should have them. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RpcError } from "@melon/rpc-protocol";
import { keepPrivate } from "../src/config.js";
import { lspModule } from "../src/modules/lsp.js";
import { notesModule } from "../src/modules/notes.js";
import { CallBudget } from "../src/sync/callBudget.js";
import { toErrorBody } from "../src/sync/server.js";

type Calls = Record<string, (p: unknown) => Promise<unknown>>;
const work = realpathSync(mkdtempSync(join(tmpdir(), "melon-private-")));

test("Melon's folder is this person's alone, also one made before", { skip: process.platform === "win32" }, () => {
  const mode = (p: string) => statSync(p).mode & 0o777;
  const made = join(work, "a", "home");
  keepPrivate(made);
  assert.equal(mode(made), 0o700);
  const old = join(work, "old");
  mkdirSync(old, { mode: 0o755 });
  keepPrivate(old);
  assert.equal(mode(old), 0o700);
});

test("notes: a link out of the note folder is neither listed, read nor written through", async () => {
  const notes = join(work, "notes");
  const outside = join(work, "outside");
  mkdirSync(join(notes, "sub"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(outside, "key.md"), "private");
  writeFileSync(join(notes, "real.md"), "# Mine");
  symlinkSync(join(outside, "key.md"), join(notes, "link.md"));
  symlinkSync(outside, join(notes, "folder"));
  symlinkSync(join(outside, "new.md"), join(notes, "dangling.md"));
  symlinkSync(join(notes, "real.md"), join(notes, "alias.md")); // inside: fine
  const linked = join(work, "linked-notes");
  symlinkSync(notes, linked); // the attached folder itself may be a link
  const h = notesModule({ bus: { emit() {} }, runtime: {}, requireSpace: async () => ({ id: "s", noteFolders: [linked] }) } as never).handlers as unknown as Calls;
  const list = (await h["notes.list"]!({ spaceId: "s" })) as { path: string }[];
  assert.deepEqual(list.map((n) => n.path).sort(), [join(linked, "alias.md"), join(linked, "real.md")]);
  const at = (p: string) => ({ spaceId: "s", path: join(linked, p), content: "changed" });
  for (const p of ["link.md", "folder/key.md", "dangling.md", "folder/new.md", "../outside/key.md"]) {
    await assert.rejects(h["notes.read"]!(at(p)), undefined, `read ${p}`);
    await assert.rejects(h["notes.write"]!(at(p)), undefined, `write ${p}`);
  }
  assert.equal(readFileSync(join(outside, "key.md"), "utf8"), "private");
  await h["notes.write"]!(at("sub/new.md"));
  assert.equal(((await h["notes.read"]!(at("sub/new.md"))) as { content: string }).content, "changed");
});

test("a language server is asked only what the editor asks", async () => {
  const h = lspModule({ requireSpace: async () => assert.fail("must be refused first") } as never).handlers as unknown as Calls;
  await assert.rejects(
    h["lsp.request"]!({ spaceId: "s", path: "a.ts", languageId: "typescript", method: "workspace/executeCommand", params: { command: "x" } }),
    (e: RpcError) => e.code === "permission_denied",
  );
});

test("an error on the wire says what went wrong, not where in the Core", () => {
  for (const e of [new Error("boom"), new RpcError("not_found", "boom")]) {
    assert.equal(toErrorBody(e).message, "boom");
    assert.ok(!JSON.stringify(toErrorBody(e)).includes(".ts"));
  }
});

test("a tool has a share of calls, back after a while, and doesn't use up another's", () => {
  let now = 0;
  const b = new CallBudget(3, 1000, () => now);
  assert.deepEqual([1, 2, 3, 4].map(() => b.take("files")), [true, true, true, false]);
  assert.ok(b.take("terminal"));
  now = 1000;
  assert.ok(b.take("files"));
});
