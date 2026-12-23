/** Text files keep their encoding, and a save never replaces something that changed meanwhile. */
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RpcError } from "@melon/rpc-protocol";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { decodeText, detectEncoding, encodeText } from "../src/modules/text-encoding.js";
import { fsModule } from "../src/modules/fs.js";
import { SpaceStore } from "../src/store/spaceStore.js";

test("every byte survives being read and saved", () => {
  const all = Buffer.from(Array.from({ length: 255 }, (_, i) => i + 1));
  assert.equal(detectEncoding(all), "windows-1252");
  assert.deepEqual(encodeText(decodeText(all), "windows-1252"), all);
  assert.equal(decodeText(Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x80])), "café €");
  for (const text of ["\ufeffhé\u{1f348}", "plain", "", "é日本"])
    assert.equal(decodeText(encodeText(text, "utf8")), text);
  for (const enc of ["utf16le", "utf16be"] as const) {
    const bytes = encodeText("\ufeffhé\u{1f348}\n", enc);
    assert.equal(detectEncoding(bytes), enc);
    assert.equal(decodeText(bytes), "\ufeffhé\u{1f348}\n");
  }
  assert.throws(() => encodeText("日", "windows-1252"), /has no “日”/);
});

test("saving through the Core", async () => {
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-enc-"));
  const dir = await mkdtemp(join(tmpdir(), "melon-enc-repo-"));
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const { id: spaceId } = await ctx.store.createSpace({ name: "s", folder: { path: dir } });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const m = fsModule(ctx) as any;
  const read = (path: string) => m.handlers["fs.read"]({ spaceId, path });
  const write = (path: string, content: string, base?: string) =>
    m.handlers["fs.write"]({ spaceId, path, content, base });

  await writeFile(join(dir, "old.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
  const a = await read("old.txt");
  assert.equal(a.content, "café\n");
  const saved = await write("old.txt", a.content + "é", a.version);
  assert.deepEqual(await readFile(join(dir, "old.txt")), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0xe9]));
  await assert.rejects(write("old.txt", "日本"), /Windows-1252/);

  // Someone else saves: this one is refused and theirs stays; saving over it takes saying so.
  await writeFile(join(dir, "old.txt"), "theirs");
  await assert.rejects(write("old.txt", "mine", saved.version), (e) => (e as RpcError).code === "conflict");
  assert.equal(await readFile(join(dir, "old.txt"), "utf8"), "theirs");
  await write("old.txt", "mine", (await read("old.txt")).version);
  assert.equal(await readFile(join(dir, "old.txt"), "utf8"), "mine");
  await write("new.txt", "日本");
  assert.equal(await readFile(join(dir, "new.txt"), "utf8"), "日本");
  await m.dispose?.();
});
