import type { Command, DownloadState, Event, Host, PageState } from "@melon/bridge";
import { emptyTabs, leaves, onScreen, reduce, type TabsAction, type TabsState } from "@melon/shell-model";
import { useCallback, useEffect, useRef, useState } from "react";
import type { PendingPermission } from "./permissions.js";
import type { Space } from "./spaces.js";
import { picked } from "./menu.js";
import { isStartURL, isToolURL } from "./tools.js";
import { toolThemeFor } from "./settings.js";

const KEY = "melon.shell.tabs";

/** Set when nothing was saved: the first window opens one New Tab, as macOS's does without a session. */
let fresh = false;

function restore(): TabsState {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "") as TabsState;
    if (Array.isArray(saved.tabs) && saved.space) return { ...saved, folders: saved.folders ?? [], archive: saved.archive ?? [] };
  } catch {
    // Nothing saved yet, or not readable: start empty.
  }
  fresh = true;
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
  const [downloads, setDownloads] = useState<readonly DownloadState[]>([]);
  const [found, setFound] = useState<{ page: string; matches: number; active: number } | null>(null);
  const [passwords, setPasswords] = useState<readonly { page: string; site: string; username: string; update: boolean }[]>([]);
  const [extensions, setExtensions] = useState<Record<string, readonly { id: string; name: string; icon: string }[]>>({});
  const [permissions, setPermissions] = useState<readonly PendingPermission[]>([]);
  const created = useRef(new Set<string>());
  const moving = useRef<(id: string) => void>(() => {});
  const closed = useRef<{ url: string; space: string }[]>([]);
  const dispatch = useCallback((action: TabsAction | { type: "reopen" }) => {
    setTabs((state) => {
      // Another Space is another profile: the page is made again there.
      if (action.type === "move") moving.current(action.id);
      if (action.type === "reopen") {
        const last = closed.current.pop();
        return last ? reduce(state, { type: "open", id: crypto.randomUUID(), url: last.url, space: last.space }) : state;
      }
      if (action.type === "close") {
        const tab = state.tabs.find((t) => t.id === action.id);
        // A tool tab is not brought back: its session is gone with it.
        if (tab && !tab.pinned && tab.url && !tab.url.startsWith("melon:")) closed.current.push({ url: tab.url, space: tab.space });
      }
      // What a tab was last used is kept so the ones left alone can be archived.
      if (action.type === "select" || action.type === "open") return reduce(state, { ...action, at: Date.now() });
      return reduce(state, action);
    });
  }, []);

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

  useEffect(() => localStorage.setItem(KEY, JSON.stringify(tabs)), [tabs]);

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
      host.send({ type: "page.create", page: id, profile: space.profileId, url: tab.url, context });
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
          dispatch({ type: "open", id: crypto.randomUUID(), url: event.url, background: event.background });
        } else if (event.type === "page.adopted") {
          // The page exists already: its tab takes the page's id, and no create is sent for it.
          created.current.add(event.page);
          dispatch({ type: "open", id: event.page, url: event.url, background: event.background });
        } else if (event.type === "page.closed") {
          dispatch({ type: "close", id: event.page });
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
          picked(event.token, event.index);
        } else if (event.type === "password.save") {
          const { type: _, ...ask } = event;
          setPasswords((all) => [...all.filter((p) => p.page !== ask.page), ask]);
        } else if (event.type === "permission.canceled") {
          setPermissions((all) => all.filter((p) => p.id !== event.id));
        } else if (event.type === "window.state") {
          setMaximized(event.maximized);
        }
      }),
    [host, dispatch],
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
  return { tabs, pages, extensions, maximized, passwords, passwordAct, permissions, downloads, found, answer, dispatch, command };
}
