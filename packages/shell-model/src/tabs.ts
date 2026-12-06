/**
 * The tabs of one window: which exist in which Space, what is on screen, and splits. Pure: `reduce` returns the next
 * state, and what the native shell must do follows from comparing the two.
 */
import { leaf, leaves, removing, resizing, splitInserting, type PaneEdge, type PaneNode } from "./panes.js";

export interface Tab {
  id: string;
  space: string;
  url: string;
  title: string;
  /** A Favorite shows as a tile above the Space's tabs and stays when closed. */
  favorite?: boolean;
  /** A pinned tab sits above the Space's other tabs; closing it puts it to sleep instead of removing it. */
  pinned?: boolean;
  /** Where a pinned tab returns to when it wakes. */
  home?: string;
  /** A pinned tab whose page is closed. */
  asleep?: boolean;
  /** The page's icon as a data: URL. */
  icon?: string;
  /** The sidebar folder the tab is grouped under; a tab in a folder is pinned too. */
  folder?: string;
  /** When the tab was last in front or opened (ms); a tab left alone for long is archived. */
  seen?: number;
}

/** A named, collapsible group of a Space's pinned tabs. */
export interface Folder {
  id: string;
  space: string;
  name: string;
  collapsed?: boolean;
}

/** A tab put away; it can be opened again. */
export interface Archived {
  id: string;
  space: string;
  url: string;
  title: string;
  icon?: string;
  /** When it was put away (ms). */
  at: number;
}

const ARCHIVE_LIMIT = 200;

export interface TabsState {
  tabs: readonly Tab[];
  space: string;
  /** The focused tab of each Space. */
  active: Readonly<Record<string, string>>;
  /** Splits; a tab is in at most one, and its Space's. */
  splits: readonly PaneNode[];
  folders: readonly Folder[];
  archive: readonly Archived[];
}

export type TabsAction =
  | { type: "open"; id: string; url: string; background?: boolean; space?: string; at?: number }
  | { type: "close"; id: string; force?: boolean }
  | { type: "select"; id: string; at?: number }
  | { type: "folder.new"; id: string; name: string; tab?: string; space?: string }
  | { type: "folder.rename"; id: string; name: string }
  | { type: "folder.toggle"; id: string }
  /** Removes a folder; its tabs stay pinned. */
  | { type: "folder.delete"; id: string }
  /** Puts a tab in a folder (it becomes pinned), or takes it out. */
  | { type: "folder.set"; id: string; folder?: string }
  /** Puts a tab away in the archive and closes it. */
  | { type: "archive"; id: string; at: number }
  /** Opens an archived tab again, as the tab `tab`, and takes it off the list. */
  | { type: "unarchive"; id: string; tab: string }
  | { type: "archive.clear" }
  /** Archives the tabs left alone for longer than `after` ms. */
  | { type: "sweep"; now: number; after: number }
  /** Changes made on another device: tabs and folders to add or replace (by id), and ones deleted there. */
  | { type: "remote"; tabs: readonly Tab[]; folders: readonly Folder[]; goneTabs: readonly string[]; goneFolders: readonly string[]; splits?: readonly PaneNode[] }
  | { type: "space"; space: string }
  | { type: "update"; id: string; url?: string; title?: string; icon?: string }
  | { type: "favorite"; id: string; favorite: boolean }
  | { type: "pin"; id: string; pinned: boolean }
  /** Puts a tab before another (or last when `before` is absent), as a Favorite or not. */
  | { type: "reorder"; id: string; before?: string; favorite: boolean; pinned?: boolean }
  /** Takes a tab to another Space; it leaves any split, and is shown there. */
  | { type: "move"; id: string; space: string }
  | { type: "split"; id: string; target: string; edge: PaneEdge }
  /** Takes a tab out of its split; it stays open. */
  | { type: "unsplit"; id: string }
  | { type: "resize"; path: readonly number[]; delta: number };

export const emptyTabs = (space: string): TabsState => ({ tabs: [], space, active: {}, splits: [], folders: [], archive: [] });

const splitOf = (state: TabsState, id: string) => state.splits.find((s) => leaves(s).includes(id));

/** What the window shows: the active tab's split, or the tab alone. */
export function onScreen(state: TabsState): PaneNode | undefined {
  const id = state.active[state.space];
  return id === undefined ? undefined : (splitOf(state, id) ?? leaf(id));
}

function withoutFromSplits(splits: readonly PaneNode[], id: string): PaneNode[] {
  return splits.flatMap((s) => {
    const rest = removing(s, id);
    // A split of one is no split.
    return rest && !("tab" in rest) ? [rest] : [];
  });
}

export function reduce(state: TabsState, action: TabsAction): TabsState {
  switch (action.type) {
    case "open": {
      if (state.tabs.some((t) => t.id === action.id)) return state;
      const space = action.space ?? state.space;
      const tabs = [...state.tabs, { id: action.id, space, url: action.url, title: "", seen: action.at }];
      const takesFocus = !action.background || state.active[space] === undefined;
      return { ...state, tabs, active: takesFocus ? { ...state.active, [space]: action.id } : state.active };
    }
    case "close": {
      const tab = state.tabs.find((t) => t.id === action.id);
      if (!tab) return state;
      const peers = state.tabs.filter((t) => t.space === tab.space && (!t.asleep || t === tab));
      const index = peers.indexOf(tab);
      const sleeps = tab.pinned && !action.force;
      const mate = splitOf(state, tab.id);
      const next = mate ? leaves(mate).find((id) => id !== tab.id) : (peers[index + 1] ?? peers[index - 1])?.id;
      const active = { ...state.active };
      if (active[tab.space] === tab.id) {
        if (next === undefined) delete active[tab.space];
        else active[tab.space] = next;
      }
      return {
        ...state,
        tabs: sleeps
          ? state.tabs.map((t) => (t === tab ? { ...t, asleep: true, url: t.home ?? t.url, title: t.title } : t))
          : state.tabs.filter((t) => t !== tab),
        active,
        splits: withoutFromSplits(state.splits, tab.id),
      };
    }
    case "select": {
      const tab = state.tabs.find((t) => t.id === action.id);
      if (!tab) return state;
      return {
        ...state,
        tabs: tab.asleep || action.at !== undefined
          ? state.tabs.map((t) => (t === tab ? { ...t, asleep: undefined, seen: action.at ?? t.seen } : t))
          : state.tabs,
        space: tab.space,
        active: { ...state.active, [tab.space]: tab.id },
      };
    }
    case "space":
      return { ...state, space: action.space };
    case "update":
      return {
        ...state,
        tabs: state.tabs.map((t) =>
          t.id === action.id
            ? {
                ...t,
                url: action.url ?? t.url,
                title: action.title ?? t.title,
                icon: action.icon ?? t.icon,
              }
            : t,
        ),
      };
    case "reorder": {
      const tab = state.tabs.find((t) => t.id === action.id);
      if (!tab || action.before === action.id) return state;
      const rest = state.tabs.filter((t) => t !== tab);
      const at = action.before === undefined ? -1 : rest.findIndex((t) => t.id === action.before);
      const pinned = action.favorite ? false : (action.pinned ?? tab.pinned);
      const moved = { ...tab, favorite: action.favorite || undefined, pinned: pinned || undefined, home: pinned ? (tab.home ?? tab.url) : undefined, asleep: pinned ? tab.asleep : undefined, folder: pinned ? tab.folder : undefined };
      const tabs = at < 0 ? [...rest, moved] : [...rest.slice(0, at), moved, ...rest.slice(at)];
      return { ...state, tabs };
    }
    case "move": {
      const tab = state.tabs.find((t) => t.id === action.id);
      if (!tab || tab.space === action.space) return state;
      const fromActive = state.active[tab.space] === tab.id;
      const peers = state.tabs.filter((t) => t.space === tab.space && t.id !== tab.id);
      const active = { ...state.active, [action.space]: tab.id };
      if (fromActive) {
        if (peers[0]) active[tab.space] = peers[0].id;
        else delete active[tab.space];
      }
      return {
        ...state,
        tabs: state.tabs.map((t) => (t.id === tab.id ? { ...t, space: action.space } : t)),
        active,
        splits: withoutFromSplits(state.splits, tab.id),
      };
    }
    case "pin":
      return {
        ...state,
        tabs: state.tabs.map((t) =>
          t.id === action.id
            ? { ...t, pinned: action.pinned || undefined, favorite: undefined, home: action.pinned ? t.url : undefined, asleep: undefined, folder: action.pinned ? t.folder : undefined }
            : t,
        ),
      };
    case "favorite":
      return {
        ...state,
        tabs: state.tabs.map((t) => (t.id === action.id ? { ...t, favorite: action.favorite } : t)),
      };
    case "folder.new": {
      const space = action.space ?? state.space;
      const folders = [...state.folders, { id: action.id, space, name: action.name }];
      const next = { ...state, folders };
      return action.tab ? reduce(next, { type: "folder.set", id: action.tab, folder: action.id }) : next;
    }
    case "folder.rename":
      return { ...state, folders: state.folders.map((f) => (f.id === action.id ? { ...f, name: action.name } : f)) };
    case "folder.toggle":
      return { ...state, folders: state.folders.map((f) => (f.id === action.id ? { ...f, collapsed: !f.collapsed || undefined } : f)) };
    case "folder.delete":
      return {
        ...state,
        folders: state.folders.filter((f) => f.id !== action.id),
        tabs: state.tabs.map((t) => (t.folder === action.id ? { ...t, folder: undefined } : t)),
      };
    case "folder.set": {
      const tab = state.tabs.find((t) => t.id === action.id);
      if (!tab) return state;
      const folder = action.folder && state.folders.some((f) => f.id === action.folder && f.space === tab.space) ? action.folder : undefined;
      const tabs = state.tabs.map((t) =>
        t === tab
          ? folder
            ? { ...t, folder, pinned: true, favorite: undefined, home: t.home ?? t.url }
            : { ...t, folder: undefined }
          : t,
      );
      return { ...state, tabs };
    }
    case "archive": {
      const tab = state.tabs.find((t) => t.id === action.id);
      if (!tab || tab.favorite || !tab.url || tab.url.startsWith("melon:")) return state;
      const entry: Archived = { id: tab.id, space: tab.space, url: tab.home ?? tab.url, title: tab.title, icon: tab.icon, at: action.at };
      const archive = [entry, ...state.archive.filter((a) => a.url !== entry.url || a.space !== entry.space)].slice(0, ARCHIVE_LIMIT);
      return reduce({ ...state, archive }, { type: "close", id: tab.id, force: true });
    }
    case "unarchive": {
      const entry = state.archive.find((a) => a.id === action.id);
      if (!entry) return state;
      const opened = reduce({ ...state, archive: state.archive.filter((a) => a !== entry) }, {
        type: "open",
        id: action.tab,
        url: entry.url,
        space: entry.space,
      });
      return { ...opened, tabs: opened.tabs.map((t) => (t.id === action.tab ? { ...t, title: entry.title, icon: entry.icon } : t)) };
    }
    case "remote": {
      const upsert = <T extends { id: string }>(list: readonly T[], incoming: readonly T[], merge: (old: T, next: T) => T) => {
        const known = new Set(list.map((x) => x.id));
        return [...list.map((x) => { const n = incoming.find((i) => i.id === x.id); return n ? merge(x, n) : x; }), ...incoming.filter((i) => !known.has(i.id))];
      };
      let next: TabsState = {
        ...state,
        folders: upsert(state.folders.filter((f) => !action.goneFolders.includes(f.id)), action.folders, (_, n) => n),
        // The local page's own state (icon, last use, whether its page is closed) survives an update from elsewhere.
        tabs: upsert(state.tabs, action.tabs, (old, n) => ({ ...old, ...n, icon: old.icon, seen: old.seen, asleep: n.pinned ? old.asleep : undefined })),
      };
      for (const id of action.goneTabs) next = reduce(next, { type: "close", id, force: true });
      // A split from elsewhere replaces any local one that shares a pane with it; it only keeps the tabs this device has.
      for (const node of action.splits ?? []) {
        const mine = new Set(leaves(node));
        if (leaves(node).every((id) => next.tabs.some((t) => t.id === id))) {
          next = { ...next, splits: [...next.splits.filter((sp) => !leaves(sp).some((id) => mine.has(id))), node] };
        }
      }
      return { ...next, tabs: next.tabs.map((t) => (t.folder && !next.folders.some((f) => f.id === t.folder) ? { ...t, folder: undefined } : t)) };
    }
    case "archive.clear":
      return { ...state, archive: [] };
    case "sweep": {
      const shown = new Set(Object.values(state.active));
      const stale = state.tabs.filter(
        (t) =>
          !t.pinned && !t.favorite && !t.folder && !shown.has(t.id) && !splitOf(state, t.id) && !t.url.startsWith("melon:") &&
          t.seen !== undefined && action.now - t.seen > action.after,
      );
      return stale.reduce((s, t) => reduce(s, { type: "archive", id: t.id, at: action.now }), state);
    }
    case "resize": {
      const shown = onScreen(state);
      if (!shown || "tab" in shown) return state;
      const id = state.active[state.space]!;
      const current = splitOf(state, id)!;
      const next = resizing(current, action.path, action.delta);
      return { ...state, splits: state.splits.map((s) => (s === current ? next : s)) };
    }
    case "unsplit":
      return { ...state, splits: withoutFromSplits(state.splits, action.id) };
    case "split": {
      const tab = state.tabs.find((t) => t.id === action.id);
      const target = state.tabs.find((t) => t.id === action.target);
      if (!tab || !target || tab === target || tab.space !== target.space) return state;
      const splits = withoutFromSplits(state.splits, tab.id);
      const existing = splits.find((s) => leaves(s).includes(target.id));
      const grown = splitInserting(existing ?? leaf(target.id), target.id, tab.id, action.edge);
      return {
        ...state,
        splits: [...splits.filter((s) => s !== existing), grown],
        active: { ...state.active, [tab.space]: tab.id },
      };
    }
  }
}
