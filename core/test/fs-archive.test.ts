/** fs.archiveStart: a folder, or a selection of files and folders from different places, as one archive. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";

test("fs.archiveStart archives a selection, each item under its own name", async () => {
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-ar-"));
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const router = new Router(buildModules(ctx));
  await router.init();
  const dir = await mkdtemp(join(tmpdir(), "melon-ar-dir-"));
  await mkdir(join(dir, "docs/img"), { recursive: true });
  await writeFile(join(dir, "README.md"), "# hi\n");
  await writeFile(join(dir, "docs/img/a.png"), "png");
  await writeFile(join(dir, "docs/guide.md"), "guide");
  const space = await router.dispatch("spaces.create", { name: "ar", folder: { path: dir } });

  const a = await router.dispatch("fs.archiveStart", { spaceId: space.id, paths: ["README.md", "docs/img"], name: "picked" });
  assert.equal(a.filename, "picked.zip");
  const parts: Buffer[] = [];
  for (let off = 0; off < a.size; ) {
    const r = await router.dispatch("fs.archiveRange", { spaceId: space.id, id: a.id, offset: off, length: 1 << 20 });
    const b = Buffer.from(r.dataBase64, "base64");
    if (!b.length) break;
    parts.push(b);
    off += b.length;
  }
  const zip = join(dir, "out.zip");
  await writeFile(zip, Buffer.concat(parts));
  const listing = execFileSync("unzip", ["-Z1", zip], { encoding: "utf8" }).trim().split("\n").sort();
  // The folder keeps just its own name (img/…, not docs/img/…); the sibling file isn't swept in.
  assert.deepEqual(listing, ["README.md", "img/", "img/a.png"]);
  await router.dispatch("fs.archiveDone", { spaceId: space.id, id: a.id });

  // One folder, as before: named after it.
  const one = await router.dispatch("fs.archiveStart", { spaceId: space.id, path: "docs" });
  assert.equal(one.filename, "docs.zip");
  await router.dispatch("fs.archiveDone", { spaceId: space.id, id: one.id });
});
