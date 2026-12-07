import type { DownloadState, PageState } from "@melon/bridge";
import { leaves, onScreen, type Tab, type TabsAction, type TabsState } from "@melon/shell-model";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Favicon, Icon } from "./icons.js";
import type { MenuEntry } from "./menu.js";
import { useSetting } from "./settings.js";
import { accent2Of, accentOf, type Space } from "./spaces.js";
import { SplitGroupBody } from "./SplitGroup.js";
import { isStartURL, isToolURL, toolFor } from "./tools.js";
import "./sidebar-looks.css";

interface Props {
  /** Where the back/forward buttons, address and extensions go: the toolbar over the page. */
  slot?: HTMLElement | null;
  addressBar?: "top" | "sidebar";
  /** The sidebar is hidden but still owns the toolbar. */
  hidden?: boolean;
  tabs: TabsState;
  spaces: readonly Space[];
  space?: Space;
  connection?: { state: string; detail?: string } | null;
  setConnected(on: boolean): void;
  /** The version of an update that is ready to install. */
  update?: string;
  restartToUpdate(): void;
  newSpace(): void;
  editSpace(id: string): void;
  openSettings(): void;
  hideSidebar(): void;
  page?: Partial<PageState>;
  pages: Record<string, Partial<PageState>>;
  mute(id: string, muted: boolean): void;
  media(id: string, action: "play" | "pause" | "next" | "previous"): void;
  showArchive(): void;
  dragging(on: boolean): void;
  extensions: readonly { id: string; name: string; icon: string }[];
  runExtension(id: string, at: DOMRect): void;
  openExtensions(): void;
  showControls(): void;
  dispatch(action: TabsAction | { type: "reopen" }): void;
  reload(id: string): void;
  devtools(id: string): void;
  newTab(): void;
  editAddress(): void;
  navigate(type: "page.back" | "page.forward" | "page.reload" | "page.stop"): void;
  split(): void;
  menu(at: { clientX: number; clientY: number }, entries: MenuEntry[]): void;
  downloads: readonly DownloadState[];
  showDownloads(): void;
}

/** The host in full colour, the path dimmed, like the macOS address bar. */
export function AddressText({ url }: { url: string }) {
  // A site's root reads as the bare host, as on macOS.
  const rest = url.replace(/^https?:\/\/(www\.)?/, "").replace(/^([^/?#]+)\/$/, "$1");
  const i = rest.search(/[/?#]/);
  return i < 0 ? <>{rest}</> : <>{rest.slice(0, i)}<span className="path">{rest.slice(i)}</span></>;
}

/** A tool's address is never shown. */
const label = (tab: Tab) => tab.title || (isStartURL(tab.url) ? "New Tab" : (toolFor(tab.url)?.name ?? tab.url));

/** What a tab shows when the pointer rests on it: its name, and where it is. */
const hover = (tab: Tab) => (isToolURL(tab.url) || isStartURL(tab.url) ? label(tab) : `${label(tab)}\n${tab.url}`);

function TabIcon({ tab, size, loading }: { tab: Tab; size?: number; loading?: boolean }) {
  if (loading) return <span className="spinner" style={{ width: size ?? 16, height: size ?? 16 }} />;
  const tool = toolFor(tab.url);
  return tool ? <Icon name={tool.icon} size={size} /> : <Favicon src={tab.icon} size={size} />;
}

/** The macOS sidebar's layout: controls, address, Favorites, the Space, New Tab, tabs, Spaces. */
export function Sidebar(props: Props) {
  const { tabs, space, page, dispatch } = props;
  const splitStyle = useSetting("splitTabs");
  const orbs = useSetting("spaceSwitcher") === "orbs";
  const [inner, setInner] = useState<HTMLElement | null>(null);
  const activeId = tabs.active[tabs.space];
  const active = tabs.tabs.find((t) => t.id === activeId);
  const here = tabs.tabs.filter((t) => t.space === tabs.space);
  const favorites = here.filter((t) => t.favorite);
  const pinned = here.filter((t) => t.pinned && !t.favorite);

  // Drag and drop: a row or tile dropped on another goes before it; the tiles' area makes a Favorite; a Space button
  // takes the tab there.
  const [over, setOver] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  // The row that started a drag may be gone (or moved) when it ends, so the end is watched on the window.
  useEffect(() => {
    const end = () => {
      setDragging(false);
      props.dragging(false);
    };
    window.addEventListener("dragend", end);
    window.addEventListener("drop", end);
    return () => {
      window.removeEventListener("dragend", end);
      window.removeEventListener("drop", end);
    };
  }, [props.dragging]);
  const drag = (id: string) => ({
    draggable: true,
    onDragStart: (e: React.DragEvent) => {
      e.dataTransfer.setData("text/melon-tab", id);
      setDragging(true);
      // The pages sit above the UI; the UI comes forward so its edges can take the drop.
      setTimeout(() => props.dragging(true));
    },
    onDragEnd: () => {
      setDragging(false);
      props.dragging(false);
    },
  });
  const drop = (key: string, favorite: boolean, before?: string, pin = false, folder?: string) => ({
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
        if (pin && before) dispatch({ type: "folder.set", id, folder });
      }
    },
  });

  const folders = tabs.folders.filter((f) => f.space === tabs.space);
  const [renaming, setRenaming] = useState<string | null>(null);
  const newFolder = (tab?: string) => {
    const id = crypto.randomUUID();
    dispatch({ type: "folder.new", id, name: "New Folder", tab });
    setRenaming(id);
  };
  const folderMenu = (id: string) => (e: React.MouseEvent) => {
    e.preventDefault();
    props.menu(e, [
      { label: "Rename Folder", run: () => setRenaming(id) },
      { label: "New Folder", run: () => newFolder() },
      null,
      { label: "Delete Folder", run: () => dispatch({ type: "folder.delete", id }) },
    ]);
  };

  // The tab that last played sound stays in the now-playing card until it is dismissed.
  const [media, setMedia] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => {
    const playing = Object.entries(props.pages).find(([, p]) => p.audible);
    if (playing) {
      setMedia(playing[0]);
      setDismissed(false);
    }
  }, [props.pages]);
  const shownNow = new Set(onScreen(tabs) ? leaves(onScreen(tabs)!) : []);
  const mediaTab = media && !dismissed && !shownNow.has(media) ? tabs.tabs.find((t) => t.id === media && !t.asleep) : undefined;
  const mediaState = media ? props.pages[media] : undefined;

  const openMenu = (tab: Tab) => (e: React.MouseEvent) => {
    e.preventDefault();
    const entries: MenuEntry[] = [
      { label: tab.favorite ? "Remove from Favorites" : "Add to Favorites", run: () => dispatch({ type: "favorite", id: tab.id, favorite: !tab.favorite }) },
      { label: tab.pinned ? "Unpin Tab" : "Pin Tab", run: () => dispatch({ type: "pin", id: tab.id, pinned: !tab.pinned }) },
      ...(tab.folder
        ? [{ label: "Remove from Folder", run: () => dispatch({ type: "folder.set", id: tab.id }) }]
        : [{ label: "Add to New Folder", run: () => newFolder(tab.id) }]),
      ...folders.filter((f) => f.id !== tab.folder).map((f) => ({ label: `Move to Folder: ${f.name}`, run: () => dispatch({ type: "folder.set", id: tab.id, folder: f.id }) })),
    ];
    if (!toolFor(tab.url)) {
      entries.push(
        { label: "Reload", run: () => props.reload(tab.id) },
        { label: "Duplicate", run: () => dispatch({ type: "open", id: crypto.randomUUID(), url: tab.url }) },
        { label: "Inspect", run: () => props.devtools(tab.id) },
        { label: "Copy Link", run: () => void navigator.clipboard?.writeText(tab.url) },
      );
    }
    const elsewhere = props.spaces.filter((s) => s.id !== tab.space);
    if (elsewhere.length) entries.push(null);
    for (const s of elsewhere) entries.push({ label: `Move to ${s.name}`, run: () => dispatch({ type: "move", id: tab.id, space: s.id }) });
    if (!tab.favorite && !isToolURL(tab.url)) entries.push(null, { label: "Archive Tab", run: () => dispatch({ type: "archive", id: tab.id, at: Date.now() }) });
    entries.push(null, { label: "Close Tab", run: () => dispatch({ type: "close", id: tab.id, force: true }) });
    if (here.length > 1) {
      entries.push({
        label: "Close Other Tabs",
        run: () => here.filter((t) => t.id !== tab.id && !t.favorite && !t.pinned).forEach((t) => dispatch({ type: "close", id: t.id, force: true })),
      });
    }
    props.menu(e, entries);
  };


  const sound = (id: string) => {
    const state = props.pages[id];
    if (!state?.audible && !state?.muted) return null;
    return (
      <button
        aria-label={state.muted ? "Unmute tab" : "Mute tab"}
        className="sound"
        onClick={() => props.mute(id, !state.muted)}
      >
        <Icon name={state.muted ? "speaker.slash.fill" : "speaker.wave.2.fill"} size={12} />
      </button>
    );
  };

  const pinnedRow = (t: Tab) => (
    <li
      key={t.id}
      {...drag(t.id)}
      {...drop(`p${t.id}`, false, t.id, true, t.folder)}
      data-over={over === `p${t.id}` || undefined}
      className={(t.id === activeId ? "row selected" : "row") + (t.asleep ? " asleep" : "")}
      onContextMenu={openMenu(t)}
    >
      <button className="title" title={hover(t)} onClick={() => dispatch({ type: "select", id: t.id })}>
        <TabIcon tab={t} loading={props.pages[t.id]?.loading} />
        <span>{label(t)}</span>
      </button>
      {sound(t.id)}
      {!t.asleep && (
        <button aria-label="Close tab" className="x" onClick={() => dispatch({ type: "close", id: t.id })}>
          <Icon name="xmark" size={11} />
        </button>
      )}
    </li>
  );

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

  const target = props.addressBar === "sidebar" ? inner : props.slot;
  return (
    <nav
      className={props.hidden ? "sidebar hidden" : "sidebar"}
      onContextMenu={(e) => {
        if (e.defaultPrevented) return;
        e.preventDefault();
        props.menu(e, [
          { label: "New Tab", run: props.newTab },
          { label: "New Folder", run: () => newFolder() },
          { label: "New Split View", run: props.split, disabled: !activeId },
          null,
          { label: "New Space…", run: props.newSpace },
          null,
          { label: "Archived Tabs…", run: props.showArchive },
          null,
          { label: "Hide Sidebar", run: props.hideSidebar },
          { label: "Settings…", run: props.openSettings },
        ]);
      }}
    >
      {props.addressBar === "sidebar" && <div className="side-toolbar" ref={setInner} />}
      {/* As on macOS, the line under the Space's name is the one above New Tab when pinned tabs come between. */}
      <h1 className={pinned.length > 0 || folders.length > 0 ? "bare" : undefined}>
        <span>{space?.icon}</span>
        {space?.name}
        {space?.folder?.environmentId && (
          <button
            className={`remote ${props.connection?.state ?? "offline"}`}
            title={props.connection?.detail ?? props.connection?.state ?? "Not connected"}
            onClick={() => props.setConnected(props.connection?.state === "disconnected" || props.connection?.state === "offline" || !props.connection)}
          >
            {props.connection?.state === "connected" ? "Connected" : props.connection?.state === "connecting" || props.connection?.state === "reconnecting" ? "Connecting…" : "Connect"}
          </button>
        )}
      </h1>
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
              <TabIcon tab={t} size={18} loading={props.pages[t.id]?.loading} />
            </button>
          ))}
        </div>
      )}
      {target && createPortal(<>
      <div className="controls">
        <button aria-label="Back" disabled={!page?.canGoBack} onClick={() => props.navigate("page.back")}>
          <Icon name="chevron.backward" />
        </button>
        <button aria-label="Forward" disabled={!page?.canGoForward} onClick={() => props.navigate("page.forward")}>
          <Icon name="chevron.forward" />
        </button>
        <button
          aria-label={page?.loading ? "Stop" : "Reload"}
          disabled={!activeId}
          onClick={() => props.navigate(page?.loading ? "page.stop" : "page.reload")}
        >
          <Icon name={page?.loading ? "xmark" : "arrow.clockwise"} />
        </button>
      </div>
      <button className="address" onClick={props.editAddress}>
        {(active && !isToolURL(active.url) && !isStartURL(active.url) && <AddressText url={active.url} />) ||
          (active && toolFor(active.url)?.name) ||
          <>
            <Icon name="magnifyingglass" size={14} /> Search or enter address
          </>}
      </button>
      {props.downloads.length > 0 && (
        <button
          aria-label="Downloads"
          title="Downloads"
          className={props.downloads.some((d) => d.state === "active") ? "downloads-button busy" : "downloads-button"}
          onClick={props.showDownloads}
        >
          <Icon name="arrow.down" size={13} />
        </button>
      )}
      <button aria-label="Split with another tab" disabled={!activeId} onClick={props.split}>
        <Icon name="rectangle.split.2x1" />
      </button>
      {props.extensions.length > 0 && (
        <div className="extensions">
          {props.extensions.map((x) => (
            <button key={x.id} title={x.name} onClick={(e) => props.runExtension(x.id, e.currentTarget.getBoundingClientRect())}>
              {x.icon ? <img src={x.icon} alt="" /> : <Icon name="puzzlepiece.extension.fill" size={16} />}
            </button>
          ))}
          <button title="Manage extensions" aria-label="Manage extensions" onClick={props.openExtensions}>
            <Icon name="puzzlepiece.extension" size={15} />
          </button>
        </div>
      )}
      <button aria-label="Page controls" title="Page controls" onClick={props.showControls}>
        <Icon name="slider.horizontal.3" size={17} />
      </button>
      </>, target)}
      {(pinned.length > 0 || folders.length > 0 || dragging) && (
        <ul className="pinned" {...drop("pinned", false, undefined, true)}>
          {pinned.length === 0 && folders.length === 0 && <li className="hint">Drop a tab here to pin it</li>}
          {pinned.filter((t) => !t.folder || !folders.some((f) => f.id === t.folder)).map((t) => pinnedRow(t))}
          {folders.map((f) => (
            <li key={f.id} className="folder-group">
              <div
                className="row folder"
                data-over={over === `d${f.id}` || undefined}
                onContextMenu={folderMenu(f.id)}
                onDragOver={(e) => {
                  if (!e.dataTransfer.types.includes("text/melon-tab")) return;
                  e.preventDefault();
                  setOver(`d${f.id}`);
                }}
                onDragLeave={() => setOver((now) => (now === `d${f.id}` ? null : now))}
                onDrop={(e) => {
                  const id = e.dataTransfer.getData("text/melon-tab");
                  setOver(null);
                  if (id) {
                    e.preventDefault();
                    e.stopPropagation();
                    dispatch({ type: "folder.set", id, folder: f.id });
                  }
                }}
              >
                <button className="title" onClick={() => dispatch({ type: "folder.toggle", id: f.id })} onDoubleClick={() => setRenaming(f.id)}>
                  <Icon name="folder.fill" size={16} />
                  {renaming === f.id ? (
                    <input
                      autoFocus
                      defaultValue={f.name}
                      onFocus={(e) => e.target.select()}
                      onClick={(e) => e.stopPropagation()}
                      onBlur={(e) => {
                        dispatch({ type: "folder.rename", id: f.id, name: e.target.value.trim() || f.name });
                        setRenaming(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") e.currentTarget.blur();
                        if (e.key === "Escape") setRenaming(null);
                        e.stopPropagation();
                      }}
                    />
                  ) : (
                    <span>{f.name}</span>
                  )}
                </button>
              </div>
              {!f.collapsed && <ul className="in-folder">{pinned.filter((t) => t.folder === f.id).map((t) => pinnedRow(t))}</ul>}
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
          const tree = others.length > 0 ? tabs.splits.find((s) => leaves(s).includes(main.id)) : undefined;
          if (tree) {
            // The row sits where its first tab is in the list, so a drop "before" it goes before that tab.
            const lead = here.find((t) => group.includes(t))!;
            // The pane the split reopens on: the one in front, else the one used last (as macOS's MRU).
            const focused = group.some((t) => t.id === activeId) ? main : group.reduce((a, b) => ((b.seen ?? 0) > (a.seen ?? 0) ? b : a));
            const shown = group.some((t) => t.id === activeId);
            return (
              <li
                key={group[0]!.id}
                {...drag(focused.id)}
                {...drop(`r${lead.id}`, false, lead.id)}
                data-over={over === `r${lead.id}` || undefined}
                className={shown ? "split-group on" : "split-group"}
                aria-label={`Split view with ${group.length} tabs`}
                onContextMenu={openMenu(focused)}
                // Anywhere off a pane opens the split on its focused pane; a pane picks itself.
                onClick={() => !shown && dispatch({ type: "select", id: focused.id })}
              >
                <SplitGroupBody
                  tree={tree}
                  tabs={new Map(group.map((t) => [t.id, t]))}
                  active={activeId}
                  focused={focused.id}
                  style={splitStyle}
                  label={label}
                  hover={hover}
                  icon={(t, size) => <TabIcon tab={t} size={size} loading={props.pages[t.id]?.loading} />}
                  sound={sound}
                  select={(id) => dispatch({ type: "select", id })}
                  close={(id) => dispatch({ type: "close", id })}
                  menu={openMenu}
                  drag={drag}
                />
              </li>
            );
          }
          return (
            <li
              key={group[0]!.id}
              {...drag(main.id)}
              {...drop(`r${main.id}`, false, main.id)}
              data-over={over === `r${main.id}` || undefined}
              className={group.some((t) => t.id === activeId) ? "row selected" : "row"}
              onContextMenu={openMenu(main)}
            >
              <button className="title" title={hover(main)} onClick={() => dispatch({ type: "select", id: main.id })}>
                {group.map((t) => (
                  <TabIcon key={t.id} tab={t} loading={props.pages[t.id]?.loading} />
                ))}
                <span>
                  {label(main)}
                  {others.length > 0 && <small>with {others.map(label).join(", ")}</small>}
                </span>
              </button>
              {sound(main.id)}
              <button aria-label="Close tab" className="x" onClick={() => dispatch({ type: "close", id: main.id })}>
                <Icon name="xmark" size={11} />
              </button>
            </li>
          );
        })}
      </ul>
      {rows.length > 0 && (pinned.length > 0 || folders.length > 0) && (
        <button
          className="clear"
          title="Archive the tabs above"
          onClick={() => rows.flat().forEach((t) => !isToolURL(t.url) && dispatch({ type: "archive", id: t.id, at: Date.now() }))}
        >
          <Icon name="arrow.down" size={12} /> Clear
        </button>
      )}
      {mediaTab && (
        <div className="nowplaying">
          <button className="np-title" title="Go to the tab" onClick={() => dispatch({ type: "select", id: mediaTab.id })}>
            <TabIcon tab={mediaTab} size={16} />
            <span>{label(mediaTab)}</span>
          </button>
          <button aria-label="Previous" onClick={() => props.media(mediaTab.id, "previous")}>
            <Icon name="backward.end.fill" size={13} />
          </button>
          <button
            aria-label={mediaState?.audible ? "Pause" : "Play"}
            onClick={() => props.media(mediaTab.id, mediaState?.audible ? "pause" : "play")}
          >
            <Icon name={mediaState?.audible ? "pause.fill" : "play.fill"} size={14} />
          </button>
          <button aria-label="Next" onClick={() => props.media(mediaTab.id, "next")}>
            <Icon name="forward.end.fill" size={13} />
          </button>
          <button aria-label={mediaState?.muted ? "Unmute tab" : "Mute tab"} onClick={() => props.mute(mediaTab.id, !mediaState?.muted)}>
            <Icon name={mediaState?.muted ? "speaker.slash.fill" : "speaker.wave.2.fill"} size={13} />
          </button>
          <button aria-label="Close player" onClick={() => setDismissed(true)}>
            <Icon name="xmark" size={11} />
          </button>
        </div>
      )}
      {props.update && (
        <button className="update-ready" onClick={props.restartToUpdate} title="Melon installs the update and opens again">
          Restart to Update
          <small>Melon {props.update}</small>
        </button>
      )}
      {props.spaces.length > 1 && (
      <footer>
        {props.spaces.map((s) => {
          const current = s.id === space?.id;
          // Orbs, as on macOS: a Space without an icon is a quiet dot, and the current one an orb of its own colours
          // (no plate under it). A Space with an icon shows it either way.
          const orb = orbs && !s.icon;
          return (
          <button
            key={s.id}
            title={s.name}
            onDragOver={(e) => e.dataTransfer.types.includes("text/melon-tab") && e.preventDefault()}
            onDrop={(e) => {
              const id = e.dataTransfer.getData("text/melon-tab");
              if (id) dispatch({ type: "move", id, space: s.id });
            }}
            className={`space${current ? " selected" : ""}${orb ? " orb" : ""}`}
            onClick={() => dispatch({ type: "space", space: s.id })}
            onContextMenu={(e) => {
              e.preventDefault();
              props.editSpace(s.id);
            }}
          >
            {s.icon ||
              (!orb ? (
                s.name.slice(0, 1).toUpperCase()
              ) : current ? (
                <span className="space-orb" style={{ "--orb-a": accentOf(s), "--orb-b": accent2Of(s) } as React.CSSProperties}>
                  <i />
                </span>
              ) : (
                <span className="space-dot" />
              ))}
          </button>
          );
        })}
      </footer>
      )}
    </nav>
  );
}
