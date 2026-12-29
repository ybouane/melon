import type { PageState } from "@melon/bridge";
import { cleanLink, type PaneEdge, type PaneNode, type TabsState } from "@melon/shell-model";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { Icon } from "./icons.js";
import type { MenuEntry } from "./menu.js";
import type { MenuContext } from "./menus/contextMenus.js";
import { usePinnedExtensions } from "./pinnedExtensions.js";
import { isShellURL, isStartURL, isToolURL, toolFor } from "./tools.js";
import { AddressSite } from "./Sidebar.js";
import { t as tr } from "@melon/i18n";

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
  /** The address is in the sidebar (SidebarAddressField): its glyph is always there (lock, globe or the tool's icon). */
  inSidebar?: boolean;
}
export const ToolbarContext = createContext<ToolbarExtras>({ asking: false, splitEdge: () => {}, canSplit: () => true });

interface Props {
  tabs: TabsState;
  page?: Partial<PageState & { progress: number }>;
  extensions: readonly { id: string; name: string; icon: string; enabled?: boolean }[];
  runExtension(id: string, at: DOMRect): void;
  /** An extension button's right-click menu (Unpin from Toolbar, Open Side Panel, Options, Remove). */
  extensionMenu?(id: string, e: React.MouseEvent<HTMLElement>): void;
  showControls(): void;
  editAddress(): void;
  navigate(type: "page.back" | "page.forward" | "page.reload" | "page.stop"): void;
  menu(at: { clientX: number; clientY: number }, entries: MenuEntry[]): void;
  /** The window's menus: Back / Forward's history list. */
  menus?: Pick<MenuContext, "backForwardMenu">;
}

/** Back / Forward's history list (HistoryMenu): on right-click, or on a long press like Chrome; the press then
 *  doesn't also navigate. */
export function useHistoryMenu(open: ((dir: "back" | "forward", at: { clientX: number; clientY: number }) => void) | undefined) {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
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

/** Percent-decoded, except for control and direction-changing characters, which could rearrange what is read. */
function readable(part: string): string {
  return decodeURIComponent(part).replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, (c) => encodeURIComponent(c));
}

/** The site (no scheme, no "www.") and then its path and query, as macOS's PaneHeader.addressParts. */
export function addressParts(url: string): { site: string; path: string } {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return { site: url, path: "" };
    const site = u.hostname.replace(/^www\./, "") + (u.port ? `:${u.port}` : "");
    let path = readable(u.pathname);
    if (path === "/") path = "";
    if (u.search) path += readable(u.search);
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
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return [
    copied,
    (url) => {
      void navigator.clipboard.writeText(cleanLink(url)).then(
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

/** The pane header of the tab in front, as macOS's PaneHeader: back, forward, reload, the address capsule,
 * Split View, pinned extensions and the controls button. */
export function Toolbar(props: Props) {
  const { tabs, page } = props;
  const extras = useContext(ToolbarContext);
  const historyMenu = useHistoryMenu(props.menus?.backForwardMenu);
  const activeId = tabs.active[tabs.space];
  const active = tabs.tabs.find((t) => t.id === activeId);
  // Only the extensions pinned to the toolbar (macOS PinnedExtensionsStrip); the controls popover has all of them.
  const pins = usePinnedExtensions();
  const pinned = props.extensions.filter((x) => pins.has(x.id) && x.enabled !== false);
  const url = active?.url ?? "";
  // Plain http, or https whose certificate or content didn't hold up (page.secure).
  const insecure = isInsecure(url) || (/^https:/i.test(url) && !page?.loading && page?.secure === false);
  const tool = active ? toolFor(url) : undefined;
  const web = !!active && !isToolURL(url) && !isShellURL(url) && !!url;
  const [copied, copy] = useCopied();
  const loading = !!page?.loading && !tool;
  const fill = useLoadFill(loading);
  const progress = page?.progress;
  const parts = web ? addressParts(url) : undefined;
  const at = (e: React.MouseEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { clientX: r.left, clientY: r.bottom + 4 };
  };
  const edges: { edge: PaneEdge; label: string }[] = [
    { edge: "left", label: tr("Split Left") },
    { edge: "right", label: tr("Split Right") },
    { edge: "top", label: tr("Split Up") },
    { edge: "bottom", label: tr("Split Down") },
  ];
  return (
    <>
      <div className="controls">
        <button aria-label={tr("Back")} title={tr("Back")} disabled={!page?.canGoBack} onClick={() => props.navigate("page.back")} {...historyMenu("back")}>
          <Icon name="chevron.backward" size={13} weight="medium" />
        </button>
        <button aria-label={tr("Forward")} title={tr("Forward")} disabled={!page?.canGoForward} onClick={() => props.navigate("page.forward")} {...historyMenu("forward")}>
          <Icon name="chevron.forward" size={13} weight="medium" />
        </button>
        <button
          aria-label={page?.loading ? tr("Stop Loading") : tr("Reload")}
          title={page?.loading ? tr("Stop Loading") : tr("Reload")}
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
        aria-label={parts ? tr("Address bar, {site}{path}", { site: parts.site, path: parts.path }) : tr("Address bar")}
        onClick={props.editAddress}
        onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && props.editAddress()}
      >
        {web && (
          <span
            className={`load${fill && loading ? " on" : ""}${fill && loading && progress === undefined ? " guess" : ""}`}
            style={{ "--progress": fill ? Math.max(0.06, Math.min(1, progress ?? 0.06)) : 0 } as React.CSSProperties}
          />
        )}
        <span className={insecure ? "slot insecure" : "slot"}>
          {extras.split ? (
            <SplitFocusGlyph node={extras.split.tree} focused={extras.split.focused} />
          ) : !active || isStartURL(url) || !url ? (
            <Icon name="magnifyingglass" size={10} />
          ) : insecure ? (
            <span title={tr("Not secure")} aria-label={tr("Not secure")}>
              <Icon name="exclamationmark.triangle.fill" size={10} />
            </span>
          ) : extras.inSidebar ? (
            <Icon name={tool ? tool.icon : /^https:/i.test(url) ? "lock.fill" : "globe"} size={10.5} weight="medium" />
          ) : null}
        </span>
        <span className="middle">
          {web && (
            <button
              className={copied ? "copy copied" : "copy"}
              aria-label={copied ? tr("Link copied") : tr("Copy Link")}
              title={tr("Copy Link")}
              onClick={(e) => {
                e.stopPropagation();
                copy(url);
              }}
            >
              <Icon name={copied ? "checkmark" : "link"} size={11} weight={copied ? "bold" : "medium"} />
              {copied && <span className="copied-tag">{tr("Copied")}</span>}
            </button>
          )}
          {parts ? (
            <span className="text parts">
              <AddressSite site={parts.site} url={url} />
              <span className="path">{parts.path}</span>
            </span>
          ) : (
            <span className={tool ? "text" : "text empty"}>
              {tool ? (active?.title && active.title !== "Melon" ? active.title : tool.name) : tr("Search or enter address")}
            </span>
          )}
          {web && <span className="gap" />}
        </span>
        <span className="slot" />
      </div>
      {/* In a split the sidebar's field shows its mini map instead, and splits are made from the pane labels. */}
      {!extras.split && (
        <button
          aria-label={tr("Split View")}
          title={tr("Split View")}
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
      )}
      {pinned.length > 0 && (
        <div className="extensions">
          {pinned.map((x) => (
            <button key={x.id} title={x.name} aria-label={x.name} onClick={(e) => props.runExtension(x.id, e.currentTarget.getBoundingClientRect())} onContextMenu={(e) => { e.preventDefault(); props.extensionMenu?.(x.id, e); }}>
              {x.icon ? <img src={x.icon} alt="" /> : <Icon name="puzzlepiece.extension.fill" size={15} />}
            </button>
          ))}
        </div>
      )}
      <button
        aria-label={tr("Controls and Extensions")}
        title={tr("Controls & Extensions")}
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
    <span className="split-glyph" role="img" aria-label={tr("Split view, showing the focused pane")}>
      {cell(node, 0)}
    </span>
  );
}
