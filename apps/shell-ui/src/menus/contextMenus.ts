import type { PaneEdge, Tab } from "@melon/shell-model";
import { canMoveTab, canSplitPane, cleanLink, isAwayFromHome, leaves, moveTabAction, onScreen, remapped, sidebarOrder, splitHolding } from "@melon/shell-model";
import type { MenuEntry } from "../menu.js";
import type { Space } from "../spaces.js";
import { isToolURL, toolFor } from "../tools.js";
import { hasShareableLink, titleOf, type CommandContext } from "./commands.js";
import { isPinned, togglePinned } from "../pinnedExtensions.js";
import { t as tr } from "@melon/i18n";

/**
 * The sidebar's and the panes' right-click menus, item for item as macOS builds them (paths are
 * macos/Sources/Melon/UI/…). Only what macOS shows is here: no Windows-only rows.
 */
export interface MenuContext extends CommandContext {
  reload(id: string): void;
  mute(id: string, muted: boolean): void;
  /** Hibernate Tab (`quiet` for Hibernate Other Tabs) and Why Is This Tab Awake? */
  hibernate(id: string, quiet?: boolean): void;
  whyAwake(id: string): void;
  /** Starts the sidebar's inline rename of a tab, a folder or the Space's name. */
  renameTab(id: string): void;
  renameFolder(id: string): void;
  renameSpace(): void;
  /** Starts typing a split's name or icon in its sidebar header (the sidebar fills these in). */
  renameSplit?(member: string): void;
  splitIcon?(member: string): void;
  /** A new folder (named "New Folder", renamed in place), holding `tab` or inside `parent` when given. */
  newFolder(options?: { tab?: string; parent?: string }): void;
  editSpace(id: string): void;
  deleteSpace(id: string): void;
  hideSidebar(): void;
  /** Connects or disconnects a Space on a server. */
  setConnected(space: string, on: boolean): void;
  /** Edit Pinned Page ▸ Edit…: the pinned tab's address and name. */
  editPinned?(id: string): void;
  /** History ▸ Clear History…: asks first ("Clear this profile's browsing history?"), as macOS's clearHistoryCommand. */
  confirmClearHistory?(): void;
  /** The Back or Forward button's right-click: the active page's history on that side (UI/ContentTopBar.swift:98-121). */
  backForwardMenu?(dir: "back" | "forward", at: { clientX: number; clientY: number }): void;
}

const copy = (text: string) => void navigator.clipboard.writeText(text).catch(() => {});

/** Closes a tab for good (Close Tab / Remove from Sidebar). */
const close = (ctx: MenuContext, id: string, force = false) => ctx.dispatch({ type: "close", id, force });

function duplicate(ctx: MenuContext, tab: Tab): string {
  const id = crypto.randomUUID();
  // With its Back and Forward lists (macOS TabModel.duplicate).
  ctx.dispatch({ type: "copySession", from: tab.id, to: id });
  ctx.dispatch({ type: "open", id, url: tab.url, space: tab.space, background: true });
  if (tab.title) ctx.dispatch({ type: "update", id, title: tab.title });
  return id;
}

/** The other Spaces a tab can go to. */
const otherSpaces = (ctx: MenuContext, tab: Tab) => ctx.spaces.filter((s) => s.id !== tab.space);

/** Closes the Space's Today tabs but this one (macOS BrowserModel.closeOthers). */
function closeOthers(ctx: MenuContext, tab: Tab) {
  ctx.tabs.tabs
    .filter((t) => t.space === tab.space && t.id !== tab.id && !t.favorite && !t.pinned)
    .forEach((t) => close(ctx, t.id, true));
}

/** Back to Pinned URL, Separate From Pinned Tab, Edit Pinned Page: a pinned tab or Favorite that has its own page. */
function pinnedRows(ctx: MenuContext, tab: Tab): MenuEntry[] {
  if (!tab.home) return [];
  const inSplit = !!splitHolding(ctx.tabs, tab.id);
  const away = !inSplit && isAwayFromHome(tab);
  const rows: MenuEntry[] = [];
  if (away) {
    rows.push({ label: tr("Back to Pinned URL"), run: () => ctx.navigate(tab.id, tab.home!) });
    rows.push({
      label: tr("Separate From Pinned Tab"),
      run: () => {
        // The page it browsed to becomes a tab of its own; the pinned tab goes back home.
        ctx.openTab(tab.url, "tab");
        ctx.navigate(tab.id, tab.home!);
      },
    });
  }
  const replace: MenuEntry = { label: tr("Replace Pinned URL with Current"), disabled: !away, run: () => ctx.dispatch({ type: "home", id: tab.id, url: tab.url }) };
  if (!isToolURL(tab.url)) {
    // Edit… is macOS's "Edit Pinned Page" sheet (name and address).
    rows.push({ label: tr("Edit Pinned Page"), submenu: [replace, { label: tr("Edit…"), disabled: !ctx.editPinned, run: () => ctx.editPinned?.(tab.id) }] });
  } else if (away) {
    rows.push(replace);
  }
  rows.push(null);
  return rows;
}

/** Unloading a web tab's page (macOS TabSleepMenu). */
function sleepRows(ctx: MenuContext, tab: Tab): MenuEntry[] {
  if (isToolURL(tab.url)) return [];
  const others = ctx.tabs.tabs.filter((t) => t.id !== tab.id && t.space === ctx.tabs.space && !t.asleep && !isToolURL(t.url));
  return [
    null,
    { label: tr("Hibernate Tab"), disabled: !!tab.asleep, run: () => ctx.hibernate(tab.id) },
    { label: tr("Hibernate Other Tabs"), disabled: !others.length, run: () => others.forEach((t) => ctx.hibernate(t.id, true)) },
    { label: tr("Why Is This Tab Awake?"), disabled: !!tab.asleep, run: () => ctx.whyAwake(tab.id) },
  ];
}

/** A tab row of the Pinned or Today section (UI/SidebarView.swift:2657-2713). */
export function tabMenu(ctx: MenuContext, tab: Tab): MenuEntry[] {
  const state = ctx.pages[tab.id];
  const inPinned = !!tab.pinned && !tab.favorite;
  const folders = ctx.tabs.folders.filter((f) => f.space === tab.space);
  const spaces = otherSpaces(ctx, tab);
  return [
    ...(inPinned ? pinnedRows(ctx, tab) : []),
    { label: tr("Reload"), disabled: !!tab.asleep, run: () => ctx.reload(tab.id) },
    null,
    { label: tr("Rename…"), run: () => ctx.renameTab(tab.id) },
    { label: inPinned ? tr("Unpin") : tr("Pin"), run: () => ctx.dispatch({ type: "pin", id: tab.id, pinned: !inPinned }) },
    { label: tab.favorite ? tr("Remove from Favorites") : tr("Add to Favorites"), run: () => ctx.dispatch({ type: "favorite", id: tab.id, favorite: !tab.favorite }) },
    ...(tab.url.startsWith("melon:") || tab.everywhere ? [] : [{ label: tr("Add to Favorites in All Spaces"), run: () => ctx.dispatch({ type: "everywhere", id: tab.id, on: true }) }]),
    { label: state?.muted ? tr("Unmute Tab") : tr("Mute Tab"), run: () => ctx.mute(tab.id, !state?.muted) },
    { label: tab.hideHeader ? tr("Show Address Bar") : tr("Hide Address Bar"), run: () => ctx.dispatch({ type: "header", id: tab.id, hidden: !tab.hideHeader }) },
    { label: tr("Duplicate"), run: () => duplicate(ctx, tab) },
    ...(hasShareableLink(tab) ? [{ label: tr("Copy Link"), run: () => copy(cleanLink(tab.url)) }] : []),
    null,
    { label: tr("Move Up"), disabled: !canMoveTab(ctx.tabs, tab.id, -1), run: () => move(ctx, tab.id, -1) },
    { label: tr("Move Down"), disabled: !canMoveTab(ctx.tabs, tab.id, 1), run: () => move(ctx, tab.id, 1) },
    {
      label: tr("Move to Folder"),
      submenu: [
        { label: tr("New Folder…"), run: () => ctx.newFolder({ tab: tab.id }) },
        ...(folders.length ? [null] : []),
        ...folders.map((f): MenuEntry => ({ label: f.name, disabled: f.id === tab.folder, run: () => ctx.dispatch({ type: "folder.set", id: tab.id, folder: f.id }) })),
        ...(tab.folder ? [null, { label: tr("Remove from Folder"), run: () => ctx.dispatch({ type: "folder.set", id: tab.id }) }] : []),
      ],
    },
    ...(spaces.length ? [{ label: tr("Move to Space"), submenu: spaces.map((s) => moveToSpace(ctx, tab.id, s)) }] : []),
    null,
    ...(inPinned
      ? [
          ...(!tab.asleep ? [{ label: tr("Unload Tab"), run: () => close(ctx, tab.id) }] : []),
          { label: tr("Remove from Sidebar"), destructive: true, run: () => close(ctx, tab.id, true) },
        ]
      : [
          { label: tr("Archive Tab"), run: () => ctx.dispatch({ type: "archive", id: tab.id, at: Date.now() }) },
          { label: tr("Close Tab"), run: () => close(ctx, tab.id) },
        ]),
    { label: tr("Close Other Tabs"), run: () => closeOthers(ctx, tab) },
    ...sleepRows(ctx, tab),
  ];
}

function move(ctx: MenuContext, id: string, dir: -1 | 1) {
  const action = moveTabAction(ctx.tabs, id, dir);
  if (action) ctx.dispatch(action);
}

/** A Space to move to; the tab goes along and is shown there (macOS `follow: true`). */
const moveToSpace = (ctx: MenuContext, id: string, s: Space): MenuEntry => ({
  label: s.name,
  spaceIcon: s.icon ?? "",
  run: () => {
    ctx.dispatch({ type: "move", id, space: s.id });
    ctx.dispatch({ type: "space", space: s.id });
  },
});

/**
 * The right-click menu of a row in a selection: it acts on every selected tab, a selected split's too
 * (UI/SidebarView.swift:1190-1245, BrowserModel.moveTabs / closeTabsFromSidebar). `ids` are in sidebar order.
 */
export function selectionMenu(ctx: MenuContext, ids: readonly string[], done: () => void): MenuEntry[] {
  const tabs = ids.flatMap((id) => ctx.tabs.tabs.find((t) => t.id === id) ?? []);
  const n = tabs.length;
  const noun = n === 1 ? "Tab" : tr("{n} Tabs", { n });
  const space = ctx.tabs.space;
  const listed = (t: Tab) => (!!t.pinned && !t.favorite) || !!t.folder;
  const allPinned = n > 0 && tabs.every(listed);
  const archivable = tabs.filter((t) => /^https?:/.test(t.url) && !t.favorite && !listed(t) && space !== "private");
  const folders = ctx.tabs.folders.filter((f) => f.space === space);
  const chosen = new Set(ids);
  /** The split `id` is in, when every one of its tabs is selected: it moves as a whole. */
  const wholeSplit = (id: string) => {
    const split = splitHolding(ctx.tabs, id);
    return split && leaves(split).every((t) => chosen.has(t)) ? split : undefined;
  };
  /** Tabs leave the splits they don't take with them (all of them, bound for the Favorites). */
  const unbind = (toFavorites = false) =>
    ids.filter((id) => splitHolding(ctx.tabs, id) && (toFavorites || !wholeSplit(id))).forEach((id) => ctx.dispatch({ type: "unsplit", id }));
  const toPinned = (container?: string) => {
    unbind();
    ctx.dispatch({ type: "pinned.place", ids, container });
  };
  const toToday = () => {
    unbind();
    const first = ctx.tabs.tabs.find((t) => t.space === space && !t.pinned && !t.favorite && !chosen.has(t.id))?.id;
    ids.forEach((id) => ctx.dispatch({ type: "reorder", id, before: first, favorite: false, pinned: false }));
  };
  const links = tabs.filter((t) => !isToolURL(t.url) && hasShareableLink(t)).map((t) => cleanLink(t.url));
  const spaces = ctx.spaces.filter((s) => s.id !== space);
  const closeAll = () => {
    // A Today tab closes, a loaded Pinned tab goes to sleep, one already asleep is removed.
    tabs.forEach((t) => close(ctx, t.id, listed(t) && !!t.asleep));
    done();
  };
  return [
    { label: allPinned ? tr("Unpin {noun}", { noun }) : tr("Pin {noun}", { noun }), run: () => (allPinned ? toToday() : toPinned()) },
    {
      label: tr("Add {noun} to Favorites", { noun }),
      run: () => {
        unbind(true);
        ids.forEach((id) => ctx.dispatch({ type: "favorite", id, favorite: true }));
      },
    },
    {
      label: tr("Move to Folder"),
      submenu: [
        {
          label: tr("New Folder…"),
          run: () => {
            const id = crypto.randomUUID();
            ctx.dispatch({ type: "folder.new", id, name: tr("New Folder") });
            toPinned(id);
            ctx.renameFolder(id);
          },
        },
        ...(folders.length ? [null] : []),
        ...folders.map((f): MenuEntry => ({ label: f.name, disabled: tabs.every((t) => t.folder === f.id), run: () => toPinned(f.id) })),
        ...(tabs.some((t) => t.folder)
          ? [
              null,
              {
                label: tr("Remove from Folder"),
                run: () => ctx.dispatch({ type: "pinned.place", ids: tabs.filter((t) => t.folder).map((t) => t.id) }),
              },
            ]
          : []),
      ],
    },
    ...(spaces.length
      ? [
          {
            label: tr("Move to Space"),
            submenu: spaces.map((s): MenuEntry => ({
              label: s.name,
              spaceIcon: s.icon ?? "",
              run: () => {
                const moved = new Set<string>();
                for (const id of ids) {
                  if (moved.has(id)) continue;
                  const split = wholeSplit(id);
                  if (split) leaves(split).forEach((t) => moved.add(t));
                  else if (splitHolding(ctx.tabs, id)) ctx.dispatch({ type: "unsplit", id });
                  ctx.dispatch({ type: split ? "split.move" : "move", id, space: s.id });
                }
                ctx.dispatch({ type: "space", space: s.id });
              },
            })),
          },
        ]
      : []),
    { label: tr("Duplicate {noun}", { noun }), run: () => tabs.forEach((t) => duplicate(ctx, t)) },
    // Every selected page's link, one per line (tools have none).
    ...(links.length ? [{ label: links.length === 1 ? tr("Copy Link") : tr("Copy {count} Links", { count: links.length }), run: () => copy(links.join("\n")) }] : []),
    null,
    ...(archivable.length
      ? [
          {
            label: archivable.length === 1 ? tr("Archive Tab") : tr("Archive {count} Tabs", { count: archivable.length }),
            run: () => {
              archivable.forEach((t) => ctx.dispatch({ type: "archive", id: t.id, at: Date.now() }));
              done();
            },
          },
        ]
      : []),
    { label: tr("Close {noun}", { noun }), run: closeAll },
    null,
    { label: tr("Deselect All"), run: done },
  ];
}

/** A Favorite's tile (UI/SidebarView.swift:1247-1293). */
export function favoriteMenu(ctx: MenuContext, tab: Tab): MenuEntry[] {
  const state = ctx.pages[tab.id];
  const spaces = otherSpaces(ctx, tab);
  return [
    ...pinnedRows(ctx, tab),
    { label: tr("Reload"), disabled: !!tab.asleep || !ctx.pages[tab.id], run: () => ctx.reload(tab.id) },
    null,
    { label: tr("Rename…"), run: () => ctx.renameTab(tab.id) },
    ...(tab.url.startsWith("melon:") ? [] : [{ label: tr("Show in All Spaces"), checked: !!tab.everywhere, run: () => ctx.dispatch({ type: "everywhere", id: tab.id, on: !tab.everywhere }) }]),
    { label: tr("Remove from Favorites"), run: () => ctx.dispatch({ type: "favorite", id: tab.id, favorite: false }) },
    { label: tr("Move to Pinned"), run: () => ctx.dispatch({ type: "pin", id: tab.id, pinned: true }) },
    { label: state?.muted ? tr("Unmute Tab") : tr("Mute Tab"), run: () => ctx.mute(tab.id, !state?.muted) },
    { label: tab.hideHeader ? tr("Show Address Bar") : tr("Hide Address Bar"), run: () => ctx.dispatch({ type: "header", id: tab.id, hidden: !tab.hideHeader }) },
    { label: tr("Duplicate"), run: () => duplicate(ctx, tab) },
    ...(hasShareableLink(tab) ? [{ label: tr("Copy Link"), run: () => copy(cleanLink(tab.url)) }] : []),
    ...(spaces.length && !tab.everywhere ? [{ label: tr("Move to Space"), submenu: spaces.map((s) => moveToSpace(ctx, tab.id, s)) }] : []),
    null,
    { label: tr("Close Tab"), run: () => close(ctx, tab.id) },
    { label: tr("Remove from Sidebar"), destructive: true, run: () => close(ctx, tab.id, true) },
    { label: tr("Close Other Tabs"), run: () => closeOthers(ctx, tab) },
    ...sleepRows(ctx, tab),
  ];
}

/** A folder row (UI/SidebarView.swift:2853-2859). */
export function folderMenu(ctx: MenuContext, folder: string): MenuEntry[] {
  return [
    {
      label: tr("New Tab in Folder"),
      run: () => {
        const id = crypto.randomUUID();
        ctx.dispatch({ type: "open", id, url: "melon://start" });
        ctx.dispatch({ type: "update", id, title: tr("New Tab") });
        ctx.dispatch({ type: "folder.set", id, folder });
      },
    },
    { label: tr("New Folder Inside"), run: () => ctx.newFolder({ parent: folder }) },
    { label: tr("Rename…"), run: () => ctx.renameFolder(folder) },
    null,
    { label: tr("Delete Folder"), run: () => ctx.dispatch({ type: "folder.delete", id: folder }) },
  ];
}

/** Right-click on the sidebar's empty space or the Space's name (UI/SidebarView.swift:453-478). */
export function sidebarMenu(ctx: MenuContext, space: Space | undefined, connection?: { state: string } | null): MenuEntry[] {
  const remote = !!space?.folder?.environmentId;
  const st = connection?.state;
  const live = st === "connected" || st === "connecting" || st === "reconnecting";
  const activeId = ctx.tabs.active[ctx.tabs.space];
  return [
    { label: tr("New Tab"), run: ctx.newTab },
    { label: tr("New Folder"), run: () => ctx.newFolder() },
    {
      label: tr("New Split View"),
      disabled: !activeId,
      run: () => {
        const shown = onScreen(ctx.tabs);
        if (shown && !("tab" in shown)) leaves(shown).forEach((leaf) => leaf !== activeId && ctx.dispatch({ type: "unsplit", id: leaf }));
        else ctx.openTab("melon://start", "split");
      },
    },
    null,
    ...(space
      ? [
          { label: tr("Edit Space…"), run: () => ctx.editSpace(space.id) },
          { label: tr("Rename Space"), run: ctx.renameSpace },
          ...(remote
            ? [
                null,
                live
                  ? { label: st === "connected" ? tr("Disconnect from Server") : tr("Stop Connecting"), run: () => ctx.setConnected(space.id, false) }
                  : { label: tr("Connect to Server"), run: () => ctx.setConnected(space.id, true) },
              ]
            : []),
        ]
      : []),
    { label: tr("New Space…"), run: ctx.newSpace },
    null,
    { label: tr("Archived Tabs…"), run: ctx.showArchive },
    null,
    { label: tr("Hide Sidebar"), run: ctx.hideSidebar },
  ];
}

/** A Space's tile in the switcher (UI/SidebarView.swift:1643-1656). */
export function spaceMenu(ctx: MenuContext, space: Space, disconnected: boolean): MenuEntry[] {
  return [
    { label: tr("Edit Space…"), run: () => ctx.editSpace(space.id) },
    {
      label: tr("Rename…"),
      run: () => {
        ctx.dispatch({ type: "space", space: space.id });
        ctx.renameSpace();
      },
    },
    ...(space.folder?.environmentId
      ? [null, disconnected ? { label: tr("Connect"), run: () => ctx.setConnected(space.id, true) } : { label: tr("Disconnect"), run: () => ctx.setConnected(space.id, false) }]
      : []),
    null,
    { label: tr("Archived Tabs…"), run: ctx.showArchive },
    null,
    { label: tr("Delete Space"), destructive: true, disabled: ctx.spaces.length <= 1, run: () => ctx.deleteSpace(space.id) },
  ];
}

/** The New Space "+" button (UI/SidebarView.swift:1693). */
export const newSpaceMenu = (ctx: MenuContext): MenuEntry[] => [{ label: tr("Archived Tabs…"), run: ctx.showArchive }];

/**
 * The connection pill of a Space on a server: its click menu (UI/SidebarView.swift:3902-3911) or, with `rightClick`,
 * its right-click menu (:3995-4002).
 */
export function connectionMenu(
  ctx: MenuContext,
  space: string,
  conn: { state: string; detail?: string; stopped?: boolean } | null | undefined,
  rightClick = false,
): MenuEntry[] {
  const st = conn?.state;
  const busy = st === "connecting" || st === "reconnecting";
  const connect = { run: () => ctx.setConnected(space, true) };
  const first = rightClick
    ? { label: st === "connected" ? tr("Reconnect Now") : busy ? tr("Retry Now") : tr("Connect"), ...connect }
    : { label: st === "connected" ? tr("Reconnect Now") : conn?.stopped ? tr("Try Again") : busy ? tr("Retry Now") : tr("Connect"), ...connect };
  const showDetail = rightClick ? st === "offline" : st !== "connected";
  return [
    first,
    ...(st !== "disconnected" ? [{ label: busy ? tr("Stop Connecting") : tr("Disconnect"), run: () => ctx.setConnected(space, false) }] : []),
    ...(conn?.detail && showDetail ? [null, { label: conn.detail, disabled: true }] : []),
  ];
}

/** The address field in the sidebar (UI/SidebarView.swift:3724-3728). */
export function addressMenu(ctx: MenuContext): MenuEntry[] {
  const id = ctx.tabs.active[ctx.tabs.space];
  const tab = ctx.tabs.tabs.find((t) => t.id === id);
  if (!id || !tab) return [];
  return [
    { label: tr("Reload"), run: () => ctx.reload(id) },
    ...(!isToolURL(tab.url) && hasShareableLink(tab) ? [{ label: tr("Copy Link"), run: () => copy(cleanLink(tab.url)) }] : []),
    ...(splitHolding(ctx.tabs, id) ? [{ label: tr("Separate Tab"), run: () => ctx.dispatch({ type: "unsplit", id }) }] : []),
  ];
}

/** Split Left / Right / Up / Down: a new pane on that side, when the grid has room (UI/ContentTopBar.swift:336-344). */
export function directionalSplits(ctx: MenuContext, id: string): MenuEntry[] {
  const add = (edge: PaneEdge) => () => {
    const tab = crypto.randomUUID();
    ctx.dispatch({ type: "open", id: tab, url: "melon://start", background: true });
    ctx.dispatch({ type: "update", id: tab, title: tr("New Tab") });
    ctx.dispatch({ type: "split", id: tab, target: id, edge });
  };
  const rows: [string, PaneEdge, string][] = [
    [tr("Split Left"), "left", "rectangle.lefthalf.inset.filled"],
    [tr("Split Right"), "right", "rectangle.righthalf.inset.filled"],
    [tr("Split Up"), "top", "rectangle.tophalf.inset.filled"],
    [tr("Split Down"), "bottom", "rectangle.bottomhalf.inset.filled"],
  ];
  return rows.map(([label, edge, icon]) => ({ label, icon, disabled: !canSplitPane(ctx.tabs, id, edge), run: add(edge) }));
}

/** A pane header's "Split options" (UI/ContentTopBar.swift:293-311, tools :408-421), and a split pane's chip in the sidebar. */
export const paneMenu = (ctx: MenuContext, id: string): MenuEntry[] => [
  ...directionalSplits(ctx, id),
  null,
  ...ctx.tabs.tabs.filter((t) => t.id === id).map((t): MenuEntry => ({ label: t.hideHeader ? tr("Show Address Bar") : tr("Hide Address Bar"), icon: t.hideHeader ? "eye" : "eye.slash", run: () => ctx.dispatch({ type: "header", id: t.id, hidden: !t.hideHeader }) })),
  { label: tr("Separate Tab"), icon: "rectangle.badge.minus", run: () => ctx.dispatch({ type: "unsplit", id }) },
  { label: tr("Close Pane"), icon: "xmark", destructive: true, run: () => close(ctx, id) },
];

/** One tab of a split, in the split's menu (UI/SidebarView.swift:1046-1072). */
function splitTabMenu(ctx: MenuContext, t: Tab): MenuEntry[] {
  const state = ctx.pages[t.id];
  const link = hasShareableLink(t);
  return [
    { label: tr("Separate from Split View"), icon: "rectangle.badge.minus", run: () => ctx.dispatch({ type: "unsplit", id: t.id }) },
    null,
    // macOS lists the Mac's sharing services; Windows has its share sheet.
    { label: tr("Share…"), icon: "square.and.arrow.up", disabled: !link || !ctx.pages[t.id], run: () => ctx.command({ type: "page.share", page: t.id }) },
    {
      label: state?.muted ? tr("Unmute") : tr("Mute"),
      icon: state?.muted ? "speaker.wave.2" : "speaker.slash",
      disabled: !state?.audible && !state?.muted,
      run: () => ctx.mute(t.id, !state?.muted),
    },
    ...(link
      ? [
          { label: tr("Copy Link"), icon: "link", run: () => copy(cleanLink(t.url)) },
          { label: tr("Copy Link as Markdown"), icon: "text.badge.plus", run: () => copy(`[${titleOf(t).replace(/[[\]]/g, "\\$&")}](${cleanLink(t.url).replace(/\(/g, "%28").replace(/\)/g, "%29")})`) },
        ]
      : []),
    { label: t.hideHeader ? tr("Show Address Bar") : tr("Hide Address Bar"), icon: t.hideHeader ? "eye" : "eye.slash", run: () => ctx.dispatch({ type: "header", id: t.id, hidden: !t.hideHeader }) },
    null,
    {
      label: tr("Archive Item"),
      icon: "archivebox",
      disabled: !/^https?:/.test(t.url),
      run: () => ctx.dispatch({ type: "archive", id: t.id, at: Date.now() }),
    },
  ];
}

/** A split's row in the sidebar (UI/SidebarView.swift:998-1044): the split, then each tab in a submenu. */
export function splitMenu(ctx: MenuContext, member: string): MenuEntry[] {
  const tree = splitHolding(ctx.tabs, member);
  if (!tree) return [];
  const ids = leaves(tree);
  const order = ids.flatMap((id) => ctx.tabs.tabs.find((t) => t.id === id) ?? []);
  const first = order[0]!;
  const inPinned = order.some((t) => t.pinned || t.favorite);
  // Melon's "horizontal" axis puts panes side by side: Arc calls that a vertical split view.
  const sideBySide = !("tab" in tree) && tree.axis === "horizontal";
  const room = ids.some((id) => canSplitPane(ctx.tabs, id, sideBySide ? "right" : "bottom"));
  const today = sidebarOrder(ctx.tabs, first.space).filter((t) => !t.favorite && !t.pinned);
  const lastHere = Math.max(...ids.map((id) => today.findIndex((t) => t.id === id)));
  const below = today.slice(lastHere + 1).filter((t) => !splitHolding(ctx.tabs, t.id) && /^https?:/.test(t.url));
  const spaces = ctx.spaces.filter((s) => s.id !== first.space);
  return [
    { label: tr("Separate All Tabs"), icon: "rectangle.split.2x1.slash", run: () => ids.forEach((id) => ctx.dispatch({ type: "unsplit", id })) },
    {
      label: tr("Add Tab…"),
      icon: "plus.rectangle.on.rectangle",
      disabled: !room,
      run: () => {
        const last = ids[ids.length - 1]!;
        const tab = crypto.randomUUID();
        ctx.dispatch({ type: "open", id: tab, url: "melon://start" });
        ctx.dispatch({ type: "update", id: tab, title: tr("New Tab") });
        ctx.dispatch({ type: "split", id: tab, target: last, edge: sideBySide ? "right" : "bottom" });
        ctx.openLocation();
      },
    },
    {
      label: sideBySide ? tr("Convert to Horizontal Split View") : tr("Convert to Vertical Split View"),
      icon: sideBySide ? "rectangle.split.1x2" : "rectangle.split.2x1",
      run: () => ctx.dispatch({ type: "split.transpose", id: member }),
    },
    null,
    { label: tr("Tab Options"), disabled: true },
    ...order.map((t): MenuEntry => ({
      label: titleOf(t),
      icon: t.icon ?? (toolFor(t.url)?.icon || "globe"),
      submenu: splitTabMenu(ctx, t),
    })),
    null,
    { label: tr("Change Icon…"), icon: "face.smiling", disabled: !ctx.splitIcon, run: () => ctx.splitIcon?.(member) },
    { label: tr("Rename…"), icon: "pencil", disabled: !ctx.renameSplit, run: () => ctx.renameSplit?.(member) },
    null,
    {
      label: tr("Duplicate"),
      icon: "plus.square.on.square",
      run: () => {
        const map = new Map(order.map((t) => [t.id, duplicate(ctx, t)]));
        const copyTree = remapped(tree, map);
        if (copyTree) ctx.dispatch({ type: "split.add", node: copyTree });
      },
    },
    spaces.length
      ? {
          label: tr("Move to"),
          icon: "arrow.right.square",
          submenu: spaces.map((s): MenuEntry => ({
            label: s.name,
            spaceIcon: s.icon ?? "",
            run: () => {
              ctx.dispatch({ type: "split.move", id: member, space: s.id });
              ctx.dispatch({ type: "space", space: s.id });
            },
          })),
        }
      : { label: tr("Move to"), icon: "arrow.right.square", disabled: true },
    null,
    { label: tr("Archive Item"), icon: "archivebox", run: () => order.forEach((t) => ctx.dispatch({ type: "archive", id: t.id, at: Date.now() })) },
    {
      label: tr("Archive Tabs Below"),
      icon: "arrow.down.to.line",
      disabled: inPinned || below.length === 0,
      run: () => below.forEach((t) => ctx.dispatch({ type: "archive", id: t.id, at: Date.now() })),
    },
    null,
    { label: tr("Close Split"), icon: "xmark", destructive: true, run: () => ids.forEach((id) => close(ctx, id, true)) },
  ];
}

/** The page controls' "⋯" (UI/BrowserControls.swift:160-166). */
export function pageControlsMore(ctx: MenuContext, extensions: { loadUnpacked?(): void; installFromId?(): void }): MenuEntry[] {
  return [
    { label: tr("Open Web Store"), run: () => ctx.openTab("https://chromewebstore.google.com", "tab") },
    { label: tr("Load Unpacked Extension…"), disabled: !extensions.loadUnpacked, run: extensions.loadUnpacked },
    { label: tr("Install from ID / URL…"), disabled: !extensions.installFromId, run: extensions.installFromId },
    null,
    { label: tr("Show History"), run: () => ctx.openTab("melon://history", "tab") },
    {
      label: tr("Clear Browsing History"),
      destructive: true,
      run: () => {
        const space = ctx.spaces.find((s) => s.id === ctx.tabs.space);
        ctx.command({ type: "history.clear", profile: space?.profileId ?? space?.id ?? "" });
      },
    },
  ];
}

/** An extension's menu: on its tile in the controls popover (`grid`) or its pinned button in the toolbar, as macOS's
 * ExtensionTile and ExtensionToolbarButton (UI/BrowserControls.swift), plus Open Side Panel. */
export function extensionMenu(
  ctx: MenuContext,
  page: string,
  extension: { id: string; enabled?: boolean; hasOptions?: boolean; hasSidePanel?: boolean; panelOpen?: boolean },
  grid: boolean,
): MenuEntry[] {
  const enabled = extension.enabled !== false;
  return [
    ...(grid
      ? [
          { label: isPinned(extension.id) ? tr("Unpin from Toolbar") : tr("Pin to Toolbar"), run: () => togglePinned(extension.id) },
          {
            label: tr("Enabled"),
            checked: enabled,
            run: () => {
              ctx.command({ type: "extension.manage", page, id: extension.id, action: enabled ? "disable" : "enable" });
              // As on macOS, open pages reload so content scripts come and go with the extension.
              for (const t of ctx.tabs.tabs) if (/^https?:/.test(t.url) && !t.asleep) ctx.command({ type: "page.reload", page: t.id });
            },
          },
        ]
      : [{ label: tr("Unpin from Toolbar"), run: () => togglePinned(extension.id) }]),
    ...(extension.hasSidePanel && enabled
      ? [{ label: extension.panelOpen ? tr("Close Side Panel") : tr("Open Side Panel"), run: () => ctx.command({ type: "extension.sidepanel", page, id: extension.id }) }]
      : []),
    ...(extension.hasOptions !== false && enabled
      ? [{ label: tr("Options"), run: () => ctx.command({ type: "extension.manage", page, id: extension.id, action: "options" }) }]
      : []),
    { label: tr("Remove"), destructive: true, run: () => ctx.command({ type: "extension.manage", page, id: extension.id, action: "remove" }) },
  ];
}
