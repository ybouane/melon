/**
 * Arc's Spaces brought over (macOS ImportSheet importArc + ArcSpaceImport.place): every Arc Space becomes a Melon Space
 * with its icon and colors; its pinned tabs and folders (nested) go to the Pinned section, its open tabs to Today, all
 * asleep until opened; each Arc profile's Favorites go to its first Space. Ids come from Arc's, so importing again adds
 * only what's new. The Core reads Arc's sidebar file (`spaces.importArc`); App applies it (it owns the tab model).
 */
import type { Host } from "@melon/bridge";
import type { Folder, Tab, TabsAction } from "@melon/shell-model";
import { callCore } from "./core.js";
import type { Space } from "./spaces.js";

export interface ArcTab {
  id: string;
  url: string;
  title: string;
  customTitle?: string;
}
export type ArcItem = { tab: ArcTab } | { folder: { id: string; name: string; items: ArcItem[] } };
export interface ArcSpace {
  id: string;
  title: string;
  emoji?: string;
  iconName?: string;
  color?: string;
  accent?: string;
  accent2?: string;
  profile: string;
  pinned: ArcItem[];
  open: ArcTab[];
}
export interface ArcSidebar {
  found: boolean;
  error?: string;
  spaces: ArcSpace[];
  favorites: ArcTab[];
  otherFavorites: Record<string, ArcTab[]>;
}

/** Arc's sidebar on this computer, or null when Arc isn't here (or has no Spaces). */
export async function loadArc(host: Host): Promise<ArcSidebar | null> {
  const dark = matchMedia("(prefers-color-scheme: dark)").matches;
  const r = await callCore<Partial<ArcSidebar>>(host, "spaces.importArc", { dark }, 8000).catch(() => null);
  if (!r?.found || !r.spaces?.length) return null;
  return { found: true, spaces: r.spaces, favorites: r.favorites ?? [], otherFavorites: r.otherFavorites ?? {}, ...(r.error ? { error: r.error } : {}) };
}

const tabsIn = (items: ArcItem[]): ArcTab[] => items.flatMap((i) => ("tab" in i ? [i.tab] : tabsIn(i.folder.items)));
export const arcTabCount = (a: ArcSidebar) =>
  a.favorites.length + Object.values(a.otherFavorites).reduce((n, l) => n + l.length, 0) + a.spaces.reduce((n, s) => n + tabsIn(s.pinned).length + s.open.length, 0);

/** A stable UUID for an Arc id (version-5 style, from SHA-256), so a second import finds what the first one made. */
async function stableId(kind: string, id: string): Promise<string> {
  const b = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${kind}:${id}`))).slice(0, 16);
  b[6] = (b[6]! & 0x0f) | 0x50;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Applies Arc's sidebar: the Spaces made or refreshed, then their tabs and folders. */
export async function applyArc(
  host: Host,
  arc: ArcSidebar,
  have: readonly Space[],
  dispatch: (a: TabsAction) => void,
  reload: () => Promise<void>,
): Promise<{ spaces: number; tabs: number }> {
  let made = 0;
  const tabs: Tab[] = [];
  const folders: Folder[] = [];
  const placed = new Set<string>();
  for (const s of arc.spaces) {
    const sid = await stableId("arc-space", s.id);
    const accent = s.accent ?? s.color;
    const look = { icon: s.emoji, accent: accent ? `#${accent}` : undefined, accent2: s.accent2 ? `#${s.accent2}` : undefined };
    const had = have.find((x) => x.id === sid);
    if (had) {
      if (!had.icon && look.icon) await callCore(host, "spaces.update", { id: sid, patch: { icon: look.icon } }, 8000).catch(() => undefined);
    } else {
      const ok = await callCore(host, "spaces.create", { id: sid, name: s.title, ...look }, 8000).then(
        () => true,
        () => false,
      );
      if (!ok) continue;
      made++;
    }
    const tab = async (t: ArcTab, where: { pinned?: boolean; favorite?: boolean; folder?: string }): Promise<Tab> => {
      const keep = where.pinned || where.favorite;
      return {
        id: await stableId("arc-tab", `${sid}:${t.id}`),
        space: sid,
        url: t.url,
        title: t.title,
        name: t.customTitle,
        ...(where.favorite ? { favorite: true } : {}),
        ...(where.pinned ? { pinned: true } : {}),
        ...(where.folder ? { folder: where.folder } : {}),
        ...(keep ? { home: t.url } : {}),
        asleep: true,
      };
    };
    const walk = async (items: ArcItem[], parent?: string) => {
      for (const i of items) {
        if ("tab" in i) tabs.push(await tab(i.tab, { pinned: true, folder: parent }));
        else {
          const fid = await stableId("arc-folder", `${sid}:${i.folder.id}`);
          folders.push({ id: fid, space: sid, name: i.folder.name, ...(parent ? { parent } : {}) });
          await walk(i.folder.items, fid);
        }
      }
    };
    // Each Arc profile's Favorites go to the first of its Spaces.
    if (!placed.has(s.profile)) {
      placed.add(s.profile);
      for (const t of s.profile === "default" ? arc.favorites : (arc.otherFavorites[s.profile] ?? [])) tabs.push(await tab(t, { favorite: true }));
    }
    await walk(s.pinned);
    for (const t of s.open) tabs.push(await tab(t, {}));
  }
  await reload();
  dispatch({ type: "remote", tabs, folders, goneTabs: [], goneFolders: [], splits: [] });
  return { spaces: made, tabs: tabs.length };
}
