/**
 * App UI state for the browser-first shell. Holds the Space list, the
 * active Space (= active project), and per-Space tabs. Domain data lives in the Core; this is
 * just view state. Everything is a tab: web page · file (editor) · tool.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useClient, useConnected, useCoreEvent } from "@melon/client";
import type { PaneKind } from "@melon/layout";
import type { Space, SpaceId } from "@melon/types";
import { isSinglePane, toolURL } from "./toolUrl.js";

export interface AppTab {
  id: string;
  component: PaneKind;
  title: string;
  params?: Record<string, unknown>;
}

interface AppState {
  connected: boolean;
  spaces: Space[];
  activeSpaceId: SpaceId | null;
  activeSpace: Space | null;
  tabs: AppTab[];
  activeTabId: string | null;
  refreshSpaces: () => Promise<void>;
  createSpace: (name: string, folderPath?: string) => Promise<void>;
  setActiveSpace: (id: SpaceId) => void;
  openTab: (tab: AppTab) => void;
  closeTab: (id: string) => void;
  setActiveTab: (id: string) => void;
}

const Ctx = createContext<AppState | null>(null);

export function AppProvider(props: { children: ReactNode }): ReactNode {
  const client = useClient();
  const connected = useConnected();
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [activeSpaceId, setActiveSpaceId] = useState<SpaceId | null>(null);
  const [tabsBySpace, setTabsBySpace] = useState<Record<string, AppTab[]>>({});
  const [activeBySpace, setActiveBySpace] = useState<Record<string, string | null>>({});

  const refreshSpaces = useCallback(async () => {
    const list = await client.call("spaces.list", {});
    setSpaces(list);
    setActiveSpaceId((cur) => cur ?? list[0]?.id ?? null);
  }, [client]);

  useEffect(() => {
    if (connected) void refreshSpaces();
  }, [connected, refreshSpaces]);

  // Changes often come together (a reorder says so for every Space it moved): one reload covers them.
  const reload = useRef<ReturnType<typeof setTimeout> | null>(null);
  useCoreEvent("space.updated", () => {
    reload.current ??= setTimeout(() => {
      reload.current = null;
      void refreshSpaces().catch(() => {});
    }, 50);
  });
  useEffect(() => () => clearTimeout(reload.current ?? undefined), []);

  const createSpace = useCallback(
    async (name: string, folderPath?: string) => {
      const space = await client.call("spaces.create", {
        name,
        folder: folderPath ? { path: folderPath } : undefined,
      });
      await refreshSpaces();
      setActiveSpaceId(space.id);
    },
    [client, refreshSpaces],
  );

  const openTab = useCallback(
    (tab: AppTab) => {
      // In a single-pane tool tab there is no internal Dockview — opening a tab (e.g. clicking a file
      // in the Files pane) should open a NEW NATIVE Melon tab. window.open is turned into a Melon tab
      // by the engine, and the URL carries the pane kind + params so it renders the right tool.
      if (isSinglePane()) {
        window.open(toolURL(tab.component, tab.params ?? {}), "_blank");
        return;
      }
      if (!activeSpaceId) return;
      setTabsBySpace((m) => {
        const cur = m[activeSpaceId] ?? [];
        if (cur.some((t) => t.id === tab.id)) return m;
        return { ...m, [activeSpaceId]: [...cur, tab] };
      });
      setActiveBySpace((m) => ({ ...m, [activeSpaceId]: tab.id }));
    },
    [activeSpaceId],
  );

  const closeTab = useCallback(
    (id: string) => {
      if (!activeSpaceId) return;
      setTabsBySpace((m) => ({ ...m, [activeSpaceId]: (m[activeSpaceId] ?? []).filter((t) => t.id !== id) }));
    },
    [activeSpaceId],
  );

  const setActiveTab = useCallback(
    (id: string) => {
      if (!activeSpaceId) return;
      setActiveBySpace((m) => ({ ...m, [activeSpaceId]: id }));
    },
    [activeSpaceId],
  );

  const value = useMemo<AppState>(() => {
    const sid = activeSpaceId;
    return {
      connected,
      spaces,
      activeSpaceId,
      activeSpace: spaces.find((s) => s.id === sid) ?? null,
      tabs: sid ? (tabsBySpace[sid] ?? []) : [],
      activeTabId: sid ? (activeBySpace[sid] ?? null) : null,
      refreshSpaces,
      createSpace,
      setActiveSpace: setActiveSpaceId,
      openTab,
      closeTab,
      setActiveTab,
    };
  }, [
    connected,
    spaces,
    activeSpaceId,
    tabsBySpace,
    activeBySpace,
    refreshSpaces,
    createSpace,
    openTab,
    closeTab,
    setActiveTab,
  ]);

  return <Ctx.Provider value={value}>{props.children}</Ctx.Provider>;
}

export function useApp(): AppState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useApp must be used within <AppProvider>");
  return v;
}
