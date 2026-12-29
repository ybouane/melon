/**
 * Another browser's bookmarks, brought over as the Mac does (ImportSheet importBookmarks): a pinned folder of tabs
 * ("Chrome Bookmarks") in the current Space, keeping every folder inside it. Folders start closed and the tabs sleep until
 * opened. Ids come from each bookmark's place, so importing again adds only what's new.
 */
import type { Folder, Tab, TabsAction, TabsState } from "@melon/shell-model";
import { stableId } from "./arcImport.js";
import { t as tr } from "@melon/i18n";

export interface BookmarkImport {
  items: readonly { url: string; title?: string; path?: readonly string[] }[];
  /** The browser's name, for the folder's (without its maker, as the Mac has them: "Chrome Bookmarks"). */
  browser: string;
  /** With several of its profiles chosen, each one's bookmarks go in a folder of its name. */
  profile?: string;
}

export async function applyBookmarks({ items, browser, profile }: BookmarkImport, state: TabsState, dispatch: (a: TabsAction) => void): Promise<void> {
  const space = state.space;
  if (!space || !items.length) return;
  const key = `${browser}|${space}`;
  const name = browser === "Bookmarks HTML File" ? tr("Imported Bookmarks") : tr("{value} Bookmarks", { value: browser.replace(/^(Google|Mozilla|Microsoft) /, "") });
  const folders = new Map<string, Folder>([["", { id: await stableId("bm-folder", key), space, name, collapsed: true }]]);
  const folder = async (path: readonly string[]): Promise<string> => {
    const at = path.join("\u001f");
    const made = folders.get(at);
    if (made) return made.id;
    const parent = await folder(path.slice(0, -1));
    const id = await stableId("bm-folder", `${key}|${at}`);
    folders.set(at, { id, space, name: path[path.length - 1] || tr("Folder"), collapsed: true, parent });
    return id;
  };
  const have = new Set(state.tabs.map((t) => t.id));
  const tabs: Tab[] = [];
  for (const b of items) {
    const path = [...(profile ? [profile] : []), ...(b.path ?? [])];
    const id = await stableId("bm", `${key}|${path.join("\u001f")}|${b.url}`);
    if (have.has(id)) continue;
    have.add(id);
    tabs.push({ id, space, url: b.url, title: b.title || b.url, folder: await folder(path), pinned: true, home: b.url, asleep: true });
  }
  if (!tabs.length) return;
  const known = new Set(state.folders.map((f) => f.id));
  dispatch({ type: "remote", tabs, folders: [...folders.values()].filter((f) => !known.has(f.id)), goneTabs: [], goneFolders: [] });
}
