/**
 * The tabs of one window: which exist in which Space, what is on screen, and splits. Pure: `reduce` returns the next
 * state, and what the native shell must do follows from comparing the two.
 */
import { fromSaved, flattened, leaf, leaves, removing, resizing, split, splitInserting, transposed, withinLimits, type PaneEdge, type PaneNode, type SavedPane } from "./panes.js";
import { favoritesOf, recordSpace, setEverywhere, shareDefinition } from "./everywhere.js";
import { mergingPositions, orderValues, pinnedChildren, pinnedPlacing, sortedInGroups } from "./order.js";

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
  /** A name given in the sidebar (Rename Tab); shown instead of the page's title. */
  name?: string;
  /** The pane's address bar is hidden (Hide Address Bar). */
  hideHeader?: boolean;
  /** The page another device moved this tab to, while its page here is loaded: opened when the tab is next shown. */
  syncedUrl?: string;
  /** With `syncedUrl`: that page's title, for a tab that is still on screen here (`title` stays the page being read). */
  syncedTitle?: string;
  /** With `syncedUrl`: the tab is on screen, so its page is not moved until it has been off it. */
  held?: boolean;
  /** A Favorite shown in every Space (everywhere.ts): one page per Chrome profile. */
  everywhere?: boolean;
  /** This is another profile's page of the favorite `mirrorOf`; it never syncs. */
  mirrorOf?: string;
  /** The Chrome profile this page of an everywhere favorite belongs to. */
  sharedProfile?: string;
  /** The Space an everywhere favorite's sync record is filed under. */
  filed?: string;
}

/** A named, collapsible group of a Space's pinned tabs. */
export interface Folder {
  id: string;
  space: string;
  name: string;
  collapsed?: boolean;
  /** The folder this one sits in (nested folders); absent: the top of the Pinned section. */
  parent?: string;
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
  /** The name and icon given to splits, by `splitKey` (macOS's SplitLayout name/icon, kept on this device). */
  splitLabels?: Readonly<Record<string, { name?: string; icon?: string }>>;
  /** How folders and tabs mix inside a container of the Pinned section (macOS `pinnedOrder`); unlisted: folders first. */
  pinnedOrder?: readonly string[];
}

export type TabsAction =
  | {
      type: "open";
      id: string;
      url: string;
      background?: boolean;
      space?: string;
      at?: number;
      /** The tab it was opened from (a link): it goes right under it, past tabs opened from that tab already (`siblings`). */
      from?: string;
      siblings?: readonly string[];
    }
  | { type: "close"; id: string; force?: boolean }
  | { type: "select"; id: string; at?: number }
  | { type: "folder.new"; id: string; name: string; tab?: string; space?: string; parent?: string }
  /** Moves a folder into another (or to the top level), before a sibling folder (or last). */
  | { type: "folder.move"; id: string; parent?: string; before?: string }
  /** Names a tab in the sidebar; an empty or absent name gives it back the page's title. */
  | { type: "rename"; id: string; name?: string }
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
  /** Empties the archive, or only a Space's part of it (the Archive panel's Clear). */
  | { type: "archive.clear"; space?: string }
  /** Takes one entry off the archive (the panel row's ✕). */
  | { type: "archive.remove"; id: string }
  /** Archives the tabs left alone for longer than `after` ms. */
  | { type: "sweep"; now: number; after: number }
  /**
   * Changes made on another device: tabs and folders to add or replace (by id), ones deleted there, the synced positions
   * (`orders`, by tab and folder id), the splits their records form, and the tabs their records take out of a split.
   * `loaded` are the tabs with a page now (set by the store).
   */
  | {
      type: "remote";
      tabs: readonly Tab[];
      folders: readonly Folder[];
      goneTabs: readonly string[];
      goneFolders: readonly string[];
      orders?: Readonly<Record<string, number>>;
      splitGroups?: readonly SplitGroup[];
      unsplit?: readonly string[];
      loaded?: readonly string[];
      /** When the changes are taken in (set by the store): a tab that moved elsewhere counts as used now. */
      at?: number;
    }
  /** Moves tabs and folders of the Pinned section into a container (absent: its top level), before an item or last. */
  | { type: "pinned.place"; ids: readonly string[]; container?: string; before?: string }
  | { type: "space"; space: string }
  | { type: "update"; id: string; url?: string; title?: string; icon?: string }
  /** A tab that was on screen when another device moved it is off it now: it shows the synced page's name. */
  | { type: "release"; id: string }
  | { type: "favorite"; id: string; favorite: boolean }
  /** Shows a tab as a Favorite in every Space, or only in the Space it is in. */
  | { type: "everywhere"; id: string; on: boolean }
  | { type: "pin"; id: string; pinned: boolean }
  /** Puts a tab before another (or last when `before` is absent), as a Favorite or not. */
  | { type: "reorder"; id: string; before?: string; favorite: boolean; pinned?: boolean }
  /** Takes a tab to another Space; it leaves any split, and is shown there. */
  | { type: "move"; id: string; space: string }
  | { type: "split"; id: string; target: string; edge: PaneEdge }
  /** Takes a tab out of its split; it stays open. */
  | { type: "unsplit"; id: string }
  | { type: "resize"; path: readonly number[]; delta: number }
  /** Sets where a pinned tab or Favorite returns to (Replace Pinned URL with Current). */
  | { type: "home"; id: string; url: string }
  | { type: "header"; id: string; hidden: boolean }
  /** Turns the split holding `id` a quarter (Convert to Horizontal / Vertical Split View). */
  | { type: "split.transpose"; id: string }
  /** Names (or gives an icon to) the split holding `id`; an empty value takes it away. */
  | { type: "split.label"; id: string; name?: string; icon?: string }
  /** Takes the split holding `id` (or the tab alone) to another Space, keeping its layout, and shows it there. */
  | { type: "split.move"; id: string; space: string }
  /** Adds a split of open tabs of one Space (a duplicated split); tabs already in a split leave it. */
  | { type: "split.add"; node: PaneNode };

/** The tabs another device's records put in one split, and how its split record lays them out. */
export interface SplitGroup {
  members: readonly string[];
  tree?: SavedPane;
}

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

/** Where a tab opened from `from` goes: right under it (the top of the Space's list under a Favorite or Pinned tab, past the rest
 * of its split), after the tabs already opened from it; at the end when it is unknown. */
export function placeOpened<T extends Tab>(tabs: readonly T[], fresh: T, from?: string, siblings: readonly string[] = []): T[] {
  const a = from ? tabs.findIndex((t) => t.id === from && t.space === fresh.space) : -1;
  if (a < 0) return [...tabs, fresh];
  const anchor = tabs[a]!;
  let i = a + 1;
  if (anchor.pinned || anchor.favorite) {
    const top = tabs.findIndex((t) => t.space === anchor.space && !t.pinned && !t.favorite);
    i = top < 0 ? tabs.length : top;
  }
  while (i < tabs.length && siblings.includes(tabs[i]!.id)) i++;
  return [...tabs.slice(0, i), fresh, ...tabs.slice(i)];
}

export function reduce(state: TabsState, action: TabsAction): TabsState {
  switch (action.type) {
    case "open": {
      if (state.tabs.some((t) => t.id === action.id)) return state;
      const space = action.space ?? state.space;
      const fresh = { id: action.id, space, url: action.url, title: "", seen: action.at };
      const tabs = placeOpened(state.tabs, fresh, action.from, action.siblings);
      const takesFocus = !action.background || state.active[space] === undefined;
      return { ...state, tabs, active: takesFocus ? { ...state.active, [space]: action.id } : state.active };
    }
    case "close": {
      const tab = state.tabs.find((t) => t.id === action.id);
      if (!tab) return state;
      // Removing a favorite of every Space removes it from all of them.
      if (tab.everywhere && action.force) {
        const key = tab.mirrorOf ?? tab.id;
        const group = state.tabs.filter((t) => t.id === key || t.mirrorOf === key).map((t) => t.id);
        const plain = { ...state, tabs: state.tabs.map((t) => (group.includes(t.id) ? { ...t, everywhere: undefined, mirrorOf: undefined } : t)) };
        return group.reduce<TabsState>((s, id) => reduce(s, { type: "close", id, force: true }), plain);
      }
      const peers = state.tabs.filter((t) => t.space === tab.space && (!t.asleep || t === tab));
      const index = peers.indexOf(tab);
      // A favorite of every Space is only unloaded: closing it here would take it from every Space.
      const sleeps = (tab.pinned || tab.favorite || tab.everywhere) && !action.force;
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
          ? state.tabs.map((t) => (t === tab ? { ...adoptSynced(t), asleep: true, url: t.home ?? t.syncedUrl ?? t.url } : t))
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
    case "update": {
      const tab = state.tabs.find((t) => t.id === action.id);
      if (!tab) return state;
      const reached = action.url !== undefined && action.url === tab.syncedUrl;
      // A hidden page another device moved on from is stale: what it reports about itself no longer names the tab.
      const stale = !!tab.syncedUrl && !tab.held && !reached;
      // Navigated here meanwhile (the page on screen): this computer's page is the newer one.
      const movedHere = !stale && action.url !== undefined && action.url !== tab.url;
      const next: Tab = {
        ...(reached || movedHere ? { ...tab, syncedUrl: undefined, syncedTitle: undefined, held: undefined } : tab),
        url: stale ? tab.url : (action.url ?? tab.url),
        // A tool's page calls itself "Agent" or "Terminal" while it loads: the tab keeps the name it has until then.
        title: stale || (!movedHere && action.title !== undefined && isToolName(tab.url, action.title) && !isToolName(tab.url, tab.title)) ? tab.title : (action.title ?? tab.title),
        icon: action.icon ?? tab.icon,
      };
      // A page reports itself many times a second while it loads or plays: no change, no new state (and nothing to save).
      if (next.url === tab.url && next.title === tab.title && next.icon === tab.icon && next.syncedUrl === tab.syncedUrl) return state;
      return { ...state, tabs: state.tabs.map((t) => (t === tab ? next : t)) };
    }
    case "release": {
      const tab = state.tabs.find((t) => t.id === action.id);
      if (!tab?.held) return state;
      return { ...state, tabs: state.tabs.map((t) => (t === tab ? { ...t, held: undefined, title: t.syncedTitle || t.title, syncedTitle: undefined } : t)) };
    }
    case "reorder": {
      let tab = state.tabs.find((t) => t.id === action.id);
      if (!tab || action.before === action.id) return state;
      let beforeId = action.before;
      // Favorites of every Space are ordered by their primaries, whichever profile's page was dragged.
      const primaryOf = (id: string) => state.tabs.find((t) => t.id === id)?.mirrorOf ?? id;
      if (action.favorite && tab.everywhere) {
        const primary = primaryOf(tab.id);
        tab = state.tabs.find((t) => t.id === primary) ?? tab;
        beforeId = action.before === undefined ? undefined : primaryOf(action.before);
        if (beforeId === tab.id) return state;
      }
      const rest = state.tabs.filter((t) => t !== tab);
      const at = beforeId === undefined ? -1 : rest.findIndex((t) => t.id === beforeId);
      const pinned = action.favorite ? false : (action.pinned ?? tab.pinned);
      const moved = { ...tab, favorite: action.favorite || undefined, pinned: pinned || undefined, home: pinned || action.favorite ? (tab.home ?? tab.url) : undefined, asleep: pinned ? tab.asleep : undefined, folder: pinned ? tab.folder : undefined };
      const tabs = at < 0 ? [...rest, moved] : [...rest.slice(0, at), moved, ...rest.slice(at)];
      // Its old place among the Pinned section's rows no longer applies.
      return { ...state, tabs, ...(state.pinnedOrder?.includes(tab.id) ? { pinnedOrder: state.pinnedOrder.filter((id) => id !== tab.id) } : {}) };
    }
    case "pinned.place": {
      const first = state.tabs.find((t) => t.id === action.ids[0]) ?? state.folders.find((f) => f.id === action.ids[0]);
      if (!first) return state;
      const space = first.space;
      const container = action.container && state.folders.some((f) => f.id === action.container && f.space === space) ? action.container : undefined;
      let next = state;
      const moved: string[] = [];
      for (const id of action.ids) {
        if (id === action.before) continue;
        if (next.folders.some((f) => f.id === id)) {
          const into = reduce(next, { type: "folder.move", id, parent: container });
          if (into === next) continue;
          next = into;
        } else if (next.tabs.some((t) => t.id === id && t.space === space)) {
          next = reduce(next, { type: "reorder", id, before: action.before, favorite: false, pinned: true });
          next = putInFolder(next, id, container);
        } else continue;
        moved.push(id);
      }
      if (!moved.length) return state;
      const siblings = containerItems(next, space, container);
      return { ...next, pinnedOrder: pinnedPlacing(moved, siblings, action.before, next.pinnedOrder ?? []) };
    }
    case "move": {
      const tab = state.tabs.find((t) => t.id === action.id);
      if (!tab || tab.space === action.space || tab.everywhere) return state;
      const fromActive = state.active[tab.space] === tab.id;
      const peers = state.tabs.filter((t) => t.space === tab.space && t.id !== tab.id);
      const active = { ...state.active, [action.space]: tab.id };
      if (fromActive) {
        if (peers[0]) active[tab.space] = peers[0].id;
        else delete active[tab.space];
      }
      return {
        ...state,
        tabs: state.tabs.map((t) => (t.id === tab.id ? { ...adoptSynced(t), space: action.space } : t)),
        active,
        splits: withoutFromSplits(state.splits, tab.id),
      };
    }
    case "pin": {
      const tab = state.tabs.find((t) => t.id === action.id);
      if (!tab) return state;
      const next = {
        ...state,
        tabs: state.tabs.map((t) =>
          t === tab
            ? { ...t, pinned: action.pinned || undefined, favorite: undefined, home: action.pinned ? (t.home ?? t.url) : undefined, asleep: undefined, folder: action.pinned ? t.folder : undefined }
            : t,
        ),
      };
      // As on macOS (togglePinnedSection): pinned, it goes last in the Pinned section; unpinned, first in Today.
      if (action.pinned) return tab.pinned && !tab.favorite ? next : placedLast(next, tab.space, tab.id, tab.folder);
      const first = next.tabs.find((t) => t.space === tab.space && t.id !== tab.id && !t.pinned && !t.favorite);
      return tab.pinned || tab.favorite ? reduce(next, { type: "reorder", id: tab.id, before: first?.id, favorite: false, pinned: false }) : next;
    }
    case "everywhere":
      return setEverywhere(state, action.id, action.on);
    case "favorite":
      return {
        ...state,
        // A Favorite has its own page to go back to, as a pinned tab has (Arc's pinned URL).
        tabs: state.tabs.map((t) =>
          t.id === action.id
            ? { ...t, favorite: action.favorite, home: action.favorite ? (t.home ?? t.url) : t.pinned ? t.home : undefined }
            : t,
        ),
      };
    case "folder.new": {
      const space = action.space ?? state.space;
      const parent = action.parent && state.folders.some((f) => f.id === action.parent && f.space === space) ? action.parent : undefined;
      const folders = [...state.folders, { id: action.id, space, name: action.name, ...(parent ? { parent } : {}) }];
      const next = { ...state, folders };
      return action.tab && next.tabs.some((t) => t.id === action.tab && t.space === space) ? putInFolder(next, action.tab, action.id) : next;
    }
    case "folder.rename":
      return { ...state, folders: state.folders.map((f) => (f.id === action.id ? { ...f, name: action.name } : f)) };
    case "folder.toggle":
      return { ...state, folders: state.folders.map((f) => (f.id === action.id ? { ...f, collapsed: !f.collapsed || undefined } : f)) };
    case "folder.delete": {
      // What it holds goes with it, as on macOS (deleteFolder): its tabs close and the folders inside it go.
      if (!state.folders.some((f) => f.id === action.id)) return state;
      const doomed = new Set([action.id]);
      for (let grew = true; grew; ) {
        const more = state.folders.filter((f) => f.parent && doomed.has(f.parent) && !doomed.has(f.id));
        grew = more.length > 0;
        for (const f of more) doomed.add(f.id);
      }
      let next = state;
      for (const t of state.tabs) if (t.folder && doomed.has(t.folder)) next = reduce(next, { type: "close", id: t.id, force: true });
      return { ...next, folders: next.folders.filter((f) => !doomed.has(f.id)) };
    }
    case "folder.move": {
      const folder = state.folders.find((f) => f.id === action.id);
      if (!folder || action.before === action.id) return state;
      // Never into itself or a folder inside it.
      for (let p = action.parent; p; p = state.folders.find((f) => f.id === p)?.parent) if (p === folder.id) return state;
      const parent = action.parent && state.folders.some((f) => f.id === action.parent && f.space === folder.space) ? action.parent : undefined;
      const moved: Folder = { ...folder, parent };
      if (!parent) delete moved.parent;
      const rest = state.folders.filter((f) => f !== folder);
      const at = action.before === undefined ? -1 : rest.findIndex((f) => f.id === action.before);
      return { ...state, folders: at < 0 ? [...rest, moved] : [...rest.slice(0, at), moved, ...rest.slice(at)] };
    }
    case "rename": {
      const name = action.name?.trim();
      return shareDefinition({ ...state, tabs: state.tabs.map((t) => (t.id === action.id ? { ...t, name: name || undefined } : t)) }, action.id);
    }
    case "folder.set": {
      // Move to Folder: last in it. Remove from Folder: just after the folder it was in (macOS moveToFolder).
      const tab = state.tabs.find((t) => t.id === action.id);
      if (!tab) return state;
      const old = state.folders.find((f) => f.id === tab.folder);
      const folder = action.folder && state.folders.some((f) => f.id === action.folder && f.space === tab.space) ? action.folder : undefined;
      if (folder) return folder === old?.id ? state : placedLast(putInFolder(state, tab.id, folder), tab.space, tab.id, folder);
      if (!old) return state;
      const parent = state.folders.some((f) => f.id === old.parent) ? old.parent : undefined;
      const next = putInFolder(state, tab.id, parent);
      const line = containerItems(next, tab.space, parent);
      const rest = line.filter((id) => id !== tab.id);
      return { ...next, pinnedOrder: pinnedPlacing([tab.id], line, rest[rest.indexOf(old.id) + 1], next.pinnedOrder ?? []) };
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
    case "remote":
      return applyRemote(state, action);
    case "archive.clear":
      return { ...state, archive: action.space ? state.archive.filter((a) => a.space !== action.space) : [] };
    case "archive.remove":
      return { ...state, archive: state.archive.filter((a) => a.id !== action.id) };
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
    case "home":
      return shareDefinition({ ...state, tabs: state.tabs.map((t) => (t.id === action.id && (t.pinned || t.favorite) ? { ...t, home: action.url } : t)) }, action.id);
    case "split.label": {
      const node = splitOf(state, action.id);
      if (!node) return state;
      const key = splitKey(node);
      const was = state.splitLabels?.[key] ?? {};
      const clean = (v: string | undefined) => (v?.trim() ? v.trim() : undefined);
      const next = {
        name: "name" in action ? clean(action.name) : was.name,
        icon: "icon" in action ? clean(action.icon) : was.icon,
      };
      const labels = { ...state.splitLabels };
      if (next.name || next.icon) labels[key] = next;
      else delete labels[key];
      return { ...state, splitLabels: labels };
    }
    case "split.transpose": {
      const node = splitOf(state, action.id);
      return node ? { ...state, splits: state.splits.map((s) => (s === node ? transposed(node) : s)) } : state;
    }
    case "split.move": {
      const node = splitOf(state, action.id);
      const ids = new Set(node ? leaves(node) : [action.id]);
      const from = state.tabs.find((t) => t.id === action.id)?.space;
      if (!from || from === action.space) return state;
      const active = { ...state.active, [action.space]: action.id };
      if (ids.has(state.active[from] ?? "")) {
        const rest = state.tabs.find((t) => t.space === from && !ids.has(t.id));
        if (rest) active[from] = rest.id;
        else delete active[from];
      }
      return { ...state, active, tabs: state.tabs.map((t) => (ids.has(t.id) ? { ...adoptSynced(t), space: action.space } : t)) };
    }
    case "split.add": {
      const ids = leaves(action.node);
      const tabs = ids.map((id) => state.tabs.find((t) => t.id === id));
      if (ids.length < 2 || tabs.some((t) => !t || t.space !== tabs[0]!.space)) return state;
      let splits = state.splits;
      for (const id of ids) splits = withoutFromSplits(splits, id);
      return { ...state, splits: [...splits, action.node] };
    }
    case "header":
      return shareDefinition({ ...state, tabs: state.tabs.map((t) => (t.id === action.id ? { ...t, hideHeader: action.hidden || undefined } : t)) }, action.id);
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

/**
 * A Space's tabs in the order the sidebar shows them: Favorites, Pinned, then Today. In Pinned each container's folders and
 * tabs mix as `pinnedOrder` ranks them (unranked: folders first), as macOS's `pinnedChildren`. ⌘1…⌘9 and Next/Previous Tab
 * walk this order, as macOS's `visibleTabs`.
 */
export function sidebarOrder(state: TabsState, space = state.space): Tab[] {
  const here = state.tabs.filter((t) => t.space === space);
  const folders = state.folders.filter((f) => f.space === space);
  const ids = new Set(folders.map((f) => f.id));
  const pinned = here.filter((t) => t.pinned && !t.favorite);
  const containerOf = (t: Tab) => (t.folder && ids.has(t.folder) ? t.folder : undefined);
  const parentOf = (f: Folder) => (f.parent && ids.has(f.parent) ? f.parent : undefined);
  const out: Tab[] = [];
  const seen = new Set<string>();
  const byId = new Map(pinned.map((t) => [t.id, t]));
  const walk = (parent: string | undefined, depth: number) => {
    for (const item of pinnedChildren(
      folders.filter((f) => parentOf(f) === parent).map((f) => f.id),
      pinned.filter((t) => containerOf(t) === parent).map((t) => t.id),
      state.pinnedOrder ?? [],
    )) {
      if (item.kind === "tab") out.push(byId.get(item.id)!);
      else if (!seen.has(item.id) && depth <= 24) {
        seen.add(item.id);
        walk(item.id, depth + 1);
      }
    }
  };
  walk(undefined, 0);
  return [...favoritesOf(state, space), ...out, ...here.filter((t) => !t.favorite && !t.pinned)];
}

/** The tab's folder membership alone; a tab in a folder is a pinned one. */
function putInFolder(state: TabsState, id: string, folder: string | undefined): TabsState {
  return {
    ...state,
    tabs: state.tabs.map((t) => (t.id !== id ? t : folder ? { ...t, folder, pinned: true, favorite: undefined, home: t.home ?? t.url } : { ...t, folder: undefined })),
  };
}

/** The pinned order with `id` last in its container. */
const placedLast = (state: TabsState, space: string, id: string, container: string | undefined): TabsState => ({
  ...state,
  pinnedOrder: pinnedPlacing([id], containerItems(state, space, container), undefined, state.pinnedOrder ?? []),
});

/** What a container of a Space's Pinned section shows, folder and tab ids mixed (absent parent: its top level). */
export function containerItems(state: TabsState, space: string, parent?: string): string[] {
  const folders = state.folders.filter((f) => f.space === space);
  const ids = new Set(folders.map((f) => f.id));
  const inside = (p: string | undefined) => (p && ids.has(p) ? p : undefined);
  return pinnedChildren(
    folders.filter((f) => inside(f.parent) === parent).map((f) => f.id),
    state.tabs.filter((t) => t.space === space && t.pinned && !t.favorite && inside(t.folder) === parent).map((t) => t.id),
    state.pinnedOrder ?? [],
  ).map((i) => i.id);
}

/** The sidebar section a tab's row is ordered within (macOS `applySyncedOrder`). */
const tabGroup = (t: Tab) => `${recordSpace(t)}|${t.favorite ? "favorites" : t.folder ? `folder:${t.folder}` : t.pinned ? "pinned" : "today"}`;
const folderGroup = (f: Folder) => `${f.space}|${f.parent ?? ""}`;

/**
 * Synced position values for every tab and folder where it is now, group by group (macOS `localOrders`): agreed values stay
 * wherever they're still in order, rows moved here since get values fitting their new place; only rows with an agreed
 * value get one. A move made here that no snapshot has taken in yet survives another device's change.
 */
export function localOrders(state: TabsState, agreed: (id: string) => number | undefined): Map<string, number> {
  const groups: string[][] = [];
  for (const space of new Set([...state.tabs.map(recordSpace), ...state.folders.map((f) => f.space)])) {
    groups.push(state.tabs.filter((t) => recordSpace(t) === space && t.favorite && !t.mirrorOf).map((t) => t.id));
    const listed = new Set<string>();
    const walk = (parent: string | undefined, depth: number) => {
      const line = containerItems(state, space, parent).filter((id) => !listed.has(id));
      line.forEach((id) => listed.add(id));
      groups.push(line);
      if (depth < 24) for (const id of line) if (state.folders.some((f) => f.id === id)) walk(id, depth + 1);
    };
    walk(undefined, 0);
    groups.push(state.folders.filter((f) => f.space === space && !listed.has(f.id)).map((f) => f.id));
    groups.push(state.tabs.filter((t) => t.space === space && !t.favorite && !listed.has(t.id)).map((t) => t.id));
  }
  const out = new Map<string, number>();
  for (const g of groups)
    for (const [id, v] of orderValues(g, agreed)) if (agreed(id) !== undefined && !out.has(id)) out.set(id, v);
  return out;
}

function applyRemote(state: TabsState, action: Extract<TabsAction, { type: "remote" }>): TabsState {
  const incoming = new Set([...action.tabs.map((t) => t.id), ...action.folders.map((f) => f.id)]);
  const agreed = (id: string) => action.orders?.[id];
  const local = localOrders(state, (id) => (incoming.has(id) ? undefined : agreed(id)));
  const wasTab = new Map(state.tabs.map((t) => [t.id, tabGroup(t)]));
  const wasFolder = new Map(state.folders.map((f) => [f.id, folderGroup(f)]));

  const upsert = <T extends { id: string }>(list: readonly T[], next: readonly T[], merge: (old: T, next: T) => T) => {
    const known = new Set(list.map((x) => x.id));
    const by = new Map(next.map((x) => [x.id, x]));
    return [...list.map((x) => (by.has(x.id) ? merge(x, by.get(x.id)!) : x)), ...next.filter((x) => !known.has(x.id))];
  };
  const shown = onScreen(state);
  const visible = new Set(shown ? leaves(shown) : []);
  const loaded = new Set(action.loaded ?? []);
  const at = action.at;
  let next: TabsState = {
    ...state,
    folders: upsert(state.folders.filter((f) => !action.goneFolders.includes(f.id)), action.folders, (_, n) => n),
    // The local page's own state (icon, last use, whether its page is closed) survives an update from elsewhere. A loaded
    // page isn't moved under anyone: it goes to the synced address when the tab is next shown (macOS updateSyncedTab).
    // Hidden, its tab already says where it will be; on screen, it keeps naming the page being read.
    tabs: upsert(
      state.tabs,
      action.tabs.map((t) => (at === undefined ? t : { ...t, seen: at })),
      (old, n) => {
        const elsewhere = loaded.has(old.id) && !old.asleep && n.url !== old.url;
        const reading = elsewhere && visible.has(old.id);
        const moved = n.url !== old.url;
        const title = n.title || (moved ? "" : old.title);
        return {
          ...old,
          ...n,
          // A favorite of every Space follows the screen here: the record's Space is where it is filed.
          ...((n.everywhere ?? old.everywhere) ? { space: old.space, filed: n.space, everywhere: true } : { everywhere: undefined, filed: undefined }),
          url: elsewhere ? old.url : n.url,
          // An open tool names its own tab; the synced name is for tabs not loaded here.
          title: reading || (loaded.has(old.id) && !old.asleep && !moved && /^melon:/i.test(old.url) && !isToolName(old.url, old.title)) ? old.title : title,
          syncedUrl: elsewhere ? n.url : undefined,
          syncedTitle: reading ? title : undefined,
          held: reading ? true : undefined,
          // Another site's icon would name the wrong page.
          icon: !reading && moved && siteOf(n.url) !== siteOf(old.url) ? undefined : old.icon,
          seen: moved ? (n.seen ?? old.seen) : old.seen,
          hideHeader: old.hideHeader,
          asleep: n.pinned || n.favorite ? old.asleep : undefined,
        };
      },
    ),
  };
  for (const t of action.tabs) next = shareDefinition(next, t.id);
  for (const id of action.goneTabs) next = reduce(next, { type: "close", id, force: true });
  // A folder deleted elsewhere holds nothing here either. A tab whose folder hasn't arrived yet keeps its place in it:
  // it shows at the top of the Pinned section until then.
  if (action.goneFolders.length) next = { ...next, tabs: next.tabs.map((t) => (t.folder && action.goneFolders.includes(t.folder) ? { ...t, folder: undefined } : t)) };

  // Splits: what the records say forms them; a split never spans Spaces.
  const spaceOfTab = new Map(next.tabs.map((t) => [t.id, t.space]));
  let splits = next.splits;
  for (const id of action.unsplit ?? []) splits = withoutFromSplits(splits, id);
  for (const group of action.splitGroups ?? []) {
    const members = group.members.filter((id) => spaceOfTab.has(id));
    if (members.length < 2 || members.some((id) => spaceOfTab.get(id) !== spaceOfTab.get(members[0]!))) continue;
    const saved = group.tree ? fromSaved(group.tree, new Set(members)) : undefined;
    const same = splits.find((s) => leaves(s).length === members.length && members.every((id) => leaves(s).includes(id)));
    const node =
      saved && "children" in saved && leaves(saved).length === members.length ? saved : (same ?? split("horizontal", members.map(leaf)));
    for (const id of members) splits = withoutFromSplits(splits, id);
    splits = [...splits, node];
  }
  splits = splits.filter((s) => new Set(leaves(s).map((id) => spaceOfTab.get(id))).size === 1);
  next = { ...next, splits };

  // A tab taken to another Space elsewhere is no longer what its old Space shows: the next one in its sidebar is.
  const active = { ...next.active };
  for (const [space, id] of Object.entries(next.active)) {
    if (spaceOfTab.get(id) === space) continue;
    const other = sidebarOrder(next, space).find((t) => !t.asleep && !t.pinned && !t.favorite) ?? sidebarOrder(next, space).find((t) => !t.asleep);
    if (other) active[space] = other.id;
    else delete active[space];
  }
  next = { ...next, active };

  const position = (id: string, stayed: boolean) => (incoming.has(id) || !stayed ? agreed(id) : (local.get(id) ?? agreed(id)));
  const tabValues = new Map<string, number>();
  const tabById = new Map(next.tabs.map((t) => [t.id, t]));
  for (const t of next.tabs) {
    const v = position(t.id, wasTab.get(t.id) === tabGroup(t));
    if (v !== undefined) tabValues.set(t.id, v);
  }
  const folderValues = new Map<string, number>();
  const folderById = new Map(next.folders.map((f) => [f.id, f]));
  for (const f of next.folders) {
    const v = position(f.id, wasFolder.get(f.id) === folderGroup(f));
    if (v !== undefined) folderValues.set(f.id, v);
  }
  const tabs = sortedInGroups(next.tabs.map((t) => t.id), (id) => tabGroup(tabById.get(id)!), (id) => tabValues.get(id), (id) => id.toUpperCase());
  const folders = sortedInGroups(next.folders.map((f) => f.id), (id) => folderGroup(folderById.get(id)!), (id) => folderValues.get(id), (id) => id.toUpperCase());
  const positions = new Map([...folderValues, ...tabValues]);
  return {
    ...next,
    tabs: tabs.map((id) => tabById.get(id)!),
    folders: folders.map((id) => folderById.get(id)!),
    pinnedOrder: mergingPositions(positions, next.pinnedOrder ?? []),
  };
}

/** The scheme and host of an address: whose icon a tab wears. */
const siteOf = (url: string) => /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i.exec(url)?.[0] ?? url;

/** A tab with no page yet (a restart, another Space's profile) simply is where another device moved it. */
export const adoptSynced = (t: Tab): Tab =>
  t.syncedUrl ? { ...t, url: t.syncedUrl, title: t.syncedTitle || t.title, syncedUrl: undefined, syncedTitle: undefined, held: undefined } : t;

/**
 * What a window does about pages another device moved: the tabs it held that are off screen now are released, and the
 * loaded pages of those on screen go where they were moved.
 */
export function syncedMoves(state: TabsState): { release: string[]; go: { id: string; url: string }[] } {
  const shown = onScreen(state);
  const visible = new Set(shown ? leaves(shown) : []);
  return {
    release: state.tabs.filter((t) => t.held && !visible.has(t.id)).map((t) => t.id),
    go: state.tabs.filter((t) => t.syncedUrl && !t.held && visible.has(t.id)).map((t) => ({ id: t.id, url: t.syncedUrl! })),
  };
}

/** The tabs a tab moves among with Move Up / Move Down: its section (and folder). */
function sectionOf(state: TabsState, tab: Tab): Tab[] {
  return sidebarOrder(state, tab.space).filter((t) =>
    tab.favorite ? t.favorite : tab.pinned ? t.pinned && !t.favorite && t.folder === tab.folder : !t.favorite && !t.pinned,
  );
}

/** Whether a tab can move up (-1) or down (+1) in its section. */
export function canMoveTab(state: TabsState, id: string, dir: -1 | 1): boolean {
  const tab = state.tabs.find((t) => t.id === id);
  if (!tab) return false;
  const line = sectionOf(state, tab);
  const i = line.findIndex((t) => t.id === id);
  return i + dir >= 0 && i + dir < line.length;
}

/** The reorder that moves a tab one place up or down in its section (macOS's `moveTab(_:by:)`), or none at an edge. */
export function moveTabAction(state: TabsState, id: string, dir: -1 | 1): TabsAction | undefined {
  const tab = state.tabs.find((t) => t.id === id);
  if (!tab || !canMoveTab(state, id, dir)) return undefined;
  const line = sectionOf(state, tab);
  const i = line.findIndex((t) => t.id === id);
  // Up: before the neighbour above. Down: before the one past the neighbour below, or after the section's last tab.
  const before = dir < 0 ? line[i - 1]!.id : line[i + 2]?.id;
  if (tab.pinned && !tab.favorite) return { type: "pinned.place", ids: [id], container: tab.folder, before };
  if (before !== undefined) return { type: "reorder", id, before, favorite: !!tab.favorite, pinned: !!tab.pinned };
  // Past the section's end: before whatever follows the last one in the whole list, else last.
  const last = line[line.length - 1]!;
  const all = state.tabs;
  const after = all[all.findIndex((t) => t.id === last.id) + 1];
  return { type: "reorder", id, before: after?.id, favorite: !!tab.favorite, pinned: !!tab.pinned };
}

/** A pinned tab or Favorite that has browsed away from the page it returns to. */
export const isAwayFromHome = (tab: Tab) => !!(tab.pinned || tab.favorite) && !!tab.home && tab.home !== tab.url;

/** The split a tab is in, if any. */
export const splitHolding = (state: TabsState, id: string) => splitOf(state, id);

/** A split's lasting key: its lowest tab id (how sync names a split too). */
export const splitKey = (node: PaneNode) => [...leaves(node)].sort()[0]!;

/** The name and icon the person gave the split holding `id`, if any. */
export function splitLabel(state: TabsState, id: string): { name?: string; icon?: string } | undefined {
  const node = splitOf(state, id);
  return node ? state.splitLabels?.[splitKey(node)] : undefined;
}

/** Whether a new pane fits on that side of `id` (at most 4 panes on an axis, 3 levels deep), as macOS's canSplitPane. */
export function canSplitPane(state: TabsState, id: string, edge: PaneEdge): boolean {
  const grown = splitInserting(splitOf(state, id) ?? leaf(id), id, "\u0000new", edge);
  return withinLimits(flattened(grown));
}

// In every language Melon speaks: after the language changes, a tab still carries the name it was given in the last one.
const TOOL_NAMES = new Set(["Git", "Melon", "Terminal", "Agent", "Editor", "Files", "Notes", "Tasks", "Search", "Activity", "Screenshot", "Recording", "New Tab", "Éditeur", "Fichiers", "Tâches", "Rechercher", "Activité", "Capture d’écran", "Enregistrement", "Nouvel onglet", "Agente", "Archivos", "Notas", "Tareas", "Buscar", "Actividad", "Captura de pantalla", "Grabando", "Nueva pestaña", "Arquivos", "Tarefas", "Pesquisar", "Atividade", "Captura de tela", "Gravação", "Nova Aba", "Dateien", "Notizen", "Aufgaben", "Suchen", "Aktivität", "Bildschirmfoto", "Aufnahme", "Neuer Tab", "Терминал", "Агент", "Редактор", "Файлы", "Заметки", "Задачи", "Поиск", "Активность", "Снимок экрана", "Идет запись", "Новая вкладка", "终端", "智能体", "编辑器", "文件", "笔记", "任务", "搜索", "活动", "截屏", "录制内容", "新建标签页", "ターミナル", "エージェント", "エディタ", "ファイル", "メモ", "タスク", "検索", "アクティビティ", "スクリーンショット", "録画中", "新しいタブ", "الطرفية", "الوكيل", "المحرر", "الملفات", "الملاحظات", "المهام", "بحث", "النشاط", "لقطة شاشة", "جارٍ التسجيل", "علامة تبويب جديدة"]);

/** Whether a tool tab's title is only the tool's own name (or nothing, or the page's address before it has a title), rather than its session's. */
export function isToolName(url: string, title: string): boolean {
  return /^melon:/i.test(url) && (!title || TOOL_NAMES.has(title) || title.startsWith("Agent · ") || /^melon:\/\//i.test(title));
}
