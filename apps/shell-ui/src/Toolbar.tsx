import type { DownloadState, PageState } from "@melon/bridge";
import type { PaneEdge, PaneNode, TabsState } from "@melon/shell-model";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { Icon } from "./icons.js";
import type { MenuEntry } from "./menu.js";
import type { MenuContext } from "./menus/contextMenus.js";
import { isStartURL, isToolURL, toolFor } from "./tools.js";

/** What the toolbar needs from the window beyond the sidebar's props. */
export interface ToolbarExtras {
  /** A permission request waits for the page in front: the controls button glows. */
  asking: boolean;
  /** Adds a pane on a side of the tab in front (the Split View menu). */
  splitEdge(edge: PaneEdge): void;
  /** Whether a pane can still be added on that side. */
  canSplit(edge: PaneEdge): boolean;
  /** The split in front, when the address is in the sidebar: the field shows a mini map of it, the focused pane lit. */
  split?: { tree: PaneNode; focused?: string };
}
export const ToolbarContext = createContext<ToolbarExtras>({ asking: false, splitEdge: () => {}, canSplit: () => true });

interface Props {
  tabs: TabsState;
  page?: Partial<PageState & { progress: number }>;
  downloads: readonly DownloadState[];
  extensions: readonly { id: string; name: string; icon: string }[];
  runExtension(id: string, at: DOMRect): void;
  /** An extension button's right-click menu (Open Side Panel, Options, Remove). */
  extensionMenu?(id: string, e: React.MouseEvent<HTMLElement>): void;
  showControls(): void;
  showDownloads(): void;
  editAddress(): void;
  navigate(type: "page.back" | "page.forward" | "page.reload" | "page.stop"): void;
  menu(at: { clientX: number; clientY: number }, entries: MenuEntry[]): void;
  /** The window's menus: Back / Forward's history list. */
  menus?: Pick<MenuContext, "backForwardMenu">;
}

/** Back / Forward's history list (HistoryMenu): on right-click, or on a long press like Chrome; the press then
 *  doesn't also navigate. */
export function useHistoryMenu(open: ((dir: "back" | "forward", at: { clientX: number; clientY: number }) => void) | undefined) {
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const held = useRef(false);
  return (dir: "back" | "forward") => ({
    onContextMenu: (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      open?.(dir, e);
    },
    onPointerDown: (e: React.PointerEvent) => {
      if (e.button !== 0) return;
      held.current = false;
      const r = e.currentTarget.getBoundingClientRect();
      timer.current = setTimeout(() => {
        held.current = true;
        open?.(dir, { clientX: r.left, clientY: r.bottom + 4 });
      }, 500);
    },
    onPointerUp: () => clearTimeout(timer.current),
    onPointerLeave: () => clearTimeout(timer.current),
    onClickCapture: (e: React.MouseEvent) => {
      if (!held.current) return;
      held.current = false;
      e.preventDefault();
      e.stopPropagation();
    },
  });
}

/** The site (no scheme, no "www.") and then its path and query, as macOS's PaneHeader.addressParts. */
export function addressParts(url: string): { site: string; path: string } {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return { site: url, path: "" };
    const site = u.hostname.replace(/^www\./, "") + (u.port ? `:${u.port}` : "");
    let path = decodeURIComponent(u.pathname);
    if (path === "/") path = "";
    if (u.search) path += decodeURIComponent(u.search);
    return { site, path };
  } catch {
    return { site: url, path: "" };
  }
}

/** Plain http that isn't the machine itself (PaneHeader.isInsecure). */
export function isInsecure(url: string | undefined): boolean {
  if (!url?.startsWith("http://")) return false;
  try {
    const host = new URL(url).hostname;
    return !(host === "localhost" || host.endsWith(".localhost") || host === "127.0.0.1" || host === "[::1]");
  } catch {
    return false;
  }
}

/** "Copied" for 1.5 s after a copy (CopyLinkFeedback). */
function useCopied(): [boolean, (url: string) => void] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  return [
    copied,
    (url) => {
      void navigator.clipboard.writeText(url).then(
        () => {
          setCopied(true);
          clearTimeout(timer.current);
          timer.current = setTimeout(() => setCopied(false), 1500);
        },
        () => {},
      );
    },
  ];
}

/** Whether the page is loading, held a moment after it stops so the fill can fade (AddressLoadFill). */
function useLoadFill(loading: boolean) {
  const [shown, setShown] = useState(loading);
  useEffect(() => {
    if (loading) return setShown(true);
    const t = setTimeout(() => setShown(false), 500);
    return () => clearTimeout(t);
  }, [loading]);
  return shown;
}

/** The pane header of the tab in front, as macOS's PaneHeader: back, forward, reload, the address capsule, downloads,
 * Split View, pinned extensions and the controls button. */
export function Toolbar(props: Props) {
  const { tabs, page } = props;
  const extras = useContext(ToolbarContext);
  const historyMenu = useHistoryMenu(props.menus?.backForwardMenu);
  const activeId = tabs.active[tabs.space];
  const active = tabs.tabs.find((t) => t.id === activeId);
  const url = active?.url ?? "";
  const tool = active ? toolFor(url) : undefined;
  const web = !!active && !isToolURL(url) && !isStartURL(url) && !!url;
  const [copied, copy] = useCopied();
  const loading = !!page?.loading && !tool;
  const fill = useLoadFill(loading);
  const progress = page?.progress;
  const busy = props.downloads.some((d) => d.state === "active");
  // A new download pops the button and rings it (DownloadArrivalPulse).
  const [arrived, setArrived] = useState(0);
  const seen = useRef(new Set(props.downloads.map((d) => d.id)));
  useEffect(() => {
    const fresh = props.downloads.some((d) => !seen.current.has(d.id));
    for (const d of props.downloads) seen.current.add(d.id);
    if (!fresh) return;
    setArrived((n) => n + 1);
  }, [props.downloads]);
  const parts = web ? addressParts(url) : undefined;
  const at = (e: React.MouseEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { clientX: r.left, clientY: r.bottom + 4 };
  };
  const edges: { edge: PaneEdge; label: string }[] = [
    { edge: "left", label: "Split Left" },
    { edge: "right", label: "Split Right" },
    { edge: "top", label: "Split Up" },
    { edge: "bottom", label: "Split Down" },
  ];
  return (
    <>
      <div className="controls">
        <button aria-label="Back" title="Back" disabled={!page?.canGoBack} onClick={() => props.navigate("page.back")} {...historyMenu("back")}>
          <Icon name="chevron.backward" size={13} weight="medium" />
        </button>
        <button aria-label="Forward" title="Forward" disabled={!page?.canGoForward} onClick={() => props.navigate("page.forward")} {...historyMenu("forward")}>
          <Icon name="chevron.forward" size={13} weight="medium" />
        </button>
        <button
          aria-label={page?.loading ? "Stop Loading" : "Reload"}
          title={page?.loading ? "Stop Loading" : "Reload"}
          disabled={!activeId}
          onClick={() => props.navigate(page?.loading ? "page.stop" : "page.reload")}
        >
          <Icon name={page?.loading ? "xmark" : "arrow.clockwise"} size={13} weight="medium" />
        </button>
      </div>
      <div
        className="address"
        role="button"
        tabIndex={0}
        aria-label="Address bar"
        onClick={props.editAddress}
        onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && props.editAddress()}
      >
        {web && (
          <span
            className={`load${fill && loading ? " on" : ""}${fill && loading && progress === undefined ? " guess" : ""}`}
            style={{ "--progress": fill ? Math.max(0.06, Math.min(1, progress ?? 0.06)) : 0 } as React.CSSProperties}
          />
        )}
        <span className={isInsecure(url) ? "slot insecure" : "slot"}>
          {extras.split ? (
            <SplitFocusGlyph node={extras.split.tree} focused={extras.split.focused} />
          ) : !active || isStartURL(url) || !url ? (
            <Icon name="magnifyingglass" size={10} />
          ) : isInsecure(url) ? (
            <span title="Not secure" aria-label="Not secure">
              <Icon name="exclamationmark.triangle.fill" size={10} />
            </span>
          ) : null}
        </span>
        <span className="middle">
          {web && (
            <button
              className={copied ? "copy copied" : "copy"}
              aria-label={copied ? "Link copied" : "Copy Link"}
              title="Copy Link"
              onClick={(e) => {
                e.stopPropagation();
                copy(url);
              }}
            >
              <Icon name={copied ? "checkmark" : "link"} size={11} weight={copied ? "bold" : "medium"} />
              {copied && <span className="copied-tag">Copied</span>}
            </button>
          )}
          {parts ? (
            <span className="text">
              {parts.site}
              <span className="path">{parts.path}</span>
            </span>
          ) : (
            <span className={tool ? "text" : "text empty"}>
              {tool ? (active?.title && active.title !== "Melon" ? active.title : tool.name) : "Search or enter address"}
            </span>
          )}
          {web && <span className="gap" />}
        </span>
        <span className="slot" />
      </div>
      {props.downloads.length > 0 && (
        <button
          key={arrived}
          aria-label="Downloads"
          title="Downloads"
          className={`downloads-button${busy ? " busy" : ""}${arrived ? " arrived" : ""}`}
          onClick={props.showDownloads}
        >
          <Icon name={busy ? "arrow.down.circle.fill" : "arrow.down.circle"} size={13} weight="medium" />
          <span className="ring" />
        </button>
      )}
      <button
        aria-label="Split View"
        title="Split View"
        disabled={!activeId}
        onClick={(e) =>
          props.menu(
            at(e),
            edges.map(({ edge, label }) => ({ label, disabled: !extras.canSplit(edge), run: () => extras.splitEdge(edge) })),
          )
        }
      >
        <Icon name="rectangle.split.2x1" size={13} />
      </button>
      {props.extensions.length > 0 && (
        <div className="extensions">
          {props.extensions.map((x) => (
            <button key={x.id} title={x.name} aria-label={x.name} onClick={(e) => props.runExtension(x.id, e.currentTarget.getBoundingClientRect())} onContextMenu={(e) => { e.preventDefault(); props.extensionMenu?.(x.id, e); }}>
              {x.icon ? <img src={x.icon} alt="" /> : <Icon name="puzzlepiece.extension.fill" size={15} />}
            </button>
          ))}
        </div>
      )}
      <button
        aria-label="Controls and Extensions"
        title="Controls & Extensions"
        className={extras.asking ? "page-controls asking" : "page-controls"}
        onClick={props.showControls}
      >
        <Icon name="slider.horizontal.3" size={13} weight="medium" />
      </button>
    </>
  );
}

/** A split's panes as a tiny grid with the focused one lit (SidebarView.swift SplitFocusGlyph), in the address field. */
function SplitFocusGlyph({ node, focused }: { node: PaneNode; focused?: string }) {
  const cell = (n: PaneNode, key: number): React.ReactNode =>
    "tab" in n ? (
      <i key={key} className={n.tab === focused ? "on" : undefined} />
    ) : (
      <span key={key} className={n.axis === "horizontal" ? "sg-row" : "sg-col"}>
        {n.children.map(cell)}
      </span>
    );
  return (
    <span className="split-glyph" role="img" aria-label="Split view, showing the focused pane">
      {cell(node, 0)}
    </span>
  );
}
