import type { Host } from "@melon/bridge";
import { leaves, onScreen, paneFrames, resolveInput, type Divider } from "@melon/shell-model";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "./icons.js";
import { Sidebar } from "./Sidebar.js";
import { accentOf, useSpaces } from "./spaces.js";
import { useShell } from "./store.js";
import { isToolURL, TOOLS, toolURL } from "./tools.js";

const GAP = 8;
const PAGE_RADIUS = 10;
const BAR_RADIUS = 12;

/** What the command bar does with its text: open a new tab, or take the current one elsewhere. */
type Bar = { target: "new" | "current"; text: string } | { target: "space"; text: string; folder: string; ownProfile: boolean } | null;

export function App({ host }: { host: Host }) {
  const { spaces, create } = useSpaces(host);
  const { tabs, pages, maximized, dispatch, command } = useShell(host, spaces);
  const [bar, setBar] = useState<Bar>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [area, setArea] = useState({ x: 0, y: 0, width: 0, height: 0 });
  const content = useRef<HTMLDivElement>(null);
  const barBox = useRef<HTMLFormElement>(null);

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

  const barOpen = bar?.target;
  useLayoutEffect(() => {
    if (!barOpen) return command({ type: "overlay.set", rect: null });
    const { x, y, width, height } = barBox.current!.getBoundingClientRect();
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
  }, [command, barOpen, area]);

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
      else if (name === "dismiss") setBar(null);
      else if (name === "closeTab" && activeId) dispatch({ type: "close", id: activeId });
      else if (name === "reload" && activeId) command({ type: "page.reload", page: activeId });
    },
    [activeId, active, command, dispatch, newTab],
  );
  useEffect(() => host.listen((e) => e.type === "shortcut" && run(e.name)), [host, run]);
  // The same shortcuts while the UI itself has the keyboard; pages pass theirs through the native shell.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase();
      const name =
        key === "escape"
          ? "dismiss"
          : e.ctrlKey && ({ t: "newTab", k: "newTab", l: "location", w: "closeTab", r: "reload" } as const)[key as "t"];
      if (!name) return;
      e.preventDefault();
      run(name);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [run]);

  const open = (url: string) => {
    dispatch({ type: "open", id: crypto.randomUUID(), url });
    setBar(null);
  };

  const submit = () => {
    if (!bar?.text.trim()) return;
    if (bar.target === "space") {
      create(bar.text.trim(), bar.folder.trim(), bar.ownProfile).then(
        (made) => dispatch({ type: "space", space: made.id }),
        (error) => console.error(error),
      );
      return setBar(null);
    }
    const url = resolveInput(bar.text);
    // Tool pages are only opened by their own buttons, never typed.
    if (isToolURL(url)) return;
    if (bar.target === "current" && activeId) command({ type: "page.navigate", page: activeId, url });
    else return open(url);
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
    <div className={collapsed ? "shell collapsed" : "shell"} style={{ "--accent": accentOf(space) } as React.CSSProperties}>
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
        />
      )}
      <main ref={content}>{!shown && <p>Press Ctrl+T to open a tab</p>}</main>
      {layout.dividers.map((d) => (
        <div
          key={d.path.join(".")}
          className={`divider ${d.axis}`}
          style={{ left: d.x, top: d.y, width: d.width, height: d.height }}
          onPointerDown={dragDivider(d)}
        />
      ))}
      {bar && (
        <>
          <div className="scrim" onPointerDown={() => setBar(null)} />
          <form
            ref={barBox}
            className="command-bar"
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
          >
            <input
              autoFocus
              value={bar.text}
              placeholder={bar.target === "space" ? "Space name" : "Search or enter address"}
              onFocus={(e) => e.target.select()}
              onChange={(e) => setBar({ ...bar, text: e.target.value })}
            />
            {bar.target === "space" ? (
              <>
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
              </>
            ) : (
              <>
                <p>{bar.text.trim() ? resolveInput(bar.text) : "Enter opens, Esc closes"}</p>
                {bar.target === "new" && (
                  <div className="tools">
                    {TOOLS.map((tool) => (
                      <button key={tool.kind} type="button" onClick={() => open(toolURL(tool.kind))}>
                        <Icon name={tool.icon} size={18} />
                        {tool.name}
                      </button>
                    ))}
                  </div>
                )}
              </>
            )}
          </form>
        </>
      )}
    </div>
  );
}
