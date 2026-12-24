/**
 * Notes module.
 *  - v1: Markdown files on disk, Obsidian-compatible, [[wikilinks]] and backlinks resolved across the
 *    Space's attached note folders (`notes.list/backlinks/read/write`; the v2 tool imports them).
 *  - v2 (docs/NOTES.md §4): a per-Space tree of folders and Yjs notes in `<MELON_HOME>/notes.db`, synced end-to-end
 *    encrypted through Melon Cloud by this Core (notes/store.ts, notes/sync.ts). Keyed by Space id only: a note's Space
 *    may be remote or folderless, and these calls never leave this Core (supervisor LOCAL_ONLY).
 */
import { mkdirSync } from "node:fs";
import { lstat, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { isInside } from "../platform.js";
import { RpcError } from "@melon/rpc-protocol";
import { NotesStore } from "../notes/store.js";
import { NotesSync, type NotesCloudSession } from "../notes/sync.js";
import { asNoteId, type Backlink, type Note, type Space } from "@melon/types";
import type { CoreContext } from "../ctx.js";
import type { CoreModule, ModuleFactory } from "./module.js";
import { logUnlessMissing } from "../log.js";

const WIKILINK = /\[\[([^\]]+)\]\]/g;

/** Where `path` really is, links followed; for a file that isn't there yet, where it would be made. */
async function realPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    // A link to a file that doesn't exist would be written through: refuse it.
    if (await lstat(path).catch(() => null)) throw e;
    return join(await realpath(dirname(path)), basename(path));
  }
}

/** Resolve a note path, refusing anything outside the Space's attached note folders, also through a link in one. */
async function resolveInNoteFolders(space: Space, path: string): Promise<string> {
  const abs = resolve(path);
  for (const folder of space.noteFolders) {
    const root = resolve(folder);
    if (isInside(root, abs) && isInside(await realPath(root), await realPath(abs))) return abs;
  }
  throw new Error(`path is not inside an attached note folder: ${path}`);
}

async function* mdFiles(dir: string): AsyncGenerator<string> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) yield* mdFiles(full);
    else if (e.name.endsWith(".md")) yield full;
  }
}

function titleOf(path: string, content: string): string {
  const h1 = /^#\s+(.+)$/m.exec(content);
  return h1?.[1]?.trim() ?? basename(path, ".md");
}

export const notesModule: ModuleFactory = (ctx: CoreContext): CoreModule => {
  async function listNotes(space: Space): Promise<Note[]> {
    const notes: Note[] = [];
    for (const folder of space.noteFolders) {
      for await (const file of mdFiles(folder)) {
        let content = "";
        try {
          if (!isInside(await realPath(resolve(folder)), await realPath(file))) continue; // a link out of the folder
          content = await readFile(file, "utf8");
        } catch (e) {
          logUnlessMissing("notes", `cannot read ${file}`, e);
          continue;
        }
        const links = [...content.matchAll(WIKILINK)].map((m) => (m[1] ?? "").split("|")[0]!.trim());
        notes.push({
          id: asNoteId(file),
          path: file,
          title: titleOf(file, content),
          links,
          mtime: Date.now(),
        });
      }
    }
    return notes;
  }

  // ── v2 ──
  let store: NotesStore | null = null;
  let sync: NotesSync | null = null;
  let storeError: string | null = null;
  const v2 = (): NotesStore => {
    if (store) return store;
    if (storeError) throw new RpcError("unavailable", `Notes are unavailable: ${storeError}`);
    try {
      mkdirSync(ctx.config.home, { recursive: true, mode: 0o700 });
      store = new NotesStore(join(ctx.config.home, "notes.db"), {
        changed: (spaceId) => ctx.bus.emit("notes.changed", { spaceId }),
        update: (id, update, clientId) => ctx.bus.emit("notes.update", { id, update, clientId }),
      });
    } catch (e) {
      storeError = (e as Error).message;
      throw new RpcError("unavailable", `Notes are unavailable: ${storeError}`);
    }
    const s = new NotesSync(store);
    sync = s;
    store.onLocalChange = () => s.schedulePush();
    return store;
  };
  // remote.cloudSession hands the notes keys and synced Spaces here (null = signed out: notes stay local).
  ctx.runtime.notesCloud = (session: NotesCloudSession | null) => {
    if (!session) return sync?.setSession(null);
    try {
      v2();
    } catch (e) {
      logUnlessMissing("notes", "notes sync not started", e);
      return;
    }
    sync!.setSession(session);
  };

  return {
    name: "notes",
    dispose() {
      sync?.stop();
      store?.shutdown();
      store = null;
      sync = null;
    },
    handlers: {
      "notes.tree": ({ spaceId }) => ({ nodes: v2().tree(spaceId) }),
      "notes.create": (p) => ({ node: v2().create(p) }),
      "notes.updateNode": (p) => ({ node: v2().updateNode(p) }),
      "notes.forUrl": ({ spaceId, url }) => ({ nodes: v2().forUrl(spaceId, url) }),
      "notes.remove": ({ id }) => {
        v2().remove(id);
        return {};
      },
      // The Space itself is being deleted (the shell asks first and lists what goes): its whole tree, synced as tombstones.
      "notes.removeSpace": ({ spaceId }) => ({ removed: v2().removeSpace(spaceId) }),
      // The same two for the shell's Delete Space dialog (its calls are limited to spaces.*).
      "spaces.noteTree": ({ spaceId }) => ({ nodes: v2().tree(spaceId) }),
      "spaces.removeNotes": ({ spaceId }) => ({ removed: v2().removeSpace(spaceId) }),
      "notes.open": ({ id, clientId }) => v2().open(id, clientId),
      "notes.push": (p) => {
        v2().push(p);
        return {};
      },
      "notes.close": ({ id, clientId }) => {
        v2().close(id, clientId);
        return {};
      },
      "notes.markdown": ({ id }) => ({ markdown: v2().markdown(id) }),
      "notes.search": ({ spaceId, q }) => ({ hits: v2().search(spaceId, q) }),
      "notes.list": async ({ spaceId }) => listNotes(await ctx.requireSpace(spaceId)),
      "notes.backlinks": async ({ spaceId, path }) => {
        const space = await ctx.requireSpace(spaceId);
        const notes = await listNotes(space);
        const target = notes.find((n) => n.path === path);
        const targetTitle = target?.title ?? basename(path, ".md");
        const out: Backlink[] = [];
        for (const n of notes) {
          if (n.path === path) continue;
          if (!n.links.some((l) => l === targetTitle || l === path)) continue;
          let content = "";
          try {
            content = await readFile(n.path, "utf8");
          } catch (e) {
            logUnlessMissing("notes", `cannot read ${n.path}`, e);
          }
          const line = content.split("\n").find((l) => l.includes(`[[${targetTitle}`)) ?? "";
          out.push({ from: n.id, fromTitle: n.title, context: line.trim().slice(0, 240) });
        }
        return out;
      },
      "notes.read": async ({ spaceId, path }) => {
        const space = await ctx.requireSpace(spaceId);
        return { content: await readFile(await resolveInNoteFolders(space, path), "utf8") };
      },
      "notes.write": async ({ spaceId, path, content }) => {
        const space = await ctx.requireSpace(spaceId);
        await writeFile(await resolveInNoteFolders(space, path), content, "utf8");
        ctx.bus.emit("notes.changed", { spaceId });
      },
    },
  };
};
