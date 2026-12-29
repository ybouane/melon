import type { PageState } from "@melon/bridge";
import { containerItems, isAwayFromHome, leaves, NO_SELECTION, onScreen, prune, select, selectedInOrder, splitHolding, splitLabel, type Folder, type Selection, type Tab, type TabsAction, type TabsState, favoritesOf } from "@melon/shell-model";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { AgentBadgeView, badgeForRun, EMPTY as EMPTY_BADGE, merge as mergeBadges, runOf, useAgentBadges } from "./agentBadges.js";
import { Favicon, Icon } from "./icons.js";
import type { MenuEntry } from "./menu.js";
import { favoriteMenu, folderMenu as folderMenuOf, newSpaceMenu, selectionMenu, sidebarMenu, spaceMenu, splitMenu, tabMenu, type MenuContext } from "./menus/contextMenus.js";
import { DropBar, DropMark, DropSplit, DropZone, useDropStore } from "./dropStore.js";
import { useSetting } from "./settings.js";
import type { Space } from "./spaces.js";
import { SplitGroupBody } from "./SplitGroup.js";
import { SpaceSwitcher } from "./SpaceSwitcher.js";
import { IS_PRIVATE, PRIVATE_FOOTNOTE } from "./windowRole.js";
import { crossFadeBackground, reduceMotion, slideSpace, useGridMotion, useListMotion, usePillSlide } from "./sidebarMotion.js";
import { Toolbar } from "./Toolbar.js";
import { RemotePill } from "./RemotePill.js";
import type { SpaceConnection } from "./remoteStatus.js";
import { isStartURL, isToolURL, toolFor } from "./tools.js";
import { titleOf } from "./menus/commands.js";
import { imageIconURL } from "./spaceIcons.js";
import "./sidebar-looks.css";
import "./sidebar.css";
import { t as tr } from "@melon/i18n";
import { isRTL } from "./direction.js";

interface Props {
  /** The sidebar's blank space acts on the window as its title bar does. */
  windowCommand(type: "window.startDrag" | "window.toggleMaximize"): void;
  /** Where the back/forward buttons, address and extensions go: the toolbar over the page. */
  slot?: HTMLElement | null;
  addressBar?: "top" | "sidebar";
  /** The sidebar is hidden but still owns the toolbar. */
  hidden?: boolean;
  /** Only the Spaces column shows; the window owns the toolbar, as with the sidebar hidden. */
  railOnly?: boolean;
  /** Hidden, but floating in over the page while the pointer is on it (MainWindowController.swift:2342-2398). */
  floating?: boolean;
  /** Only the Spaces column is docked: the floating sidebar widens out of it instead of sliding in. */
  grows?: boolean;
  /** The floating sidebar's own menu and hide-sidebar buttons (the window's stay where they are, hidden under it). */
  floatButtons?: ReactNode;
  unfloat?(): void;
  tabs: TabsState;
  spaces: readonly Space[];
  space?: Space;
  connection?: SpaceConnection | null;
  setConnected(on: boolean): void;
  /** The version of an update that is ready to install. */
  update?: string;
  restartToUpdate(): void;
  /** At the sidebar's foot, in the Mac's order (SidebarView.swift:213-216): the Core's state, then (after the player)
   * the cloud's notice, then in the Space bar the crash notice above the update row. */
  coreBanner?: React.ReactNode;
  cloudNotice?: React.ReactNode;
  crashNotice?: React.ReactNode;
  newSpace(): void;
  editSpace(id: string): void;
  /** Renames a Space (double-click its name in the sidebar). */
  renameSpace?(id: string, name: string): void;
  /** Saves the order the Space switcher was dragged into. */
  reorderSpaces?(ids: string[]): void;
  /** Loads a URL in a tab (a pinned tab back to its pinned page). */
  goTo?(id: string, url: string): void;
  openSettings(): void;
  hideSidebar(): void;
  page?: Partial<PageState>;
  pages: Record<string, Partial<PageState>>;
  mute(id: string, muted: boolean): void;
  media(id: string, action: "play" | "pause" | "next" | "previous" | "pip"): void;
  showArchive(): void;
  dragging(on: boolean): void;
  extensions: readonly { id: string; name: string; icon: string }[];
  runExtension(id: string, at: DOMRect): void;
  extensionMenu?(id: string, e: React.MouseEvent<HTMLElement>): void;
  openExtensions(): void;
  showControls(): void;
  dispatch(action: TabsAction | { type: "reopen" }): void;
  reload(id: string): void;
  devtools(id: string): void;
  newTab(): void;
  editAddress(): void;
  navigate(type: "page.back" | "page.forward" | "page.reload" | "page.stop"): void;
  split(): void;
  menu(at: { clientX: number; clientY: number }, entries: MenuEntry[]): void;
  /** What the context menus run (menus/contextMenus.ts); the sidebar adds its own rename and new-folder rows. */
  menus: MenuContext;
  /** Filled in by the sidebar: opens a tab's menu as its row does (a right-click on its pane header). */
  tabMenuRef?: { current: ((id: string, e: React.MouseEvent) => void) | null };
  /** Brings a hidden sidebar into view, for a menu row that is typed into it (Rename…). */
  reveal?(): void;
}

/** An address's site. Short of room, a web host is cut from its start, so the end of the domain (who the page is) stays;
 *  anything else (a `data:` address) is cut from its end. */
export function AddressSite({ site, url }: { site: string; url: string }) {
  return /^https?:/i.test(url) ? <span className="site host"><bdi dir="ltr">{site}</bdi></span> : <span className="site">{site}</span>;
}

/** The host in full colour, the path dimmed, like the macOS address bar. */
export function AddressText({ url }: { url: string }) {
  // A site's root reads as the bare host, as on macOS.
  const rest = url.replace(/^https?:\/\/(www\.)?/, "").replace(/^([^/?#]+)\/$/, "$1");
  const i = rest.search(/[/?#]/);
  return (
    <span className="address-parts">
      <AddressSite site={i < 0 ? rest : rest.slice(0, i)} url={url} />
      {i >= 0 && <span className="path">{rest.slice(i)}</span>}
    </span>
  );
}

/** A tool's address is never shown; a tab named in the sidebar shows its name. */
const label = (tab: Tab) => (!tab.name && !tab.title && isStartURL(tab.url) ? tr("New Tab") : titleOf(tab));

/** What a tab shows when the pointer rests on it: its name, and where it is. */
const hover = (tab: Tab) => (isToolURL(tab.url) || isStartURL(tab.url) ? label(tab) : `${label(tab)}\n${tab.url}`);

/** A tab's icon; an agents tab's carries its run's badge (Favicon's showsAgentBadge, off in a split's mini-map cells). */
function TabIcon({ tab, size = 16, badge = true }: { tab: Tab; size?: number; badge?: boolean }) {
  const tool = toolFor(tab.url);
  const icon = tool ? <Icon name={tool.icon} size={size} /> : <Favicon src={tab.icon} size={size} />;
  const run = badge ? runOf(tab.url) : undefined;
  if (!run) return icon;
  const b = Math.max(8, size * 0.5);
  return (
    <span className="tab-icon-badged" style={{ width: size, height: size }}>
      {icon}
      <AgentBadgeView badge={badgeForRun(run)} size={b} style={{ top: -size * 0.25, right: -size * 0.25 }} />
    </span>
  );
}

/** A split's agents together (SplitCardView.agentBadge): its mini-map cells are too small to carry one each. */
function splitBadge(group: readonly Tab[]) {
  let b = EMPTY_BADGE;
  for (const t of group) {
    const run = runOf(t.url);
    if (run) b = mergeBadges(b, badgeForRun(run));
  }
  return b;
}

// What is being dragged: set when a drag starts in the sidebar (a drop can't read the drag's data until it lands).
type Dragged = { kind: "tab"; id: string } | { kind: "tabs"; ids: string[] } | { kind: "folder"; id: string };
let dragged: Dragged | null = null;
const TAB_TYPE = "text/melon-tab";
const FOLDER_TYPE = "text/melon-folder";

/** A file, link, text or image dragged in from elsewhere: a row it rests on for a second shows its tab, so it can be
 * dropped into that page (SidebarView.swift TabDropDelegate.springTypes, SpringLoad). */
let springTimer: { id: string; t: number } | null = null;
const isOutsideDrag = (e: React.DragEvent) => {
  const types = e.dataTransfer.types;
  return !dragged && !types.includes(TAB_TYPE) && !types.includes(FOLDER_TYPE) && [tr("Files"), "text/uri-list", "text/plain", "text/html"].some((t) => types.includes(t));
};
const disarmSpring = (id?: string) => {
  if (springTimer && (!id || springTimer.id === id)) {
    clearTimeout(springTimer.t);
    springTimer = null;
  }
};
const armSpring = (id: string, run: () => void) => {
  if (springTimer?.id === id) return;
  disarmSpring();
  springTimer = { id, t: window.setTimeout(() => ((springTimer = null), run()), 1000) };
};

if (typeof window !== "undefined") for (const t of ["drop", "dragend"]) window.addEventListener(t, () => disarmSpring(), true);

export type Zone = "before" | "after" | "middle";
/** The top and bottom 30% of a row put the drop before or after it; the band between splits or goes into a folder. */
function zoneAt(e: React.DragEvent, hasMiddle: boolean): Zone {
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  const y = e.clientY - r.top;
  if (!hasMiddle) return y < r.height / 2 ? "before" : "after";
  if (y < r.height * 0.3) return "before";
  if (y > r.height * 0.7) return "after";
  return "middle";
}

/** One line of the Pinned section: a folder, or a tab, at its nesting depth. */
type Line = { kind: "folder"; folder: Folder; depth: number } | { kind: "tab"; tab: Tab; depth: number };

/** The sidebar width macOS remembers (MainWindowController.swift:1156-1160,1235-1260). */
const WIDTH_KEY = "melon.sidebarWidth";
const MIN_W = 210;
const MAX_W = 320;
const readWidth = () => {
  const w = Number(localStorage.getItem(WIDTH_KEY));
  return w >= MIN_W && w <= MAX_W ? w : 240;
};

/** The floating sidebar's two ends when it widens out of the Spaces column: the column's width, and all of it. */
const columnOnly = (el: HTMLElement) => {
  const column = el.querySelector<HTMLElement>(".sw-rail");
  if (isRTL()) return { clipPath: `inset(0 0 0 ${column ? column.offsetLeft : 0}px round 12px 0 0 12px)` };
  return { clipPath: `inset(0 ${column ? el.offsetWidth - column.offsetLeft - column.offsetWidth : 0}px 0 0 round 0 12px 12px 0)` };
};
const wholeSidebar = () => ({ clipPath: isRTL() ? "inset(0 0 0 0px round 12px 0 0 12px)" : "inset(0 0px 0 0 round 0 12px 12px 0)" });
/** Off the window by the side the sidebar is on. */
const offSide = () => ({ transform: `translateX(${isRTL() ? 100 : -100}%)` });

/** The macOS sidebar's layout: controls, address, Favorites, the Space, Pinned, New Tab, Today, Spaces. */
export function Sidebar(props: Props) {
  const { tabs, space, dispatch } = props;
  const splitStyle = useSetting("splitTabs");
  const orbs = useSetting("spaceSwitcher") === "orbs";
  const rail = useSetting("spaceSwitcherPosition") === "left" && !IS_PRIVATE;
  useAgentBadges();
  const [inner, setInner] = useState<HTMLElement | null>(null);
  const activeId = tabs.active[tabs.space];
  const here = tabs.tabs.filter((t) => t.space === tabs.space);
  const favorites = favoritesOf(tabs);
  const pinned = here.filter((t) => t.pinned && !t.favorite);

  // MARK: Width (drag the sidebar's edge, 210…320, remembered)
  const [width, setWidth] = useState(readWidth);
  useLayoutEffect(() => {
    document.documentElement.style.setProperty("--sidebar-w", `${width}px`);
  }, [width]);
  const resize = (e: React.PointerEvent) => {
    e.preventDefault();
    const start = e.clientX;
    const from = width;
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    // The edge follows the pointer: no hide/show animation on the columns meanwhile.
    document.documentElement.classList.add("sb-resizing");
    let now = from;
    const move = (m: PointerEvent) => {
      now = Math.round(Math.min(MAX_W, Math.max(MIN_W, from + (isRTL() ? start - m.clientX : m.clientX - start))));
      setWidth(now);
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      document.documentElement.classList.remove("sb-resizing");
      localStorage.setItem(WIDTH_KEY, String(now));
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  };

  // MARK: Drag and drop
  const drops = useDropStore();
  const setOver = drops.set;
  const [dragging, setDragging] = useState(false);
  const [favOver, setFavOver] = useState(false);
  // A Favorite dragged over the grid: the order the grid previews, the dragged tile taking each tile's place it passes
  // (FavoritesOrder.swift FavoritesReorder / liveMove); null when no reorder is shown.
  const [favPreview, setFavPreview] = useState<string[] | null>(null);
  const favGrid = useRef<HTMLDivElement>(null);
  // The row that started a drag may be gone (or moved) when it ends, so the end is watched on the window.
  useEffect(() => {
    const end = () => {
      dragged = null;
      setDragging(false);
      setOver(null);
      setFavOver(false);
      props.dragging(false);
    };
    window.addEventListener("dragend", end);
    window.addEventListener("drop", end);
    return () => {
      window.removeEventListener("dragend", end);
      window.removeEventListener("drop", end);
    };
  }, [props.dragging]);
  const begin = (what: Dragged, e: React.DragEvent, preview?: string) => {
    dragged = what;
    if (what.kind === "folder") e.dataTransfer.setData(FOLDER_TYPE, what.id);
    else e.dataTransfer.setData(TAB_TYPE, what.kind === "tab" ? what.id : what.ids[0]!);
    if (preview) e.dataTransfer.setData("text/plain", preview);
    e.dataTransfer.effectAllowed = "move";
    setDragging(true);
    // The pages sit above the UI; the UI comes forward so its edges can take the drop.
    setTimeout(() => props.dragging(true));
  };

  // MARK: Selection of several tabs (Ctrl-click, Shift-click; Esc ends it)
  const [picks, setPicks] = useState<Selection>(NO_SELECTION);
  const selection = picks.ids;
  const clearSelection = () => setPicks((p) => (p.ids.size ? NO_SELECTION : p));
  useEffect(() => setPicks(NO_SELECTION), [tabs.space]);
  useEffect(() => {
    if (!selection.size) return;
    const key = (e: KeyboardEvent) => e.key === "Escape" && setPicks(NO_SELECTION);
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [selection.size]);

  const drag = (id: string) => ({
    draggable: true,
    onDragStart: (e: React.DragEvent) => {
      // A selected row drags the whole selection; any other row drags itself (and drops the selection, as Finder).
      if (selection.has(id) && selection.size > 1) begin({ kind: "tabs", ids: order.filter((t) => selection.has(t)) }, e);
      else {
        clearSelection();
        begin({ kind: "tab", id }, e);
      }
    },
    onDragEnd: () => {
      dragged = null;
      setFavPreview(null);
      setDragging(false);
      props.dragging(false);
    },
  });
  const favShown = favPreview
    ? [...favPreview.flatMap((id) => favorites.filter((t) => t.id === id)), ...favorites.filter((t) => !favPreview.includes(t.id))]
    : favorites;
  useGridMotion(favGrid, favShown.map((t) => t.id).join(" "), !favPreview);
  /** The Favorite being dragged over the grid, when it is one (a reorder previews live). */
  const draggedFavorite = () => (dragged?.kind === "tab" && favorites.some((t) => t.id === (dragged as { id: string }).id) ? (dragged as { id: string }).id : undefined);
  /** The tabs a drop moves. */
  const movingIds = (): string[] => (!dragged ? [] : dragged.kind === "tabs" ? dragged.ids : dragged.kind === "tab" ? [dragged.id] : []);
  const accepts = (e: React.DragEvent) => !!dragged || e.dataTransfer.types.includes(TAB_TYPE);

  const folders = tabs.folders.filter((f) => f.space === tabs.space);
  const folderIds = new Set(folders.map((f) => f.id));
  const [renaming, setRenaming] = useState<string | null>(null);
  const newFolder = (tab?: string, parent?: string) => {
    const id = crypto.randomUUID();
    dispatch({ type: "folder.new", id, name: tr("New Folder"), tab, parent });
    setRenaming(id);
  };
  const folderMenu = (id: string) => (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    props.menu(e, folderMenuOf(menus, id));
  };

  // MARK: Rename a tab (click the active row again, or Rename…)
  const [renamingTab, setRenamingTab] = useState<string | null>(null);
  const startRename = (id: string) => {
    if (props.hidden || props.railOnly) props.reveal?.();
    setRenamingTab(id);
  };
  /**
   * A row reachable with the keyboard (a11yKeyboard): Tab moves to it, Enter and Space do what a click does, Up and Down
   * (where given) go to the neighbouring tab. Keys typed in the row's own buttons and rename field stay theirs.
   */
  const rowKeys = (activate: () => void, arrow?: (d: -1 | 1) => void) => ({
    role: "button",
    tabIndex: 0,
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.target !== e.currentTarget || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "Enter" || e.key === " ") activate();
      else if (arrow && (e.key === "ArrowUp" || e.key === "ArrowDown")) arrow(e.key === "ArrowUp" ? -1 : 1);
      else return;
      e.preventDefault();
    },
  });
  // A split's name or icon being typed in its header (Rename… / Change Icon…, SidebarView.swift:1089-1120).
  const [splitEdit, setSplitEdit] = useState<{ member: string; what: "name" | "icon" } | null>(null);
  const activeSince = useRef(0);
  useEffect(() => {
    activeSince.current = Date.now();
  }, [activeId]);

  // The now-playing card (macOS MediaController): the tab that played sound last, while it is off screen and not in
  // Picture in Picture. ✕ pauses and hides it until it (or another tab) plays again.
  const [media, setMedia] = useState<string | null>(null);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  useEffect(() => {
    const playing = Object.entries(props.pages).find(([, p]) => p.audible);
    if (!playing) return;
    if (playing[0] !== media || (dismissedAt !== null && Date.now() - dismissedAt > 3000)) setDismissedAt(null);
    setMedia(playing[0]);
  }, [props.pages]);
  const shownNow = new Set(onScreen(tabs) ? leaves(onScreen(tabs)!) : []);
  const mediaState = media ? props.pages[media] : undefined;
  const session = mediaState?.media ?? undefined;
  const playing = session?.playing ?? !!mediaState?.audible;
  const mediaTab = media && dismissedAt === null && !session?.pip && !shownNow.has(media) ? tabs.tabs.find((t) => t.id === media && !t.asleep) : undefined;

  const openMenu = (tab: Tab) => (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    // A row in the selection: its menu acts on every selected tab.
    if (selection.has(tab.id)) return props.menu(e, selectionMenu(menus, selectedInOrder(picks, units), clearSelection));
    props.menu(e, splitHolding(tabs, tab.id) ? splitMenu(menus, tab.id) : tab.favorite ? favoriteMenu(menus, tab) : tabMenu(menus, tab));
  };

  if (props.tabMenuRef)
    props.tabMenuRef.current = (id, e) => {
      const tab = tabs.tabs.find((t) => t.id === id);
      if (tab) openMenu(tab)(e);
    };

  // Camera / microphone / screen in use: a small red icon that stays under the pointer (SidebarView.swift:2525-2531).
  const capture = (id: string) => {
    const c = props.pages[id]?.capturing;
    if (!c || !(c.camera || c.microphone || c.screen)) return null;
    const what = [c.camera && "camera", c.microphone && "microphone", c.screen && "screen"].filter(Boolean).join(", ");
    return (
      <span className="sb-capture" title={tr("{what} in use", { what })} aria-label={tr("{what} in use", { what })}>
        <Icon name={c.screen ? "record.circle" : c.camera ? "video.fill" : "mic.fill"} size={9} />
      </span>
    );
  };

  const sound = (id: string) => {
    const state = props.pages[id];
    if (!state?.audible && !state?.muted) return null;
    return (
      <button
        aria-label={state.muted ? tr("Unmute tab") : tr("Mute tab")}
        title={state.muted ? tr("Unmute") : tr("Mute")}
        className="sound"
        onClick={(e) => {
          e.stopPropagation();
          props.mute(id, !state.muted);
        }}
      >
        <Icon name={state.muted ? "speaker.slash.fill" : "speaker.wave.2.fill"} size={11} />
      </button>
    );
  };

  // MARK: The lines, as macOS lays them out

  // The Pinned section: each container's folders and tabs in their shared order; an open folder's contents right under it,
  // a level in.
  const containerOf = (t: Tab) => (t.folder && folderIds.has(t.folder) ? t.folder : undefined);
  const parentOf = (f: Folder) => (f.parent && folderIds.has(f.parent) ? f.parent : undefined);
  const lines: Line[] = [];
  const addLines = (parent: string | undefined, depth: number) => {
    for (const id of containerItems(tabs, tabs.space, parent)) {
      const folder = folders.find((f) => f.id === id);
      const tab = folder ? undefined : pinned.find((t) => t.id === id);
      if (folder) {
        lines.push({ kind: "folder", folder, depth });
        if (!folder.collapsed && depth < 24) addLines(folder.id, depth + 1);
      } else if (tab) lines.push({ kind: "tab", tab, depth });
    }
  };
  addLines(undefined, 0);

  // Today: a split shows as one row, as on macOS.
  const rows: Tab[][] = [];
  const placed = new Set<string>();
  for (const tab of here) {
    if (tab.favorite || tab.pinned || placed.has(tab.id)) continue;
    const split = tabs.splits.find((s) => leaves(s).includes(tab.id));
    const group = split ? leaves(split).flatMap((id) => here.find((t) => t.id === id) ?? []) : [tab];
    group.forEach((t) => placed.add(t.id));
    rows.push(group);
  }
  /** The rows top to bottom (a split is one), for Shift-click ranges and dragging a selection in order. */
  const units: string[][] = [...lines.flatMap((l) => (l.kind === "tab" ? [[l.tab.id]] : [])), ...rows.map((group) => group.map((t) => t.id))];
  const order = units.flat();
  // Tabs that are no longer rows (closed, moved away, folded) leave the selection.
  const shownRows = order.join(" ");
  useEffect(() => setPicks((p) => prune(p, units, activeId)), [shownRows]);

  /** Up and Down on a Today row: the row above or below comes to the front and takes the keyboard (selectNeighbor). */
  const selectNeighbor = (id: string, d: -1 | 1) => {
    const today = rows.map((group) => group.map((t) => t.id));
    const next = today[today.findIndex((u) => u.includes(id)) + d]?.[0];
    if (!next) return;
    dispatch({ type: "select", id: next });
    const key = today.find((u) => u.includes(next))!;
    requestAnimationFrame(() => list.current?.querySelector<HTMLElement>(`[data-motion="${key.length > 1 ? "s" : ""}${key[0]}"]`)?.focus());
  };

  /** A Ctrl- or Shift-click changes the selection and returns true (the row isn't opened); a plain click clears it. */
  const click = (id: string, e: React.MouseEvent): boolean => {
    const kind = e.shiftKey ? "range" : e.ctrlKey || e.metaKey ? "toggle" : null;
    if (!kind) {
      clearSelection();
      return false;
    }
    setPicks((p) => select(p, id, kind, units, activeId));
    return true;
  };

  // MARK: Drops
  /**
   * Tabs dropped somewhere else than their split leave it (a pane's icon drags just that tab; a whole split dragged as one
   * keeps its panes together). The list order alone never changes a split, so without this the drop did nothing.
   */
  const detach = (ids: readonly string[]) => {
    for (const id of ids) {
      const split = tabs.splits.find((s) => leaves(s).includes(id));
      if (split && !leaves(split).every((leaf) => ids.includes(leaf))) dispatch({ type: "unsplit", id });
    }
  };
  const place = (ids: readonly string[], container: string | undefined, before: string | undefined) => {
    detach(ids);
    dispatch({ type: "pinned.place", ids, container, before });
  };
  /** A tab dropped on a row to split with it. A Favorite comes down from Favorites first, to where that row is. */
  const splitWith = (id: string, target: string, edge: "left" | "right", comes: () => void) => {
    if (tabs.tabs.find((t) => t.id === id)?.favorite) comes();
    dispatch({ type: "split", id, target, edge });
  };
  /** What follows `id` in its container's line, leaving out the ones moving (for a drop after it), if anything. */
  const itemAfter = (id: string, container: string | undefined, moving: readonly string[]) => {
    const line = containerItems(tabs, tabs.space, container).filter((x) => x === id || !moving.includes(x));
    const i = line.indexOf(id);
    return i >= 0 ? line[i + 1] : undefined;
  };

  /** What a Pinned-section line does with drops (SidebarView.swift:567-634). */
  const lineDrop = (line: Line) => {
    const key = line.kind === "tab" ? `t${line.tab.id}` : `f${line.folder.id}`;
    const isFolder = line.kind === "folder";
    const open =
      line.kind === "folder" && !line.folder.collapsed && (folders.some((f) => parentOf(f) === line.folder.id) || pinned.some((t) => containerOf(t) === line.folder.id));
    const container = line.kind === "tab" ? containerOf(line.tab) : parentOf(line.folder);
    const middleFor = (): boolean => {
      if (line.kind === "folder") return !open;
      return !dragged || (dragged.kind === "tab" && dragged.id !== line.tab.id);
    };
    const allowed = () => {
      if (!dragged) return true;
      if (dragged.kind === "folder") {
        // A folder can't go inside itself or anything in it.
        for (let p: string | undefined = line.kind === "folder" ? line.folder.id : container; p; p = folders.find((f) => f.id === p)?.parent)
          if (p === dragged.id) return false;
        return true;
      }
      if (dragged.kind === "tabs") return line.kind === "folder" || !dragged.ids.includes(line.tab.id);
      return line.kind === "folder" || dragged.id !== line.tab.id;
    };
    const zoneOf = (e: React.DragEvent) => zoneAt(e, middleFor());
    return {
      onDragOver: (e: React.DragEvent) => {
        if (line.kind === "tab" && isOutsideDrag(e)) return armSpring(line.tab.id, () => dispatch({ type: "select", id: (line as { tab: Tab }).tab.id }));
        if (!accepts(e) || !allowed()) return;
        e.preventDefault();
        e.stopPropagation();
        const zone = zoneOf(e);
        const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
        const leading = (e.clientX - r.left < r.width / 2) !== isRTL();
        const next = { key, zone: zone === "middle" ? (isFolder ? ("into" as const) : zone) : zone, depth: zone === "after" && open ? line.depth + 1 : line.depth, leading };
        setOver((now) => (now && now.key === next.key && now.zone === next.zone && now.depth === next.depth && now.leading === next.leading ? now : next));
      },
      onDragLeave: (e: React.DragEvent) => {
        if ((e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) return;
        disarmSpring();
        setOver((now) => (now?.key === key ? null : now));
      },
      onDrop: (e: React.DragEvent) => {
        if (!dragged && !e.dataTransfer.getData(TAB_TYPE)) return;
        e.preventDefault();
        e.stopPropagation();
        const zone = zoneOf(e);
        const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
        const leading = (e.clientX - r.left < r.width / 2) !== isRTL();
        setOver(null);
        const d: Dragged = dragged ?? { kind: "tab", id: e.dataTransfer.getData(TAB_TYPE) };
        dragged = null;
        const ids = d.kind === "tabs" ? d.ids : [d.id];
        const own = line.kind === "tab" ? line.tab.id : line.folder.id;
        if (line.kind === "tab" && zone === "middle" && d.kind === "tab") splitWith(d.id, line.tab.id, leading ? "left" : "right", () => place([d.id], container, own));
        else if (line.kind === "folder" && zone === "middle") place(ids, line.folder.id, undefined);
        else if (zone === "before") place(ids, container, own);
        // Below an open folder's row: first inside it.
        else if (line.kind === "folder" && open) place(ids, line.folder.id, containerItems(tabs, tabs.space, line.folder.id).find((x) => !ids.includes(x)));
        else place(ids, container, itemAfter(own, container, ids));
      },
    };
  };

  /** What a Today row does with drops (SidebarView.swift:637-658). */
  const todayDrop = (lead: Tab, splits: boolean, next?: string) => {
    const key = `r${lead.id}`;
    const middle = () => splits && (!dragged || (dragged.kind === "tab" && dragged.id !== lead.id));
    return {
      onDragOver: (e: React.DragEvent) => {
        if (isOutsideDrag(e)) return armSpring(lead.id, () => dispatch({ type: "select", id: lead.id }));
        if (!accepts(e) || dragged?.kind === "folder" || (dragged?.kind === "tabs" && dragged.ids.includes(lead.id))) return;
        if (dragged?.kind === "tab" && dragged.id === lead.id) return;
        e.preventDefault();
        e.stopPropagation();
        const zone = zoneAt(e, middle());
        const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
        const n = { key, zone, depth: 0, leading: (e.clientX - r.left < r.width / 2) !== isRTL() };
        setOver((now) => (now && now.key === n.key && now.zone === n.zone && now.leading === n.leading ? now : n));
      },
      onDragLeave: (e: React.DragEvent) => {
        if ((e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) return;
        disarmSpring();
        setOver((now) => (now?.key === key ? null : now));
      },
      onDrop: (e: React.DragEvent) => {
        if (!dragged && !e.dataTransfer.getData(TAB_TYPE)) return;
        e.preventDefault();
        e.stopPropagation();
        const zone = zoneAt(e, middle());
        const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
        const leading = (e.clientX - r.left < r.width / 2) !== isRTL();
        setOver(null);
        const d: Dragged = dragged ?? { kind: "tab", id: e.dataTransfer.getData(TAB_TYPE) };
        dragged = null;
        if (d.kind === "folder") return;
        if (zone === "middle" && d.kind === "tab") {
          splitWith(d.id, lead.id, leading ? "left" : "right", () => dispatch({ type: "reorder", id: d.id, before: next, favorite: false, pinned: false }));
          return;
        }
        const before = zone === "before" ? lead.id : next;
        detach(d.kind === "tabs" ? d.ids : [d.id]);
        for (const id of d.kind === "tabs" ? d.ids : [d.id]) dispatch({ type: "reorder", id, before, favorite: false, pinned: false });
      },
    };
  };

  /** A plain drop target (the divider, New Tab, the space under the list): `run` with the tabs dropped. */
  const target = (key: string, run: (ids: string[]) => void) => ({
    onDragOver: (e: React.DragEvent) => {
      if (!accepts(e) || dragged?.kind === "folder") return;
      e.preventDefault();
      setOver((now) => (now?.key === key ? now : { key, zone: "before", depth: 0 }));
    },
    onDragLeave: (e: React.DragEvent) => {
      if ((e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) return;
      setOver((now) => (now?.key === key ? null : now));
    },
    onDrop: (e: React.DragEvent) => {
      const ids = dragged ? movingIds() : [e.dataTransfer.getData(TAB_TYPE)].filter(Boolean);
      setOver(null);
      if (!ids.length) return;
      e.preventDefault();
      e.stopPropagation();
      dragged = null;
      detach(ids);
      run(ids);
    },
  });
  const firstToday = rows[0]?.[0]?.id;

  /** The insertion bar a drop shows: white, with a dot, indented to where the item lands. */
  const bar = (key: string, where: "top" | "bottom") => <DropBar store={drops} target={key} where={where} />;

  // MARK: Rows

  const tabRow = (t: Tab, depth: number, inPinned: boolean, next?: string) => {
    const isActive = t.id === activeId;
    const selected = selection.has(t.id);
    const page = props.pages[t.id];
    const away = inPinned && isAwayFromHome(t) && !tabs.splits.some((s) => leaves(s).includes(t.id));
    // ✕ closes a Today tab; on a loaded pinned tab − unloads it; a sleeping one's ✕ takes it off the sidebar.
    const closeAction = !inPinned ? "close" : t.asleep && !isActive ? "remove" : "unload";
    const close = () => dispatch({ type: "close", id: t.id, force: closeAction !== "unload" });
    const key = inPinned ? `t${t.id}` : `r${t.id}`;
    const editing = renamingTab === t.id;
    return (
      <li
        key={t.id}
        data-motion={t.id}
        data-enter={depth > 0 ? "drop" : undefined}
        {...(editing ? {} : drag(t.id))}
        {...(inPinned ? lineDrop({ kind: "tab", tab: t, depth }) : todayDrop(t, true, next))}
        className={`row tab${isActive ? " active" : ""}${selected ? " picked" : ""}${away ? " away" : ""}${editing ? " editing" : ""}`}
        style={{ "--depth": depth } as React.CSSProperties}
        // No tooltip on a row, as on macOS (only a split's panes have one).
        aria-current={isActive ? "page" : undefined}
        aria-label={t.title || tr("New Tab")}
        {...(editing
          ? {}
          : rowKeys(
              () => dispatch({ type: "select", id: t.id }),
              inPinned ? undefined : (d) => selectNeighbor(t.id, d),
            ))}
        onContextMenu={openMenu(t)}
        onAuxClick={(e) => {
          // Middle-click closes (Chrome); on a pinned tab it only unloads, never removes it.
          if (e.button === 1 && closeAction !== "remove") close();
        }}
        onMouseDown={(e) => e.button === 1 && e.preventDefault()}
        // A row opened by its away icon stays open while the pointer is on the row.
        onPointerLeave={(e) => e.currentTarget.removeAttribute("data-open")}
        onClick={(e) => {
          if (editing || click(t.id, e)) return;
          if (isActive) {
            // A single, deliberate click on the tab already in front renames it (Finder/Arc).
            if (e.detail === 1 && Date.now() - activeSince.current >= 600) startRename(t.id);
          } else dispatch({ type: "select", id: t.id });
        }}
      >
        {isActive && <i className="sb-pill" />}
        {away ? (
          <button
            className="sb-icon away-icon"
            title={tr("Back to Pinned URL")}
            onPointerEnter={(e) => e.currentTarget.closest("li")?.setAttribute("data-open", "")}
            aria-label={tr("Back to pinned URL")}
            onClick={(e) => {
              e.stopPropagation();
              if (t.home) props.goTo?.(t.id, t.home);
              if (!isActive) dispatch({ type: "select", id: t.id });
            }}
          >
            <span className="fav">
              <TabIcon tab={t} size={18} />
            </span>
            <span className="back">
              <Icon name="arrow.uturn.backward" size={11} weight="semibold" />
            </span>
          </button>
        ) : (
          <span className="sb-icon">
            <TabIcon tab={t} size={18} />
          </span>
        )}
        {editing ? (
          <RenameField
            initial={label(t)}
            commit={(name, changed) => {
              setRenamingTab(null);
              if (changed) dispatch({ type: "rename", id: t.id, name });
            }}
            cancel={() => setRenamingTab(null)}
          />
        ) : away ? (
          <span className="sb-titles">
            <span className="sb-title">
              <span className="slash">/</span>
              {t.title || label(t)}
            </span>
            <button
              className="separate"
              title={tr("Move this page into its own tab in Today and put the pinned tab back on its pinned URL")}
              onClick={(e) => {
                e.stopPropagation();
                dispatch({ type: "open", id: crypto.randomUUID(), url: t.url, at: Date.now() });
                if (t.home) props.goTo?.(t.id, t.home);
              }}
            >{tr("Separate From Pinned Tab")}</button>
          </span>
        ) : (
          <span className="sb-title">{label(t)}</span>
        )}
        {capture(t.id)}
        <span className="sb-trail">
          {sound(t.id)}
          {page?.loading && <span className="spinner" />}
        </span>
        {!editing && (
          <button
            aria-label={closeAction === "unload" ? tr("Unload Tab") : closeAction === "remove" ? tr("Remove from Sidebar") : tr("Close Tab")}
            title={closeAction === "unload" ? tr("Unload Tab (it stays in the sidebar)") : closeAction === "remove" ? tr("Remove from Sidebar") : tr("Close Tab")}
            className="x"
            onClick={(e) => {
              e.stopPropagation();
              close();
            }}
          >
            <Icon name={closeAction === "unload" ? "minus" : "xmark"} size={11} weight="bold" />
          </button>
        )}
        {bar(key, "top")}
        {bar(key, "bottom")}
        <DropSplit store={drops} target={key} />
      </li>
    );
  };

  const folderRow = (f: Folder, depth: number) => {
    const key = `f${f.id}`;
    const editing = renaming === f.id;
    return (
      <li
        key={f.id}
        data-motion={f.id}
        data-enter={depth > 0 ? "drop" : undefined}
        className={`row folder${editing ? " editing" : ""}`}
        style={{ "--depth": depth } as React.CSSProperties}
        title={editing ? undefined : tr("Double-click to rename")}
        aria-expanded={!f.collapsed}
        aria-label={tr("Folder {name}", { name: f.name })}
        {...(editing ? {} : rowKeys(() => dispatch({ type: "folder.toggle", id: f.id })))}
        draggable={!editing}
        onDragStart={(e) => begin({ kind: "folder", id: f.id }, e, f.name)}
        onDragEnd={() => {
          dragged = null;
          setDragging(false);
          props.dragging(false);
        }}
        {...lineDrop({ kind: "folder", folder: f, depth })}
        onContextMenu={folderMenu(f.id)}
        onClick={(e) => {
          if (editing) return;
          // One handler, so the first click toggles at once; the second click of a double-click puts it back and renames.
          dispatch({ type: "folder.toggle", id: f.id });
          if (e.detail >= 2) setRenaming(f.id);
        }}
      >
        <span className="sb-icon">
          <Icon name={f.collapsed ? "folder" : "folder.fill"} size={18} />
        </span>
        {editing ? (
          <RenameField
            initial={f.name}
            placeholder={tr("Folder name")}
            commit={(name) => {
              dispatch({ type: "folder.rename", id: f.id, name: name || f.name });
              setRenaming(null);
            }}
            cancel={() => setRenaming(null)}
          />
        ) : (
          <span className="sb-title">{f.name}</span>
        )}
        {bar(key, "top")}
        {bar(key, "bottom")}
        <DropZone store={drops} target={key} />
      </li>
    );
  };

  // MARK: Motion
  const list = useRef<HTMLUListElement>(null);
  useListMotion(list, tabs.space);
  usePillSlide(list, activeId, tabs.space);

  // A Space switch: the old Space's contents slide out, the new in, in the direction of travel; the background cross-fades.
  const pane = useRef<HTMLDivElement>(null);
  // The columns' hide/show animation moves the title strip's buttons: once it ends, the window is told where they are
  // now (App reports the strip's no-drag rects on resize).
  useEffect(() => {
    const ended = (e: TransitionEvent) => {
      if (e.propertyName === "grid-template-columns" && (e.target as HTMLElement).classList?.contains("shell")) window.dispatchEvent(new Event("resize"));
    };
    document.addEventListener("transitionend", ended);
    return () => document.removeEventListener("transitionend", ended);
  }, []);

  // The floating sidebar slides in from the window's edge over 0.18s (its last slide out is let go first).
  const nav = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const el = nav.current;
    if (!el || !props.floating) return;
    for (const a of el.getAnimations()) if (!(a instanceof CSSAnimation || a instanceof CSSTransition)) a.cancel();
    if (!reduceMotion()) el.animate(props.grows ? [columnOnly(el), wholeSidebar()] : [offSide(), { transform: "none" }], { duration: 180, easing: "ease-in-out" });
  }, [props.floating]);
  // The Spaces column stays docked under a sidebar that widened out of it, and slides away with it when it goes for good.
  const wasRail = useRef(false);
  if (!props.hidden) wasRail.current = !!props.railOnly;
  // The slide-out above holds its end (fill: forwards) while the sidebar sits hidden; once it is docked again that held frame must go,
  // or the sidebar comes back off-screen and empty.
  useLayoutEffect(() => {
    const el = nav.current;
    if (!el || props.hidden || props.floating) return;
    for (const a of el.getAnimations()) if (!(a instanceof CSSAnimation || a instanceof CSSTransition) && a.effect?.getTiming().fill === "forwards") a.cancel();
  }, [props.hidden, props.floating]);
  const shownSpace = useRef(tabs.space);
  // The blank space under the list moves the window when dragged and maximizes it on a double-click, as a title bar does
  // (SidebarView.swift's WindowDragArea). A press that doesn't move stays a click, and a right press the sidebar's menu.
  const dragWindow = (e: React.MouseEvent) => {
    const at = e.target as HTMLElement;
    if (e.button !== 0 || e.ctrlKey || e.shiftKey || (at !== e.currentTarget && !at.classList.contains("sb-end") && !at.classList.contains("side-toolbar"))) return;
    // The list sits inside the sidebar, which listens too: one drag.
    e.stopPropagation();
    if (e.detail === 2) return props.windowCommand("window.toggleMaximize");
    const from = { x: e.screenX, y: e.screenY };
    const move = (m: MouseEvent) => {
      if (!(m.buttons & 1)) return done();
      if (Math.hypot(m.screenX - from.x, m.screenY - from.y) < 3) return;
      done();
      props.windowCommand("window.startDrag");
    };
    const done = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", done);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", done);
  };
  const ghost = useRef<{ node: HTMLElement; forward: boolean; scroll: number } | null>(null);
  if (shownSpace.current !== tabs.space) {
    // Copied before React changes it (render runs before the commit).
    const from = props.spaces.findIndex((s) => s.id === shownSpace.current);
    const to = props.spaces.findIndex((s) => s.id === tabs.space);
    if (pane.current && from >= 0 && to >= 0 && !reduceMotion()) {
      ghost.current = {
        node: pane.current.cloneNode(true) as HTMLElement,
        forward: to > from,
        scroll: pane.current.querySelector(".sb-list")?.scrollTop ?? 0,
      };
    }
    shownSpace.current = tabs.space;
  }
  useLayoutEffect(() => {
    const g = ghost.current;
    ghost.current = null;
    if (!g || !pane.current) return;
    slideSpace(pane.current, g.node, g.forward);
    const copy = g.node.querySelector<HTMLElement>(".sb-list");
    if (copy) copy.scrollTop = g.scroll;
  });
  const surface = useRef<{ space: string; value: string }>({ space: tabs.space, value: "" });
  useLayoutEffect(() => {
    const shell = pane.current?.closest<HTMLElement>(".shell");
    if (!shell) return;
    const value = shell.style.getPropertyValue("--surface");
    const was = surface.current;
    surface.current = { space: tabs.space, value };
    // Only when the colour changes (MainWindowController.swift:2698-2700).
    if (was.space !== tabs.space && was.value && was.value !== value) crossFadeBackground(shell, was.value);
  });

  // MARK: Keep the current tab in view; Arc's arrow when it's scrolled off; the thin scroller

  const scrollToRow = (center: boolean, ms: number) => {
    const el = list.current;
    const row = el?.querySelector<HTMLElement>(".row.active, .split-group.on");
    if (!el || !row) return;
    const top = row.offsetTop;
    let to = el.scrollTop;
    if (center) to = top - (el.clientHeight - row.offsetHeight) / 2;
    else if (top < el.scrollTop) to = top;
    else if (top + row.offsetHeight > el.scrollTop + el.clientHeight) to = top + row.offsetHeight - el.clientHeight;
    to = Math.max(0, Math.min(el.scrollHeight - el.clientHeight, to));
    if (Math.abs(to - el.scrollTop) < 1) return;
    if (reduceMotion()) {
      el.scrollTop = to;
      return;
    }
    const from = el.scrollTop;
    const t0 = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - t0) / ms);
      el.scrollTop = from + (to - from) * (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);
      if (t < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  };
  // A tab coming to the front (Ctrl+Tab, the command bar, another Space) scrolls its row into view, 0.25s ease-in-out.
  // A change only (macOS's onChange): at launch the list starts at the top, as the window may still be growing.
  const firstActive = useRef(true);
  useEffect(() => {
    if (firstActive.current) {
      firstActive.current = false;
      return;
    }
    const t = setTimeout(() => scrollToRow(false, 250), 50);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId]);

  const [dividerHover, setDividerHover] = useState(false);
  const clearable = rows.flat().some((t) => /^https?:/.test(t.url));
  const clearToday = () => rows.flat().forEach((t) => !isToolURL(t.url) && dispatch({ type: "archive", id: t.id, at: Date.now() }));

  // MARK: A named split's header: its icon (or the split glyph) and name above the panes (SidebarView.swift:937-947)
  const splitHeader = (group: Tab[]) => {
    const tag = splitLabel(tabs, group[0]!.id);
    const editing = splitEdit && group.some((t) => t.id === splitEdit.member) ? splitEdit.what : undefined;
    if (!tag && !editing) return null;
    const member = group[0]!.id;
    return (
      <div className="split-head">
        {editing === "icon" ? (
          <RenameField
            initial={tag?.icon ?? ""}
            placeholder="🙂"
            commit={(text) => {
              // One emoji: the last character typed or picked wins (Win+. opens the picker).
              const last = [...new Intl.Segmenter().segment(text)].pop()?.segment ?? "";
              dispatch({ type: "split.label", id: member, icon: last });
              setSplitEdit(null);
            }}
            cancel={() => setSplitEdit(null)}
          />
        ) : (
          <span className="split-head-icon">{tag?.icon ?? <Icon name="rectangle.split.2x1" size={11} />}</span>
        )}
        {editing === "name" ? (
          <RenameField
            initial={tag?.name ?? ""}
            placeholder={group.map(label).join(" | ")}
            commit={(name) => {
              dispatch({ type: "split.label", id: member, name });
              setSplitEdit(null);
            }}
            cancel={() => setSplitEdit(null)}
          />
        ) : (
          editing !== "icon" && <span className="split-head-name">{tag?.name ?? tr("Split View")}</span>
        )}
      </div>
    );
  };

  // MARK: Space name (double-click to rename)
  const [renamingSpace, setRenamingSpace] = useState(false);
  const menus: MenuContext = {
    ...props.menus,
    renameTab: startRename,
    renameFolder: setRenaming,
    renameSpace: () => space && props.renameSpace && setRenamingSpace(true),
    renameSplit: (member) => {
      if (props.hidden || props.railOnly) props.reveal?.();
      setSplitEdit({ member, what: "name" });
    },
    splitIcon: (member) => {
      if (props.hidden || props.railOnly) props.reveal?.();
      setSplitEdit({ member, what: "icon" });
    },
    newFolder: ({ tab, parent } = {}) => newFolder(tab, parent),
  };

  // Hidden or floating, the toolbar belongs to the window's top strip whatever the address setting (the Mac's pane header shows
  // itself then); a floating sidebar with the address in the sidebar keeps its own copy, as a second SidebarView does there.
  const collapsedNow = !!props.hidden || !!props.floating || !!props.railOnly;
  const targetSlot = props.addressBar === "sidebar" && !collapsedNow ? inner : props.slot;
  const ownToolbar = props.addressBar === "sidebar" && !!props.floating ? inner : null;
  const favColumns = favorites.length <= 4 ? Math.max(1, favorites.length) : [5, 6, 9].includes(favorites.length) ? 3 : 4;
  const favRows = Math.ceil(favorites.length / favColumns);
  const dropTabs = (e: React.DragEvent) => {
    const ids = dragged ? movingIds() : [e.dataTransfer.getData(TAB_TYPE)].filter(Boolean);
    detach(ids);
    return ids;
  };
  return (
    <nav
      ref={nav}
      aria-label={tr("Tabs and Spaces")}
      className={`sidebar${props.hidden ? " hidden" : ""}${props.floating ? " floating" : ""}${dragging ? " dragging" : ""}${rail ? " rail" : ""}${props.railOnly || (props.hidden && wasRail.current) ? " rail-only" : ""}`}
      // Floating, it is the UI's down to the window's top, so its blank strip there moves the window itself.
      onMouseDown={props.floating ? dragWindow : undefined}
      onPointerLeave={(e) => {
        if (!props.floating || e.buttons) return;
        // The window's resize strip lies over the floating sidebar's left edge: pointing at it is still being on the sidebar.
        if (e.relatedTarget instanceof Element && e.relatedTarget.classList.contains("sb-window-edge")) return;
        // Out over 0.15s, back to the window's edge.
        const nav = e.currentTarget;
        if (reduceMotion()) return props.unfloat?.();
        nav.animate(props.grows ? [wholeSidebar(), columnOnly(nav)] : [{ transform: "none" }, offSide()], { duration: 150, easing: "ease-in-out", fill: "forwards" })
          .finished.then(() => props.unfloat?.(), () => props.unfloat?.());
      }}
      onContextMenu={(e) => {
        // The toolbar is portaled out of the sidebar, and React still bubbles its events here.
        if (e.defaultPrevented || !e.currentTarget.contains(e.target as Node)) return;
        e.preventDefault();
        props.menu(e, sidebarMenu(menus, space, props.connection));
      }}
    >
      {props.addressBar === "sidebar" && <div className="side-toolbar" ref={setInner} />}
      {props.floating && props.floatButtons}
      {targetSlot && createPortal(<Toolbar {...props} />, targetSlot)}
      {ownToolbar && createPortal(<Toolbar {...props} />, ownToolbar)}

      {/* Everything that belongs to a Space slides together as the background cross-fades. */}
      <div className="sb-stage">
        <div className="sb-space" ref={pane}>
          {favorites.length > 0 ? (
            <div
              ref={favGrid}
              className={`favorites${favOver ? " over" : ""}`}
              style={{ gridTemplateColumns: `repeat(${favColumns}, 1fr)`, maxHeight: `min(${favRows * 55}px, 50vh)` }}
              onDragOver={(e) => {
                if (!accepts(e) || dragged?.kind === "folder") return;
                e.preventDefault();
                // A Favorite moving within the grid shows no outline: that is for a tab from the list (SidebarView.swift:367-373).
                setFavOver(!draggedFavorite());
              }}
              onDragLeave={(e) => {
                if ((e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) return;
                setFavOver(false);
                // Off the grid: the tiles slide back.
                setFavPreview(null);
              }}
              onDrop={(e) => {
                setFavOver(false);
                const fav = draggedFavorite();
                if (fav && favPreview) {
                  e.preventDefault();
                  const at = favPreview.indexOf(fav);
                  dispatch({ type: "reorder", id: fav, before: favPreview[at + 1], favorite: true });
                  dragged = null;
                  setFavPreview(null);
                  return;
                }
                const ids = dropTabs(e);
                if (!ids.length) return;
                e.preventDefault();
                dragged = null;
                // Past the tiles: the last Favorite.
                for (const id of ids) dispatch({ type: "reorder", id, favorite: true });
              }}
            >
              {favShown.map((t, i) => (
                <div
                  key={t.id}
                  data-cell={t.id}
                  className="fav-cell"
                  onDragOver={(e) => {
                    if (!accepts(e) || dragged?.kind === "folder") return;
                    e.preventDefault();
                    const fav = draggedFavorite();
                    setFavOver(!fav);
                    if (fav) {
                      // The dragged tile takes this one's place: after it going forward, before it going back.
                      const line = favShown.map((x) => x.id);
                      const from = line.indexOf(fav);
                      const to = line.indexOf(t.id);
                      if (from < 0 || to < 0 || from === to) return;
                      const next = line.filter((id) => id !== fav);
                      next.splice(next.indexOf(t.id) + (from < to ? 1 : 0), 0, fav);
                      setFavPreview(next);
                      return;
                    }
                    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                    const zone = (e.clientX - r.left > r.width / 2) !== isRTL() ? "after" : "before";
                    setOver((now) => (now?.key === `v${t.id}` && now.zone === zone ? now : { key: `v${t.id}`, zone, depth: 0 }));
                  }}
                  onDragLeave={() => setOver((now) => (now?.key === `v${t.id}` ? null : now))}
                  onDrop={(e) => {
                    // A live reorder: the grid saves the order it shows.
                    if (draggedFavorite() && favPreview) return;
                    const ids = dropTabs(e);
                    if (!ids.length) return;
                    e.preventDefault();
                    e.stopPropagation();
                    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                    const before = (e.clientX - r.left > r.width / 2) !== isRTL() ? favShown[i + 1]?.id : t.id;
                    setOver(null);
                    setFavOver(false);
                    dragged = null;
                    for (const id of ids) if (id !== before) dispatch({ type: "reorder", id, before, favorite: true });
                  }}
                >
                  <DropZone store={drops} target={`v${t.id}`} />
                  <button
                    {...drag(t.id)}
                    title={label(t) + (isAwayFromHome(t) ? tr(" — away from its pinned page (closing it goes back)") : "")}
                    className={`tile${t.id === activeId ? " selected" : ""}`}
                    onClick={() => {
                      clearSelection();
                      dispatch({ type: "select", id: t.id });
                    }}
                    onAuxClick={(e) => e.button === 1 && dispatch({ type: "close", id: t.id })}
                    onContextMenu={openMenu(t)}
                  >
                    <TabIcon tab={t} size={22} />
                    {isAwayFromHome(t) && <i className="away-bar" />}
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <div
              className={`fav-strip${favOver ? " over" : ""}`}
              onDragOver={(e) => {
                if (!accepts(e) || dragged?.kind === "folder") return;
                e.preventDefault();
                setFavOver(true);
              }}
              onDragLeave={() => setFavOver(false)}
              onDrop={(e) => {
                setFavOver(false);
                const ids = dropTabs(e);
                if (!ids.length) return;
                e.preventDefault();
                dragged = null;
                for (const id of ids) dispatch({ type: "reorder", id, favorite: true });
              }}
            >
              {favOver ? tr("Drop to add to Favorites") : ""}
            </div>
          )}

          <h1 className="sb-head">
            <span className="sb-head-icon">
              {IS_PRIVATE ? <Icon name="eyeglasses" size={16} /> : space?.icon && imageIconURL(space.icon) ? <img src={imageIconURL(space.icon)} alt="" draggable={false} style={{ width: 16, height: 16, borderRadius: 4, objectFit: "cover" }} /> : space?.icon && !space.icon.startsWith("img:") ? space.icon : "🍉"}
            </span>
            {renamingSpace && space ? (
              <RenameField
                initial={space.name}
                placeholder={tr("Space name")}
                commit={(name, changed) => {
                  setRenamingSpace(false);
                  if (changed && name) props.renameSpace?.(space.id, name);
                }}
                cancel={() => setRenamingSpace(false)}
              />
            ) : (
              <span className="sb-head-name" title={tr("Double-click to rename")} onDoubleClick={() => space && props.renameSpace && setRenamingSpace(true)}>
                {space?.name ?? "Melon"}
              </span>
            )}
            {(space?.folder?.environmentId || space?.folder?.ssh) && (
              <RemotePill
                connection={props.connection}
                popMenu={(e, entries) => props.menu(e, entries)}
                connect={() => props.setConnected(true)}
                disconnect={() => props.setConnected(false)}
              />
            )}
          </h1>

          <div className="sb-scroll">
            <ul
              className="sb-list"
              ref={list}
              onMouseDown={dragWindow}
            >
              {lines.map((l) => (l.kind === "folder" ? folderRow(l.folder, l.depth) : tabRow(l.tab, l.depth, true)))}
              {/* Arc's line between Pinned and Today: "Clear" on hover; dropping on it pins at the end. */}
              <li
                className="sb-divider"
                data-motion="divider"
                onPointerEnter={() => setDividerHover(true)}
                onPointerLeave={() => setDividerHover(false)}
                {...target("divider", (ids) => place(ids, undefined, undefined))}
              >
                <i className="line" />
                {clearable && (
                  <button className={`clear${dividerHover ? " shown" : ""}`} title={tr("Archive the tabs under this line")} tabIndex={dividerHover ? 0 : -1} onClick={clearToday}>
                    <Icon name="arrow.down" size={9} weight="semibold" />{tr("Clear")}</button>
                )}
                <DropMark store={drops} target="divider" className="sb-dropbar top" />
              </li>
              <li
                className="sb-newtab"
                data-motion="newtab"
                {...target("newtab", (ids) => ids.forEach((id) => dispatch({ type: "reorder", id, before: firstToday, favorite: false, pinned: false })))}
              >
                <button className="row new" onClick={props.newTab}>
                  <span className="sb-icon">
                    <Icon name="plus" size={12} weight="semibold" />
                  </span>
                  <span className="sb-title">{tr("New Tab")}</span>
                </button>
                <DropMark store={drops} target="newtab" className="sb-dropbar bottom" />
              </li>
              {rows.map((group, gi) => {
                const main = group.find((t) => t.id === activeId) ?? group[0]!;
                const others = group.filter((t) => t !== main);
                const tree = others.length > 0 ? tabs.splits.find((s) => leaves(s).includes(main.id)) : undefined;
                const next = rows[gi + 1]?.[0]?.id;
                if (tree) {
                  // The row sits where its first tab is in the list, so a drop "before" it goes before that tab.
                  const lead = here.find((t) => group.includes(t))!;
                  // The pane the split reopens on: the one in front, else the one used last (as macOS's MRU).
                  const focused = group.some((t) => t.id === activeId) ? main : group.reduce((a, b) => ((b.seen ?? 0) > (a.seen ?? 0) ? b : a));
                  const shown = group.some((t) => t.id === activeId);
                  const picked = group.some((t) => selection.has(t.id));
                  return (
                    <li
                      key={group[0]!.id}
                      data-motion={`s${group[0]!.id}`}
                      {...drag(focused.id)}
                      // The whole split moves, panes in order (SidebarView.swift:973-988); a selection drags as one.
                      onDragStart={(e: React.DragEvent) => {
                        const ids = selection.has(focused.id) && selection.size > 1 ? order.filter((t) => selection.has(t)) : group.map((t) => t.id);
                        begin(ids.length > 1 ? { kind: "tabs", ids } : { kind: "tab", id: focused.id }, e);
                      }}
                      {...todayDrop(lead, false, next)}
                      className={`split-group${shown ? " on" : ""}${picked ? " picked" : ""}`}
                      aria-label={tr("Split view with {count} tabs", { count: group.length })}
                      {...rowKeys(
                        () => dispatch({ type: "select", id: focused.id }),
                        (d) => selectNeighbor(focused.id, d),
                      )}
                      onContextMenu={openMenu(focused)}
                      // Anywhere off a pane opens the split on its focused pane; a pane picks itself.
                      onClick={(e) => {
                        if (click(focused.id, e)) return;
                        if (!shown) dispatch({ type: "select", id: focused.id });
                      }}
                    >
                      {splitHeader(group)}
                      <SplitGroupBody
                        tree={tree}
                        tabs={new Map(group.map((t) => [t.id, t]))}
                        active={activeId}
                        focused={focused.id}
                        style={splitStyle}
                        label={label}
                        hover={hover}
                        icon={(t, size, mini) => <TabIcon tab={t} size={size} badge={!mini} />}
                        agentBadge={splitBadge(group)}
                        sound={sound}
                        select={(id) => dispatch({ type: "select", id })}
                        close={(id) => dispatch({ type: "close", id })}
                        menu={openMenu}
                        drag={drag}
                      />
                      {bar(`r${lead.id}`, "top")}
                      {bar(`r${lead.id}`, "bottom")}
                    </li>
                  );
                }
                return tabRow(main, 0, false, next);
              })}
              {/* The space under the list takes a drop to the end of Today. */}
              <li
                className="sb-end"
                {...target("end", (ids) => ids.forEach((id) => dispatch({ type: "reorder", id, favorite: false, pinned: false })))}
                onClick={clearSelection}
              >
                <DropMark store={drops} target="end" className="sb-dropbar top end" />
              </li>
              <li className="sb-ghosts" aria-hidden="true" />
            </ul>
            <ScrollMarks list={list} reveal={() => scrollToRow(true, 300)} />
          </div>
        </div>
      </div>

      {props.coreBanner}
      {mediaTab && (
        <div className="nowplaying sb-glass" role="group" aria-label={tr("Media player")}>
          <div className="np-top">
            <button className="np-title" title={tr("Go to the tab")} aria-label={tr("Now playing: {value}. Go to tab", { value: session?.title || label(mediaTab) })} onClick={() => dispatch({ type: "select", id: mediaTab.id })}>
              <span>{session?.title || label(mediaTab)}</span>
            </button>
            {session?.hasVideo && (
              <button className="np-btn" aria-label={tr("Picture in Picture")} title={tr("Picture in Picture")} onClick={() => props.media(mediaTab.id, "pip")}>
                <Icon name="pip" size={12} />
              </button>
            )}
            <button
              className="np-btn"
              aria-label={tr("Close player")}
              title={tr("Close player")}
              onClick={() => {
                if (playing) props.media(mediaTab.id, "pause");
                setDismissedAt(Date.now());
              }}
            >
              <Icon name="xmark" size={11} />
            </button>
          </div>
          <div className="np-row">
            <button className="np-icon" aria-label={tr("Go to the tab")} title={tr("Go to the tab")} onClick={() => dispatch({ type: "select", id: mediaTab.id })}>
              <TabIcon tab={mediaTab} size={18} />
            </button>
            <button className="np-btn" aria-label={tr("Previous")} title={tr("Previous")} disabled={!!session && !session.hasPrevious} onClick={() => props.media(mediaTab.id, "previous")}>
              <Icon name="backward.end.fill" size={12} />
            </button>
            <button className="np-btn" aria-label={playing ? tr("Pause") : tr("Play")} title={playing ? tr("Pause") : tr("Play")} onClick={() => props.media(mediaTab.id, playing ? "pause" : "play")}>
              <Icon name={playing ? "pause.fill" : "play.fill"} size={14} />
            </button>
            <button className="np-btn" aria-label={tr("Next")} title={tr("Next")} disabled={!!session && !session.hasNext} onClick={() => props.media(mediaTab.id, "next")}>
              <Icon name="forward.end.fill" size={12} />
            </button>
            <button className="np-btn" aria-label={mediaState?.muted ? tr("Unmute tab") : tr("Mute tab")} title={mediaState?.muted ? tr("Unmute tab") : tr("Mute tab")} onClick={() => props.mute(mediaTab.id, !mediaState?.muted)}>
              <Icon name={mediaState?.muted ? "speaker.slash.fill" : "speaker.wave.2.fill"} size={12} />
            </button>
          </div>
        </div>
      )}
      {props.cloudNotice}
      <footer className="sb-bar">
        {props.crashNotice}
        {props.update && (
          <button className="update-ready" onClick={props.restartToUpdate} title={tr("Restart Melon to install the update")}>
            <Icon name="arrow.down.circle.fill" size={12} />{tr("New Melon Version Available")}</button>
        )}
        {/* Always there, even with a single Space (SidebarView.swift:216,1370-1382); a private window has none. */}
        {IS_PRIVATE ? <p className="sb-private-note">{PRIVATE_FOOTNOTE}</p> : rail ? null : <SpaceSwitcher
          spaces={props.spaces}
          current={space?.id}
          orbs={orbs}
          select={(id) => dispatch({ type: "space", space: id })}
          newSpace={props.newSpace}
          tileMenu={(e, s) => {
            const st = s.id === space?.id ? props.connection?.state : undefined;
            props.menu(e, spaceMenu(menus, s, st !== "connected" && st !== "connecting" && st !== "reconnecting"));
          }}
          plusMenu={(e) => props.menu(e, newSpaceMenu(menus))}
          dropTab={(tab, to) => dispatch({ type: "move", id: tab, space: to })}
          reorder={props.reorderSpaces}
        />}
      </footer>
      {rail && (
        <div
          // Reaching for the Spaces brings the sidebar out.
          className="sw-rail"
          onPointerEnter={props.railOnly ? () => props.reveal?.() : undefined}
        >
          <SpaceSwitcher
            vertical
            compact={props.railOnly}
            spaces={props.spaces}
            current={space?.id}
            orbs={orbs}
            select={(id) => dispatch({ type: "space", space: id })}
            newSpace={props.newSpace}
            tileMenu={(e, s) => {
              const st = s.id === space?.id ? props.connection?.state : undefined;
              props.menu(e, spaceMenu(menus, s, st !== "connected" && st !== "connecting" && st !== "reconnecting"));
            }}
            plusMenu={(e) => props.menu(e, newSpaceMenu(menus))}
            dropTab={(tab, to) => dispatch({ type: "move", id: tab, space: to })}
            reorder={props.reorderSpaces}
          />
        </div>
      )}
      <div
        className="sb-resize"
        onPointerDown={resize}
        onDoubleClick={() => {
          setWidth(240);
          localStorage.removeItem(WIDTH_KEY);
        }}
      />
    </nav>
  );
}

/** An in-place name field: Enter or leaving it keeps the name, Esc puts the old one back. */
/**
 * The list's thin scroller, and Arc's arrow when the current tab is scrolled out of view. Their own component: the scroll
 * position is its state, so scrolling redraws these two and not every row of the sidebar.
 */
function ScrollMarks({ list, reveal }: { list: RefObject<HTMLElement | null>; reveal(): void }) {
  const [scroll, setScroll] = useState({ top: 0, height: 0, view: 0 });
  const [scrolling, setScrolling] = useState(false);
  const [edge, setEdge] = useState<"up" | "down" | null>(null);
  // The list's scroll position and the active row's edge, read once per frame: never set from inside a render's layout
  // pass, where a value that moves between renders (a scroll settling, fractional DPI pixels) would loop until React
  // gives up ("Maximum update depth exceeded").
  const frame = useRef(0);
  const read = () => {
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      const el = list.current;
      if (!el) return;
      const next = { top: Math.round(el.scrollTop), height: Math.round(el.scrollHeight), view: Math.round(el.clientHeight) };
      setScroll((old) => (old.top === next.top && old.height === next.height && old.view === next.view ? old : next));
      const row = el.querySelector<HTMLElement>(".row.active, .split-group.on");
      const top = row ? row.offsetTop - next.top : 0;
      const side = !row ? null : top + row.offsetHeight < 6 ? "up" : top > next.view - 6 ? "down" : null;
      setEdge((old) => (old === side ? old : side));
    });
  };
  // Again whenever the sidebar redraws: rows come, go and move.
  useLayoutEffect(read);
  useEffect(() => {
    const el = list.current;
    if (!el) return;
    let hide = 0;
    const onScroll = () => {
      read();
      setScrolling(true);
      clearTimeout(hide);
      hide = window.setTimeout(() => setScrolling(false), 800);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => {
      el.removeEventListener("scroll", onScroll);
      clearTimeout(hide);
      ro.disconnect();
      cancelAnimationFrame(frame.current);
      frame.current = 0;
    };
  }, []);

  const thumb = scroll.height > scroll.view + 1 && scroll.view > 0 ? Math.max(28, (scroll.view * scroll.view) / scroll.height) : 0;
  const progress = thumb ? Math.min(1, Math.max(0, scroll.top / (scroll.height - scroll.view))) : 0;

  return (
    <>
      {thumb > 0 && (
        <i className={`sb-scroller${scrolling ? " shown" : ""}`} style={{ height: thumb, transform: `translateY(${progress * (scroll.view - thumb)}px)` }} />
      )}
      {edge && (
        <button key={edge} className={`sb-totab ${edge}`} title={tr("Show Current Tab")} aria-label={tr("Scroll to current tab")} onClick={reveal}>
          <Icon name={edge === "up" ? "arrow.up" : "arrow.down"} size={13} weight="semibold" />
        </button>
      )}
    </>
  );
}

function RenameField(props: { initial: string; placeholder?: string; commit(name: string, changed: boolean): void; cancel(): void }) {
  const done = useRef(false);
  return (
    <input
      className="sb-rename"
      autoFocus
      defaultValue={props.initial}
      placeholder={props.placeholder}
      onFocus={(e) => e.target.select()}
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onDragStart={(e) => e.preventDefault()}
      onBlur={(e) => {
        if (done.current) return;
        done.current = true;
        const name = e.target.value.trim();
        props.commit(name, name !== props.initial.trim());
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") e.currentTarget.blur();
        if (e.key === "Escape") {
          done.current = true;
          props.cancel();
        }
      }}
    />
  );
}
