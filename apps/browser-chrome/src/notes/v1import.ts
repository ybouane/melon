/**
 * Notes v1 were Markdown files: in the Space's attached note folders (`notes.list` / `notes.read`), or in a `notes/`
 * folder inside the Space (fs.*). This finds them so the v2 tool can offer to import them once.
 */
import type { MelonClient } from "@melon/client";

export interface V1Note {
  path: string;
  title: string;
  read(): Promise<string>;
}

const SPACE_NOTES_DIR = "notes";
const importedKey = (spaceId: string) => `melon.notes.v1imported.${spaceId}`;

export function v1Imported(spaceId: string): boolean {
  try {
    return localStorage.getItem(importedKey(spaceId)) === "1";
  } catch {
    return false;
  }
}

export function markV1Imported(spaceId: string): void {
  try {
    localStorage.setItem(importedKey(spaceId), "1");
  } catch {
    /* only hides the offer */
  }
}

export async function findV1Notes(client: MelonClient, spaceId: string): Promise<V1Note[]> {
  const space = await client.call("spaces.get", { id: spaceId as never });
  if (!space) return [];
  if (space.noteFolders?.length) {
    const notes = await client.call("notes.list", { spaceId: spaceId as never });
    return notes.map((n) => ({
      path: n.path,
      title: n.title,
      read: async () => (await client.call("notes.read", { spaceId: spaceId as never, path: n.path })).content,
    }));
  }
  if (!space.folder) return [];
  const out: V1Note[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 6) return;
    const entries = await client.call("fs.tree", { spaceId: spaceId as never, dir });
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      if (e.kind === "dir") await walk(e.path, depth + 1);
      else if (e.name.endsWith(".md"))
        out.push({
          path: e.path,
          title: e.name.replace(/\.md$/, ""),
          read: async () => (await client.call("fs.read", { spaceId: spaceId as never, path: e.path })).content,
        });
    }
  };
  try {
    await walk(SPACE_NOTES_DIR, 0);
  } catch {
    return [];
  }
  return out;
}
