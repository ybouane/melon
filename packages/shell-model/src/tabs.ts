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
}

export interface TabsState {
  tabs: readonly Tab[];
  space: string;
  /** The focused tab of each Space. */
  active: Readonly<Record<string, string>>;
  /** Splits; a tab is in at most one, and its Space's. */
  splits: readonly PaneNode[];
}

export type TabsAction =
  | { type: "open"; id: string; url: string; background?: boolean; space?: string }
  | { type: "close"; id: string; force?: boolean }
  | { type: "select"; id: string }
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

export const emptyTabs = (space: string): TabsState => ({ tabs: [], space, active: {}, splits: [] });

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
      const tabs = [...state.tabs, { id: action.id, space, url: action.url, title: "" }];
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
        tabs: tab.asleep ? state.tabs.map((t) => (t === tab ? { ...t, asleep: undefined } : t)) : state.tabs,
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
      const moved = { ...tab, favorite: action.favorite || undefined, pinned: pinned || undefined, home: pinned ? (tab.home ?? tab.url) : undefined, asleep: pinned ? tab.asleep : undefined };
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
            ? { ...t, pinned: action.pinned || undefined, favorite: undefined, home: action.pinned ? t.url : undefined, asleep: undefined }
            : t,
        ),
      };
    case "favorite":
      return {
        ...state,
        tabs: state.tabs.map((t) => (t.id === action.id ? { ...t, favorite: action.favorite } : t)),
      };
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
