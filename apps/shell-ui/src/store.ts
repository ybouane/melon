import type { Command, DownloadState, Event, Host, PageState, SessionEntry } from "@melon/bridge";
import { adoptSynced, arrangeEverywhere, emptyTabs, leaves, onScreen, reduce, syncedMoves, type TabsAction, type TabsState } from "@melon/shell-model";
import { useCallback, useEffect, useRef, useState } from "react";
import type { PendingPermission } from "./permissions.js";
import type { Space } from "./spaces.js";
import { reloadInLanguage, takeReload } from "./languageReload.js";
import { picked } from "./menu.js";
import { isShellURL, isToolURL, shellTitle } from "./tools.js";
import { toolThemeFor, useSetting } from "./settings.js";
import { IS_PRIVATE, OPEN_URL, PRIVATE_SPACE, WINDOW_ROLE } from "./windowRole.js";
import { language, t as tr } from "@melon/i18n";

const KEY = "melon.shell.tabs";
/** Each tab's Back/Forward list, and the Reopen Closed Tab list (the first window's, as its tabs are the session). */
const SESSIONS_KEY = "melon.shell.sessions";
/** The Spaces this window has had, so a deleted one is told from one that has not arrived yet. */
const SPACES_KEY = "melon.shell.seenSpaces";
const CLOSED_KEY = "melon.shell.closed";
type Session = { entries: SessionEntry[]; index: number };
type Closed = { url: string; space: string; session?: Session };

/** A saved value that doesn't read back is kept aside (`<key>.corrupt`), as the next save writes over it. */
function setAside(key: string): void {
  const raw = localStorage.getItem(key);
  if (!raw) return;
  try {
    localStorage.setItem(`${key}.corrupt`, raw);
  } catch {
    // No room for a second copy.
  }
}

/** What the window carries across the reload a new language takes (languageReload.ts). */
const kept = takeReload<Carried>();
type Carried = {
  tabs: TabsState; rev: number; created: string[]; madeIn: [string, string][]; pages: Record<string, Partial<PageState>>;
  downloads: readonly DownloadState[]; sessions: Record<string, Session>; closed: Closed[];
};

function load<T>(key: string, fallback: T): T {
  if (WINDOW_ROLE !== "primary") return fallback;
  try {
    return (JSON.parse(localStorage.getItem(key) ?? "") as T) ?? fallback;
  } catch {
    setAside(key);
    return fallback;
  }
}

/**
 * Which run of the window this is and which save it is at, for sync (SyncSnapshot.saved): storage is written to disk a
 * while after it is set, so an app that was killed comes back with an older save.
 */
export const saved = { window: crypto.randomUUID(), from: 0, rev: 0 };

/** Set when nothing was saved: the first window opens one New Tab, as macOS's does without a session. */
let fresh = false;

/** The window's own pages (New Tab, History) are named in the language spoken now, not the one they were saved in. */
const renamed = (state: TabsState): TabsState => ({ ...state, tabs: state.tabs.map((t) => (isShellURL(t.url) ? { ...t, title: shellTitle(t.url) } : t)) });

function restore(): TabsState {
  if (kept) {
    saved.from = saved.rev = kept.rev;
    return renamed(kept.tabs);
  }
  // A private window keeps nothing and starts from nothing (MainWindowController.Role.private).
  if (IS_PRIVATE) return emptyTabs(PRIVATE_SPACE.id);
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) ?? "") as TabsState & { rev?: number };
    saved.from = saved.rev = stored.rev ?? 0;
    // Another window has the same Spaces with their Favorites, pinned tabs and folders, asleep, and none of the
    // first window's other tabs (macOS adopts them from the main window).
    if (WINDOW_ROLE === "secondary" && Array.isArray(stored.tabs)) {
      const kept = stored.tabs.filter((t) => t.favorite || t.pinned).map((t) => ({ ...adoptSynced(t), asleep: true }));
      return { ...emptyTabs(stored.space), tabs: kept, folders: stored.folders ?? [], splitLabels: stored.splitLabels };
    }
    if (Array.isArray(stored.tabs) && stored.space) {
      // No page is loaded yet: a tab another device moved simply is where it moved to.
      let state: TabsState = { ...stored, tabs: stored.tabs.map(adoptSynced), folders: stored.folders ?? [], archive: stored.archive ?? [] };
      // A screenshot's or a recording's studio isn't brought back after a restart (TabModel.swift:2530).
      for (const t of state.tabs.filter((t) => /^melon:\/\/(screenshot|videostudio)\//.test(t.url)))
        state = reduce(state, { type: "close", id: t.id, force: true });
      return renamed(state);
    }
  } catch {
    // Nothing saved yet, or not readable: start empty.
  }
  if (WINDOW_ROLE === "primary") setAside(KEY);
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
  const [pages, setPages] = useState<Record<string, Partial<PageState>>>(() => kept?.pages ?? {});
  const [maximized, setMaximized] = useState(false);
  const [windowState, setWindowState] = useState<Extract<Event, { type: "window.state" }>>();
  const [wallpaper, setWallpaper] = useState<string>();
  const [downloads, setDownloads] = useState<readonly DownloadState[]>(() => kept?.downloads ?? []);
  const [found, setFound] = useState<{ page: string; matches: number; active: number } | null>(null);
  const [passwords, setPasswords] = useState<readonly { page: string; site: string; username: string; update: boolean }[]>([]);
  const [extensions, setExtensions] = useState<Record<string, readonly { id: string; name: string; icon: string; hasOptions?: boolean; hasSidePanel?: boolean; panelOpen?: boolean }[]>>({});
  const [permissions, setPermissions] = useState<readonly PendingPermission[]>([]);
  const created = useRef(new Set<string>(kept?.created));
  /** The profile each page was made in. */
  const madeIn = useRef(new Map<string, string>(kept?.madeIn));
  const moving = useRef<(id: string) => void>(() => {});
  // Each Space's Chrome profile: favorites of every Space are placed by it (not in a private window, which has none).
  const profiles = useRef<Record<string, string>>({});
  profiles.current = IS_PRIVATE ? {} : Object.fromEntries(spaces.map((s) => [s.id, s.profileId]));
  const closed = useRef<Closed[]>(kept?.closed ?? load<Closed[]>(CLOSED_KEY, []));
  // Where each tab closed last stood, so one whose page answers "Stay" to "Leave site?" comes back in its place.
  const lastClosed = useRef(new Map<string, { before?: string; favorite: boolean; pinned: boolean; recorded: boolean }>());
  const sessions = useRef<Record<string, Session>>(kept?.sessions ?? load<Record<string, Session>>(SESSIONS_KEY, {}));
  const saveSessions = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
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
    const step = (state: TabsState): TabsState => {
      // Another Space is another profile: the page is made again there.
      if (action.type === "move") moving.current(action.id);
      if (action.type === "reopen") {
        const last = closed.current.pop();
        if (!last) return state;
        // Back with its Back and Forward lists (macOS TabModel.reopenClosedTab).
        const id = crypto.randomUUID();
        if (last.session) sessions.current[id] = last.session;
        keepSessions();
        // A tab of a Space deleted since comes back in this one (macOS reopens in the current Space).
        const gone = Object.keys(profiles.current).length > 0 && !(last.space in profiles.current);
        return reduce(state, { type: "open", id, url: last.url, space: gone ? state.space : last.space });
      }
      if (action.type === "close") {
        const tab = state.tabs.find((t) => t.id === action.id);
        // A tab that only goes to sleep is still there: reopening it would make a second one.
        const sleeps = !action.force && !!(tab?.pinned || tab?.favorite || tab?.everywhere);
        // A tool tab is not brought back: its session is gone with it.
        const record = !!tab && !sleeps && !tab.pinned && !!tab.url && !tab.url.startsWith("melon:");
        if (tab) {
          const at = state.tabs.indexOf(tab);
          lastClosed.current.set(tab.id, { before: state.tabs[at + 1]?.id, favorite: !!tab.favorite, pinned: !!tab.pinned, recorded: record });
          if (lastClosed.current.size > 20) lastClosed.current.delete(lastClosed.current.keys().next().value!);
        }
        if (tab && record) {
          closed.current.push({ url: tab.url, space: tab.space, session: sessions.current[tab.id] });
          keepSessions();
        }
        if (tab && !tab.pinned && !tab.favorite) delete sessions.current[action.id];
      }
      if (action.type === "remote") {
        // A tab another device took to another Space is made again there: another Space is another profile.
        for (const t of action.tabs) if (state.tabs.find((x) => x.id === t.id && x.space !== t.space)) moving.current(t.id);
        return reduce(state, { ...action, loaded: [...created.current], at: Date.now() });
      }
      // What a tab was last used is kept so the ones left alone can be archived.
      if (action.type === "select" || action.type === "open") return reduce(state, { ...action, at: Date.now() });
      return reduce(state, action);
    };
    setTabs((state) => arrangeEverywhere(step(state), profiles.current));
  }, []);
  // The Spaces (and so their profiles) load after the tabs, and change.
  useEffect(() => {
    setTabs((state) => arrangeEverywhere(state, profiles.current));
  }, [spaces]);

  // Closing an editor tool tab with unsaved changes asks first (macOS TabModel.requestCloseTab: the web pane keeps
  // `window.__melonDirty`). Closes the page itself asks for (page.closed) go straight through `apply`.
  const tabsNow = useRef(tabs);
  tabsNow.current = tabs;
  const dirtyAsk = useRef<{ id: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const discardNow = useRef<string | null>(null);
  const [discard, setDiscard] = useState<string | null>(null);
  /** Editor tabs closed together with one being asked about: each is asked in turn. */
  const toAsk = useRef<string[]>([]);
  const dispatch = useCallback(
    (action: Parameters<typeof apply>[0]) => {
      if (action.type === "close" && !action.force) {
        const tab = tabsNow.current.tabs.find((t) => t.id === action.id);
        if (tab && tab.url.startsWith("melon://editor/") && (dirtyAsk.current || discardNow.current)) {
          if (!toAsk.current.includes(action.id)) toAsk.current.push(action.id);
          return;
        }
        if (tab && tab.url.startsWith("melon://editor/")) {
          const id = action.id;
          host.send({ type: "page.dirty", page: id });
          // No answer (the page is gone): close.
          dirtyAsk.current = {
            id,
            timer: setTimeout(() => {
              dirtyAsk.current = null;
              apply({ type: "close", id });
              const next = toAsk.current.shift();
              if (next) setTimeout(() => dispatch({ type: "close", id: next }));
            }, 1500),
          };
          return;
        }
      }
      apply(action);
    },
    [apply, host],
  );
  const askNext = useCallback(() => {
    const id = toAsk.current.shift();
    if (id) dispatch({ type: "close", id });
  }, [dispatch]);
  const answerDiscard = useCallback(
    (yes: boolean) => {
      const id = discardNow.current;
      discardNow.current = null;
      setDiscard(null);
      if (id && yes) apply({ type: "close", id });
      askNext();
    },
    [apply, askNext],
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
      madeIn.current.delete(id);
      host.send({ type: "page.close", page: id });
    };
  }, [host]);

  useEffect(() => {
    if (!fresh || !spaces.some((s) => s.id === tabs.space)) return;
    fresh = false;
    if (tabs.tabs.some((t) => t.space === tabs.space)) return;
    const id = crypto.randomUUID();
    dispatch({ type: "open", id, url: "melon://start" });
    dispatch({ type: "update", id, title: tr("New Tab") });
  }, [spaces, tabs, dispatch]);

  // Only the first window's tabs are the session.
  useEffect(() => {
    if (WINDOW_ROLE === "primary") localStorage.setItem(KEY, JSON.stringify({ ...tabs, rev: ++saved.rev }));
  }, [tabs]);

  // Another window opens on a new tab, or on the address it was opened for.
  const opened = useRef(false);
  useEffect(() => {
    if (WINDOW_ROLE === "primary" || opened.current || !spaces.some((s) => s.id === tabs.space)) return;
    opened.current = true;
    const id = crypto.randomUUID();
    dispatch({ type: "open", id, url: OPEN_URL || "melon://start" });
    if (!OPEN_URL) dispatch({ type: "update", id, title: tr("New Tab") });
  }, [spaces, tabs.space, dispatch]);

  // A deleted Space takes its tabs and folders with it (the dialog says "N tabs close"); left in the saved session they stay
  // as tabs of a Space that no longer exists and the sync keeps them in the account, where a new device would restore them.
  // Only a Space seen here counts as deleted: one whose record is still on its way must not take its tabs with it (that
  // deleted them on every device).
  const seenSpaces = useRef(new Set<string>(load<string[]>(SPACES_KEY, [])));
  useEffect(() => {
    if (WINDOW_ROLE !== "primary" || IS_PRIVATE || !spaces.length) return;
    const known = new Set(spaces.map((s) => s.id));
    const gone = (id: string) => !known.has(id) && seenSpaces.current.has(id);
    // Favorites of every Space move out of a deleted one instead of closing with it.
    const deleted = new Set([...tabs.tabs.filter((t) => t.everywhere).flatMap((t) => [t.space, t.filed ?? ""])].filter((id) => id && gone(id)));
    for (const id of deleted) setTabs((state) => arrangeEverywhere(state, profiles.current, id));
    for (const t of tabs.tabs) if (t.space && gone(t.space) && !t.everywhere) dispatch({ type: "close", id: t.id, force: true });
    for (const f of tabs.folders) if (f.space && gone(f.space)) dispatch({ type: "folder.delete", id: f.id });
    if (spaces.some((s) => !seenSpaces.current.has(s.id))) {
      for (const s of spaces) seenSpaces.current.add(s.id);
      localStorage.setItem(SPACES_KEY, JSON.stringify([...seenSpaces.current].slice(-300)));
    }
  }, [spaces, tabs.tabs, tabs.folders, dispatch]);

  // A saved window may name a Space that is gone.
  useEffect(() => {
    if (spaces.length && !spaces.some((s) => s.id === tabs.space)) dispatch({ type: "space", space: spaces[0]!.id });
  }, [spaces, tabs.space, dispatch]);

  // A page another device moved goes there the next time its tab is shown, never under someone reading it.
  useEffect(() => {
    const { release, go } = syncedMoves(tabs);
    for (const id of release) dispatch({ type: "release", id });
    for (const { id, url } of go) {
      if (created.current.has(id)) host.send({ type: "page.navigate", page: id, url });
      dispatch({ type: "update", id, url });
    }
  }, [host, tabs, dispatch]);

  useEffect(() => {
    // A Space given another profile ("Own profile", here or on another device): its pages are made again in it.
    for (const id of created.current) {
      const tab = tabs.tabs.find((t) => t.id === id);
      const profile = spaces.find((s) => s.id === tab?.space)?.profileId;
      if (!profile) continue;
      const was = madeIn.current.get(id);
      if (was === undefined) madeIn.current.set(id, profile);
      else if (was !== profile) {
        created.current.delete(id);
        madeIn.current.delete(id);
        host.send({ type: "page.close", page: id });
      }
    }
    const shown = onScreen(tabs);
    for (const id of shown ? leaves(shown) : []) {
      const tab = tabs.tabs.find((t) => t.id === id);
      const space = spaces.find((s) => s.id === tab?.space);
      // Where it is to be: a tab with no page yet goes straight to where another device moved it.
      const url = tab?.syncedUrl ?? tab?.url;
      if (!tab || !space || url === undefined || created.current.has(id) || isShellURL(url)) continue;
      created.current.add(id);
      madeIn.current.set(id, space.profileId);
      // Settings ▸ Appearance ▸ Mini apps: dark, light, or matching the Space's background.
      const theme = toolThemeFor(space);
      const context = isToolURL(url) ? ({ spaceId: space.id, theme, language: language() } as const) : undefined;
      const session = sessions.current[id];
      const history = session && session.entries[session.index]?.url === url ? session : undefined;
      host.send({ type: "page.create", page: id, profile: space.profileId, url, context, history: history?.entries, historyIndex: history?.index });
    }
    for (const id of created.current) {
      if (tabs.tabs.some((t) => t.id === id && !t.asleep)) continue;
      created.current.delete(id);
      madeIn.current.delete(id);
      host.send({ type: "page.close", page: id });
    }
  }, [host, tabs, spaces]);

  // An open tool follows its Space's look and Settings ▸ Mini apps as they change (macOS pushToolTheme).
  const toolTheme = useSetting("toolTheme");
  const look = useSetting("look");
  const told = useRef(new Map<string, string>());
  useEffect(() => {
    for (const id of created.current) {
      const tab = tabs.tabs.find((t) => t.id === id);
      const space = spaces.find((s) => s.id === tab?.space);
      if (!tab || !space || !isToolURL(tab.url)) continue;
      const context = { spaceId: space.id, theme: toolThemeFor(space), language: language() };
      const key = `${context.spaceId}:${context.theme}:${context.language}`;
      if (told.current.get(id) === key) continue;
      told.current.set(id, key);
      host.send({ type: "page.context", page: id, context });
    }
  }, [host, tabs, spaces, toolTheme, look]);

  // Another language: the window reloads in it, keeping its tabs and their pages.
  const carried = useRef<() => Carried>(null!);
  carried.current = () => ({
    tabs, rev: saved.rev, created: [...created.current], madeIn: [...madeIn.current], pages, downloads,
    sessions: sessions.current, closed: closed.current,
  });
  useEffect(
    () => host.listen((event) => { if (event.type === "app.relanguage") reloadInLanguage(host, event, carried.current()); }),
    [host],
  );

  // A tab opened from a link goes right under the one it came from, after the ones opened from it before.
  const openedFrom = useRef(new Map<string, string[]>());
  const fromOpener = (opener: string | undefined, id: string) => {
    if (!opener) return {};
    const siblings = openedFrom.current.get(opener) ?? [];
    openedFrom.current.set(opener, [...siblings, id]);
    return { from: opener, siblings };
  };

  useEffect(
    () =>
      host.listen((event: Event) => {
        if (event.type === "page.state") {
          const { type: _, page, ...state } = event;
          setPages((all) => ({ ...all, [page]: { ...all[page], ...state } }));
          dispatch({ type: "update", id: page, url: state.url, title: state.title, icon: state.favicon });
        } else if (event.type === "page.open") {
          const id = crypto.randomUUID();
          dispatch({ type: "open", id, url: event.url, background: event.background, ...fromOpener(event.opener, id) });
          // Alt-click: beside the page the link was in, as macOS's openInSplitWithCurrent.
          if (event.split && event.opener) dispatch({ type: "split", id, target: event.opener, edge: "right" });
        } else if (event.type === "page.adopted") {
          // The page exists already: its tab takes the page's id, and no create is sent for it.
          created.current.add(event.page);
          dispatch({ type: "open", id: event.page, url: event.url, background: event.background, ...fromOpener(event.opener, event.page) });
          if (event.split && event.opener) dispatch({ type: "split", id: event.page, target: event.opener, edge: "right" });
          // A tab whose page is asking "Leave site?" is back where it was (Leave closes it again).
          const was = event.kept ? lastClosed.current.get(event.page) : undefined;
          if (was) {
            dispatch({ type: "reorder", id: event.page, before: was.before, favorite: was.favorite, pinned: was.pinned });
            if (was.recorded && closed.current.at(-1)?.url === event.url) closed.current.pop();
          }
        } else if (event.type === "page.dirty") {
          const ask = dirtyAsk.current;
          if (ask && ask.id === event.page) {
            clearTimeout(ask.timer);
            dirtyAsk.current = null;
            if (event.dirty) {
              discardNow.current = event.page;
              setDiscard(event.page);
            } else {
              apply({ type: "close", id: event.page });
              askNext();
            }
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
            all.some((d) => d.id === item.id) ? all.map((d) => (d.id === item.id ? { ...item, thumbnail: d.thumbnail } : d)) : [item, ...all],
          );
        } else if (event.type === "download.thumbnail") {
          setDownloads((all) => all.map((d) => (d.id === event.id ? { ...d, thumbnail: event.data } : d)));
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
        } else if (event.type === "password.gone") {
          setPasswords((all) => all.filter((p) => p.page !== event.page));
        } else if (event.type === "permission.canceled") {
          setPermissions((all) => all.filter((p) => p.id !== event.id));
        } else if (event.type === "window.state") {
          setMaximized(event.maximized);
          setWindowState((was) =>
            was && was.x === event.x && was.y === event.y && was.monitorWidth === event.monitorWidth && was.monitorHeight === event.monitorHeight &&
            was.monitorX === event.monitorX && was.monitorY === event.monitorY && was.backdrop === event.backdrop && was.blur === event.blur &&
            was.transparency === event.transparency && was.fullscreen === event.fullscreen &&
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
    (id: string, allow: boolean, once?: boolean) => {
      host.send({ type: "permission.respond", id, allow, ...(once ? { once } : {}) });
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
