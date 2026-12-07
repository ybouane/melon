/**
 * Arc's sidebar for the import (macOS ProfileImport+Sources.swift parseArcSidebar): its Spaces with their pinned tabs
 * and folders, open tabs, icon and color, and each profile's Favorites, read from Arc's StorableSidebar.json. Arc keeps it
 * beside its User Data: on Windows in its package's local cache, on macOS in Application Support. The shell creates the
 * Spaces and tabs from this (ImportPanel.tsx).
 */
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CoreContext } from "../ctx.js";
import type { CoreModule, ModuleFactory } from "./module.js";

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
  /** "RRGGBB": the theme's mid tone. */
  color?: string;
  /** The theme's colors (a gradient's second one), when it has one. */
  accent?: string;
  accent2?: string;
  /** "default", or the profile's directory (Arc's custom profile). */
  profile: string;
  pinned: ArcItem[];
  open: ArcTab[];
}
export interface ArcSidebar {
  spaces: ArcSpace[];
  favorites: ArcTab[];
  otherFavorites: Record<string, ArcTab[]>;
}

type J = Record<string, unknown>;
const obj = (v: unknown): J | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as J) : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const nonEmpty = (v: unknown) => (typeof v === "string" && v.trim() ? v : undefined);

/** "RRGGBB" for one of Arc's colors ({red, green, blue}, a channel may leave 0…1). */
export function arcHex(c: J): string {
  const ch = (k: string) => Math.round(Math.min(Math.max(typeof c[k] === "number" ? (c[k] as number) : 0, 0), 1) * 255);
  return [ch("red"), ch("green"), ch("blue")].map((n) => n.toString(16).padStart(2, "0").toUpperCase()).join("");
}

/** The theme's colors (windowTheme.background: one theme, or one per appearance). */
function themeColors(windowTheme: J | undefined, dark: boolean): string[] {
  const bg = obj(windowTheme?.background);
  if (!bg) return [];
  const variant = obj(obj(bg.single)?._0) ?? obj(obj(bg.appearanceBased)?.[dark ? "dark" : "light"]) ?? obj(obj(bg.appearanceBased)?.[dark ? "light" : "dark"]);
  const color = obj(obj(obj(variant?.style)?.color)?._0);
  const one = obj(obj(color?.blendedSingleColor)?._0);
  if (one) return obj(one.color) ? [arcHex(obj(one.color)!)] : [];
  const grad = obj(obj(color?.blendedGradient)?._0);
  return arr(grad?.baseColors).flatMap((c) => (obj(c) ? [arcHex(obj(c)!)] : []));
}

export function parseArcSidebar(text: string, dark = true): ArcSidebar {
  const json = obj(JSON.parse(text));
  const main = arr(obj(json?.sidebar)?.containers)
    .map(obj)
    .find((c) => c && c.spaces !== undefined);
  if (!main) throw new Error("Arc's sidebar file has an unexpected format.");
  const items = new Map<string, J>();
  for (const it of arr(main.items)) {
    const o = obj(it);
    if (o && typeof o.id === "string") items.set(o.id, o);
  }
  const tab = (it: J): ArcTab | undefined => {
    const t = obj(obj(it.data)?.tab);
    const url = t?.savedURL;
    if (typeof url !== "string" || !/^https?:\/\//.test(url) || typeof it.id !== "string") return undefined;
    const custom = nonEmpty(it.title);
    return { id: it.id, url, title: custom ?? nonEmpty(t!.savedTitle) ?? url, ...(custom ? { customTitle: custom } : {}) };
  };
  const children = (id: string) => arr(items.get(id)?.childrenIds).flatMap((c) => (typeof c === "string" && items.has(c) ? [items.get(c)!] : []));
  const tabsOf = (list: ArcItem[]): ArcTab[] => list.flatMap((i) => ("tab" in i ? [i.tab] : tabsOf(i.folder.items)));
  // A tab is itself, a folder keeps its tree, a split (or anything else) gives its tabs in order.
  const convert = (it: J): ArcItem[] => {
    const t = tab(it);
    if (t) return [{ tab: t }];
    if (typeof it.id !== "string") return [];
    const inner = children(it.id).flatMap(convert);
    if (obj(it.data)?.list !== undefined) return [{ folder: { id: it.id, name: nonEmpty(it.title) ?? "Folder", items: inner } }];
    return inner;
  };
  const profileKey = (p: unknown) => {
    const d = obj(p);
    const c = obj(obj(d?.custom)?._0);
    if (!d || d.default !== undefined || !c) return "default";
    return [c.directoryBasename, c.machineID].filter((x) => typeof x === "string").join("@");
  };
  // Pairs of [kind, id] (containerIDs: ["unpinned", id, "pinned", id]; topAppsContainerIDs: [profile, id, …]).
  const pairs = (list: unknown[]) => Array.from({ length: Math.floor(list.length / 2) }, (_, i) => [list[i * 2], list[i * 2 + 1]] as const);

  const out: ArcSidebar = { spaces: [], favorites: [], otherFavorites: {} };
  for (const raw of arr(main.spaces)) {
    const s = obj(raw);
    if (!s || typeof s.id !== "string") continue;
    const info = obj(s.customInfo);
    const icon = obj(info?.iconType);
    const space: ArcSpace = { id: s.id, title: nonEmpty(s.title) ?? "Space", profile: profileKey(s.profile), pinned: [], open: [] };
    if (nonEmpty(icon?.emoji_v2)) space.emoji = icon!.emoji_v2 as string;
    else if (nonEmpty(icon?.icon)) space.iconName = icon!.icon as string;
    else if (typeof icon?.emoji === "number" && icon.emoji > 0xff) space.emoji = String.fromCodePoint(icon.emoji);
    const windowTheme = obj(info?.windowTheme);
    const mid = obj(obj(windowTheme?.primaryColorPalette)?.midTone);
    if (mid) space.color = arcHex(mid);
    const colors = themeColors(windowTheme, dark);
    if (colors[0]) space.accent = colors[0];
    if (colors[1]) space.accent2 = colors[1];
    const byKind = new Map(pairs(arr(s.containerIDs)).filter(([k, v]) => typeof k === "string" && typeof v === "string") as [string, string][]);
    const pid = byKind.get("pinned");
    if (pid) space.pinned = children(pid).flatMap(convert);
    const uid = byKind.get("unpinned");
    if (uid) space.open = tabsOf(children(uid).flatMap(convert));
    out.spaces.push(space);
  }
  for (const [k, cid] of pairs(arr(main.topAppsContainerIDs))) {
    if (typeof cid !== "string") continue;
    const tabs = tabsOf(children(cid).flatMap(convert));
    const key = profileKey(k);
    if (key === "default") out.favorites = tabs;
    else if (tabs.length) out.otherFavorites[key] = tabs;
  }
  return out;
}

/** Where Arc keeps its sidebar on this computer (MELON_IMPORT_HOME stands in for the home folder in tests). */
export function arcSidebarFile(home = process.env.MELON_IMPORT_HOME || homedir()): string | null {
  if (process.platform === "win32") {
    const local = process.env.MELON_IMPORT_HOME ? join(home, "AppData", "Local") : (process.env.LOCALAPPDATA ?? join(home, "AppData", "Local"));
    const packages = join(local, "Packages");
    let dirs: string[] = [];
    try {
      dirs = readdirSync(packages).filter((d) => d.startsWith("TheBrowserCompany.Arc_"));
    } catch {
      return null;
    }
    for (const d of dirs) {
      const f = join(packages, d, "LocalCache", "Local", "Arc", "StorableSidebar.json");
      if (existsSync(f)) return f;
    }
    return null;
  }
  const f = join(home, "Library", "Application Support", "Arc", "StorableSidebar.json");
  return existsSync(f) ? f : null;
}

export const arcImportModule: ModuleFactory = (_ctx: CoreContext): CoreModule => ({
  name: "arcImport",
  handlers: {
    /** Arc's sidebar, or `found: false` when Arc isn't on this computer (or its file can't be read). */
    "spaces.importArc": async (p?: { dark?: boolean }) => {
      const file = arcSidebarFile();
      if (!file) return { found: false };
      try {
        return { found: true, ...parseArcSidebar(readFileSync(file, "utf8"), p?.dark !== false) };
      } catch (e) {
        return { found: true, error: e instanceof Error ? e.message : String(e), spaces: [], favorites: [], otherFavorites: {} };
      }
    },
  },
});
