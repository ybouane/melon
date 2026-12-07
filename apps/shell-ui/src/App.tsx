import type { PaneEdge } from "@melon/shell-model";
import { showMenu } from "./menu.js";
import type { Host, Material } from "@melon/bridge";
import { leaves, onScreen, paneFrames, resolveInput, type Divider } from "@melon/shell-model";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Favicon, Icon } from "./icons.js";
import { AddressText, Sidebar } from "./Sidebar.js";
import { accentOf, hexColor, patchOf, useSpaces } from "./spaces.js";
import { DEFAULT_BACKGROUND, parseBackground, surfaceFor } from "./spaceBackground.js";
import { callCore } from "./core.js";
import { PageControls } from "./PageControls.js";
import { useCloudSync } from "./Sync.js";
import { useUpdate } from "./Updates.js";
import { useShell } from "./store.js";
import { CommandBar } from "./CommandBar.js";
import { SettingsPanel } from "./SettingsPanel.js";
import { searchURL, useSettings } from "./settings.js";
import { StartPage } from "./StartPage.js";
import { SpaceEditor, type SpaceLook } from "./SpaceEditor.js";
import { Archive } from "./Archive.js";
import { Downloads } from "./Downloads.js";
import { needsOnboarding, Onboarding } from "./Onboarding.js";
import { FindBar } from "./FindBar.js";
import { describe } from "./permissions.js";
import { internalPage, isStartURL, isToolURL, toolFor, toolURL } from "./tools.js";

/** The window's outline with the page area cut out, as a clip-path. */
const holeOf = (a: { x: number; y: number; width: number; height: number }) =>
  `polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0, ${a.x}px ${a.y}px, ${a.x}px ${a.y + a.height}px, ${a.x + a.width}px ${a.y + a.height}px, ${a.x + a.width}px ${a.y}px, ${a.x}px ${a.y}px)`;
/** The strip above each pane of a split: its tab's name, and closing it. */
const HEADER_HEIGHT = 28;
// Between a lower pane's header and its page.
const HEADER_GAP = 4;
// The window's own buttons at the title strip's right end, which a top pane's header stops before.
const WINDOW_BUTTONS = 3 * 46 + 8;
const BAR_RADIUS = 12;

/** What the command bar does with its text: open a new tab, or take the current one elsewhere. */
type Bar = { target: "new" | "current"; text: string } | { target: "space"; id?: string } | null;

export function App({ host }: { host: Host }) {
  const { spaces, create, update, remove, reload } = useSpaces(host);
  // What the window wears while the Space editor is open: the edited look, before it is saved.
  const [preview, setPreview] = useState<SpaceLook>();
  const [showSettings, setShowSettings] = useState(false);
  // The window's material follows the Space's background (below), not Settings alone.
  const keepMaterial = useCallback((_: Material) => {}, []);
  const { settings, change } = useSettings(keepMaterial, host);
  const { tabs, pages, extensions, maximized, passwords, passwordAct, permissions, downloads, found, answer, dispatch, command } = useShell(host, spaces, settings.archiveHours);
  useCloudSync(host, tabs, spaces, dispatch, reload);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [finding, setFinding] = useState(false);
  const [showDownloads, setShowDownloads] = useState(false);
  const [showArchive, setShowArchive] = useState(false);
  const [showControls, setShowControls] = useState(false);
  const [bar, setBar] = useState<Bar>(null);
  const [collapsed, setCollapsed] = useState(false);
  // The title strip drags the window except where there are buttons and the address field.
  const noDrag = useRef("");
  useEffect(() => {
    const report = () => {
      const rects = [...document.querySelectorAll<HTMLElement>(".titlebar button, .titlebar .address, .toggle, .pane-header button")].map((el) => {
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
      });
      const key = JSON.stringify(rects);
      if (key !== noDrag.current) {
        noDrag.current = key;
        command({ type: "window.noDrag", rects });
      }
    };
    report();
    const observer = new MutationObserver(report);
    observer.observe(document.querySelector(".titlebar")!, { childList: true, subtree: true, attributes: true });
    window.addEventListener("resize", report);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", report);
    };
  }, [command, collapsed, slot]);
  const [dragTab, setDragTab] = useState(false);
  const [welcome, setWelcome] = useState(needsOnboarding);
  // The guide is a window of its own, as on macOS: the window becomes its card, then the browser again.
  useEffect(() => host.send({ type: "window.mode", mode: welcome ? "guide" : "browser" }), [host, welcome]);
  const [switcher, setSwitcher] = useState<{ list: string[]; at: number } | null>(null);
  const recent = useRef<string[]>([]);
  const [edge, setEdge] = useState<{ tab: string; edge: PaneEdge } | null>(null);
  const [area, setArea] = useState({ x: 0, y: 0, width: 0, height: 0 });
  const content = useRef<HTMLDivElement>(null);
  const barBox = useRef<HTMLFormElement>(null);
  const barPanel = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);

  const appUpdate = useUpdate(host);
  const space = spaces.find((s) => s.id === tabs.space);
  // The Space's own background (as macOS's SpaceBackground), else the one chosen before Spaces had their own.
  const background =
    parseBackground(preview ? preview.background : space?.background) ?? parseBackground(settings.look) ?? DEFAULT_BACKGROUND;
  const surface = surfaceFor(preview ? preview.accent : space?.accent, preview ? preview.accent2 : space?.accent2, background);
  // Glass shows the desktop through the system's blur; Flat covers the window, so it needs none.
  const material: Material = background.style === "glass" ? settings.material : "none";
  useEffect(() => host.send({ type: "window.material", material }), [host, material]);
  // A Space on a server is brought online when it is opened, and its state is shown in the sidebar.
  const [connection, setConnection] = useState<{ state: string; detail?: string } | null>(null);
  const remoteId = space?.folder?.environmentId ? space.id : undefined;
  useEffect(() => {
    setConnection(null);
    if (!remoteId) return;
    let gone = false;
    const poll = async () => {
      const all = await callCore<{ spaceId: string; state: string; detail?: string }[]>(host, "remote.spaceStatus", {}, 5000).catch(() => []);
      if (!gone) setConnection(all.find((c) => c.spaceId === remoteId) ?? null);
    };
    void callCore(host, "remote.connectSpace", { spaceId: remoteId }, 90_000).catch(() => {}).then(poll);
    const timer = setInterval(() => void poll(), 4000);
    return () => {
      gone = true;
      clearInterval(timer);
    };
  }, [host, remoteId]);
  const activeId = tabs.active[tabs.space];
  // The tab switcher's pictures: taken a moment after a tab shows (only a page on screen can be copied).
  const [thumbs, setThumbs] = useState<Record<string, string>>({});
  useEffect(
    () => host.listen((e) => e.type === "page.thumbnail" && setThumbs((old) => ({ ...old, [e.page]: e.image }))),
    [host],
  );
  // A screenshot from the page controls opens in a tab of its own.
  const openTabRef = useRef<(url: string) => void>(() => {});
  useEffect(() => host.listen((e) => e.type === "page.screenshot" && openTabRef.current(e.url)), [host]);
  const active = tabs.tabs.find((t) => t.id === activeId);
  const page = activeId ? pages[activeId] : undefined;
  useEffect(() => {
    if (!activeId || page?.loading) return;
    const t = setTimeout(() => host.send({ type: "page.thumbnail", page: activeId }), 650);
    return () => clearTimeout(t);
  }, [host, activeId, page?.loading, page?.url, switcher === null]);
  const shown = onScreen(tabs);
  // The space around the page and between split panes, and the page's corners (Settings ▸ Appearance ▸ Layout).
  const GAP = settings.pageMargin;
  const PAGE_RADIUS = settings.pageCorners;
  const layout = shown ? paneFrames(shown, area, GAP) : { panes: [], dividers: [] };

  useLayoutEffect(() => {
    const element = content.current!;
    const measure = () => {
      const { x, y, width, height } = element.getBoundingClientRect();
      setArea({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, []);

  const split = layout.panes.length > 1;
  const HEADER = settings.paneHeaders ? HEADER_HEIGHT : 0;
  const frames = JSON.stringify(
    layout.panes.map(({ tab, ...box }) => ({
      page: tab,
      ...box,
      y: split && box.y > area.y ? box.y + HEADER + HEADER_GAP : box.y,
      height: split && box.y > area.y ? box.height - HEADER - HEADER_GAP : box.height,
      radius: PAGE_RADIUS,
    })),
  );
  // A start tab that goes somewhere gets its page now, which is placed by this frame list again.
  const pagesShown = layout.panes.filter((p) => !isStartURL(tabs.tabs.find((t) => t.id === p.tab)?.url ?? "")).map((p) => p.tab).join();
  useEffect(() => command({ type: "layout.set", frames: JSON.parse(frames) }), [command, frames, pagesShown]);
  // Pane headers in the title strip must take clicks there: report the window's no-drag areas again.
  useEffect(() => {
    const t = setTimeout(() => window.dispatchEvent(new Event("resize")), 50);
    return () => clearTimeout(t);
  }, [frames]);

  const panel = showDownloads || showArchive || showControls;
  const ask = permissions.find((p) => p.page === activeId);
  const save = passwords.find((p) => p.page === activeId);
  const askId = ask?.id ?? (save ? `save:${save.page}` : undefined);
  const barOpen = bar?.target;
  useLayoutEffect(() => {
    const box = welcome ? card.current : barOpen ? (barBox.current ?? barPanel.current) : dragTab ? content.current : card.current;
    if (!box) return command({ type: "overlay.set", rect: null });
    const { x, y, width, height } = box.getBoundingClientRect();
    command({
      type: "overlay.set",
      rect: {
        x: Math.round(x),
        y: Math.round(y),
        width: Math.round(width),
        height: Math.round(height),
        // Settings has the macOS dialog's rounder corners.
        radius: showSettings && box === card.current && !welcome ? 16 : BAR_RADIUS,
      },
    });
  }, [command, barOpen, askId, panel, finding, showSettings, area, dragTab, switcher, welcome]);

  // The keyboard goes to the tab that comes to the front, and back to it when the command bar closes.
  useEffect(() => {
    if (activeId && !barOpen) command({ type: "page.focus", page: activeId });
  }, [command, activeId, barOpen]);

  useEffect(() => {
    if (activeId) recent.current = [activeId, ...recent.current.filter((id) => id !== activeId)].slice(0, 50);
  }, [activeId]);

  // Extensions come and go while a page is open (installed, enabled, turned off): ask again now and then.
  useEffect(() => {
    if (!activeId || (active && isToolURL(active.url))) return;
    const ask = () => command({ type: "extensions.query", page: activeId });
    ask();
    const timer = setInterval(ask, 4000);
    return () => clearInterval(timer);
  }, [command, activeId, active?.url]);

  const newTab = useCallback(() => setBar({ target: "new", text: "" }), []);
  const run = useCallback(
    (name: string) => {
      if (name === "newTab") newTab();
      else if (name === "location")
        setBar({ target: "current", text: active && !isToolURL(active.url) && !isStartURL(active.url) ? active.url : "" });
      else if (name === "dismiss") {
        setBar(null);
        setSwitcher(null);
        setShowDownloads(false);
        setShowArchive(false);
        setShowSettings(false);
      } else if (name === "settings") setShowSettings(true);
      else if (name === "closeTab" && activeId) dispatch({ type: "close", id: activeId });
      else if (name === "reload" && activeId) command({ type: "page.reload", page: activeId });
      else if (name === "find" && activeId) setFinding(true);
      else if (name === "reopenTab") dispatch({ type: "reopen" });
      else if (name === "nextTab" || name === "prevTab") {
        // Most recently used first: the first step goes to the tab before this one; holding Ctrl keeps stepping.
        const here = tabs.tabs.filter((t) => t.space === tabs.space && !t.asleep);
        const order = [
          ...recent.current.filter((id) => here.some((t) => t.id === id)),
          ...here.map((t) => t.id).filter((id) => !recent.current.includes(id)),
        ];
        if (order.length < 2) return;
        setSwitcher((now) => {
          const list = now?.list ?? order;
          const at = now ? now.at : 0;
          const step = name === "nextTab" ? 1 : -1;
          return { list, at: (at + step + list.length) % list.length };
        });
      } else if (name === "ctrlUp") {
        setSwitcher((now) => {
          if (now) dispatch({ type: "select", id: now.list[now.at]! });
          return null;
        });
      } else if (/^tab\d$/.test(name)) {
        const here = tabs.tabs.filter((t) => t.space === tabs.space);
        const target = name === "tab9" ? here[here.length - 1] : here[Number(name.slice(3)) - 1];
        if (target) dispatch({ type: "select", id: target.id });
      }
    },
    [activeId, active, command, dispatch, newTab, tabs],
  );
  useEffect(() => host.listen((e) => e.type === "shortcut" && run(e.name)), [host, run]);
  // The same shortcuts while the UI itself has the keyboard; pages pass theirs through the native shell.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase();
      const name =
        key === "escape"
          ? "dismiss"
          : e.ctrlKey && e.key === ","
            ? "settings"
            : e.ctrlKey &&
            (e.shiftKey && key === "t"
              ? "reopenTab"
              : e.key === "Tab"
                ? e.shiftKey
                  ? "prevTab"
                  : "nextTab"
                : /^[1-9]$/.test(key)
                  ? `tab${key}`
                  : ({ t: "newTab", k: "newTab", l: "location", w: "closeTab", r: "reload", f: "find" } as const)[key as "t"]);
      if (!name) return;
      e.preventDefault();
      run(name);
    };
    const onUp = (e: KeyboardEvent) => e.key === "Control" && run("ctrlUp");
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onUp);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onUp);
    };
  }, [run]);

  // A new tab, in front, behind the current one, or split with it.
  const openTab = (url: string, how: "here" | "tab" | "background" | "split") => {
    const id = crypto.randomUUID();
    dispatch({ type: "open", id, url, background: how === "background" });
    if (isStartURL(url)) dispatch({ type: "update", id, title: "New Tab" });
    if (how === "split" && activeId) dispatch({ type: "split", id, target: activeId, edge: "right" });
  };

  openTabRef.current = (url) => openTab(url, "tab");

  /** A start tab has no page yet: going somewhere from it makes one, in the same tab. */
  const navigate = (id: string, url: string) => {
    const tab = tabs.tabs.find((t) => t.id === id);
    if (tab && isStartURL(tab.url)) {
      if (!isStartURL(url)) dispatch({ type: "update", id, url, title: "" });
    } else if (isStartURL(url)) {
      // A page's own tab can't go back to the shell's start page (its page would close the tab): a new one opens.
      openTab(url, "tab");
    } else {
      command({ type: "page.navigate", page: id, url });
    }
  };

  const dragDivider = (divider: Divider) => (down: React.PointerEvent<HTMLDivElement>) => {
    const element = down.currentTarget;
    element.setPointerCapture(down.pointerId);
    const horizontal = divider.axis === "horizontal";
    let last = horizontal ? down.clientX : down.clientY;
    element.onpointermove = (move) => {
      const at = horizontal ? move.clientX : move.clientY;
      // A share of the whole content area; nested splits move a little slower than the pointer.
      dispatch({ type: "resize", path: divider.path, delta: (at - last) / (horizontal ? area.width : area.height) });
      last = at;
    };
    element.onlostpointercapture = () => (element.onpointermove = null);
  };

  const splitWithPrevious = () => {
    const onScreenNow = new Set(shown ? leaves(shown) : []);
    const other = [...tabs.tabs].reverse().find((t) => t.space === tabs.space && !onScreenNow.has(t.id));
    if (other && activeId) dispatch({ type: "split", id: other.id, target: activeId, edge: "right" });
  };

  return (
    <div
      className={`shell${welcome ? " guide" : ""}${split && HEADER > 0 ? " split" : ""}${shown ? "" : " empty"}${collapsed ? " collapsed" : ""}${surface.dark ? " light" : ""} bg-${background.style} tabs-${settings.tabPill} rows-${settings.tabDensity}`}
      style={
        {
          "--accent": preview ? hexColor(preview.accent) : accentOf(space),
          "--surface": surface.fill,
          "--grain": surface.grain,
          "--page-margin": `${settings.pageMargin}px`,
          "--page-radius": `${settings.pageCorners}px`,
          "--hole": (ask || save || panel || finding || showSettings) && !bar && area.width ? holeOf(area) : "none",
        } as React.CSSProperties
      }
    >
      <header className="titlebar">
        <div className="toolbar" ref={setSlot} />
        <button
          className="toggle"
          aria-label={collapsed ? "Show sidebar" : "Hide sidebar"}
          onClick={() => setCollapsed(!collapsed)}
        >
          <Icon name="sidebar.left" />
        </button>
        <div className="window-buttons">
          <button aria-label="Minimize" onClick={() => command({ type: "window.minimize" })}>
            <Icon name="window.minimize" />
          </button>
          <button
            aria-label={maximized ? "Restore" : "Maximize"}
            onClick={() => command({ type: "window.toggleMaximize" })}
          >
            <Icon name={maximized ? "window.restore" : "window.maximize"} />
          </button>
          <button aria-label="Close" className="close" onClick={() => command({ type: "window.close" })}>
            <Icon name="window.close" />
          </button>
        </div>
      </header>
      {(
        <Sidebar
          hideSidebar={() => setCollapsed(true)}
          slot={settings.addressBar === "top" ? slot : undefined}
          addressBar={settings.addressBar}
          hidden={collapsed}
          tabs={tabs}
          spaces={spaces}
          space={space}
          connection={connection}
          update={appUpdate.status?.phase === "ready" ? appUpdate.status.release?.version : undefined}
          restartToUpdate={() => void appUpdate.apply(true).then(() => command({ type: "window.close" }))}
          setConnected={(on) => remoteId && void callCore(host, on ? "remote.connectSpace" : "remote.disconnectSpace", { spaceId: remoteId }, 90_000).catch(() => {})}
          newSpace={() => setBar({ target: "space" })}
          editSpace={(id) => setBar({ target: "space", id })}
          openSettings={() => setShowSettings(true)}
          pages={pages}
          extensions={(activeId && extensions[activeId]) || []}
          runExtension={(id, rect) => activeId && command({ type: "extension.act", page: activeId, id, x: Math.round(rect.x), y: Math.round(rect.bottom), width: Math.round(rect.width), height: 0 })}
          openExtensions={() => openTab("chrome://extensions", "tab")}
          dragging={setDragTab}
          mute={(id, muted) => command({ type: "page.mute", page: id, muted })}
          menu={(at, entries) => showMenu(command, at, entries)}
          page={page}
          dispatch={dispatch}
          newTab={newTab}
          editAddress={() => run(active ? "location" : "newTab")}
          navigate={(type) => activeId && command({ type, page: activeId })}
          split={splitWithPrevious}
          reload={(id) => command({ type: "page.reload", page: id })}
          devtools={(id) => command({ type: "page.devtools", page: id })}
          downloads={downloads}
          showDownloads={() => setShowDownloads((open) => !open)}
          showArchive={() => setShowArchive((open) => !open)}
          showControls={() => {
            if (activeId) command({ type: "page.zoom", page: activeId, action: "refresh" });
            setShowControls((open) => !open);
          }}
          media={(id, action) => command({ type: "page.media", page: id, action })}
        />
      )}
      <main ref={content}>
        {!shown && <StartPage empty search={searchURL(settings)} tabs={tabs.tabs} archive={tabs.archive} open={(url) => openTab(url, "tab")} />}
        {(JSON.parse(frames) as { page: string; x: number; y: number; width: number; height: number }[]).map((f) =>
          isStartURL(tabs.tabs.find((t) => t.id === f.page)?.url ?? "") ? (
            <StartPage
              key={f.page}
              frame={{ left: f.x - area.x, top: f.y - area.y, width: f.width, height: f.height }}
              search={searchURL(settings)}
              tabs={tabs.tabs}
              archive={tabs.archive}
              open={(url) => {
                dispatch({ type: "select", id: f.page });
                navigate(f.page, url);
              }}
            />
          ) : null,
        )}
      </main>
      {split &&
        HEADER > 0 &&
        !dragTab &&
        layout.panes.map((p) => {
          const tab = tabs.tabs.find((t) => t.id === p.tab);
          const current = p.tab === activeId;
          // As on macOS, the top row's headers take the title strip (the toolbar goes away in a split); the others
          // sit just above their page.
          const top = p.y <= area.y;
          const left = top && collapsed && p.x < 56 ? 56 : p.x;
          const right = top ? Math.min(p.x + p.width, window.innerWidth - WINDOW_BUTTONS) : p.x + p.width;
          return (
            <div
              key={p.tab}
              className={current ? "pane-header current" : "pane-header"}
              style={{ left, top: top ? 10 : p.y, width: Math.max(0, right - left), height: HEADER }}
              onPointerDown={() => dispatch({ type: "select", id: p.tab })}
            >
              <button
                className="pill"
                title={tab?.url}
                onClick={() => {
                  dispatch({ type: "select", id: p.tab });
                  run("location");
                }}
              >
                {tab && isStartURL(tab.url) ? "New Tab" : tab && !isToolURL(tab.url) ? <AddressText url={tab.url} /> : tab ? (toolFor(tab.url)?.name ?? tab.title) : ""}
              </button>
              {current && (
                <button aria-label="Page controls" title="Page controls" onClick={() => setShowControls((open) => !open)}>
                  <Icon name="slider.horizontal.3" size={15} />
                </button>
              )}
              <button
                aria-label="Split layout"
                title="Split layout"
                onClick={(e) => {
                  const r = e.currentTarget.getBoundingClientRect();
                  showMenu(command, { clientX: r.left, clientY: r.bottom + 4 }, [
                    { label: "Move Out of Split", run: () => dispatch({ type: "unsplit", id: p.tab }) },
                    null,
                    { label: "Close Tab", run: () => dispatch({ type: "close", id: p.tab }) },
                  ]);
                }}
              >
                <Icon name="square.split.2x2" size={14} />
              </button>
            </div>
          );
        })}
      {dragTab &&
        (layout.panes.length ? layout.panes : activeId ? [{ tab: activeId, ...area, x: area.x, y: area.y }] : []).map((p) =>
          (["left", "right", "top", "bottom"] as const).map((side) => {
            const w = side === "left" || side === "right" ? Math.round(p.width / 3) : p.width;
            const h = side === "top" || side === "bottom" ? Math.round(p.height / 3) : p.height;
            const x = side === "right" ? p.x + p.width - w : p.x;
            const y = side === "bottom" ? p.y + p.height - h : p.y;
            const hot = edge?.tab === p.tab && edge.edge === side;
            return (
              <div
                key={`${p.tab}${side}`}
                className={hot ? "edge hot" : "edge"}
                style={{ left: x, top: y, width: w, height: h }}
                onDragOver={(e) => {
                  e.preventDefault();
                  setEdge({ tab: p.tab, edge: side });
                }}
                onDragLeave={() => setEdge((now) => (now?.tab === p.tab && now.edge === side ? null : now))}
                onDrop={(e) => {
                  e.preventDefault();
                  const id = e.dataTransfer.getData("text/melon-tab");
                  setEdge(null);
                  setDragTab(false);
                  if (id && id !== p.tab) dispatch({ type: "split", id, target: p.tab, edge: side });
                }}
              />
            );
          }),
        )}
      {layout.dividers.map((d) => (
        <div
          key={d.path.join(".")}
          className={`divider ${d.axis}`}
          style={{ left: d.x, top: d.y, width: d.width, height: d.height }}
          onPointerDown={dragDivider(d)}
        />
      ))}
      {showSettings && !bar && (
        <>
          <div className="scrim" onPointerDown={() => setShowSettings(false)} />
          <SettingsPanel
            ref={card}
            host={host}
            update={appUpdate}
            quit={() => command({ type: "window.close" })}
            settings={settings}
            change={change}
            spaces={spaces}
            currentSpace={tabs.space}
            tabCounts={tabs.tabs.reduce<Record<string, number>>((n, t) => ((n[t.space] = (n[t.space] ?? 0) + 1), n), {})}
            switchSpace={(id) => dispatch({ type: "space", space: id })}
            reloadSpaces={reload}
            deleteSpace={remove}
            profile={space?.profileId ?? space?.id ?? ""}
            newSpace={() => {
              setShowSettings(false);
              setBar({ target: "space" });
            }}
            editSpace={(id) => {
              setShowSettings(false);
              setBar({ target: "space", id });
            }}
            close={() => setShowSettings(false)}
            open={(url) => {
              setShowSettings(false);
              openTab(url, "tab");
            }}
          />
        </>
      )}
      {showDownloads && !bar && (
        <>
          <div className="scrim" onPointerDown={() => setShowDownloads(false)} />
          <Downloads
            ref={card}
            items={downloads}
            act={(id, action) => host.send({ type: "download.act", id, action })}
          />
        </>
      )}
      {showControls && !bar && (
        <>
          <div className="scrim" onPointerDown={() => setShowControls(false)} />
          <PageControls
            ref={card}
            page={page ?? {}}
            extensions={(activeId && extensions[activeId]) || []}
            runExtension={(id, rect) => command({ type: "extension.act", page: activeId ?? "", id, x: Math.round(rect.x), y: Math.round(rect.bottom), width: Math.round(rect.width), height: 0 })}
            openExtensions={() => {
              setShowControls(false);
              openTab("chrome://extensions", "tab");
            }}
            zoom={(action) => command({ type: "page.zoom", page: activeId ?? "", action })}
            viewSource={() => {
              setShowControls(false);
              if (page?.url) openTab(`view-source:${page.url}`, "tab");
            }}
            print={() => {
              setShowControls(false);
              command({ type: "page.print", page: activeId ?? "" });
            }}
            share={() => {
              if (page?.url) void navigator.clipboard.writeText(page.url).catch(() => {});
              setShowControls(false);
            }}
            screenshot={() => {
              setShowControls(false);
              // After the popover is gone, so the picture is of the page alone.
              setTimeout(() => command({ type: "page.screenshot", page: activeId ?? "" }), 120);
            }}
            more={(at) => {
              showMenu(command, { clientX: at.left, clientY: at.bottom + 4 }, [
                { label: "Open Web Store", run: () => openTab("https://chromewebstore.google.com", "tab") },
                { label: "Manage Extensions", run: () => openTab("chrome://extensions", "tab") },
                null,
                { label: "Show History", run: () => openTab("chrome://history", "tab") },
                { label: "Clear Browsing Data…", run: () => openTab("chrome://settings/clearBrowserData", "tab") },
              ]);
            }}
            devtools={() => {
              setShowControls(false);
              command({ type: "page.devtools", page: activeId ?? "" });
            }}
            permission={(kind, value) => command({ type: "page.permission", page: activeId ?? "", kind, value })}
          />
        </>
      )}
      {showArchive && !bar && (
        <>
          <div className="scrim" onPointerDown={() => setShowArchive(false)} />
          <Archive
            ref={card}
            items={tabs.archive}
            open={(id) => {
              dispatch({ type: "unarchive", id, tab: crypto.randomUUID() });
              setShowArchive(false);
            }}
            clear={() => dispatch({ type: "archive.clear" })}
          />
        </>
      )}
      {finding && !bar && activeId && (
        <FindBar
          ref={card}
          at={(() => {
            const f = (JSON.parse(frames) as { page: string; x: number; y: number; width: number }[]).find((p) => p.page === activeId);
            return f ? { top: f.y + 18, right: Math.max(0, window.innerWidth - (f.x + f.width) + 18) } : undefined;
          })()}
          matches={found?.page === activeId ? found.matches : -1}
          active={found?.page === activeId ? found.active : 0}
          search={(text, forward) => command({ type: "find.start", page: activeId, text, forward })}
          close={() => {
            command({ type: "find.stop", page: activeId });
            setFinding(false);
          }}
        />
      )}
      {welcome && (
        <Onboarding
          ref={card}
          send={host.send}
          listen={host.listen}
          profile={space?.profileId ?? space?.id ?? ""}
          open={(url) => openTab(url, "tab")}
          finish={() => setWelcome(false)}
        />
      )}
      {switcher && !bar && (
        <div ref={card} className="switcher" role="listbox">
          {switcher.list.map((id, i) => {
            const t = tabs.tabs.find((x) => x.id === id);
            const tool = t && toolFor(t.url);
            return t ? (
              <div key={id} className={i === switcher.at ? "chosen" : undefined} role="option" aria-selected={i === switcher.at}>
                <span className="thumb">
                  {thumbs[id] ? <img src={thumbs[id]} alt="" /> : tool ? <Icon name={tool.icon} size={28} /> : <Favicon src={t.icon} size={28} />}
                </span>
                <span className="name">
                  {tool ? <Icon name={tool.icon} size={14} /> : <Favicon src={t.icon} size={14} />}
                  <span>{t.title || tool?.name || t.url}</span>
                </span>
              </div>
            ) : null;
          })}
        </div>
      )}
      {save && !ask && !bar && !panel && !finding && !showSettings && (
        <div ref={card} className="permission" role="dialog">
          <p className="who">{save.update ? "Update password?" : "Save password?"}</p>
          <p>
            {save.username || "No username"} on {save.site}
          </p>
          <div className="buttons" style={{ marginTop: 14 }}>
            <button onClick={() => passwordAct(save.page, "never")}>Never</button>
            <button onClick={() => passwordAct(save.page, "dismiss")}>Not now</button>
            <button className="primary" onClick={() => passwordAct(save.page, "save")}>
              {save.update ? "Update" : "Save"}
            </button>
          </div>
        </div>
      )}
      {ask && !bar && !panel && !finding && !showSettings && (
        <div ref={card} className="permission" role="dialog">
          <p className="who">{new URL(ask.origin).host || ask.origin}</p>
          <p>wants to</p>
          <ul>
            {ask.kinds.map((kind) => (
              <li key={kind}>
                <Icon name={describe(kind).icon} size={16} />
                {describe(kind).ask}
              </li>
            ))}
          </ul>
          <div className="buttons">
            <button onClick={() => answer(ask.id, false)}>Block</button>
            <button className="primary" onClick={() => answer(ask.id, true)}>
              Allow
            </button>
          </div>
        </div>
      )}
      {bar && (
        <>
          <div className="scrim" onPointerDown={() => setBar(null)} />
          {bar.target === "space" ? (
            <SpaceEditor
              ref={barBox}
              host={host}
              space={spaces.find((x) => x.id === bar.id)}
              preview={(accent, look) => {
                const editing = spaces.find((x) => x.id === bar.id);
                setPreview(look ?? { accent, accent2: editing?.accent2 ?? null, background: editing?.background ?? "" });
              }}
              cancel={() => {
                setPreview(undefined);
                setBar(null);
              }}
              save={(input) => {
                const done = bar.id
                  ? update(bar.id, patchOf(input))
                  : create(input).then((made) => dispatch({ type: "space", space: made.id }));
                done.catch((error) => console.error(error));
                setPreview(undefined);
                setBar(null);
              }}
              remove={
                bar.id && spaces.length > 1
                  ? () => {
                      remove(bar.id!).catch((error) => console.error(error));
                      setPreview(undefined);
                      setBar(null);
                    }
                  : undefined
              }
            />
          ) : (
            <CommandBar
              ref={barPanel}
              initial={bar.text}
              search={searchURL(settings)}
              tabs={tabs.tabs.filter((t) => t.space === tabs.space)}
              close={() => setBar(null)}
              select={(id) => dispatch({ type: "select", id })}
              openURL={(url, how) => {
                const internal = internalPage(url);
                if (internal === "settings") return setShowSettings(true);
                if (internal === "start" && how === "here" && bar.target === "current" && active && isStartURL(active.url)) return;
                if (internal && internal !== "start") url = internal;
                else if (!internal && isToolURL(url)) return;
                if (how === "here" && bar.target === "current" && activeId) {
                  navigate(activeId, url);
                } else {
                  openTab(url, how);
                }
              }}
              openTool={(kind, how) => openTab(toolURL(kind), how)}
              peek={(url) => activeId && command({ type: "page.peek", page: activeId, url })}
              ask={settings.askProvider}
            />
          )}
        </>
      )}
    </div>
  );
}
