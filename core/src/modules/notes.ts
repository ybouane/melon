/**
 * Notes module (PLAN.md §9.5). Markdown files on disk, Obsidian-compatible. [[wikilinks]]
 * and backlinks resolved across all attached note folders. Files are the source of truth.
 */
import { readFile, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { asNoteId, type Backlink, type Note, type Space } from "@commander/types";
import type { CoreContext } from "../ctx.js";
import type { CoreModule, ModuleFactory } from "./module.js";

const WIKILINK = /\[\[([^\]]+)\]\]/g;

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
        } catch {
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
          } catch {
            /* ignore */
          }
          const line = content.split("\n").find((l) => l.includes(`[[${targetTitle}`)) ?? "";
          out.push({ from: n.id, fromTitle: n.title, context: line.trim().slice(0, 240) });
        }
        return out;
      },
    },
  };
};
