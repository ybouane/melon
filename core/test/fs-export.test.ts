import { test } from "node:test";
import assert from "node:assert/strict";
import { folderDialogCommands, freeName } from "../src/modules/fs-export.js";

test("a free name is kept, a taken one counts up", async () => {
  const taken = new Set(["a.pdf", "a (1).pdf", "dir"]);
  const ex = async (n: string) => taken.has(n);
  assert.equal(await freeName("b.pdf", ex), "b.pdf");
  assert.equal(await freeName("a.pdf", ex), "a (2).pdf");
  assert.equal(await freeName("dir", ex), "dir (1)");
});

test("each platform has a dialog command and quotes the title", () => {
  assert.equal(folderDialogCommands("darwin", 'Say "hi"', "/Users/x/Downloads")[0]!.command, "osascript");
  assert.match(folderDialogCommands("darwin", 'Say "hi"', "/x")[0]!.args.join(" "), /Say \\"hi\\"/);
  assert.equal(folderDialogCommands("win32", "It's", "C:\\x")[0]!.command, "powershell.exe");
  assert.match(folderDialogCommands("win32", "It's", "C:\\x")[0]!.args.at(-1)!, /It''s/);
  assert.deepEqual(folderDialogCommands("linux", "t", "/x").map((c) => c.command), ["zenity", "kdialog"]);
});

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fsModule } from "../src/modules/fs.js";
import { EnvironmentSupervisor } from "../src/remote/supervisor.js";

test("saveToFolder copies files and folders under free names, and refuses a folder nobody picked", async () => {
  const root = mkdtempSync(join(tmpdir(), "melon-save-src-"));
  const dest = mkdtempSync(join(tmpdir(), "melon-save-dst-"));
  try {
    writeFileSync(join(root, "a.mp4"), "video");
    mkdirSync(join(root, "docs/inner"), { recursive: true });
    writeFileSync(join(root, "docs/inner/n.txt"), "note");
    writeFileSync(join(dest, "a.mp4"), "already here");
    const space = { id: "s", folder: { path: root } };
    const ctx = {
      bus: { emit: () => {}, subscribe: () => () => {} },
      requireSpace: async () => space,
      spaceRoot: () => root,
      resolveInSpace: (_s: unknown, p: string) => join(root, p),
      spacePath: (_s: unknown, p: string) => p,
    };
    const h = fsModule(ctx as never).handlers as Record<string, (p: unknown) => Promise<{ name?: string; path?: string | null }>>;
    await assert.rejects(h["fs.saveToFolder"]!({ spaceId: "s", path: "a.mp4", dest }), /Choose the folder again/);
    // Pretend the dialog chose `dest` (the dialog itself needs a person).
    const { __pick } = await import("../src/modules/fs.js");
    __pick(dest);
    assert.equal((await h["fs.saveToFolder"]!({ spaceId: "s", path: "a.mp4", dest })).name, "a (1).mp4");
    assert.equal(readFileSync(join(dest, "a.mp4"), "utf8"), "already here");
    assert.equal(readFileSync(join(dest, "a (1).mp4"), "utf8"), "video");
    assert.equal((await h["fs.saveToFolder"]!({ spaceId: "s", path: "docs", dest })).name, "docs");
    assert.equal(readFileSync(join(dest, "docs/inner/n.txt"), "utf8"), "note");
    assert.equal(existsSync(join(dest, "docs.melon-part")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(dest, { recursive: true, force: true });
  }
});

test("downloadLink hands out a link that reads the file in pieces, and refuses a folder", async () => {
  const root = mkdtempSync(join(tmpdir(), "melon-dl-"));
  try {
    writeFileSync(join(root, "clip.mp4"), "0123456789");
    mkdirSync(join(root, "dir"));
    const runtime: Record<string, unknown> = {};
    const ctx = {
      bus: { emit: () => {}, subscribe: () => () => {} },
      runtime,
      requireSpace: async () => ({ id: "s", folder: { path: root } }),
      spaceRoot: () => root,
      resolveInSpace: (_s: unknown, p: string) => join(root, p),
      spacePath: (_s: unknown, p: string) => p,
    };
    const h = fsModule(ctx as never).handlers as Record<string, (p: unknown) => Promise<{ url: string; name: string; size: number }>>;
    const l = await h["fs.downloadLink"]!({ spaceId: "s", path: "clip.mp4" });
    assert.equal(l.name, "clip.mp4");
    assert.equal(l.size, 10);
    assert.match(l.url, /^\/__melon\/dl\/[0-9a-f]{64}$/);
    const f = (runtime as { fileDownload: (t: string) => { read: (o: number, n: number) => Promise<Buffer> } | undefined }).fileDownload(l.url.split("/").pop()!);
    assert.equal((await f!.read(3, 4)).toString(), "3456");
    assert.equal((runtime as { fileDownload: (t: string) => unknown }).fileDownload("nope"), undefined);
    await assert.rejects(h["fs.downloadLink"]!({ spaceId: "s", path: "dir" }), /Only a file/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("saveToFolder of a server's Space writes on this machine, reading from the server", async () => {
  const dest = mkdtempSync(join(tmpdir(), "melon-save-dest-"));
  writeFileSync(join(dest, "a.txt"), "already here");
  // What the server holds: a file and a folder with one file in it.
  const files: Record<string, string> = { "a.txt": "from the server", "docs/n.txt": "note" };
  const sent: string[] = [];
  const client = {
    call: async (method: string, p: { path?: string; dir?: string; offset?: number; length?: number }) => {
      sent.push(method);
      if (method === "fs.stat") return p.path! in files ? { exists: true, kind: "file" } : p.path === "docs" ? { exists: true, kind: "dir" } : { exists: false };
      if (method === "fs.tree") return [{ name: "n.txt" }];
      const data = Buffer.from(files[p.path!]!);
      return { dataBase64: data.subarray(p.offset, p.offset! + p.length!).toString("base64"), size: data.length };
    },
  };
  const space = { id: "s", name: "Remote", folder: { path: "/srv/p", environmentId: "e" } };
  const sup = Object.create(EnvironmentSupervisor.prototype) as Record<string, unknown>;
  Object.assign(sup, {
    ctx: { store: { getSpace: async () => space }, runtime: {} },
    manual: new Set(),
    envForSpace: async () => "e",
    link: () => ({ ready: async () => client }),
    ensureRemoteSpace: async () => "r",
  });
  const intercept = (sup as unknown as { intercept(m: string, p: unknown, l: () => Promise<unknown>): Promise<{ result: { name: string } }> }).intercept.bind(sup);
  const forward = (m: string, p: unknown) => intercept(m, p, async () => null);
  try {
    const { __pick } = await import("../src/modules/fs.js");
    await assert.rejects(forward("fs.saveToFolder", { spaceId: "s", path: "a.txt", dest }), /Choose the folder again/);
    __pick(dest);
    assert.equal((await forward("fs.saveToFolder", { spaceId: "s", path: "a.txt", dest })).result.name, "a (1).txt");
    assert.equal(readFileSync(join(dest, "a (1).txt"), "utf8"), "from the server");
    assert.equal((await forward("fs.saveToFolder", { spaceId: "s", path: "docs", dest })).result.name, "docs");
    assert.equal(readFileSync(join(dest, "docs/n.txt"), "utf8"), "note");
    assert.ok(!sent.includes("fs.saveToFolder"), "the server is never asked to write into this machine's folder");
  } finally {
    rmSync(dest, { recursive: true, force: true });
  }
});
