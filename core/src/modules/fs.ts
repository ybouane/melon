/**
 * Files module — Core-backed file tree + read/write, rooted at the Space's folder (PLAN.md
 * §9.3). Virtualized (one level per request); a chokidar watcher per open Space emits
 * incremental fs.changed events.
 */
import { readFile, readdir, mkdir, rename, rm, stat, writeFile, cp } from "node:fs/promises";
import { execFile } from "node:child_process";
import type { Dirent } from "node:fs";
import { remoteTree, remoteRead, remoteReadBase64, remoteWrite, remoteMkdir, remoteRename, remoteDelete, remoteCopy, remoteUpload } from "./remote-fs.js";
import { dirname, relative } from "node:path";
import chokidar, { type FSWatcher } from "chokidar";
import type { FsEntry, Space } from "@melon/types";
import type { CoreContext } from "../ctx.js";
import type { CoreModule, ModuleFactory } from "./module.js";

export const fsModule: ModuleFactory = (ctx: CoreContext): CoreModule => {
  const watchers = new Map<string, FSWatcher>();

  function ensureWatcher(space: Space): void {
    if (!space.folder || watchers.has(space.id)) return;
    const root = space.folder.path;
    const watcher = chokidar.watch(root, {
      ignored: /(^|[/\\])(\.git|node_modules|dist|build|\.DS_Store)([/\\]|$)/,
      ignoreInitial: true,
      depth: 8,
      persistent: true,
    });
    const rel = (p: string) => relative(root, p);
    watcher
      .on("add", (p) => ctx.bus.emit("fs.changed", { spaceId: space.id, event: { t: "add", path: rel(p), kind: "file" } }))
      .on("addDir", (p) => ctx.bus.emit("fs.changed", { spaceId: space.id, event: { t: "add", path: rel(p), kind: "dir" } }))
      .on("change", (p) => ctx.bus.emit("fs.changed", { spaceId: space.id, event: { t: "change", path: rel(p) } }))
      .on("unlink", (p) => ctx.bus.emit("fs.changed", { spaceId: space.id, event: { t: "unlink", path: rel(p) } }))
      .on("unlinkDir", (p) => ctx.bus.emit("fs.changed", { spaceId: space.id, event: { t: "unlink", path: rel(p) } }));
    watchers.set(space.id, watcher);
  }

  return {
    name: "fs",
    handlers: {
      "fs.tree": async ({ spaceId, dir }) => {
        const space = await ctx.requireSpace(spaceId);
        if (space.folder?.ssh) return remoteTree(space.folder.ssh, space.folder.path ?? "~", dir || ".");
        // A folder-less (browse) space defaults to the user's home dir (ctx.spaceRoot), so the Files pane
        // shows ~/ instead of an empty state.
        ensureWatcher(space);
        const abs = ctx.resolveInSpace(space, dir || ".");
        const root = ctx.spaceRoot(space);
        let entries: Dirent[];
        try {
          entries = await readdir(abs, { withFileTypes: true });
        } catch (e) {
          // Project directory missing/moved (ENOENT) → empty, not a hard error (the user can re-point it
          // in the space editor).
          if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
          throw e;
        }
        const out: FsEntry[] = [];
        for (const e of entries) {
          if (e.name === ".git" || e.name === ".DS_Store") continue;
          const full = `${abs}/${e.name}`;
          let size: number | undefined;
          let mtime: number | undefined;
          try {
            const s = await stat(full);
            size = s.size;
            mtime = s.mtimeMs;
          } catch {
            /* ignore */
          }
          out.push({
            path: relative(root, full),
            name: e.name,
            kind: e.isDirectory() ? "dir" : "file",
            size,
            mtime,
          });
        }
        out.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1));
        return out;
      },
      "fs.read": async ({ spaceId, path }) => {
        const space = await ctx.requireSpace(spaceId);
        if (space.folder?.ssh) return { content: await remoteRead(space.folder.ssh, space.folder.path ?? "~", path) };
        const abs = ctx.resolveInSpace(space, path);
        return { content: await readFile(abs, "utf8") };
      },
      // Binary-safe read as base64 — for previewing images / PDFs / media in the editor pane.
      "fs.readBase64": async ({ spaceId, path }) => {
        const space = await ctx.requireSpace(spaceId);
        if (space.folder?.ssh) return { dataBase64: await remoteReadBase64(space.folder.ssh, space.folder.path ?? "~", path) };
        const abs = ctx.resolveInSpace(space, path);
        return { dataBase64: (await readFile(abs)).toString("base64") };
      },
      "fs.write": async ({ spaceId, path, content }) => {
        const space = await ctx.requireSpace(spaceId);
        if (space.folder?.ssh) { await remoteWrite(space.folder.ssh, space.folder.path ?? "~", path, content); return; }
        const abs = ctx.resolveInSpace(space, path);
        await writeFile(abs, content, "utf8");
      },
      "fs.mkdir": async ({ spaceId, path }) => {
        const space = await ctx.requireSpace(spaceId);
        if (space.folder?.ssh) { await remoteMkdir(space.folder.ssh, space.folder.path ?? "~", path); return; }
        await mkdir(ctx.resolveInSpace(space, path), { recursive: true });
      },
      "fs.rename": async ({ spaceId, from, to }) => {
        const space = await ctx.requireSpace(spaceId);
        if (space.folder?.ssh) { await remoteRename(space.folder.ssh, space.folder.path ?? "~", from, to); return; }
        await rename(ctx.resolveInSpace(space, from), ctx.resolveInSpace(space, to));
      },
      "fs.delete": async ({ spaceId, path }) => {
        const space = await ctx.requireSpace(spaceId);
        if (space.folder?.ssh) { await remoteDelete(space.folder.ssh, space.folder.path ?? "~", path); return; }
        await rm(ctx.resolveInSpace(space, path), { recursive: true, force: true });
      },
      "fs.copy": async ({ spaceId, from, to }) => {
        const space = await ctx.requireSpace(spaceId);
        if (space.folder?.ssh) { await remoteCopy(space.folder.ssh, space.folder.path ?? "~", from, to); return; }
        await cp(ctx.resolveInSpace(space, from), ctx.resolveInSpace(space, to), { recursive: true });
      },
      // Upload bytes (base64) — used by drag-and-drop into the file explorer; binary-safe, local + remote.
      "fs.upload": async ({ spaceId, path, dataBase64 }) => {
        const space = await ctx.requireSpace(spaceId);
        if (space.folder?.ssh) { await remoteUpload(space.folder.ssh, space.folder.path ?? "~", path, dataBase64); return; }
        const abs = ctx.resolveInSpace(space, path);
        await mkdir(dirname(abs), { recursive: true });
        await writeFile(abs, Buffer.from(dataBase64, "base64"));
      },
      // Reveal a LOCAL file/folder in macOS Finder. No-op for remote SSH spaces (can't reveal a remote path
      // in the local Finder). `open -R` via execFile (no shell → no injection).
      "fs.reveal": async ({ spaceId, path }) => {
        const space = await ctx.requireSpace(spaceId);
        if (space.folder?.ssh) return { ok: false, remote: true };
        await new Promise<void>((res) => execFile("open", ["-R", ctx.resolveInSpace(space, path)], () => res()));
        return { ok: true };
      },
    },
    async dispose() {
      await Promise.all([...watchers.values()].map((w) => w.close()));
      watchers.clear();
    },
  };
};
