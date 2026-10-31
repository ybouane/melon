/**
 * Notes module (PLAN.md §9.5). Markdown files on disk, Obsidian-compatible. [[wikilinks]]
 * and backlinks resolved across all attached note folders. Files are the source of truth.
 */
import { readFile, readdir, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { asNoteId, type Backlink, type Note, type Space } from "@melon/types";
import type { CoreContext } from "../ctx.js";
import type { CoreModule, ModuleFactory } from "./module.js";
import { logUnlessMissing } from "../log.js";

const WIKILINK = /\[\[([^\]]+)\]\]/g;

/** Resolve a note path, refusing anything outside the Space's attached note folders. */
function resolveInNoteFolders(space: Space, path: string): string {
  const abs = resolve(path);
  for (const folder of space.noteFolders) {
    const root = resolve(folder);
    if (abs === root || abs.startsWith(root + "/")) return abs;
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

  return {
    name: "notes",
    handlers: {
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
        return { content: await readFile(resolveInNoteFolders(space, path), "utf8") };
      },
      "notes.write": async ({ spaceId, path, content }) => {
        const space = await ctx.requireSpace(spaceId);
        await writeFile(resolveInNoteFolders(space, path), content, "utf8");
        ctx.bus.emit("notes.changed", { spaceId });
      },
    },
  };
};
