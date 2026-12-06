import type { Command, Event, Host, PageState } from "@melon/bridge";
import { emptyTabs, leaves, onScreen, reduce, type TabsAction, type TabsState } from "@melon/shell-model";
import { useCallback, useEffect, useRef, useState } from "react";

export interface Space {
  id: string;
  name: string;
  color: string;
  icon: string;
}

export const SPACES: readonly Space[] = [
  { id: "personal", name: "Personal", color: "#7c6cf0", icon: "🍉" },
  { id: "work", name: "Work", color: "#2f9e8f", icon: "💼" },
];

const KEY = "melon.shell.tabs";

function restore(): TabsState {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "") as TabsState;
    if (Array.isArray(saved.tabs) && saved.space) return saved;
  } catch {
    // Nothing saved yet, or not readable: start empty.
  }
  return emptyTabs(SPACES[0]!.id);
}

/**
 * The tabs, kept in step with the native pages: a page exists from the first time its tab is on screen, and goes when
 * the tab does.
 */
export function useShell(host: Host) {
  const [tabs, setTabs] = useState(restore);
  const [pages, setPages] = useState<Record<string, Partial<PageState>>>({});
  const [maximized, setMaximized] = useState(false);
  const created = useRef(new Set<string>());
  const dispatch = useCallback((action: TabsAction) => setTabs((state) => reduce(state, action)), []);

  useEffect(() => localStorage.setItem(KEY, JSON.stringify(tabs)), [tabs]);

  useEffect(() => {
    const shown = onScreen(tabs);
    for (const id of shown ? leaves(shown) : []) {
      const tab = tabs.tabs.find((t) => t.id === id);
      if (!tab || created.current.has(id)) continue;
      created.current.add(id);
      host.send({ type: "page.create", page: id, profile: tab.space, url: tab.url });
    }
    for (const id of created.current) {
      if (tabs.tabs.some((t) => t.id === id)) continue;
      created.current.delete(id);
      host.send({ type: "page.close", page: id });
    }
  }, [host, tabs]);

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
        } else if (event.type === "window.state") {
          setMaximized(event.maximized);
        }
      }),
    [host, dispatch],
  );

  const command = useCallback((c: Command) => host.send(c), [host]);
  return { tabs, pages, maximized, dispatch, command };
}
