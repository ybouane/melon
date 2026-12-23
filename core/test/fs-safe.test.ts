/** Files never loses what is on disk: no silent replacing, no damaged non-UTF-8 files, whole-file writes. */
import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { remoteCopy, remoteRename, remoteUpload, remoteUploadPart, remoteWrite } from "../src/modules/remote-fs.js";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { buildModules, Router } from "../src/router.js";
import { writeFileAtomic } from "../src/store/atomicFile.js";
import { SpaceStore } from "../src/store/spaceStore.js";

const temp = (name: string) => mkdtemp(join(tmpdir(), `melon-${name}-`));
const taken = { code: "conflict" };
const b64 = (s: string) => Buffer.from(s).toString("base64");

async function boot() {
  process.env.MELON_HOME = await temp("safe");
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const router = new Router(buildModules(ctx));
  await router.init();
  const dir = await temp("safe-dir");
  const space = await router.dispatch("spaces.create", { name: "safe", folder: { path: dir } });
  return { router, ctx, dir, spaceId: space.id };
}

test("rename, copy, new file and upload never replace what is there", async () => {
  const { router, dir, spaceId } = await boot();
  await writeFile(join(dir, "a.txt"), "A");
  await writeFile(join(dir, "b.txt"), "B");
  await assert.rejects(router.dispatch("fs.rename", { spaceId, from: "b.txt", to: "a.txt" }), taken);
  await assert.rejects(router.dispatch("fs.copy", { spaceId, from: "b.txt", to: "a.txt" }), taken);
  await assert.rejects(router.dispatch("fs.write", { spaceId, path: "a.txt", content: "", exclusive: true }), taken);
  await assert.rejects(router.dispatch("fs.upload", { spaceId, path: "a.txt", dataBase64: b64("x"), overwrite: false }), taken);
  await assert.rejects(router.dispatch("fs.uploadChunk", { spaceId, path: "a.txt", dataBase64: b64("x"), offset: 0, final: true, overwrite: false }), taken);
  assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "A");
  // A case-only rename is the same file.
  await router.dispatch("fs.rename", { spaceId, from: "a.txt", to: "A.txt" });
  assert.deepEqual((await readdir(dir)).sort(), ["A.txt", "b.txt"]);
  // Asked for, replacing still works.
  await router.dispatch("fs.upload", { spaceId, path: "b.txt", dataBase64: b64("new") });
  assert.equal(await readFile(join(dir, "b.txt"), "utf8"), "new");
});

test("a file that isn't UTF-8 is read as lossy and not written over with that text", async () => {
  const { router, dir, spaceId } = await boot();
  const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
  await writeFile(join(dir, "l.txt"), latin1);
  const read = await router.dispatch("fs.read", { spaceId, path: "l.txt" });
  assert.equal(read.lossy, true);
  await assert.rejects(router.dispatch("fs.write", { spaceId, path: "l.txt", content: `x${read.content}` }), taken);
  assert.deepEqual(await readFile(join(dir, "l.txt")), latin1);
  await writeFile(join(dir, "bom.txt"), "\uFEFFhi");
  const bom = await router.dispatch("fs.read", { spaceId, path: "bom.txt" });
  assert.deepEqual(bom, { content: "\uFEFFhi" });
});

test("writeFileAtomic keeps the mode and a symlink, and leaves no temporary file", async () => {
  const dir = await temp("atomic");
  await writeFile(join(dir, "run.sh"), "old");
  await chmod(join(dir, "run.sh"), 0o755);
  await symlink("run.sh", join(dir, "link"));
  await writeFileAtomic(join(dir, "link"), "new");
  assert.ok((await lstat(join(dir, "link"))).isSymbolicLink());
  assert.equal(await readFile(join(dir, "run.sh"), "utf8"), "new");
  assert.equal((await stat(join(dir, "run.sh"))).mode & 0o777, 0o755);
  assert.deepEqual((await readdir(dir)).sort(), ["link", "run.sh"]);
});

test("damaged stored files are set aside, not written over", async () => {
  const { router, ctx, spaceId } = await boot();
  const folder = join(ctx.config.spacesDir, spaceId);
  await writeFile(join(folder, "tasks.json"), "{broken");
  await router.dispatch("tasks.create", { spaceId, title: "one" });
  const kept = (await readdir(folder)).find((n) => n.startsWith("tasks.json.corrupt-"));
  assert.equal(await readFile(join(folder, kept!), "utf8"), "{broken");
  // Two at once keep both.
  await Promise.all([router.dispatch("tasks.create", { spaceId, title: "two" }), router.dispatch("tasks.create", { spaceId, title: "three" })]);
  assert.equal((await router.dispatch("tasks.list", { spaceId })).length, 3);
});

test("over SSH: whole-file writes, and nothing replaced unasked", async () => {
  process.env.MELON_SSH_BIN = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-ssh.mjs");
  const root = await temp("remote");
  await writeFile(join(root, "a.sh"), "old");
  await chmod(join(root, "a.sh"), 0o755);
  await remoteWrite("host", root, "a.sh", "héllo");
  assert.equal(await readFile(join(root, "a.sh"), "utf8"), "héllo");
  assert.equal((await stat(join(root, "a.sh"))).mode & 0o777, 0o755);
  await symlink("a.sh", join(root, "link"));
  await remoteWrite("host", root, "link", "through");
  assert.ok((await lstat(join(root, "link"))).isSymbolicLink());
  await remoteWrite("host", root, "it's new.txt", "n", true);
  await assert.rejects(remoteWrite("host", root, "it's new.txt", "other", true), taken);
  await assert.rejects(remoteRename("host", root, "it's new.txt", "a.sh"), taken);
  await assert.rejects(remoteCopy("host", root, "it's new.txt", "a.sh"), taken);
  await assert.rejects(remoteUpload("host", root, "a.sh", b64("x"), false), taken);
  await assert.rejects(remoteUploadPart("host", root, "a.sh", b64("x"), true, true, false), taken);
  await mkdir(join(root, "sub"));
  await remoteUpload("host", root, "sub/u.bin", b64("bytes"), false);
  await remoteRename("host", root, "sub/u.bin", "sub/U.bin");
  assert.deepEqual((await readdir(root)).sort(), ["a.sh", "it's new.txt", "link", "sub"]);
  assert.equal(await readFile(join(root, "a.sh"), "utf8"), "through");
});
