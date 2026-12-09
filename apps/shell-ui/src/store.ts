import type { Command, DownloadState, Event, Host, PageState, SessionEntry } from "@melon/bridge";
import { emptyTabs, leaves, onScreen, reduce, type TabsAction, type TabsState } from "@melon/shell-model";
import { useCallback, useEffect, useRef, useState } from "react";
import type { PendingPermission } from "./permissions.js";
import type { Space } from "./spaces.js";
import { picked } from "./menu.js";
import { isStartURL, isToolURL } from "./tools.js";
import { toolThemeFor } from "./settings.js";
import { IS_PRIVATE, OPEN_URL, PRIVATE_SPACE, WINDOW_ROLE } from "./windowRole.js";

const KEY = "melon.shell.tabs";
/** Each tab's Back/Forward list, and the Reopen Closed Tab list (the first window's, as its tabs are the session). */
const SESSIONS_KEY = "melon.shell.sessions";
const CLOSED_KEY = "melon.shell.closed";
type Session = { entries: SessionEntry[]; index: number };
type Closed = { url: string; space: string; session?: Session };

function load<T>(key: string, fallback: T): T {
  if (WINDOW_ROLE !== "primary") return fallback;
  try {
    return (JSON.parse(localStorage.getItem(key) ?? "") as T) ?? fallback;
  } catch {
    return fallback;
  }
}

/** Set when nothing was saved: the first window opens one New Tab, as macOS's does without a session. */
let fresh = false;

function restore(): TabsState {
  // A private window keeps nothing and starts from nothing (MainWindowController.Role.private).
  if (IS_PRIVATE) return emptyTabs(PRIVATE_SPACE.id);
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "") as TabsState;
    // Another window has the same Spaces with their Favorites, pinned tabs and folders, asleep, and none of the
    // first window's other tabs (macOS adopts them from the main window).
    if (WINDOW_ROLE === "secondary" && Array.isArray(saved.tabs)) {
      const kept = saved.tabs.filter((t) => t.favorite || t.pinned).map((t) => ({ ...t, asleep: true }));
      return { ...emptyTabs(saved.space), tabs: kept, folders: saved.folders ?? [], splitLabels: saved.splitLabels };
    }
    if (Array.isArray(saved.tabs) && saved.space) {
      let state: TabsState = { ...saved, folders: saved.folders ?? [], archive: saved.archive ?? [] };
      // A screenshot's or a recording's studio isn't brought back after a restart (TabModel.swift:2530).
      for (const t of state.tabs.filter((t) => /^melon:\/\/(screenshot|videostudio)\//.test(t.url)))
        state = reduce(state, { type: "close", id: t.id, force: true });
      return state;
    }
  } catch {
    // Nothing saved yet, or not readable: start empty.
  }
  fresh = WINDOW_ROLE === "primary";
  return emptyTabs("");
}

/**
 * The tabs, kept in step with the native pages: a page exists from the first time its tab is on screen, and goes when
 * the tab does.
 */
/** `archiveHours`: tabs left alone that long go to the archive (Settings ▸ General ▸ Tabs); 0 never archives. */
export function useShell(host: Host, spaces: readonly Space[], archiveHours = 12) {
  const [tabs, setTabs] = useState(restore);
  const [pages, setPages] = useState<Record<string, Partial<PageState>>>({});
  const [maximized, setMaximized] = useState(false);
  const [windowState, setWindowState] = useState<Extract<Event, { type: "window.state" }>>();
  const [wallpaper, setWallpaper] = useState<string>();
  const [downloads, setDownloads] = useState<readonly DownloadState[]>([]);
  const [found, setFound] = useState<{ page: string; matches: number; active: number } | null>(null);
  const [passwords, setPasswords] = useState<readonly { page: string; site: string; username: string; update: boolean }[]>([]);
  const [extensions, setExtensions] = useState<Record<string, readonly { id: string; name: string; icon: string; hasOptions?: boolean; hasSidePanel?: boolean; panelOpen?: boolean }[]>>({});
  const [permissions, setPermissions] = useState<readonly PendingPermission[]>([]);
  const created = useRef(new Set<string>());
  const moving = useRef<(id: string) => void>(() => {});
  const closed = useRef<Closed[]>(load<Closed[]>(CLOSED_KEY, []));
  // Where each tab closed last stood, so one whose page answers "Stay" to "Leave site?" comes back in its place.
  const lastClosed = useRef(new Map<string, { before?: string; favorite: boolean; pinned: boolean }>());
  const sessions = useRef<Record<string, Session>>(load<Record<string, Session>>(SESSIONS_KEY, {}));
  const saveSessions = useRef<ReturnType<typeof setTimeout>>();
  const keepSessions = useCallback(() => {
    if (WINDOW_ROLE !== "primary" || saveSessions.current) return;
    saveSessions.current = setTimeout(() => {
      saveSessions.current = undefined;
      localStorage.setItem(SESSIONS_KEY, JSON.stringify(sessions.current));
      localStorage.setItem(CLOSED_KEY, JSON.stringify(closed.current.slice(-25)));
    }, 1000);
  }, []);
  const apply = useCallback((action: TabsAction | { type: "reopen" } | { type: "copySession"; from: string; to: string }) => {
    if (action.type === "copySession") {
      const session = sessions.current[action.from];
      if (session) sessions.current[action.to] = session;
      return;
    }
    setTabs((state) => {
      // Another Space is another profile: the page is made again there.
      if (action.type === "move") moving.current(action.id);
      if (action.type === "reopen") {
        const last = closed.current.pop();
        if (!last) return state;
        // Back with its Back and Forward lists (macOS TabModel.reopenClosedTab).
        const id = crypto.randomUUID();
        if (last.session) sessions.current[id] = last.session;
        keepSessions();
        return reduce(state, { type: "open", id, url: last.url, space: last.space });
      }
      if (action.type === "close") {
        const tab = state.tabs.find((t) => t.id === action.id);
        if (tab) {
          const at = state.tabs.indexOf(tab);
          lastClosed.current.set(tab.id, { before: state.tabs[at + 1]?.id, favorite: !!tab.favorite, pinned: !!tab.pinned });
          if (lastClosed.current.size > 20) lastClosed.current.delete(lastClosed.current.keys().next().value!);
        }
        // A tool tab is not brought back: its session is gone with it.
        if (tab && !tab.pinned && tab.url && !tab.url.startsWith("melon:")) {
          closed.current.push({ url: tab.url, space: tab.space, session: sessions.current[tab.id] });
          keepSessions();
        }
        if (tab && !tab.pinned && !tab.favorite) delete sessions.current[action.id];
      }
      // What a tab was last used is kept so the ones left alone can be archived.
      if (action.type === "select" || action.type === "open") return reduce(state, { ...action, at: Date.now() });
      return reduce(state, action);
    });
  }, []);

  // Closing an editor tool tab with unsaved changes asks first (macOS TabModel.requestCloseTab: the web pane keeps
  // `window.__melonDirty`). Closes the page itself asks for (page.closed) go straight through `apply`.
  const tabsNow = useRef(tabs);
  tabsNow.current = tabs;
  const dirtyAsk = useRef<{ id: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const [discard, setDiscard] = useState<string | null>(null);
  const dispatch = useCallback(
    (action: Parameters<typeof apply>[0]) => {
      if (action.type === "close" && !action.force) {
        const tab = tabsNow.current.tabs.find((t) => t.id === action.id);
        if (tab && tab.url.startsWith("melon://editor/") && !dirtyAsk.current) {
          const id = action.id;
          host.send({ type: "page.dirty", page: id });
          // No answer (the page is gone): close.
          dirtyAsk.current = {
            id,
            timer: setTimeout(() => {
              dirtyAsk.current = null;
              apply({ type: "close", id });
            }, 1500),
          };
          return;
        }
      }
      apply(action);
    },
    [apply, host],
  );
  const answerDiscard = useCallback(
    (yes: boolean) => {
      setDiscard((id) => {
        if (id && yes) apply({ type: "close", id });
        return null;
      });
    },
    [apply],
  );

  // Tabs left alone for a while (twelve hours unless Settings says otherwise) are put in the archive, as on macOS.
  useEffect(() => {
    if (archiveHours <= 0) return;
    const sweep = () => dispatch({ type: "sweep", now: Date.now(), after: archiveHours * 3600_000 });
    sweep();
    const timer = setInterval(sweep, 60_000);
    return () => clearInterval(timer);
  }, [dispatch, archiveHours]);

  useEffect(() => {
    moving.current = (id) => {
      if (!created.current.delete(id)) return;
      host.send({ type: "page.close", page: id });
    };
  }, [host]);

  useEffect(() => {
    if (!fresh || !spaces.some((s) => s.id === tabs.space)) return;
    fresh = false;
    if (tabs.tabs.some((t) => t.space === tabs.space)) return;
    const id = crypto.randomUUID();
    dispatch({ type: "open", id, url: "melon://start" });
    dispatch({ type: "update", id, title: "New Tab" });
  }, [spaces, tabs, dispatch]);

  // Only the first window's tabs are the session.
  useEffect(() => {
    if (WINDOW_ROLE === "primary") localStorage.setItem(KEY, JSON.stringify(tabs));
  }, [tabs]);

  // Another window opens on a new tab, or on the address it was opened for.
  const opened = useRef(false);
  useEffect(() => {
    if (WINDOW_ROLE === "primary" || opened.current || !spaces.some((s) => s.id === tabs.space)) return;
    opened.current = true;
    const id = crypto.randomUUID();
    dispatch({ type: "open", id, url: OPEN_URL || "melon://start" });
    if (!OPEN_URL) dispatch({ type: "update", id, title: "New Tab" });
  }, [spaces, tabs.space, dispatch]);

  // A deleted Space takes its tabs and folders with it (the dialog says "N tabs close"); left in the saved session they stay
  // as tabs of a Space that no longer exists and the sync keeps them in the account, where a new device would restore them.
  useEffect(() => {
    if (WINDOW_ROLE !== "primary" || IS_PRIVATE || !spaces.length) return;
    const known = new Set(spaces.map((s) => s.id));
    for (const t of tabs.tabs) if (t.space && !known.has(t.space)) dispatch({ type: "close", id: t.id, force: true });
    for (const f of tabs.folders) if (f.space && !known.has(f.space)) dispatch({ type: "folder.delete", id: f.id });
  }, [spaces, tabs.tabs, tabs.folders, dispatch]);

  // A saved window may name a Space that is gone.
  useEffect(() => {
    if (spaces.length && !spaces.some((s) => s.id === tabs.space)) dispatch({ type: "space", space: spaces[0]!.id });
  }, [spaces, tabs.space, dispatch]);

  useEffect(() => {
    const shown = onScreen(tabs);
    for (const id of shown ? leaves(shown) : []) {
      const tab = tabs.tabs.find((t) => t.id === id);
      const space = spaces.find((s) => s.id === tab?.space);
      if (!tab || !space || created.current.has(id) || isStartURL(tab.url)) continue;
      created.current.add(id);
      // Settings ▸ Appearance ▸ Mini apps: dark, light, or matching the Space's background.
      const theme = toolThemeFor(space);
      const context = isToolURL(tab.url) ? ({ spaceId: space.id, theme } as const) : undefined;
      const session = sessions.current[id];
      const history = session && session.entries[session.index]?.url === tab.url ? session : undefined;
      host.send({ type: "page.create", page: id, profile: space.profileId, url: tab.url, context, history: history?.entries, historyIndex: history?.index });
    }
    for (const id of created.current) {
      if (tabs.tabs.some((t) => t.id === id && !t.asleep)) continue;
      created.current.delete(id);
      host.send({ type: "page.close", page: id });
    }
  }, [host, tabs, spaces]);

  useEffect(
    () =>
      host.listen((event: Event) => {
        if (event.type === "page.state") {
          const { type: _, page, ...state } = event;
          setPages((all) => ({ ...all, [page]: { ...all[page], ...state } }));
          dispatch({ type: "update", id: page, url: state.url, title: state.title, icon: state.favicon });
        } else if (event.type === "page.open") {
          const id = crypto.randomUUID();
          dispatch({ type: "open", id, url: event.url, background: event.background });
          // Alt-click: beside the page the link was in, as macOS's openInSplitWithCurrent.
          if (event.split && event.opener) dispatch({ type: "split", id, target: event.opener, edge: "right" });
        } else if (event.type === "page.adopted") {
          // The page exists already: its tab takes the page's id, and no create is sent for it.
          created.current.add(event.page);
          dispatch({ type: "open", id: event.page, url: event.url, background: event.background });
          if (event.split && event.opener) dispatch({ type: "split", id: event.page, target: event.opener, edge: "right" });
          // A tab whose page is asking "Leave site?" is back where it was (Leave closes it again).
          const was = event.kept ? lastClosed.current.get(event.page) : undefined;
          if (was) {
            dispatch({ type: "reorder", id: event.page, before: was.before, favorite: was.favorite, pinned: was.pinned });
            if (closed.current.at(-1)?.url === event.url) closed.current.pop();
          }
        } else if (event.type === "page.dirty") {
          const ask = dirtyAsk.current;
          if (ask && ask.id === event.page) {
            clearTimeout(ask.timer);
            dirtyAsk.current = null;
            if (event.dirty) setDiscard(event.page);
            else apply({ type: "close", id: event.page });
          }
        } else if (event.type === "page.closed") {
          apply({ type: "close", id: event.page });
        } else if (event.type === "page.session") {
          sessions.current[event.page] = { entries: event.entries, index: event.index };
          keepSessions();
        } else if (event.type === "page.focused") {
          dispatch({ type: "select", id: event.page });
        } else if (event.type === "find.result") {
          setFound({ page: event.page, matches: event.matches, active: event.active });
        } else if (event.type === "download.state") {
          const { type: _, ...item } = event;
          setDownloads((all) =>
            all.some((d) => d.id === item.id) ? all.map((d) => (d.id === item.id ? item : d)) : [item, ...all],
          );
        } else if (event.type === "download.removed") {
          setDownloads((all) => all.filter((d) => d.id !== event.id));
        } else if (event.type === "permission.request") {
          setPermissions((all) => [...all, { ...event, kinds: event.kinds.split(",").filter(Boolean) }]);
        } else if (event.type === "extensions.list") {
          setExtensions((all) => ({ ...all, [event.page]: event.items }));
        } else if (event.type === "menu.picked") {
          picked(event.token, event.index, { newTab: event.newTab });
        } else if (event.type === "password.save") {
          const { type: _, ...ask } = event;
          setPasswords((all) => [...all.filter((p) => p.page !== ask.page), ask]);
        } else if (event.type === "permission.canceled") {
          setPermissions((all) => all.filter((p) => p.id !== event.id));
        } else if (event.type === "window.state") {
          setMaximized(event.maximized);
          setWindowState((was) =>
            was && was.x === event.x && was.y === event.y && was.monitorWidth === event.monitorWidth && was.monitorHeight === event.monitorHeight &&
            was.monitorX === event.monitorX && was.monitorY === event.monitorY && was.backdrop === event.backdrop && was.blur === event.blur &&
            was.transparency === event.transparency && was.fullscreen === event.fullscreen && was.tiled === event.tiled &&
            was.buttons === event.buttons && was.platform === event.platform
              ? was
              : event,
          );
        } else if (event.type === "window.backdrop") {
          setWallpaper(event.image);
        }
      }),
    [host, dispatch, apply, keepSessions],
  );

  const command = useCallback((c: Command) => host.send(c), [host]);
  const answer = useCallback(
    (id: string, allow: boolean) => {
      host.send({ type: "permission.respond", id, allow });
      setPermissions((all) => all.filter((p) => p.id !== id));
    },
    [host],
  );
  const passwordAct = useCallback(
    (page: string, action: "save" | "never" | "dismiss") => {
      host.send({ type: "password.act", page, action });
      setPasswords((all) => all.filter((p) => p.page !== page));
    },
    [host],
  );
  return { tabs, pages, extensions, maximized, windowState, wallpaper, passwords, passwordAct, permissions, downloads, found, answer, dispatch, command, discard, answerDiscard };
}
