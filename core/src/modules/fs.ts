/**
 * Files module — Core-backed file tree + read/write, rooted at the Space's folder. Virtualized (one level per request); a chokidar watcher per open Space emits
 * incremental fs.changed events.
 */
import { access, constants, cp, mkdir, mkdtemp, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import type { Dirent } from "node:fs";
import {
  remoteTree,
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
  remoteUploadPart,
  remoteResolve,
  remoteStat,
} from "./remote-fs.js";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { revealCommands, wirePath, zipCommands } from "../platform.js";
import { programPath } from "../programs.js";
import { confinePath } from "../remote/spaceScope.js";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import chokidar, { type FSWatcher } from "chokidar";
import type { FsEntry, FsWatchEvent, Space } from "@melon/types";
import type { CoreContext } from "../ctx.js";
import type { CoreModule, ModuleFactory } from "./module.js";
import { coalesceFsEvents, isBigTree, removePath } from "./fs-delete.js";
import { logUnlessMissing } from "../log.js";
import { writeFileAtomic } from "../store/atomicFile.js";
import { REPLACEMENT, decodeText, notUtf8, refuseExisting, refuseReplacing, taken } from "./fs-safe.js";
import { destinationFor, notePicked, pickFolder, registerDownloadLink, saveInto, writeRanged, type SaveSource } from "./fs-export.js";

/** Folder archives made for a download (fs.archiveStart), by id, until fs.archiveDone or an hour has passed. */
interface Archive { spaceId: string; ssh?: string; file: string; size: number; at: number }
const archives = new Map<string, Archive>();
const ARCHIVE_TTL_MS = 60 * 60 * 1000;
async function removeArchive(a: Archive): Promise<void> {
  if (a.ssh) await remoteArchiveRemove(a.ssh, a.file).catch(() => {});
  else await rm(dirname(a.file), { recursive: true, force: true }).catch(() => {}); // the folder made for it
}
function sweepArchives(now = Date.now()): void {
  for (const [id, a] of archives) {
    if (now - a.at < ARCHIVE_TTL_MS) continue;
    archives.delete(id);
    void removeArchive(a);
  }
}

/** Tests: act as if the folder dialog chose `path`. */
export const __pick = notePicked;

export const fsModule: ModuleFactory = (ctx: CoreContext): CoreModule => {
  /** SSH Space uploads in pieces, held until the final piece (by Space and path). */
  const watchers = new Map<string, FSWatcher>();
  const roots = new Map<string, string>();
  const watched = new Map<string, Space>();
  /** Spaces whose watcher is off while a big folder is being removed under it (by how many removals). */
  const paused = new Map<string, number>();
  const removing = new Map<string, Promise<void>>();

  // Events are told in batches, so a burst can be summed up (coalesceFsEvents).
  const queued = new Map<string, FsWatchEvent[]>();
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  function flushEvents(): void {
    flushTimer = null;
    for (const [spaceId, events] of queued)
      for (const event of coalesceFsEvents(events)) ctx.bus.emit("fs.changed", { spaceId: spaceId as Space["id"], event });
    queued.clear();
  }
  function tell(spaceId: string, event: FsWatchEvent): void {
    const list = queued.get(spaceId);
    if (list) list.push(event);
    else queued.set(spaceId, [event]);
    flushTimer ??= setTimeout(flushEvents, 80);
  }

  function ensureWatcher(space: Space): void {
    if (!space.folder || watchers.has(space.id) || paused.has(space.id)) return;
    const root = space.folder.path;
    const watcher = chokidar.watch(root, {
      // (The last part: the temporary file a save goes through, atomicFile.ts.)
      ignored: /(^|[/\\])(\.git|node_modules|dist|build|\.DS_Store)([/\\]|$)|\.melon-tmp-[^/\\]*$/,
      ignoreInitial: true,
      depth: 8,
      persistent: true,
      // A symlink pointing back up the tree (a loop) or out of the Space is not followed.
      followSymlinks: false,
    });
    const rel = (p: string) => wirePath(relative(root, p));
    watcher
      .on("add", (p) => tell(space.id, { t: "add", path: rel(p), kind: "file" }))
      .on("addDir", (p) => tell(space.id, { t: "add", path: rel(p), kind: "dir" }))
      .on("change", (p) => tell(space.id, { t: "change", path: rel(p) }))
      .on("unlink", (p) => tell(space.id, { t: "unlink", path: rel(p) }))
      .on("unlinkDir", (p) => tell(space.id, { t: "unlink", path: rel(p) }))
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
    watched.set(space.id, space);
  }

  const under = (dir: string, p: string): boolean => {
    const r = relative(dir, p);
    return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r));
  };

  /** Delete on this machine. A big folder goes with the watchers over it off: they would report every file in it,
   *  and every tool (and connected device) would hear each one. One "removed" event is sent instead. */
  async function removeHere(space: Space, abs: string): Promise<void> {
    if (!(await isBigTree(abs))) return removePath(abs);
    // Every Space watched there (also one another removal has off right now), and the one asking.
    const hit = new Map<string, string>();
    for (const [id, s] of watched) {
      const root = s.folder!.path!;
      if (under(root, abs) || under(abs, root)) hit.set(id, root);
    }
    if (!hit.has(space.id)) hit.set(space.id, ctx.spaceRoot(space));
    const closing: Promise<void>[] = [];
    for (const id of hit.keys()) {
      paused.set(id, (paused.get(id) ?? 0) + 1);
      const w = watchers.get(id);
      watchers.delete(id);
      roots.delete(id);
      if (w) closing.push(w.close().catch((e) => logUnlessMissing("fs", "closing a watcher failed", e)));
    }
    try {
      await Promise.all(closing);
      await removePath(abs);
    } finally {
      for (const [id, root] of hit) {
        const left = (paused.get(id) ?? 1) - 1;
        if (left > 0) paused.set(id, left);
        else paused.delete(id);
        // Told even when the removal failed halfway: part of it is gone.
        if (under(root, abs)) tell(id, { t: "unlink", path: wirePath(relative(root, abs)) || "." });
        const back = watched.get(id); // gone if the Space was removed or moved meanwhile
        if (back && left <= 0 && existsSync(root)) ensureWatcher(back);
      }
    }
  }

  let unsubscribe: (() => void) | null = null;
  const dropWatcher = (spaceId: string) => {
    watched.delete(spaceId);
    const w = watchers.get(spaceId);
    if (!w) return;
    watchers.delete(spaceId);
    roots.delete(spaceId);
    void w.close().catch((e) => logUnlessMissing("fs", "closing a watcher failed", e));
  };

  /** A read limited to a folder (`within`, relative to the Space): a previewed page's own assets. */
  const holdWithin = (space: Space, path: string, within: string | undefined, method: string): void => {
    if (within === undefined) return;
    const root = ctx.spaceRoot(space);
    if (space.folder?.ssh) confinePath(space, within === "." ? (space.folder.path ?? "~") : within, path, method);
    else confinePath(space, ctx.resolveInSpace(space, within), ctx.resolveInSpace(space, path === "" ? root : path), method);
  };

  return {
    name: "fs",
    init() {
      // Stop watching a deleted Space, and re-watch lazily when a Space's folder moves.
      unsubscribe = ctx.bus.subscribe((event, payload) => {
        if (event === "space.removed") dropWatcher((payload as { id: string }).id);
        else if (event === "space.updated") {
          const space = (payload as { space: Space }).space;
          if (watched.has(space.id) && watched.get(space.id)!.folder?.path !== space.folder?.path) dropWatcher(space.id);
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
          const full = join(abs, e.name);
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
      "fs.read": async ({ spaceId, path, within }) => {
        const space = await ctx.requireSpace(spaceId);
        holdWithin(space, path, within, "fs.read");
        // Read as bytes, to tell a file that isn't UTF-8 from one that is.
        if (space.folder?.ssh)
          return decodeText(Buffer.from(await remoteReadBase64(space.folder.ssh, space.folder.path ?? "~", path), "base64"));
        const abs = ctx.resolveInSpace(space, path);
        return decodeText(await readFile(abs));
      },
      // Binary-safe read as base64 — for previewing images / PDFs / media in the editor pane.
      "fs.readBase64": async ({ spaceId, path, within }) => {
        const space = await ctx.requireSpace(spaceId);
        holdWithin(space, path, within, "fs.readBase64");
        if (space.folder?.ssh)
          return { dataBase64: await remoteReadBase64(space.folder.ssh, space.folder.path ?? "~", path) };
        const abs = ctx.resolveInSpace(space, path);
        return { dataBase64: (await readFile(abs)).toString("base64") };
      },
      // Part of a file, for downloads bigger than one session message (the phone fetches 512 KB chunks). At most 4 MB
      // per call; `size` is the whole file's, so the caller knows when it's done.
      // A file of a Space as an ordinary browser download: a short-lived link the page opens, so Chromium saves it under the
      // person's own download settings (ask where, or straight to Downloads) and lists it with the other downloads.
      "fs.downloadLink": async ({ spaceId, path }) => {
        const space = await ctx.requireSpace(spaceId);
        const ssh = space.folder?.ssh;
        const rootPath = space.folder?.path ?? "~";
        let abs = "";
        let size = 0;
        if (ssh) {
          size = (await remoteReadRange(ssh, rootPath, path, 0, 0)).size;
        } else {
          abs = ctx.resolveInSpace(space, path);
          const st = await stat(abs);
          if (!st.isFile()) throw new Error("Only a file can be downloaded this way.");
          size = st.size;
        }
        const name = basename(path === "." || !path ? abs || rootPath : path) || "download";
        const url = registerDownloadLink(ctx, {
          name,
          size,
          read: async (offset, length) => {
            if (ssh) return Buffer.from((await remoteReadRange(ssh, rootPath, path, offset, length)).dataBase64, "base64");
            const fh = await open(abs, "r");
            try {
              const buf = Buffer.alloc(length);
              const { bytesRead } = await fh.read(buf, 0, length, offset);
              return buf.subarray(0, bytesRead);
            } finally {
              await fh.close();
            }
          },
        });
        return { url, name, size };
      },
      "fs.readRange": async ({ spaceId, path, offset, length, within }) => {
        const space = await ctx.requireSpace(spaceId);
        holdWithin(space, path, within, "fs.readRange");
        // Says the read was held to `within`: an older Core ignores it, and the caller must know.
        const held = within === undefined ? {} : { held: true };
        const off = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
        const len = Number.isFinite(length) ? Math.min(Math.max(0, Math.floor(length)), 4 * 1024 * 1024) : 0;
        if (space.folder?.ssh) return { ...(await remoteReadRange(space.folder.ssh, space.folder.path ?? "~", path, off, len)), ...held };
        const fh = await open(ctx.resolveInSpace(space, path), "r");
        try {
          const { size } = await fh.stat();
          const buf = Buffer.alloc(Math.min(len, Math.max(0, size - off)));
          const { bytesRead } = buf.length ? await fh.read(buf, 0, buf.length, off) : { bytesRead: 0 };
          return { dataBase64: buf.subarray(0, bytesRead).toString("base64"), size, ...held };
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
        // A folder of its own: on Linux the temp folder is shared, and the archive is not for other users of the computer.
        const file = join(await mkdtemp(join(tmpdir(), "melon-download-")), "archive.zip");
        for (const z of zipCommands(file, items.map((item) => ctx.resolveInSpace(space, item)))) {
          await new Promise<void>((done, fail) => {
            const p = spawn(isAbsolute(z.command) ? z.command : programPath(z.command), z.args, { cwd: z.cwd, stdio: ["ignore", "ignore", "pipe"] });
            let err = "";
            p.stderr.setEncoding("utf8");
            p.stderr.on("data", (d) => (err += d));
            p.on("error", fail);
            p.on("close", (code) => (z.ok.includes(code ?? -1) ? done() : fail(new Error(err.trim() || `zip exit ${code}`))));
          });
        }
        const size = await stat(file).then((st) => st.size).catch(() => 0);
        archives.set(id, { spaceId, file, size, at: Date.now() });
        sweepArchives();
        return { id, filename: `${name}.zip`, size };
      },
      // "Download to Folder…": the system's folder dialog (null = cancelled); the folder is then the one place
      // fs.saveToFolder will write to, for an hour.
      "fs.pickFolder": async ({ title }) => {
        const path = await pickFolder(title || "Choose where to save");
        if (path) notePicked(path);
        return { path };
      },
      // One file or folder of a Space into a folder picked with fs.pickFolder (under a free name, so nothing there is
      // overwritten). A folder is copied whole. An SSH Space's files are read over the connection.
      "fs.saveToFolder": async ({ spaceId, path, dest }) => {
        const folder = await destinationFor(dest);
        const space = await ctx.requireSpace(spaceId);
        const ssh = space.folder?.ssh;
        const rootPath = space.folder?.path ?? "~";
        const rel = path || ".";
        const label = rel === "." ? basename(ssh ? rootPath.replace(/\/+$/, "") || "root" : ctx.spaceRoot(space)) : basename(rel);
        const source: SaveSource = ssh
          ? {
              kind: async (p) => {
                const i = await remoteStat(ssh, rootPath, p);
                return i.exists ? (i.kind ?? "file") : null;
              },
              list: async (p) => (await remoteTree(ssh, rootPath, p)).map((e) => e.name),
              copyFile: (p, out) => writeRanged((off, len) => remoteReadRange(ssh, rootPath, p, off, len), out),
            }
          : {
              kind: (p) => stat(ctx.resolveInSpace(space, p)).then((st) => (st.isDirectory() ? ("dir" as const) : ("file" as const)), () => null),
              list: async (p) => (await readdir(ctx.resolveInSpace(space, p))).filter((n) => n !== ".DS_Store"),
              copyFile: (p, out) => cp(ctx.resolveInSpace(space, p), out, { recursive: false, errorOnExist: true, force: false }),
            };
        return { name: await saveInto(source, rel, folder, label), folder };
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
      // Archive a whole folder for download. Remote → .tar.gz over ssh; local → .zip (`zip`, or Windows' `tar`)
      // streamed to stdout (no temp file). Both return base64 + the suggested filename.
      "fs.archiveBase64": async ({ spaceId, path }) => {
        const space = await ctx.requireSpace(spaceId);
        const name = basename(path) || "archive";
        if (space.folder?.ssh) {
          const dataBase64 = await remoteArchiveBase64(space.folder.ssh, space.folder.path ?? "~", path);
          return { dataBase64, filename: `${name}.tar.gz` };
        }
        const abs = ctx.resolveInSpace(space, path);
        // Written to stdout, rooted at the folder's own name.
        const z = zipCommands("-", [abs])[0]!;
        const dataBase64 = await new Promise<string>((resolve, reject) => {
          const p = spawn(isAbsolute(z.command) ? z.command : programPath(z.command), z.args, { cwd: z.cwd, stdio: ["ignore", "pipe", "pipe"] });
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
      "fs.write": async ({ spaceId, path, content, exclusive }) => {
        const space = await ctx.requireSpace(spaceId);
        const ssh = space.folder?.ssh;
        // Text holding U+FFFD may be a lossy read of a file that isn't UTF-8 (an older client): that file is left alone.
        const guard = !exclusive && content.includes(REPLACEMENT);
        if (ssh) {
          const root = space.folder!.path ?? "~";
          if (guard) {
            const there = await remoteStat(ssh, root, path);
            if (there.kind === "file" && decodeText(Buffer.from(await remoteReadBase64(ssh, root, path), "base64")).lossy)
              throw notUtf8(path);
          }
          await remoteWrite(ssh, root, path, content, exclusive);
          return;
        }
        const abs = ctx.resolveInSpace(space, path);
        if (guard) {
          const there = await readFile(abs).catch((e: NodeJS.ErrnoException) => {
            if (e.code === "ENOENT") return null;
            throw e;
          });
          if (there && decodeText(there).lossy) throw notUtf8(path);
        }
        if (exclusive) {
          await writeFile(abs, content, { encoding: "utf8", flag: "wx" }).catch((e: NodeJS.ErrnoException) => {
            throw e.code === "EEXIST" ? taken(path) : e;
          });
        } else await writeFileAtomic(abs, content);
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
        const source = ctx.resolveInSpace(space, from);
        const target = ctx.resolveInSpace(space, to);
        await refuseReplacing(source, target);
        await rename(source, target);
      },
      "fs.delete": async ({ spaceId, path }) => {
        const space = await ctx.requireSpace(spaceId);
        if (space.folder?.ssh) {
          await remoteDelete(space.folder.ssh, space.folder.path ?? "~", path);
          return;
        }
        const abs = ctx.resolveInSpace(space, path);
        // A second request for the same folder waits for the one already running.
        let run = removing.get(abs);
        if (!run) {
          run = removeHere(space, abs).finally(() => removing.delete(abs));
          removing.set(abs, run);
        }
        await run;
      },
      "fs.copy": async ({ spaceId, from, to }) => {
        const space = await ctx.requireSpace(spaceId);
        if (space.folder?.ssh) {
          await remoteCopy(space.folder.ssh, space.folder.path ?? "~", from, to);
          return;
        }
        const target = ctx.resolveInSpace(space, to);
        await refuseExisting(target);
        await cp(ctx.resolveInSpace(space, from), target, { recursive: true });
      },
      // Upload bytes (base64) — used by drag-and-drop into the file explorer; binary-safe, local + remote.
      "fs.upload": async ({ spaceId, path, dataBase64, overwrite }) => {
        const space = await ctx.requireSpace(spaceId);
        if (space.folder?.ssh) {
          await remoteUpload(space.folder.ssh, space.folder.path ?? "~", path, dataBase64, overwrite !== false);
          return;
        }
        const abs = ctx.resolveInSpace(space, path);
        await mkdir(dirname(abs), { recursive: true });
        const bytes = Buffer.from(dataBase64, "base64");
        if (overwrite === false) {
          await writeFile(abs, bytes, { flag: "wx" }).catch((e: NodeJS.ErrnoException) => {
            throw e.code === "EEXIST" ? taken(path) : e;
          });
        } else await writeFileAtomic(abs, bytes);
      },
      // A big upload in pieces, so the sender can show how far along it is. Each piece lands at its byte offset (0
      // starts the file afresh). An SSH Space's pieces are appended to a `.melon-part` file that moves into place with the final one.
      "fs.uploadChunk": async ({ spaceId, path, dataBase64, offset, final, overwrite }) => {
        const space = await ctx.requireSpace(spaceId);
        const buf = Buffer.from(dataBase64, "base64");
        if (!Number.isInteger(offset) || offset < 0) throw new Error("offset must be a byte offset");
        if (space.folder?.ssh) {
          await remoteUploadPart(space.folder.ssh, space.folder.path ?? "~", path, dataBase64, offset === 0, !!final, overwrite !== false);
          return { bytes: offset + buf.length };
        }
        const abs = ctx.resolveInSpace(space, path);
        // Pieces build `<path>.melon-part`; the final one moves it over the target, so an upload that stops halfway
        // (a closed window, a dropped connection) leaves the file that was there untouched, as the SSH path does.
        const part = `${abs}.melon-part`;
        if (overwrite === false && (offset === 0 || final)) await refuseExisting(abs);
        if (offset === 0) await mkdir(dirname(abs), { recursive: true });
        const fh = await open(part, offset === 0 ? "w" : "r+");
        try {
          await fh.write(buf, 0, buf.length, offset);
        } finally {
          await fh.close();
        }
        if (final) await rename(part, abs);
        return { bytes: offset + buf.length };
      },
      // Metadata for one path (Quick Look, external-change checks, the editor's read-only state). A missing path
      // is an answer rather than an error, so callers can tell "deleted" from "couldn't ask".
      // Where a typed path leads, under the name the listings use (Files' "Go to folder"). Null: nothing there.
      "fs.resolve": async ({ spaceId, path }) => {
        const space = await ctx.requireSpace(spaceId);
        if (space.folder?.ssh) return remoteResolve(space.folder.ssh, space.folder.path ?? "~", path);
        const abs = ctx.resolveInSpace(space, path || ".");
        try {
          const s = await stat(abs);
          return { path: ctx.spacePath(space, abs), kind: s.isDirectory() ? "dir" : "file" };
        } catch (e) {
          const code = (e as NodeJS.ErrnoException).code;
          if (code === "ENOENT" || code === "ENOTDIR") return null;
          throw e;
        }
      },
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
      // Reveal a LOCAL file/folder in the system's file manager. No-op for remote SSH spaces (a remote path can't be
      // shown here). execFile, no shell → no injection.
      "fs.reveal": async ({ spaceId, path }) => {
        const space = await ctx.requireSpace(spaceId);
        if (space.folder?.ssh) return { ok: false, remote: true };
        for (const c of revealCommands(ctx.resolveInSpace(space, path))) {
          const failed = await new Promise<boolean>((res) =>
            execFile(c.command, c.args, { windowsVerbatimArguments: c.verbatim }, (err) => res(!!err)),
          );
          // Explorer exits with 1 even when it opened the folder.
          if (!failed || process.platform === "win32") break;
        }
        return { ok: true };
      },
    },
    async dispose() {
      unsubscribe?.();
      if (flushTimer) clearTimeout(flushTimer);
      await Promise.all([...watchers.values()].map((w) => w.close()));
      watchers.clear();
    },
  };
};
