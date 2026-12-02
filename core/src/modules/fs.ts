/**
 * Files module — Core-backed file tree + read/write, rooted at the Space's folder. Virtualized (one level per request); a chokidar watcher per open Space emits
 * incremental fs.changed events.
 */
import { access, constants, cp, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import type { Dirent } from "node:fs";
import {
  remoteTree,
  remoteRead,
  remoteReadBase64,
  remoteReadRange,
  remoteArchiveBase64,
  remoteArchiveRemove,
  remoteArchiveToFile,
  remoteWrite,
  remoteMkdir,
  remoteRename,
  remoteDelete,
  remoteCopy,
  remoteUpload,
  remoteStat,
} from "./remote-fs.js";
import { basename, dirname, join, relative } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import chokidar, { type FSWatcher } from "chokidar";
import type { FsEntry, Space } from "@melon/types";
import type { CoreContext } from "../ctx.js";
import type { CoreModule, ModuleFactory } from "./module.js";
import { logUnlessMissing } from "../log.js";

/** Folder archives made for a download (fs.archiveStart), by id, until fs.archiveDone or an hour has passed. */
interface Archive { spaceId: string; ssh?: string; file: string; size: number; at: number }
const archives = new Map<string, Archive>();
const ARCHIVE_TTL_MS = 60 * 60 * 1000;
async function removeArchive(a: Archive): Promise<void> {
  if (a.ssh) await remoteArchiveRemove(a.ssh, a.file).catch(() => {});
  else await rm(a.file, { force: true }).catch(() => {});
}
function sweepArchives(now = Date.now()): void {
  for (const [id, a] of archives) {
    if (now - a.at < ARCHIVE_TTL_MS) continue;
    archives.delete(id);
    void removeArchive(a);
  }
}

export const fsModule: ModuleFactory = (ctx: CoreContext): CoreModule => {
  /** SSH Space uploads in pieces, held until the final piece (by Space and path). */
  const sshUploads = new Map<string, Buffer[]>();
  const watchers = new Map<string, FSWatcher>();
  const roots = new Map<string, string>();

  function ensureWatcher(space: Space): void {
    if (!space.folder || watchers.has(space.id)) return;
    const root = space.folder.path;
    const watcher = chokidar.watch(root, {
      ignored: /(^|[/\\])(\.git|node_modules|dist|build|\.DS_Store)([/\\]|$)/,
      ignoreInitial: true,
      depth: 8,
      persistent: true,
      // A symlink pointing back up the tree (a loop) or out of the Space is not followed.
      followSymlinks: false,
    });
    const rel = (p: string) => relative(root, p);
    watcher
      .on("add", (p) =>
        ctx.bus.emit("fs.changed", { spaceId: space.id, event: { t: "add", path: rel(p), kind: "file" } }),
      )
      .on("addDir", (p) =>
        ctx.bus.emit("fs.changed", { spaceId: space.id, event: { t: "add", path: rel(p), kind: "dir" } }),
      )
      .on("change", (p) => ctx.bus.emit("fs.changed", { spaceId: space.id, event: { t: "change", path: rel(p) } }))
      .on("unlink", (p) => ctx.bus.emit("fs.changed", { spaceId: space.id, event: { t: "unlink", path: rel(p) } }))
      .on("unlinkDir", (p) => ctx.bus.emit("fs.changed", { spaceId: space.id, event: { t: "unlink", path: rel(p) } }))
      // Without a listener, an "error" event throws and ends the process (a symlink loop's ELOOP took the
      // Melon Server down whenever a folder was opened). Log it, a few times at most; too many and the watcher stops.
      .on("error", (e) => {
        if (++errors <= 5) logUnlessMissing("fs", `watching ${root}`, e);
        if (errors === 200) {
          logUnlessMissing("fs", `too many watch errors under ${root}; live updates are off for this Space`, e);
          dropWatcher(space.id);
        }
      });
    let errors = 0;
    watchers.set(space.id, watcher);
    roots.set(space.id, root);
  }

  let unsubscribe: (() => void) | null = null;
  const dropWatcher = (spaceId: string) => {
    const w = watchers.get(spaceId);
    if (!w) return;
    watchers.delete(spaceId);
    roots.delete(spaceId);
    void w.close().catch((e) => logUnlessMissing("fs", "closing a watcher failed", e));
  };

  return {
    name: "fs",
    init() {
      // Stop watching a deleted Space, and re-watch lazily when a Space's folder moves.
      unsubscribe = ctx.bus.subscribe((event, payload) => {
        if (event === "space.removed") dropWatcher((payload as { id: string }).id);
        else if (event === "space.updated") {
          const space = (payload as { space: Space }).space;
          if (watchers.has(space.id) && roots.get(space.id) !== space.folder?.path) dropWatcher(space.id);
        }
      });
    },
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
          // The Space's own folder missing/moved (ENOENT) → empty, not a hard error (the user can re-point it in the
          // space editor). A folder inside it that isn't there is an error: Files says so and offers same-named ones.
          if ((e as NodeJS.ErrnoException).code === "ENOENT") {
            if (abs === root) return [];
            throw new Error(`No such folder: ${dir} (ENOENT)`);
          }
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
          } catch (e) {
            logUnlessMissing("fs", `stat failed for ${full}`, e); // entry vanished/unreadable: list it without size
          }
          out.push({
            path: ctx.spacePath(space, full),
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
        if (space.folder?.ssh)
          return { dataBase64: await remoteReadBase64(space.folder.ssh, space.folder.path ?? "~", path) };
        const abs = ctx.resolveInSpace(space, path);
        return { dataBase64: (await readFile(abs)).toString("base64") };
      },
      // Part of a file, for downloads bigger than one session message (the phone fetches 512 KB chunks). At most 4 MB
      // per call; `size` is the whole file's, so the caller knows when it's done.
      "fs.readRange": async ({ spaceId, path, offset, length }) => {
        const space = await ctx.requireSpace(spaceId);
        const off = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
        const len = Number.isFinite(length) ? Math.min(Math.max(0, Math.floor(length)), 4 * 1024 * 1024) : 0;
        if (space.folder?.ssh) return remoteReadRange(space.folder.ssh, space.folder.path ?? "~", path, off, len);
        const fh = await open(ctx.resolveInSpace(space, path), "r");
        try {
          const { size } = await fh.stat();
          const buf = Buffer.alloc(Math.min(len, Math.max(0, size - off)));
          const { bytesRead } = buf.length ? await fh.read(buf, 0, buf.length, off) : { bytesRead: 0 };
          return { dataBase64: buf.subarray(0, bytesRead).toString("base64"), size };
        } finally {
          await fh.close();
        }
      },
      // Archive a folder into a temp file and read it in pieces (fs.archiveRange): a folder of any size downloads, where
      // fs.archiveBase64 hit the message size limit. The archive is known by an id; fs.archiveDone (or an hour) removes it.
      "fs.archiveStart": async ({ spaceId, path, paths, name: askedName }) => {
        const space = await ctx.requireSpace(spaceId);
        // One path (a folder) or several (a selection), each kept under its own name inside the archive.
        const items = paths?.length ? paths : [path ?? "."];
        const name = askedName?.replace(/[/\\]/g, "-").trim() || (items.length === 1 ? basename(items[0]!) : "") || "archive";
        const id = randomUUID();
        if (space.folder?.ssh) {
          const file = await remoteArchiveToFile(space.folder.ssh, space.folder.path ?? "~", items);
          const r = await remoteReadRange(space.folder.ssh, space.folder.path ?? "~", file, 0, 0);
          archives.set(id, { spaceId, ssh: space.folder.ssh, file, size: r.size, at: Date.now() });
          return { id, filename: `${name}.tar.gz`, size: r.size };
        }
        const file = join(tmpdir(), `melon-download-${id}.zip`);
        // zip adds to the archive it's given: each item from its own folder, so it keeps just its name.
        for (const item of items) {
          const abs = ctx.resolveInSpace(space, item);
          await new Promise<void>((done, fail) => {
            const p = spawn("zip", ["-r", "-q", file, basename(abs)], { cwd: dirname(abs), stdio: ["ignore", "ignore", "pipe"] });
            let err = "";
            p.stderr.setEncoding("utf8");
            p.stderr.on("data", (d) => (err += d));
            p.on("error", fail);
            // 12 = "nothing to do" (an empty folder): an empty archive is still an answer.
            p.on("close", (code) => (code === 0 || code === 12 ? done() : fail(new Error(err.trim() || `zip exit ${code}`))));
          });
        }
        const size = await stat(file).then((st) => st.size).catch(() => 0);
        archives.set(id, { spaceId, file, size, at: Date.now() });
        sweepArchives();
        return { id, filename: `${name}.zip`, size };
      },
      "fs.archiveRange": async ({ spaceId, id, offset, length }) => {
        const a = archives.get(id);
        if (!a || a.spaceId !== spaceId) throw new Error("This download has expired; start it again.");
        const off = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
        const len = Number.isFinite(length) ? Math.min(Math.max(0, Math.floor(length)), 4 * 1024 * 1024) : 0;
        if (a.ssh) return remoteReadRange(a.ssh, "~", a.file, off, len);
        const fh = await open(a.file, "r");
        try {
          const buf = Buffer.alloc(Math.min(len, Math.max(0, a.size - off)));
          const { bytesRead } = buf.length ? await fh.read(buf, 0, buf.length, off) : { bytesRead: 0 };
          return { dataBase64: buf.subarray(0, bytesRead).toString("base64"), size: a.size };
        } finally {
          await fh.close();
        }
      },
      "fs.archiveDone": async ({ spaceId, id }) => {
        const a = archives.get(id);
        if (!a || a.spaceId !== spaceId) return { ok: true };
        archives.delete(id);
        await removeArchive(a);
        return { ok: true };
      },
      // Archive a whole folder for download. Remote → .tar.gz over ssh; local → .zip via the `zip` CLI
      // (ships with macOS) streamed to stdout (no temp file). Both return base64 + the suggested filename.
      "fs.archiveBase64": async ({ spaceId, path }) => {
        const space = await ctx.requireSpace(spaceId);
        const name = basename(path) || "archive";
        if (space.folder?.ssh) {
          const dataBase64 = await remoteArchiveBase64(space.folder.ssh, space.folder.path ?? "~", path);
          return { dataBase64, filename: `${name}.tar.gz` };
        }
        const abs = ctx.resolveInSpace(space, path);
        // `zip -r -q - <basename>` with cwd = parent dir → archive rooted at the folder's basename.
        const dataBase64 = await new Promise<string>((resolve, reject) => {
          const p = spawn("zip", ["-r", "-q", "-", basename(abs)], {
            cwd: dirname(abs),
            stdio: ["ignore", "pipe", "pipe"],
          });
          const chunks: Buffer[] = [];
          let err = "";
          p.stdout.on("data", (d: Buffer) => chunks.push(d));
          p.stderr.setEncoding("utf8");
          p.stderr.on("data", (d) => (err += d));
          p.on("error", reject);
          // zip exits 0 normally; 12 ("nothing to do") is fine for an empty dir — accept any archive bytes.
          p.on("close", (code) =>
            chunks.length || code === 0
              ? resolve(Buffer.concat(chunks).toString("base64"))
              : reject(new Error(err.trim() || `zip exit ${code}`)),
          );
        });
        return { dataBase64, filename: `${name}.zip` };
      },
      "fs.write": async ({ spaceId, path, content }) => {
        const space = await ctx.requireSpace(spaceId);
        if (space.folder?.ssh) {
          await remoteWrite(space.folder.ssh, space.folder.path ?? "~", path, content);
          return;
        }
        const abs = ctx.resolveInSpace(space, path);
        await writeFile(abs, content, "utf8");
      },
      "fs.mkdir": async ({ spaceId, path }) => {
        const space = await ctx.requireSpace(spaceId);
        if (space.folder?.ssh) {
          await remoteMkdir(space.folder.ssh, space.folder.path ?? "~", path);
          return;
        }
        await mkdir(ctx.resolveInSpace(space, path), { recursive: true });
      },
      "fs.rename": async ({ spaceId, from, to }) => {
        const space = await ctx.requireSpace(spaceId);
        if (space.folder?.ssh) {
          await remoteRename(space.folder.ssh, space.folder.path ?? "~", from, to);
          return;
        }
        await rename(ctx.resolveInSpace(space, from), ctx.resolveInSpace(space, to));
      },
      "fs.delete": async ({ spaceId, path }) => {
        const space = await ctx.requireSpace(spaceId);
        if (space.folder?.ssh) {
          await remoteDelete(space.folder.ssh, space.folder.path ?? "~", path);
          return;
        }
        await rm(ctx.resolveInSpace(space, path), { recursive: true, force: true });
      },
      "fs.copy": async ({ spaceId, from, to }) => {
        const space = await ctx.requireSpace(spaceId);
        if (space.folder?.ssh) {
          await remoteCopy(space.folder.ssh, space.folder.path ?? "~", from, to);
          return;
        }
        await cp(ctx.resolveInSpace(space, from), ctx.resolveInSpace(space, to), { recursive: true });
      },
      // Upload bytes (base64) — used by drag-and-drop into the file explorer; binary-safe, local + remote.
      "fs.upload": async ({ spaceId, path, dataBase64 }) => {
        const space = await ctx.requireSpace(spaceId);
        if (space.folder?.ssh) {
          await remoteUpload(space.folder.ssh, space.folder.path ?? "~", path, dataBase64);
          return;
        }
        const abs = ctx.resolveInSpace(space, path);
        await mkdir(dirname(abs), { recursive: true });
        await writeFile(abs, Buffer.from(dataBase64, "base64"));
      },
      // A big upload in pieces, so the sender can show how far along it is. Each piece lands at its byte offset (0
      // starts the file afresh). An SSH Space's file is written once, when the final piece is in.
      "fs.uploadChunk": async ({ spaceId, path, dataBase64, offset, final }) => {
        const space = await ctx.requireSpace(spaceId);
        const buf = Buffer.from(dataBase64, "base64");
        if (!Number.isInteger(offset) || offset < 0) throw new Error("offset must be a byte offset");
        if (space.folder?.ssh) {
          const key = `${spaceId}\0${path}`;
          const parts = offset === 0 ? [] : (sshUploads.get(key) ?? []);
          parts.push(buf);
          if (!final) {
            sshUploads.set(key, parts);
            return { bytes: offset + buf.length };
          }
          sshUploads.delete(key);
          await remoteUpload(space.folder.ssh, space.folder.path ?? "~", path, Buffer.concat(parts).toString("base64"));
          return { bytes: offset + buf.length };
        }
        const abs = ctx.resolveInSpace(space, path);
        if (offset === 0) await mkdir(dirname(abs), { recursive: true });
        const fh = await open(abs, offset === 0 ? "w" : "r+");
        try {
          await fh.write(buf, 0, buf.length, offset);
        } finally {
          await fh.close();
        }
        return { bytes: offset + buf.length };
      },
      // Metadata for one path (Quick Look, external-change checks, the editor's read-only state). A missing path
      // is an answer rather than an error, so callers can tell "deleted" from "couldn't ask".
      "fs.stat": async ({ spaceId, path }) => {
        const space = await ctx.requireSpace(spaceId);
        if (space.folder?.ssh) return remoteStat(space.folder.ssh, space.folder.path ?? "~", path);
        const abs = ctx.resolveInSpace(space, path);
        let s: Awaited<ReturnType<typeof stat>>;
        try {
          s = await stat(abs);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ENOENT") return { exists: false };
          throw e;
        }
        const writable = await access(abs, constants.W_OK).then(
          () => true,
          () => false,
        );
        return { exists: true, kind: s.isDirectory() ? "dir" : "file", size: s.size, mtime: s.mtimeMs, writable };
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
      unsubscribe?.();
      await Promise.all([...watchers.values()].map((w) => w.close()));
      watchers.clear();
    },
  };
};
