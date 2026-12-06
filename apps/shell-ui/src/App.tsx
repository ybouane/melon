import type { Host } from "@melon/bridge";
import { leaves, onScreen, paneFrames, resolveInput, type Divider } from "@melon/shell-model";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "./icons.js";
import { Sidebar } from "./Sidebar.js";
import { accent2Of, accentOf, useSpaces } from "./spaces.js";
import { useShell } from "./store.js";
import { CommandBar } from "./CommandBar.js";
import { Downloads } from "./Downloads.js";
import { FindBar } from "./FindBar.js";
import { describe } from "./permissions.js";
import { isToolURL, toolURL } from "./tools.js";

const GAP = 8;

/** The window's outline with the page area cut out, as a clip-path. */
const holeOf = (a: { x: number; y: number; width: number; height: number }) =>
  `polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0, ${a.x}px ${a.y}px, ${a.x}px ${a.y + a.height}px, ${a.x + a.width}px ${a.y + a.height}px, ${a.x + a.width}px ${a.y}px, ${a.x}px ${a.y}px)`;
const PAGE_RADIUS = 10;
const BAR_RADIUS = 12;

/** What the command bar does with its text: open a new tab, or take the current one elsewhere. */
type Bar = { target: "new" | "current"; text: string } | { target: "space"; text: string; folder: string; ownProfile: boolean } | null;

export function App({ host }: { host: Host }) {
  const { spaces, create } = useSpaces(host);
  const { tabs, pages, maximized, permissions, downloads, found, answer, dispatch, command } = useShell(host, spaces);
  const [finding, setFinding] = useState(false);
  const [showDownloads, setShowDownloads] = useState(false);
  const [bar, setBar] = useState<Bar>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [area, setArea] = useState({ x: 0, y: 0, width: 0, height: 0 });
  const content = useRef<HTMLDivElement>(null);
  const barBox = useRef<HTMLFormElement>(null);
  const barPanel = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);

  const space = spaces.find((s) => s.id === tabs.space);
  const activeId = tabs.active[tabs.space];
  const active = tabs.tabs.find((t) => t.id === activeId);
  const page = activeId ? pages[activeId] : undefined;
  const shown = onScreen(tabs);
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

  const frames = JSON.stringify(layout.panes.map(({ tab, ...box }) => ({ page: tab, ...box, radius: PAGE_RADIUS })));
  useEffect(() => command({ type: "layout.set", frames: JSON.parse(frames) }), [command, frames]);

  const ask = permissions.find((p) => p.page === activeId);
  const askId = ask?.id;
  const barOpen = bar?.target;
  useLayoutEffect(() => {
    const box = barOpen ? (barBox.current ?? barPanel.current) : card.current;
    if (!box) return command({ type: "overlay.set", rect: null });
    const { x, y, width, height } = box.getBoundingClientRect();
    command({
      type: "overlay.set",
      rect: {
        x: Math.round(x),
        y: Math.round(y),
        width: Math.round(width),
        height: Math.round(height),
        radius: BAR_RADIUS,
      },
    });
  }, [command, barOpen, askId, showDownloads, finding, area]);

  // The keyboard goes to the tab that comes to the front, and back to it when the command bar closes.
  useEffect(() => {
    if (activeId && !barOpen) command({ type: "page.focus", page: activeId });
  }, [command, activeId, barOpen]);

  const newTab = useCallback(() => setBar({ target: "new", text: "" }), []);
  const run = useCallback(
    (name: string) => {
      if (name === "newTab") newTab();
      else if (name === "location")
        setBar({ target: "current", text: active && !isToolURL(active.url) ? active.url : "" });
      else if (name === "dismiss") {
        setBar(null);
        setShowDownloads(false);
      }
      else if (name === "closeTab" && activeId) dispatch({ type: "close", id: activeId });
      else if (name === "reload" && activeId) command({ type: "page.reload", page: activeId });
      else if (name === "find" && activeId) setFinding(true);
      else if (name === "reopenTab") dispatch({ type: "reopen" });
      else if (name === "nextTab" || name === "prevTab" || /^tab\d$/.test(name)) {
        const here = tabs.tabs.filter((t) => t.space === tabs.space);
        const at = here.findIndex((t) => t.id === activeId);
        const step = name === "nextTab" ? 1 : -1;
        const target = /^tab\d$/.test(name)
          ? name === "tab9"
            ? here[here.length - 1]
            : here[Number(name.slice(3)) - 1]
          : here[(at + step + here.length) % here.length];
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
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [run]);

  // A new tab, in front, behind the current one, or split with it.
  const openTab = (url: string, how: "here" | "tab" | "background" | "split") => {
    const id = crypto.randomUUID();
    dispatch({ type: "open", id, url, background: how === "background" });
    if (how === "split" && activeId) dispatch({ type: "split", id, target: activeId, edge: "right" });
  };

  const submit = () => {
    if (bar?.target !== "space" || !bar.text.trim()) return;
    create(bar.text.trim(), bar.folder.trim(), bar.ownProfile).then(
      (made) => dispatch({ type: "space", space: made.id }),
      (error) => console.error(error),
    );
    setBar(null);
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
      className={collapsed ? "shell collapsed" : "shell"}
      style={
        {
          "--accent": accentOf(space),
          "--accent2": accent2Of(space),
          // A card over the page leaves the page itself as it is.
          "--hole": (ask || showDownloads || finding) && !bar && area.width ? holeOf(area) : "none",
        } as React.CSSProperties
      }
    >
      <header className="titlebar">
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
            <Icon name="xmark" />
          </button>
        </div>
      </header>
      {!collapsed && (
        <Sidebar
          tabs={tabs}
          spaces={spaces}
          space={space}
          newSpace={() => setBar({ target: "space", text: "", folder: "", ownProfile: false })}
          page={page}
          dispatch={dispatch}
          newTab={newTab}
          editAddress={() => run(active ? "location" : "newTab")}
          navigate={(type) => activeId && command({ type, page: activeId })}
          split={splitWithPrevious}
          downloads={downloads}
          showDownloads={() => setShowDownloads((open) => !open)}
        />
      )}
      <main ref={content}>
        {!shown && (
          <div className="start">
            <div className="logo">🍉</div>
            <h2>Melon</h2>
            <p>Your project-centric, AI-first browser.</p>
            <div className="chips">
              <span>
                <kbd>Ctrl T</kbd>Go somewhere
              </span>
              <span>
                <kbd>Ctrl L</kbd>Type a URL
              </span>
            </div>
          </div>
        )}
      </main>
      {layout.dividers.map((d) => (
        <div
          key={d.path.join(".")}
          className={`divider ${d.axis}`}
          style={{ left: d.x, top: d.y, width: d.width, height: d.height }}
          onPointerDown={dragDivider(d)}
        />
      ))}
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
      {finding && !bar && activeId && (
        <FindBar
          ref={card}
          matches={found?.page === activeId ? found.matches : -1}
          active={found?.page === activeId ? found.active : 0}
          search={(text, forward) => command({ type: "find.start", page: activeId, text, forward })}
          close={() => {
            command({ type: "find.stop", page: activeId });
            setFinding(false);
          }}
        />
      )}
      {ask && !bar && !showDownloads && !finding && (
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
            <form
              ref={barBox}
              className="command-bar form"
              onSubmit={(e) => {
                e.preventDefault();
                submit();
              }}
            >
              <input
                autoFocus
                value={bar.text}
                placeholder="Space name"
                onChange={(e) => setBar({ ...bar, text: e.target.value })}
              />
              <input
                value={bar.folder}
                placeholder="Project folder (optional), e.g. C:\Projects\app"
                onChange={(e) => setBar({ ...bar, folder: e.target.value })}
              />
              <label className="check">
                <input
                  type="checkbox"
                  checked={bar.ownProfile}
                  onChange={(e) => setBar({ ...bar, ownProfile: e.target.checked })}
                />
                Separate cookies and logins
              </label>
              <button type="submit" className="primary">
                Create Space
              </button>
            </form>
          ) : (
            <CommandBar
              ref={barPanel}
              initial={bar.text}
              tabs={tabs.tabs.filter((t) => t.space === tabs.space)}
              close={() => setBar(null)}
              select={(id) => dispatch({ type: "select", id })}
              openURL={(url, how) => {
                if (isToolURL(url)) return;
                if (how === "here" && bar.target === "current" && activeId) {
                  command({ type: "page.navigate", page: activeId, url });
                } else {
                  openTab(url, how);
                }
              }}
              openTool={(kind, how) => openTab(toolURL(kind), how)}
            />
          )}
        </>
      )}
    </div>
  );
}
