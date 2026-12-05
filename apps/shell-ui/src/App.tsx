import type { Host } from "@melon/bridge";
import { leaves, onScreen, paneFrames, resolveInput, type Divider } from "@melon/shell-model";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { SPACES, useShell } from "./store.js";

const GAP = 8;
const PAGE_RADIUS = 10;
const BAR_RADIUS = 12;

/** What the command bar does with its text: open a new tab, or take the current one elsewhere. */
type Bar = { target: "new" | "current"; text: string } | null;

export function App({ host }: { host: Host }) {
  const { tabs, pages, maximized, dispatch, command } = useShell(host);
  const [bar, setBar] = useState<Bar>(null);
  const [area, setArea] = useState({ x: 0, y: 0, width: 0, height: 0 });
  const content = useRef<HTMLDivElement>(null);
  const barBox = useRef<HTMLFormElement>(null);

  const space = SPACES.find((s) => s.id === tabs.space) ?? SPACES[0]!;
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

  const barOpen = bar !== null;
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

  const newTab = useCallback(() => setBar({ target: "new", text: "" }), []);
  const run = useCallback(
    (name: string) => {
      if (name === "newTab") newTab();
      else if (name === "location") setBar({ target: "current", text: active?.url ?? "" });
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

  const submit = () => {
    if (!bar?.text.trim()) return;
    const url = resolveInput(bar.text);
    if (bar.target === "current" && activeId) command({ type: "page.navigate", page: activeId, url });
    else dispatch({ type: "open", id: crypto.randomUUID(), url });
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
    <div className="shell" style={{ "--accent": space.color } as React.CSSProperties}>
      <header className="titlebar">
        <div className="window-buttons">
          <button aria-label="Minimize" onClick={() => command({ type: "window.minimize" })}>
            —
          </button>
          <button
            aria-label={maximized ? "Restore" : "Maximize"}
            onClick={() => command({ type: "window.toggleMaximize" })}
          >
            {maximized ? "❐" : "□"}
          </button>
          <button aria-label="Close" className="close" onClick={() => command({ type: "window.close" })}>
            ×
          </button>
        </div>
      </header>
      <nav className="sidebar">
        <div className="controls">
          <button
            aria-label="Back"
            disabled={!page?.canGoBack}
            onClick={() => command({ type: "page.back", page: activeId! })}
          >
            ←
          </button>
          <button
            aria-label="Forward"
            disabled={!page?.canGoForward}
            onClick={() => command({ type: "page.forward", page: activeId! })}
          >
            →
          </button>
          <button
            aria-label={page?.loading ? "Stop" : "Reload"}
            disabled={!activeId}
            onClick={() => command({ type: page?.loading ? "page.stop" : "page.reload", page: activeId! })}
          >
            {page?.loading ? "×" : "↻"}
          </button>
          <button aria-label="Split with another tab" disabled={!activeId} onClick={splitWithPrevious}>
            ◫
          </button>
        </div>
        <button className="address" onClick={() => run(active ? "location" : "newTab")}>
          {active?.url.replace(/^https?:\/\//, "") || "Search or enter address"}
        </button>
        <button className="row new" onClick={newTab}>
          + New Tab
        </button>
        <ul>
          {tabs.tabs
            .filter((t) => t.space === tabs.space)
            .map((t) => (
              <li key={t.id} className={t.id === activeId ? "row selected" : "row"}>
                <button className="title" onClick={() => dispatch({ type: "select", id: t.id })}>
                  {t.title || t.url}
                </button>
                <button aria-label="Close tab" className="x" onClick={() => dispatch({ type: "close", id: t.id })}>
                  ×
                </button>
              </li>
            ))}
        </ul>
        <footer>
          {SPACES.map((s) => (
            <button
              key={s.id}
              className={s.id === space.id ? "space selected" : "space"}
              onClick={() => dispatch({ type: "space", space: s.id })}
            >
              <i style={{ background: s.color }} />
              {s.name}
            </button>
          ))}
        </footer>
      </nav>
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
              placeholder="Search or enter address"
              onFocus={(e) => e.target.select()}
              onChange={(e) => setBar({ ...bar, text: e.target.value })}
            />
            <p>{bar.text.trim() ? resolveInput(bar.text) : "Enter opens, Esc closes"}</p>
          </form>
        </>
      )}
    </div>
  );
}
