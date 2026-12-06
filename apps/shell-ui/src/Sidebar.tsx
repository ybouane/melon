import type { DownloadState, PageState } from "@melon/bridge";
import { leaves, type Tab, type TabsAction, type TabsState } from "@melon/shell-model";
import { useEffect, useState } from "react";
import { Favicon, Icon } from "./icons.js";
import type { Space } from "./spaces.js";
import { isToolURL, toolFor } from "./tools.js";

interface Props {
  tabs: TabsState;
  spaces: readonly Space[];
  space?: Space;
  newSpace(): void;
  editSpace(id: string): void;
  openSettings(): void;
  page?: Partial<PageState>;
  dispatch(action: TabsAction | { type: "reopen" }): void;
  reload(id: string): void;
  newTab(): void;
  editAddress(): void;
  navigate(type: "page.back" | "page.forward" | "page.reload" | "page.stop"): void;
  split(): void;
  downloads: readonly DownloadState[];
  showDownloads(): void;
}

/** A tool's address is never shown. */
const label = (tab: Tab) => tab.title || (toolFor(tab.url)?.name ?? tab.url);

function TabIcon({ tab, size }: { tab: Tab; size?: number }) {
  const tool = toolFor(tab.url);
  return tool ? <Icon name={tool.icon} size={size} /> : <Favicon src={tab.icon} size={size} />;
}

/** The macOS sidebar's layout: controls, address, Favorites, the Space, New Tab, tabs, Spaces. */
export function Sidebar(props: Props) {
  const { tabs, space, page, dispatch } = props;
  const [menu, setMenu] = useState<{ tab: Tab; y: number } | null>(null);
  const activeId = tabs.active[tabs.space];
  const active = tabs.tabs.find((t) => t.id === activeId);
  const here = tabs.tabs.filter((t) => t.space === tabs.space);
  const favorites = here.filter((t) => t.favorite);
  const pinned = here.filter((t) => t.pinned && !t.favorite);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [menu]);

  // Drag and drop: a row or tile dropped on another goes before it; the tiles' area makes a Favorite; a Space button
  // takes the tab there.
  const [over, setOver] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const drag = (id: string) => ({
    draggable: true,
    onDragStart: (e: React.DragEvent) => {
      e.dataTransfer.setData("text/melon-tab", id);
      setDragging(true);
    },
    onDragEnd: () => setDragging(false),
  });
  const drop = (key: string, favorite: boolean, before?: string, pin = false) => ({
    onDragOver: (e: React.DragEvent) => {
      if (!e.dataTransfer.types.includes("text/melon-tab")) return;
      e.preventDefault();
      setOver(key);
    },
    onDragLeave: () => setOver((now) => (now === key ? null : now)),
    onDrop: (e: React.DragEvent) => {
      const id = e.dataTransfer.getData("text/melon-tab");
      setOver(null);
      if (id) {
        e.preventDefault();
        e.stopPropagation();
        dispatch({ type: "reorder", id, before, favorite, pinned: pin });
      }
    },
  });

  const item = (run: () => void) => {
    run();
    setMenu(null);
  };

  const openMenu = (tab: Tab) => (e: React.MouseEvent) => {
    e.preventDefault();
    setMenu({ tab, y: e.clientY });
  };

  // A split shows as one row, as on macOS.
  const rows: Tab[][] = [];
  const placed = new Set<string>();
  for (const tab of here) {
    if (tab.favorite || tab.pinned || placed.has(tab.id)) continue;
    const split = tabs.splits.find((s) => leaves(s).includes(tab.id));
    const group = split ? leaves(split).flatMap((id) => here.find((t) => t.id === id) ?? []) : [tab];
    group.forEach((t) => placed.add(t.id));
    rows.push(group);
  }

  return (
    <nav className="sidebar">
      <div className="controls">
        <span />
        <button aria-label="Back" disabled={!page?.canGoBack} onClick={() => props.navigate("page.back")}>
          <Icon name="chevron.left" />
        </button>
        <button aria-label="Forward" disabled={!page?.canGoForward} onClick={() => props.navigate("page.forward")}>
          <Icon name="chevron.right" />
        </button>
        <button
          aria-label={page?.loading ? "Stop" : "Reload"}
          disabled={!activeId}
          onClick={() => props.navigate(page?.loading ? "page.stop" : "page.reload")}
        >
          <Icon name={page?.loading ? "xmark" : "arrow.clockwise"} />
        </button>
        <button aria-label="Split with another tab" disabled={!activeId} onClick={props.split}>
          <Icon name="rectangle.split.2x1" />
        </button>
      </div>
      <button className="address" onClick={props.editAddress}>
        {(active && !isToolURL(active.url) && active.url.replace(/^https?:\/\/(www\.)?/, "")) ||
          (active && toolFor(active.url)?.name) ||
          "Search or enter address"}
      </button>
      {(favorites.length > 0 || dragging) && (
        <div className="favorites" {...drop("favorites", true)}>
          {favorites.length === 0 && <p className="hint">Drop a tab here to make it a Favorite</p>}
          {favorites.map((t) => (
            <button
              key={t.id}
              {...drag(t.id)}
              {...drop(`f${t.id}`, true, t.id)}
              title={label(t)}
              className={t.id === activeId ? "tile selected" : "tile"}
              onClick={() => dispatch({ type: "select", id: t.id })}
              onContextMenu={openMenu(t)}
            >
              <TabIcon tab={t} size={18} />
            </button>
          ))}
        </div>
      )}
      <h1>
        <span>{space?.icon}</span>
        {space?.name}
      </h1>
      {(pinned.length > 0 || dragging) && (
        <ul className="pinned" {...drop("pinned", false, undefined, true)}>
          {pinned.length === 0 && <li className="hint">Drop a tab here to pin it</li>}
          {pinned.map((t) => (
            <li
              key={t.id}
              {...drag(t.id)}
              {...drop(`p${t.id}`, false, t.id, true)}
              data-over={over === `p${t.id}` || undefined}
              className={(t.id === activeId ? "row selected" : "row") + (t.asleep ? " asleep" : "")}
              onContextMenu={openMenu(t)}
            >
              <button className="title" onClick={() => dispatch({ type: "select", id: t.id })}>
                <TabIcon tab={t} />
                <span>{label(t)}</span>
              </button>
              {!t.asleep && (
                <button aria-label="Close tab" className="x" onClick={() => dispatch({ type: "close", id: t.id })}>
                  <Icon name="xmark" size={11} />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      <button className="row new" onClick={props.newTab}>
        <Icon name="plus" size={14} />
        New Tab
      </button>
      <ul {...drop("end", false)}>
        {rows.map((group) => {
          const main = group.find((t) => t.id === activeId) ?? group[0]!;
          const others = group.filter((t) => t !== main);
          return (
            <li
              key={group[0]!.id}
              {...drag(main.id)}
              {...drop(`r${main.id}`, false, main.id)}
              data-over={over === `r${main.id}` || undefined}
              className={group.some((t) => t.id === activeId) ? "row selected" : "row"}
              onContextMenu={openMenu(main)}
            >
              <button className="title" onClick={() => dispatch({ type: "select", id: main.id })}>
                {group.map((t) => (
                  <TabIcon key={t.id} tab={t} />
                ))}
                <span>
                  {label(main)}
                  {others.length > 0 && <small>with {others.map(label).join(", ")}</small>}
                </span>
              </button>
              <button aria-label="Close tab" className="x" onClick={() => dispatch({ type: "close", id: main.id })}>
                <Icon name="xmark" size={11} />
              </button>
            </li>
          );
        })}
      </ul>
      <footer>
        {props.spaces.map((s) => (
          <button
            key={s.id}
            title={s.name}
            onDragOver={(e) => e.dataTransfer.types.includes("text/melon-tab") && e.preventDefault()}
            onDrop={(e) => {
              const id = e.dataTransfer.getData("text/melon-tab");
              if (id) dispatch({ type: "move", id, space: s.id });
            }}
            className={s.id === space?.id ? "space selected" : "space"}
            onClick={() => dispatch({ type: "space", space: s.id })}
            onContextMenu={(e) => {
              e.preventDefault();
              props.editSpace(s.id);
            }}
          >
            {s.icon || s.name.slice(0, 1).toUpperCase()}
          </button>
        ))}
        <button aria-label="New Space" title="New Space" className="space" onClick={props.newSpace}>
          <Icon name="plus" size={14} />
        </button>
        <span className="grow" />
        <button aria-label="Settings" title="Settings (Ctrl+,)" className="space" onClick={props.openSettings}>
          <Icon name="gear" size={15} />
        </button>
        {props.downloads.length > 0 && (
          <button
            aria-label="Downloads"
            title="Downloads"
            className={props.downloads.some((d) => d.state === "active") ? "space busy" : "space"}
            onClick={props.showDownloads}
          >
            <Icon name="arrow.down" size={15} />
          </button>
        )}
      </footer>
      {menu && (
        <div
          className="menu"
          role="menu"
          style={{ top: Math.min(menu.y, window.innerHeight - 280) }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <button
            role="menuitem"
            onClick={() => {
              dispatch({ type: "favorite", id: menu.tab.id, favorite: !menu.tab.favorite });
              setMenu(null);
            }}
          >
            {menu.tab.favorite ? "Remove from Favorites" : "Add to Favorites"}
          </button>
          <button role="menuitem" onClick={() => item(() => dispatch({ type: "pin", id: menu.tab.id, pinned: !menu.tab.pinned }))}>
            {menu.tab.pinned ? "Unpin Tab" : "Pin Tab"}
          </button>
          {!toolFor(menu.tab.url) && (
            <>
              <button role="menuitem" onClick={() => item(() => props.reload(menu.tab.id))}>
                Reload
              </button>
              <button role="menuitem" onClick={() => item(() => dispatch({ type: "open", id: crypto.randomUUID(), url: menu.tab.url }))}>
                Duplicate
              </button>
              <button role="menuitem" onClick={() => item(() => void navigator.clipboard?.writeText(menu.tab.url))}>
                Copy Link
              </button>
            </>
          )}
          {props.spaces.length > 1 && <div className="sep" />}
          {props.spaces
            .filter((s) => s.id !== menu.tab.space)
            .map((s) => (
              <button key={s.id} role="menuitem" onClick={() => item(() => dispatch({ type: "move", id: menu.tab.id, space: s.id }))}>
                Move to {s.name}
              </button>
            ))}
          <div className="sep" />
          <button role="menuitem" onClick={() => item(() => dispatch({ type: "close", id: menu.tab.id, force: true }))}>
            Close Tab
          </button>
          {here.length > 1 && (
            <button
              role="menuitem"
              onClick={() => item(() => here.filter((t) => t.id !== menu.tab.id && !t.favorite && !t.pinned).forEach((t) => dispatch({ type: "close", id: t.id })))}
            >
              Close Other Tabs
            </button>
          )}
        </div>
      )}
    </nav>
  );
}
