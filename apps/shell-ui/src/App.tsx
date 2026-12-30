import type { PaneEdge } from "@melon/shell-model";
import { useCloudStatus } from "./Account.js";
import { showMenu } from "./menu.js";
import { extensionMenu, pageControlsMore, paneMenu } from "./menus/contextMenus.js";
import { useMenus, type MenuBase } from "./menus/useMenus.js";
import "./menus/menus.css";
import type { Host, Material } from "@melon/bridge";
import { useBrowserAgent } from "./browserAgent.js";
import { canSplitPane, isAwayFromHome, leaves, onScreen, paneFrames, resolveInput, type Divider } from "@melon/shell-model";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { IS_PRIVATE, PRIVATE_SPACE, WINDOW_ROLE } from "./windowRole.js";
import { BLANK_WINDOW_KEY } from "./menus/commands.js";
import { ConfirmDialog, EditPinned } from "./menus/EditPinned.js";
import { AlertDialog, usePrompts } from "./Prompts.js";
import { useTranslator } from "./translator.js";
import { Favicon, Icon } from "./icons.js";
import { buttonLayout, WindowButtons } from "./WindowButtons.js";
import { AddressText, Sidebar } from "./Sidebar.js";
import { withKeys } from "./shortcuts.js";
import { accentOf, hexColor, patchOf, useSpaces } from "./spaces.js";
import { locationForEdit, locationMoveWarning, locationOf, relinquishes } from "./spaceLocation.js";
import { applyArc, type ArcSidebar } from "./arcImport.js";
import { SpaceDeleteDialog } from "./SpaceDeleteDialog.js";
import { accentRGB, css, DEFAULT_BACKGROUND, effectiveBackground, frameColor, grainImage, meshPalette, pageBackdropColor, panelTint, parseBackground, setDesktopBlurred, surfaceFor, useReducedTransparency } from "./spaceBackground.js";
import { callCore } from "./core.js";
import { ApprovalStack, SshPasswordDialog, useRemoteAsks } from "./RemoteApprovals.js";
import { followRemoteStatus, refreshRemoteStatus, setSpaceConnected, useRemoteConn } from "./remoteStatus.js";
import { PageControls } from "./PageControls.js";
import { applyBlocking, isBlockingOn, setBlockingFor } from "./contentBlocker.js";
const hostOf = (url?: string) => {
  try {
    return new URL(url ?? "").hostname;
  } catch {
    return "";
  }
};
import { CaptureChooser, RegionSelect, useRecording, type CaptureStep } from "./Capture.js";
import { setSpaceSync, useCloudSession, useCloudSync } from "./Sync.js";
import { useUpdate } from "./Updates.js";
import { useShell } from "./store.js";
import { CommandBar } from "./CommandBar.js";
import { SettingsPanel, type SettingsPane } from "./SettingsPanel.js";
import { searchURL, toolThemeFor, useSettings } from "./settings.js";
import { StartPage } from "./StartPage.js";
import { nudgeEditor, SpaceEditor, type SpaceLook } from "./SpaceEditor.js";
import { Archive } from "./Archive.js";
import { Downloads } from "./Downloads.js";
import { DownloadFly, DownloadToast, FLY_MS } from "./DownloadArrival.js";
import { needsOnboarding, Onboarding } from "./Onboarding.js";
import { track } from "./telemetry.js";
import { FindBar } from "./FindBar.js";
import { ToolbarContext, useHistoryMenu } from "./Toolbar.js";
import { DownloadsToggle } from "./DownloadsToggle.js";
import { internalPage, isShellURL, isStartURL, isToolURL, shellTitle, toolFor, toolURL } from "./tools.js";
import { HistoryPage } from "./HistoryPage.js";
import { applyBookmarks, type BookmarkImport } from "./bookmarkImport.js";
import { runOf, useAgentFeed } from "./agentBadges.js";
import { FilePicker } from "./FilePicker.js";
import {
  CheckInDialog,
  CloudNoticeCard,
  CloudMessageDialog,
  CoreStatusBanner,
  CrashNoticeRow,
  FeedbackDialog,
  useCloudNotice,
  useCoreStatus,
  useCrashNotice,
  useDayOneCheckIn,
  type FeedbackKind,
} from "./Diagnostics.js";
import { language, t as tr } from "@melon/i18n";
import { noteSettingsOpen, settingsWereOpen } from "./languageReload.js";
import { isRTL } from "./direction.js";

/** The window's outline with each page cut out, in the pages' rounded corners, as a clip-path: the shell's frame
 * never covers a page when the shell is raised over the pages for a card. */
const holeOf = (panes: readonly { x: number; y: number; width: number; height: number }[], r: number) => {
  const W = window.innerWidth;
  const H = window.innerHeight;
  const round = ({ x, y, width: w, height: h }: { x: number; y: number; width: number; height: number }) => {
    const k = Math.max(0, Math.min(r, w / 2, h / 2));
    return `M${x + k} ${y}H${x + w - k}A${k} ${k} 0 0 1 ${x + w} ${y + k}V${y + h - k}A${k} ${k} 0 0 1 ${x + w - k} ${y + h}H${x + k}A${k} ${k} 0 0 1 ${x} ${y + h - k}V${y + k}A${k} ${k} 0 0 1 ${x + k} ${y}Z`;
  };
  return `path(evenodd, "M0 0H${W}V${H}H0Z${panes.map(round).join("")}")`;
};
/** Where a panel opens from its button, as InWindowPanel: right-aligned under it 10 below, or beside a button too far
 * left for that (the sidebar's). */
/** The Archive's place, as InWindowPanel puts it from the Space tile at the sidebar's foot: beside the tile (it is too
 *  near the left edge to sit under it), growing up from the tile's bottom edge. */
const archiveAt = () => {
  const tile = [...document.querySelectorAll<HTMLElement>(".sw-tile.on, .sw-tile")].find((e) => e.getBoundingClientRect().width > 0);
  if (!tile) return undefined;
  const a = tile.getBoundingClientRect();
  const bottom = window.innerHeight - a.bottom;
  return isRTL() ? { left: "auto" as const, right: window.innerWidth - a.left + 8, bottom } : { right: "auto" as const, left: a.right + 8, bottom };
};
const anchorFor = (selector: string, width: number) => {
  const el = [...document.querySelectorAll<HTMLElement>(selector)].find((e) => e.getBoundingClientRect().width > 0 && getComputedStyle(e).visibility !== "hidden");
  if (!el) return undefined;
  const a = el.getBoundingClientRect();
  const margin = 8;
  const right = "auto" as const;
  // Right to left, the same place mirrored: aligned with the button's left edge, or beside it toward the middle.
  if (isRTL()) {
    return window.innerWidth - a.left - width < margin ? { right, left: a.left - margin - width, top: a.top } : { right, left: Math.max(a.left, margin), top: a.bottom + 10 };
  }
  if (a.right - width < margin) return { right, left: a.right + margin, top: a.top };
  return { right, left: Math.min(a.right - width, window.innerWidth - width - margin), top: a.bottom + 10 };
};
/** The row above each pane of a split (Theme.addressRowHeight): its address, and in the focused pane its controls. */
const HEADER_HEIGHT = 34;
// Between a lower pane's header and its page: the header row hugs the page, as on macOS.
const HEADER_GAP = 0;
/** The room the sharing bar takes above a page: the bar and the gap under it. */
const SHARE_BAR = 40;
// The window's own buttons at the title strip's right end, which a top pane's header stops before.
/** Set to true to turn a maximized window flat (opaque) on Windows too, as it still is on Linux. */
const FLAT_WHEN_MAXIMIZED_WINDOWS = false;
/** The same for Linux: glass stays when maximized and tiled (owner decision, for now); fullscreen windows stay flat. */
const FLAT_WHEN_MAXIMIZED_LINUX = false;
const WINDOW_BUTTONS = 3 * 36 + 8;

/** The three states the sidebar toggle cycles through. "rail" (the sidebar gone, its Spaces column kept) exists only with
 *  the Space switcher on the left (MainWindowController.SidebarState). */
type SidebarState = "shown" | "rail" | "hidden";
const SIDEBAR_STATE_KEY = "melon.sidebarState";
function savedSidebarState(): SidebarState {
  const s = IS_PRIVATE ? null : localStorage.getItem(SIDEBAR_STATE_KEY);
  return s === "rail" || s === "hidden" ? s : "shown";
}

/** What the command bar does with its text: open a new tab, or take the current one elsewhere. */
type Bar = { target: "new" | "current"; text: string } | { target: "space"; id?: string } | null;

/** The hovered-link pill: the UI raised over the page with `passthrough`, so it takes neither the mouse nor the keys. */
const HOVER_PILL = true;

/** The menu button's face: the Melon mark, turning into the three lines under the pointer (menus/menus.css). */
function MenuFace() {
  return (
    <>
      <img src="logo.png" alt="" draggable={false} />
      <Icon name="line.3.horizontal" />
    </>
  );
}

export function App({ host }: { host: Host }) {
  const { spaces: coreSpaces, looks, create, update, remove, reload } = useSpaces(host);
  // A private window has one Space of its own, off the record (windowRole.ts).
  const spaces = useMemo(() => (IS_PRIVATE ? [PRIVATE_SPACE] : coreSpaces), [coreSpaces]);
  // The quit notice, lifted over the pages while Ctrl+Shift+Q is held (set from the menus below).
  const [quitHud, setQuitHud] = useState<"on" | "out" | false>(false);
  // Edit Pinned Page ▸ Edit… (the pinned tab being edited).
  const [editPinned, setEditPinned] = useState<string | null>(null);
  const [clearAsk, setClearAsk] = useState(false);
  // Why a tab stays loaded: the answer to Hibernate Tab (when refused) and Why Is This Tab Awake?
  const [awake, setAwake] = useState<{ title: string; message: string } | null>(null);
  useEffect(
    () =>
      host.listen((e) => {
        if (e.type !== "page.awake") return;
        const title = e.asleep ? tr("This tab is hibernated") : e.asked === "hibernate" ? tr("This tab is staying awake") : e.reasons.length ? tr("Why this tab is awake") : tr("This tab can be hibernated");
        const why = e.asleep ? [tr("It reloads when you open it")] : e.reasons.length ? e.reasons : [tr("Nothing is keeping it: Melon may unload it when it needs memory")];
        setAwake({ title, message: why.map((r) => `• ${r}`).join("\n") });
      }),
    [host],
  );
  const [moveAsk, setMoveAsk] = useState<{ title: string; message: string; button: string; go(): void }>();
  // Install Page as App's question (macOS WebApps.swift's PromptCard), and its failure.
  const [appAsk, setAppAsk] = useState<{ id?: string; name: string; url: string; icon?: string; error?: string } | null>(null);
  useEffect(
    () =>
      host.listen((e) => {
        if (e.type === "webapp.prompt") setAppAsk({ id: e.id, name: e.name, url: e.url, icon: e.icon });
        else if (e.type === "webapp.installed" && e.error) setAppAsk({ name: "", url: "", error: e.error });
      }),
    [host],
  );
  const decideApp = (accept: boolean) => {
    if (appAsk?.id) host.send({ type: "webapp.decide", id: appAsk.id, accept });
    setAppAsk(null);
  };
  // What the window wears while the Space editor is open: the edited look, before it is saved.
  const [preview, setPreview] = useState<SpaceLook>();
  const [showSettings, setShowSettings] = useState(settingsWereOpen);
  noteSettingsOpen(showSettings);
  const [settingsPane, setSettingsPane] = useState<SettingsPane>();
  useEffect(() => {
    if (!showSettings) setSettingsPane(undefined);
  }, [showSettings]);
  // The window's material follows the Space's background (below), not Settings alone.
  const keepMaterial = useCallback((_: Material) => {}, []);
  const { settings, change } = useSettings(keepMaterial, host);
  const { tabs, pages, extensions, maximized, windowState, wallpaper, passwords, passwordAct, permissions, downloads, found, answer, dispatch, command, discard, answerDiscard } = useShell(host, spaces, settings.archiveHours);
  useBrowserAgent(host, tabs, pages, dispatch);
  useCloudSync(host, tabs, spaces, dispatch, reload);
  useCloudSession(host, spaces);
  // A Favorite's or pinned tab keeps its page: the engine opens a link to another site in Little Melon (macOS keepsHomePage).
  const homeSent = useRef(new Map<string, boolean>());
  useEffect(() => {
    for (const t of tabs.tabs) {
      if (!pages[t.id]) continue;
      const keeps = !!(t.pinned || t.favorite || t.folder) && !t.asleep && !!t.url && !isShellURL(t.url) && !isToolURL(t.url);
      if (homeSent.current.get(t.id) === keeps || (!keeps && !homeSent.current.has(t.id))) continue;
      homeSent.current.set(t.id, keeps);
      command({ type: "page.home", page: t.id, keeps });
    }
  }, [tabs.tabs, pages, command]);
  const tabsNow = useRef(tabs);
  tabsNow.current = tabs;
  useEffect(
    () =>
      host.listen((e) => {
        if (e.type !== "page.discarded") return;
        const tab = tabsNow.current.tabs.find((t) => t.id === e.page);
        if (tab && isAwayFromHome(tab)) command({ type: "page.navigate", page: tab.id, url: tab.home! });
      }),
    [host, command],
  );
  // Little Melon's Open in Space menu (Ctrl+Shift+O) lists the Spaces; the chosen one opens the page there as a tab.
  const spaceNames = spaces.map((x) => `${x.id}\u0000${x.name}`).join("\u0001");
  useEffect(() => host.send({ type: "peek.spaces", spaces: spaces.map((x) => ({ id: x.id, name: x.name })) }), [host, spaceNames]);
  useEffect(
    () =>
      host.listen((e) => {
        if (e.type !== "peek.toSpace") return;
        dispatch({ type: "space", space: e.space });
        dispatch({ type: "open", id: crypto.randomUUID(), url: e.url, background: false });
      }),
    [host, dispatch],
  );
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [finding, setFinding] = useState(false);
  const [showDownloads, setShowDownloads] = useState(false);
  const [showArchive, setShowArchive] = useState(false);
  const [showControls, setShowControls] = useState(false);
  const [bar, setBar] = useState<Bar>(null);
  const [sidebarState, setSidebarState] = useState(savedSidebarState);
  const hasRail = settings.spaceSwitcherPosition === "left" && !IS_PRIVATE;
  const railOnly = sidebarState === "rail" && hasRail;
  /** The sidebar isn't docked (only the Spaces column, or nothing): it floats in from the window's left edge. */
  const collapsed = sidebarState !== "shown";
  /** Shows or hides it, and remembers that for the next launch and new windows. */
  const keepSidebar = (state: SidebarState) => {
    setSidebarState(state);
    if (!IS_PRIVATE) localStorage.setItem(SIDEBAR_STATE_KEY, state);
  };
  const afterShown: SidebarState = hasRail ? "rail" : "hidden";
  const toggleSidebar = () => keepSidebar(!collapsed ? afterShown : railOnly ? "hidden" : "shown");
  const hideSidebar = () => collapsed || keepSidebar(afterShown);
  const toggleLabel = !collapsed ? tr("Hide sidebar") : railOnly ? tr("Hide Spaces") : tr("Show sidebar");
  // The hidden sidebar floats in over the page while the pointer is at the window's left edge (MainWindowController.swift:2312-2398).
  const [peek, setPeek] = useState(false);
  useEffect(() => { if (!collapsed) setPeek(false); }, [collapsed]);
  // The title strip drags the window except where there are buttons and the address field.
  const noDrag = useRef("");
  // Windows resizes from inside the window, so with the sidebar hidden the UI holds the left edge: hovering it reveals the
  // sidebar and pressing it resizes (macOS has both on the same pixels).
  const ownsLeftEdge = collapsed && windowState?.platform === "windows" && !maximized && !windowState.fullscreen;
  useEffect(() => command({ type: "window.leftEdge", ui: ownsLeftEdge }), [command, ownsLeftEdge]);
  const resizeStrip = (
    <div
      className="sb-window-edge"
      onPointerEnter={() => setPeek(true)}
      // Out of the window by its left side (moving onto the sidebar is not leaving: the sidebar looks after itself).
      onPointerLeave={(e) => (!e.relatedTarget || e.relatedTarget === window) && !e.buttons && setPeek(false)}
      onPointerDown={(e) => e.button === 0 && command({ type: "window.startResize" })}
    />
  );
  useEffect(() => {
    const report = () => {
      const rects = [...document.querySelectorAll<HTMLElement>(".titlebar button, .titlebar .address, .toggle, .pane-header button, .window-buttons button, .side-toolbar button, .side-toolbar .address, .shell.headless main, .sb-edge, .sb-window-edge, .share-bar button")].map((el) => {
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
      });
      // The floating sidebar lies over the title strip: unless it is the UI's, the window takes the pointer there (as a
      // title bar) and the sidebar sees it leave. Its layout size, not the box of its slide-in; dragging is its own.
      const floating = document.querySelector<HTMLElement>(".sidebar.floating");
      if (floating) rects.push({ x: isRTL() ? window.innerWidth - floating.offsetWidth : 0, y: 0, width: floating.offsetWidth, height: floating.offsetHeight });
      const key = JSON.stringify(rects);
      if (key !== noDrag.current) {
        noDrag.current = key;
        command({ type: "window.noDrag", rects });
      }
    };
    report();
    const observer = new MutationObserver(report);
    observer.observe(document.querySelector(".titlebar")!, { childList: true, subtree: true, attributes: true });
    // The floating sidebar's width can be dragged: the strip over it stays the UI's at the new width.
    const sized = new ResizeObserver(report);
    const sidebar = document.querySelector(".sidebar");
    if (sidebar) sized.observe(sidebar);
    window.addEventListener("resize", report);
    return () => {
      observer.disconnect();
      sized.disconnect();
      window.removeEventListener("resize", report);
    };
  }, [command, collapsed, railOnly, peek, ownsLeftEdge, slot]);
  const [dragTab, setDragTab] = useState(false);
  // The Space whose Delete asks first (the Space menu, Settings ▸ Spaces).
  const [askDelete, setAskDelete] = useState<string | null>(null);
  const [welcome, setWelcome] = useState(() => WINDOW_ROLE === "primary" && needsOnboarding());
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
  // What the window is painted with: the Space, or before the Core has answered its theme as last seen (no default flash).
  const painted = space ?? (coreSpaces.length ? undefined : looks.find((l) => l.id === tabs.space));
  /** The profile whose history the start page's tiles come from. */
  const startProfile = space?.profileId ?? space?.id ?? "";
  // The edited Space wears the icon being chosen, in the sidebar's title and switcher; Cancel puts the saved one back.
  const shownSpaces = bar?.target === "space" && bar.id && preview?.icon ? spaces.map((s) => (s.id === bar.id ? { ...s, icon: preview.icon! } : s)) : spaces;
  // The Space's own background (as macOS's SpaceBackground), else the one chosen before Spaces had their own.
  // Under Reduce Transparency Glass renders as Flat in the same tone (Accessibility.swift:143-149).
  // A fullscreen window has no desktop around it to see through: it is opaque (the Space's Flat tone, as macOS's Noise look)
  // and glass comes back when it leaves. Maximized and tiled windows keep their glass.
  const reducedTransparency =
    useReducedTransparency() ||
    windowState?.transparency === false ||
    (maximized &&
      (windowState?.platform === "windows"
        ? FLAT_WHEN_MAXIMIZED_WINDOWS
        : windowState?.platform === "linux"
          ? FLAT_WHEN_MAXIMIZED_LINUX
          : true)) ||
    !!windowState?.fullscreen;
  const background = effectiveBackground(
    parseBackground(preview ? preview.background : painted?.background) ?? parseBackground(settings.look) ?? DEFAULT_BACKGROUND,
    reducedTransparency,
  );
  // The blurred wallpaper counts once there is one to show (none: a plain colour background, a desktop not known).
  const onWallpaper = windowState?.backdrop === "wallpaper" && !!wallpaper && settings.material !== "none";
  const desktopBlurred = (windowState?.blur !== false && settings.material !== "none") || onWallpaper;
  setDesktopBlurred(desktopBlurred);
  // The glass tint is calibrated to the Mac's for the backdrops measured (glassMaterial.ts); Mica and Clear keep the
  // plain tint.
  const backdrop = !desktopBlurred
    ? "none"
    : onWallpaper
      ? "wallpaper"
      : windowState?.platform === "linux"
        ? "blur"
        : windowState?.platform === "windows" && settings.material === "acrylic"
          ? "acrylic"
          : undefined;
  const surface = surfaceFor(preview ? preview.accent : painted?.accent, preview ? preview.accent2 : painted?.accent2, background, backdrop);
  // What the native shell draws itself (Little Melon, Quick Ask) follows the Space's look: `surface.dark` is dark ink.
  useEffect(() => host.send({ type: "window.look", light: !!surface.dark }), [host, !!surface.dark]);
  // Glass shows the desktop through the system's blur; Flat covers the window, so it needs none.
  // The first-run guide is glass whatever Space look is not set yet (macOS' guide window blurs the desktop too).
  const material: Material = background.style === "glass" || (welcome && !reducedTransparency) ? settings.material : "none";
  useEffect(() => host.send({ type: "window.material", material }), [host, material]);
  // A Space on a server is brought online when it is opened, and its state is shown in the sidebar.
  useEffect(() => followRemoteStatus(host), [host]);
  const asks = useRemoteAsks(host);
  const remoteId = space?.folder?.environmentId || space?.folder?.ssh ? space.id : undefined;
  const connection = useRemoteConn(remoteId) ?? null;
  useEffect(() => {
    if (remoteId) void callCore(host, "remote.connectSpace", { spaceId: remoteId, auto: true }, 90_000).catch(() => {}).then(() => refreshRemoteStatus(host));
  }, [host, remoteId]);
  const activeId = tabs.active[tabs.space];
  // Autofill offers, a page that won't close, unsaved editor changes, Notifications off, Install from ID / URL (Prompts.tsx).
  const prompts = usePrompts(host, activeId, discard ? { id: discard, yes: () => answerDiscard(true), no: () => answerDiscard(false) } : null);
  // Translate Page and its offer (translator.tsx).
  const translator = useTranslator(host, settings, change, activeId, tabs.tabs.map((t) => t.id));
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
  // A tab dragged in from another Melon window (F-57): its page moves here live; the other window's tab goes.
  const knownTabs = useRef(tabs.tabs);
  knownTabs.current = tabs.tabs;
  useEffect(() => {
    const foreign = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes("text/melon-tab")) return null;
      const id = e.dataTransfer.getData("text/melon-tab");
      return id && !knownTabs.current.some((t) => t.id === id) ? id : "";
    };
    const over = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes("text/melon-tab")) e.preventDefault();
    };
    const drop = (e: DragEvent) => {
      const id = foreign(e);
      if (!id) return;
      e.preventDefault();
      e.stopPropagation();
      host.send({ type: "page.transfer", page: id });
    };
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop, true);
    return () => {
      window.removeEventListener("dragover", over);
      window.removeEventListener("drop", drop, true);
    };
  }, [host]);
  const page = activeId ? pages[activeId] : undefined;
  useEffect(() => {
    if (!activeId || page?.loading) return;
    let taken = false;
    const take = () => {
      taken = true;
      host.send({ type: "page.thumbnail", page: activeId });
    };
    const t = setTimeout(take, 650);
    // Leaving the tab before then: its picture now, while it is still on screen (the Mac caches on deactivate), so
    // every visited tab has one.
    return () => {
      clearTimeout(t);
      if (!taken && !isShellURL(tabs.tabs.find((x) => x.id === activeId)?.url ?? "")) take();
    };
  }, [host, activeId, page?.loading, page?.url, switcher === null]);
  const shown = onScreen(tabs);
  // Melon's file picker (Open File… in a Space with a folder, Find File…), Report a Problem, the day-one check-in, and
  // the notices at the sidebar's foot (Diagnostics.tsx).
  const [picker, setPicker] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: FeedbackKind; picture?: string; demo?: "form" | "sending" | "sent" } | null>(null);
  const coreStatus = useCoreStatus(host);
  const crash = useCrashNotice(host);
  const [checkIn, closeCheckIn] = useDayOneCheckIn(WINDOW_ROLE === "primary", welcome || showSettings || !!bar || picker || !!feedback);
  const account = useCloudStatus(host, 60_000);
  const notice = useCloudNotice(host, active?.url ?? "", !!account.status?.signedIn,
    WINDOW_ROLE === "primary" && !welcome && !showSettings && !bar && !picker && !feedback && !checkIn);
  // The agents' badges, and the runs this window shows (seen while it has the focus).
  useAgentFeed(
    host,
    (shown ? leaves(shown) : []).flatMap((id) => {
      const run = runOf(tabs.tabs.find((t) => t.id === id)?.url ?? "");
      return run ? [run] : [];
    }),
  );
  // The space around the page and between split panes, and the page's corners (Settings ▸ Appearance ▸ Layout).
  const GAP = settings.pageMargin;
  /** The wallpaper layer is larger than the window by this much on every side, so the blur has no soft edge at the window's. */
const WALLPAPER_BLEED = 80;
const PAGE_RADIUS = settings.pageCorners;
  // Screenshots and recordings (Capture.tsx): the chooser up, the region overlay, a recording running.
  const [capture, setCapture] = useState<CaptureStep>(null);
  const recording = useRecording(host);
  // A tab about to be recorded, and while it records, has square corners so the video is a clean rectangle
  // (RecordingController.flattenedCard); they come back when the recording ends.
  const [flatTab, setFlatTab] = useState(false);
  useEffect(() => {
    if (!recording) setFlatTab(false);
  }, [recording]);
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
  /** Where a top-row pane header may start with the sidebar away: past the menu, sidebar and Downloads buttons (and the
      window's own, when the desktop puts them on the left). */
  const clearLeft = !collapsed ? 0 : 64 + (downloads.length ? 32 : 0) + (windowState?.platform === "linux" && buttonLayout(windowState.buttons).left.length ? 100 : 0);
  /** With the address in the sidebar a lone page has nothing to put above it, so it runs up the window (TabHostView
      headerHidden). The window's own buttons, when they are on the right, keep a strip their own height. */
  const headless = settings.addressBar === "sidebar" && !collapsed && !split && !welcome;
  const HEADER = settings.paneHeaders ? HEADER_HEIGHT : 0;
  // The strip's buttons are at the window's start and the window's own at its end: the other way round in Arabic.
  const headerSpan = (p: { x: number; width: number }, top: boolean) => ({
    left: top ? Math.max(p.x, isRTL() ? WINDOW_BUTTONS : clearLeft) : p.x,
    right: top ? Math.min(p.x + p.width, window.innerWidth - (isRTL() ? clearLeft : WINDOW_BUTTONS)) : p.x + p.width,
  });
  /** A pane header narrower than 322 folds its navigation into the controls popover (ContentTopBar.swift:47-76). */
  const paneIsNarrow = (p: { x: number; y: number; width: number }) => {
    const top = p.y <= area.y;
    const { left, right } = headerSpan(p, top);
    return right - left - 16 < 322;
  };
  const pageBackdrop = `#${pageBackdropColor(accentRGB(preview ? preview.accent : painted?.accent), background.tone === "light")
    .map((c) => Math.round(c * 255).toString(16).padStart(2, "0"))
    .join("")}`;
  // While a tab is shared, each page makes room above itself for Chrome's sharing bar.
  const shares = layout.panes.flatMap(({ tab, ...box }) => {
    const share = pages[tab]?.tabShare;
    if (!share?.text) return [];
    const y = split && box.y > area.y ? box.y + HEADER + HEADER_GAP : box.y;
    return [{ page: tab, x: box.x, y, width: box.width, text: share.text, stop: share.stop, shareHere: share.shareHere }];
  });
  const frames = JSON.stringify(
    layout.panes.map(({ tab, ...box }) => ({
      page: tab,
      ...box,
      y: (split && box.y > area.y ? box.y + HEADER + HEADER_GAP : box.y) + (pages[tab]?.tabShare?.text ? SHARE_BAR : 0),
      height: (split && box.y > area.y ? box.height - HEADER - HEADER_GAP : box.height) - (pages[tab]?.tabShare?.text ? SHARE_BAR : 0),
      radius: flatTab ? 0 : PAGE_RADIUS,
      // What fills the page's place until it has painted (a restored tab still loading): the window's colour, never a hole.
      color: pageBackdrop,
    })),
  );
  // A start tab that goes somewhere gets its page now, which is placed by this frame list again.
  const pagesShown = layout.panes.filter((p) => !isShellURL(tabs.tabs.find((t) => t.id === p.tab)?.url ?? "")).map((p) => p.tab).join();
  useEffect(() => command({ type: "layout.set", frames: JSON.parse(frames) }), [command, frames, pagesShown]);
  // Pane headers in the title strip must take clicks there: report the window's no-drag areas again.
  useEffect(() => {
    const t = setTimeout(() => window.dispatchEvent(new Event("resize")), 50);
    return () => clearTimeout(t);
  }, [frames]);
  // Automatic Picture in Picture (macOS TabModel.autoPictureInPicture): the tab in front gets its video back; the one
  // left pops its playing video out once the panes have settled, unless it is still on screen (a split).
  const pipFrom = useRef<string | undefined>(undefined);
  const framesRef = useRef("[]");
  framesRef.current = frames;
  useEffect(() => {
    const old = pipFrom.current;
    pipFrom.current = activeId;
    if (!settings.autoPictureInPicture || !activeId || old === activeId) return;
    host.send({ type: "page.autoPip", page: activeId, enter: false });
    if (!old) return;
    const timer = setTimeout(() => {
      const shown = (JSON.parse(framesRef.current) as { page: string }[]).some((f) => f.page === old);
      if (!shown) host.send({ type: "page.autoPip", page: old, enter: true });
    }, 200);
    return () => clearTimeout(timer);
  }, [activeId, host, settings.autoPictureInPicture]);

  const panel = showDownloads || showArchive || showControls;
  const ask = permissions.find((p) => p.page === activeId);
  const save = passwords.find((p) => p.page === activeId);
  const askId = ask?.id ?? (save ? `save:${save.page}` : undefined);
  // A permission request opens the page controls, where it is answered (macOS's PermissionRequestBanner).
  useEffect(() => {
    if (ask) setShowControls(true);
  }, [ask?.id]);
  // Panels open from their buttons (InWindowPanel), placed when they open.
  const [anchor, setAnchor] = useState<{ left: number; top: number; right: "auto" }>();
  useLayoutEffect(() => {
    if (showControls) setAnchor(anchorFor(".pane-header.current .page-controls, .page-controls", 320));
    else if (showDownloads) setAnchor(anchorFor(".downloads-button", 384));
  }, [showControls, showDownloads]);
  // A download starting: its icon flies into the Downloads button, then a card under the button shows it
  // (DownloadArrival). Only while nothing else floats over the window, which has one overlay at a time.
  const [arrival, setArrival] = useState<{ id: string; phase: "fly" | "card" | "leaving"; to: DOMRect }>();
  const seenDownloads = useRef<Set<string> | undefined>(undefined);
  const arrivalHover = useRef(false);
  const arrivalTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hideArrival = useCallback((after: number) => {
    clearTimeout(arrivalTimer.current);
    arrivalTimer.current = setTimeout(() => {
      if (arrivalHover.current) return;
      setArrival((a) => (a ? { ...a, phase: "leaving" } : a));
      arrivalTimer.current = setTimeout(() => setArrival(undefined), 220);
    }, after);
  }, []);
  // The taskbar button's progress bar (Windows) and the launcher entry's (Linux): every download running, as Chrome shows it.
  const sentProgress = useRef(-1);
  useEffect(() => {
    if (WINDOW_ROLE !== "primary") return;
    const active = downloads.filter((d) => d.state === "active");
    let fraction = -1;
    if (active.length) {
      const sized = active.filter((d) => d.total > 0);
      const total = sized.reduce((a, d) => a + d.total, 0);
      fraction = sized.length === active.length && total > 0 ? Math.round((Math.min(total, sized.reduce((a, d) => a + d.received, 0)) / total) * 100) / 100 : -2;
    }
    if (fraction === sentProgress.current) return;
    sentProgress.current = fraction;
    host.send({ type: "app.progress", fraction });
  }, [downloads, host]);
  useEffect(() => {
    const seen = (seenDownloads.current ??= new Set(downloads.map((d) => d.id)));
    const fresh = downloads.find((d) => !seen.has(d.id));
    for (const d of downloads) seen.add(d.id);
    if (!fresh || fresh.state !== "active") return;
    // A beat for the Downloads button to appear (it shows with the first download). Not cleared by the next progress
    // report, which comes sooner.
    setTimeout(() => {
      const button = [...document.querySelectorAll<HTMLElement>(".downloads-button")].find((b) => b.getBoundingClientRect().width > 0 && getComputedStyle(b).visibility !== "hidden");
      if (!button) return;
      const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
      arrivalHover.current = false;
      setArrival({ id: fresh.id, phase: reduce ? "card" : "fly", to: button.getBoundingClientRect() });
      clearTimeout(arrivalTimer.current);
      if (reduce) hideArrival(3000);
      else
        arrivalTimer.current = setTimeout(() => {
          setArrival((a) => (a ? { ...a, phase: "card" } : a));
          hideArrival(3000);
        }, FLY_MS - 30);
    }, 80);
  }, [downloads, hideArrival]);
  const arrived = arrival && downloads.find((d) => d.id === arrival.id);
  const showArrival = !!arrived && !panel && !bar && !askId && !finding && !showSettings && !switcher && !welcome && !peek;
  const arrivalUp = showArrival ? arrival?.phase : undefined;
  // The hovered link's address at the bottom left of its page (ContentContainerView's HoverLabel).
  const hoverFrame = HOVER_PILL
    ? (JSON.parse(frames) as { page: string; x: number; y: number; height: number; width: number }[]).find((f) => pages[f.page]?.hoverURL)
    : undefined;
  const hoverURL = hoverFrame && pages[hoverFrame.page]?.hoverURL;
  const hoverPill = useRef<HTMLDivElement>(null);
  // The shell is over the pages while it shows: a click anywhere else lets it go at once, so the next click is the page's.
  useEffect(() => {
    if (!arrivalUp) return;
    const away = (e: PointerEvent) => {
      if ((e.target as Element | null)?.closest?.(".dl-toast")) return;
      clearTimeout(arrivalTimer.current);
      setArrival(undefined);
    };
    window.addEventListener("pointerdown", away, true);
    return () => window.removeEventListener("pointerdown", away, true);
  }, [arrivalUp]);

  const barOpen = bar?.target;
  // Pieces that come and go on their own (the connection card, the remote approvals) ask for the overlay again.
  const [overlayTick, setOverlayTick] = useState(0);
  useEffect(() => {
    const again = () => setOverlayTick((n) => n + 1);
    window.addEventListener("melon-overlay-changed", again);
    return () => window.removeEventListener("melon-overlay-changed", again);
  }, []);
  useLayoutEffect(() => {
    // The region overlay is over the whole window, the page clear beneath it (RegionSelectWindow).
    if (capture === "region") return command({ type: "overlay.set", up: true });
    const hud = quitHud ? document.querySelector<HTMLElement>(".quit-hud") : null;
    const box = hud ?? (welcome || picker || feedback || checkIn ? card.current : barOpen ? (barBox.current ?? barPanel.current) : dragTab ? content.current : (card.current ?? (peek ? document.querySelector<HTMLElement>(".sidebar.floating") : hoverPill.current)));
    if (!box) return command({ type: "overlay.set", up: false });
    command({
      type: "overlay.set",
      up: true,
      // The page keeps the keyboard under the quit notice: letting go of the keys must reach it.
      ...(hud ? { focus: false } : {}),
      // A download arriving never takes the keyboard from the page.
      ...(arrivalUp ? { focus: false } : {}),
      // The link pill is only shown: the page under it keeps the mouse and the keyboard.
      ...(box === hoverPill.current ? { focus: false, passthrough: true } : {}),
    });
  }, [command, barOpen, askId, panel, finding, showSettings, area, dragTab, switcher, welcome, anchor, peek, showArrival && arrival?.phase, !!quitHud, capture, picker, !!feedback, checkIn, editPinned, clearAsk, !!awake, !!appAsk, prompts.active, translator.active, hoverURL, overlayTick, askDelete, !!notice.dialog]);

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
        setShowControls(false);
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
  // A new tab, in front, behind the current one, or split with it.
  const openTab = (url: string, how: "here" | "tab" | "background" | "split") => {
    const id = crypto.randomUUID();
    dispatch({ type: "open", id, url, background: how === "background" });
    if (isShellURL(url)) dispatch({ type: "update", id, title: shellTitle(url) });
    if (how === "split" && activeId) dispatch({ type: "split", id, target: activeId, edge: "right" });
  };

  openTabRef.current = (url) => openTab(url, "tab");

  /** A start or history tab has no page yet: going somewhere from it makes one, in the same tab. */
  const navigate = (id: string, url: string) => {
    const tab = tabs.tabs.find((t) => t.id === id);
    if (tab && isShellURL(tab.url)) {
      if (url !== tab.url) dispatch({ type: "update", id, url, title: isShellURL(url) ? shellTitle(url) : "" });
    } else if (isShellURL(url)) {
      // A page's own tab can't go back to one of the shell's pages (its page would close the tab): a new one opens.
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

  /** A new blank pane on a side of a tab (macOS's addPaneOnEdge), focused. */
  const splitEdge = (target: string, edge: PaneEdge) => {
    if (!canSplitPane(tabs, target, edge)) return;
    const id = crypto.randomUUID();
    dispatch({ type: "open", id, url: "melon://start", background: true });
    dispatch({ type: "update", id, title: tr("New Tab") });
    dispatch({ type: "split", id, target, edge });
    dispatch({ type: "select", id });
  };

  const splitRef = useRef(splitEdge);
  splitRef.current = splitEdge;

  const splitWithPrevious = () => {
    const onScreenNow = new Set(shown ? leaves(shown) : []);
    const other = [...tabs.tabs].reverse().find((t) => t.space === tabs.space && !onScreenNow.has(t.id));
    if (other && activeId) dispatch({ type: "split", id: other.id, target: activeId, edge: "right" });
  };

  // The shortcut table, the main menu and the context menus all run the same commands (menus/commands.ts).
  const menuBase: MenuBase = {
    command,
    tabs,
    dispatch,
    spaces,
    pages,
    newTab,
    openLocation: () => run(active ? "location" : "newTab"),
    newSpace: () => setBar({ target: "space" }),
    openTab,
    navigate,
    showSettings: (pane) => {
      setSettingsPane(pane);
      setShowSettings(true);
    },
    showArchive: () => setShowArchive(true),
    translate: translator.toggle,
    capture: (step) => activeId && setCapture(step),
    toggleSidebar,
    find: (again) => {
      if (!activeId) return;
      const text = menus.lastFind.current;
      // Find Next / Previous repeat the last search, bar open or not; with none made yet they do nothing (FindController.repeatLast).
      if (again) {
        if (text) command({ type: "find.start", page: activeId, text, forward: again === "next" });
      } else setFinding(true);
    },
    switcher: (name) => run(name === "switcherNext" ? "nextTab" : name === "switcherPrevious" ? "prevTab" : "ctrlUp"),
    dismiss: () => run("dismiss"),
    reload: (id) => command({ type: "page.reload", page: id }),
    mute: (id, muted) => command({ type: "page.mute", page: id, muted }),
    hibernate: (id, quiet) => command({ type: "page.hibernate", page: id, quiet }),
    whyAwake: (id) => command({ type: "page.awake", page: id }),
    // The sidebar fills in its own rename and new-folder rows.
    renameTab: () => {},
    renameFolder: () => {},
    renameSpace: () => {},
    newFolder: () => {},
    editSpace: (id) => setBar({ target: "space", id }),
    deleteSpace: (id) => setAskDelete(id),
    hideSidebar,
    editPinned: (id) => setEditPinned(id),
    confirmClearHistory: () => setClearAsk(true),
    setConnected: (id, on) => void setSpaceConnected(host, id, on),
    // macOS openFile: Melon's picker when the Space has a folder, else the system's.
    openFile: () => (space?.folder && !IS_PRIVATE ? setPicker(true) : command({ type: "app.openFile" })),
    reportProblem: (kind) => setFeedback({ kind, picture: activeId ? thumbs[activeId] : undefined }),
  };
  // Settings ▸ Import and the guide bring Arc's Spaces over through here: the tabs are this window's (arcImport.ts).
  const arcLive = useRef({ spaces, tabs, dispatch, reload });
  arcLive.current = { spaces, tabs, dispatch, reload };
  // Another browser's bookmarks come the same way, one profile after another (bookmarkImport.ts).
  useEffect(() => {
    const on = (e: Event) => void applyBookmarks((e as CustomEvent<BookmarkImport>).detail, arcLive.current.tabs, arcLive.current.dispatch);
    window.addEventListener("melon:import-bookmarks", on);
    return () => window.removeEventListener("melon:import-bookmarks", on);
  }, []);
  useEffect(() => {
    const on = (e: Event) => {
      const { arc, done } = (e as CustomEvent<{ arc: ArcSidebar; done(ok: boolean): void }>).detail;
      const l = arcLive.current;
      applyArc(host, arc, l.spaces, l.dispatch, l.reload).then(
        (r) => done(r.spaces + r.tabs > 0 || arc.spaces.length > 0),
        () => done(false),
      );
    };
    window.addEventListener("melon:import-arc", on);
    return () => window.removeEventListener("melon:import-arc", on);
  }, [host]);
  const [editOnLoad, setEditOnLoad] = useState(false);
  const deletingSpace = askDelete ? spaces.find((x) => x.id === askDelete) : undefined;
  useEffect(() => {
    if (!editOnLoad || !space) return;
    setEditOnLoad(false);
    setBar({ target: "space", id: space.id });
  }, [editOnLoad, space]);
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const menus = useMenus(menuBase, host, !!switcher, (args) => {
    // The --melon-* launch flags (macOS's test hooks): open a surface for a screenshot. Surfaces with their own state
    // (the guide's --melon-onboarding-step) read them from this event.
    (window as { melonLaunch?: readonly string[] }).melonLaunch = args;
    window.dispatchEvent(new CustomEvent("melon:launch", { detail: args }));
    if (args.includes("--melon-onboarding-step")) setWelcome(true);
    const value = (flag: string) => {
      const i = args.indexOf(flag);
      return i >= 0 ? args[i + 1] : undefined;
    };
    const url = value("--melon-open");
    if (url) openTab(url, "tab");
    if (args.includes("--melon-open-settings")) menus.ctx.showSettings(value("--melon-settings-pane") as SettingsPane | undefined);
    // The Spaces may still be loading (a fresh profile): the editor opens once there is one.
    if (args.includes("--melon-edit-space")) setEditOnLoad(true);
    // A split of the tab in front with a new one on its right (the sidebar field's mini map, split layouts).
    if (args.includes("--melon-test-split")) setTimeout(() => activeIdRef.current && splitRef.current(activeIdRef.current, "right"), 1500);
    const debug = value("--melon-debug");
    if (debug === "commandbar") newTab();
    if (debug === "find") setFinding(true);
    if (debug === "archive") setShowArchive(true);
    // `--melon-open-feedback=<state>` here: a bare word after a switch would open as an address.
    const report = args.find((a) => a.startsWith("--melon-open-feedback="))?.split("=")[1] ?? value("--melon-open-feedback");
    if (report === "form" || report === "sending" || report === "sent") setTimeout(() => setFeedback({ kind: "bug", picture: activeId ? thumbs[activeId] : undefined, demo: report }), 3000);
    if (args.includes("--melon-open-picker")) setTimeout(() => menus.ctx.openFile?.(), 1500);
    // Edit Pinned Page on the tab Melon opened with, for screenshots.
    if (args.includes("--melon-test-edit-pinned"))
      setTimeout(() => {
        const id = activeIdRef.current;
        if (!id) return;
        dispatch({ type: "pin", id, pinned: true });
        setEditPinned(id);
      }, 3000);
    const menu = value("--melon-show-menu");
    if (menu === "main") setTimeout(() => void menus.openMainMenu({ clientX: 172, clientY: 44 }), 600);
  });
  // Back / Forward's history list on the pane headers' buttons too (right-click or a long press).
  const paneHistory = useHistoryMenu(menus.ctx.backForwardMenu);
  const tabMenuRef = useRef<((id: string, e: React.MouseEvent) => void) | null>(null);
  const openMenu = (e: React.MouseEvent<HTMLElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    void menus.openMainMenu({ clientX: r.left, clientY: r.bottom + 4 });
  };

  useEffect(() => setQuitHud(menus.holding), [menus.holding]);
  // A private window opens on the command bar; so does New Blank Window, with the sidebar hidden (macOS).
  useEffect(() => {
    const blank = Number(localStorage.getItem(BLANK_WINDOW_KEY) ?? 0);
    const isBlank = WINDOW_ROLE === "secondary" && Date.now() - blank < 5000;
    if (isBlank) {
      localStorage.removeItem(BLANK_WINDOW_KEY);
      setSidebarState("hidden");
    }
    if (IS_PRIVATE || isBlank) setTimeout(newTab, 300);
  }, [newTab]);
  // Links from other apps and a second start of Melon: Little Melon when Settings says so, else tabs.
  const outside = useRef({ little: settings.linksInLittleMelon, profile: space?.profileId ?? "" });
  outside.current = { little: settings.linksInLittleMelon, profile: space?.profileId ?? "" };
  useEffect(
    () =>
      host.listen((e) => {
        if (e.type !== "app.open") return;
        track("external_link_open", { little: outside.current.little });
        for (const url of e.urls) {
          if (outside.current.little && !e.launch && /^https?:/i.test(url)) command({ type: "little.open", url, profile: outside.current.profile });
          else openTabRef.current(url);
        }
      }),
    [host, command],
  );

  return (
    <div
      className={`shell${downloads.length ? " dl" : ""}${welcome ? " guide" : ""}${split && HEADER > 0 ? " split" : ""}${headless ? (windowState?.platform === "linux" && !buttonLayout(windowState.buttons).right.length ? " headless flush" : " headless") : ""}${shown ? "" : " empty"}${collapsed ? " collapsed" : ""}${railOnly ? " rail-only" : ""}${collapsed && peek ? " peek" : ""}${desktopBlurred ? "" : " no-blur"}${windowState?.platform === "linux" ? ` linux${buttonLayout(windowState.buttons).left.length ? " wb-left" : ""}` : ""}${surface.dark ? " light" : ""} bg-${background.style} tabs-${settings.tabPill} rows-${settings.tabDensity}`}
      style={
        {
          "--accent": preview ? hexColor(preview.accent) : accentOf(painted),
          "--surface": surface.fill,
          "--grain": surface.grain,
          "--wallpaper-saturate": surface.saturate,
          ...(surface.grain > 0 ? { "--grain-image": `url(${grainImage().url})`, "--grain-size": grainImage().size } : {}),
          "--page-margin": `${settings.pageMargin}px`,
          "--page-radius": `${settings.pageCorners}px`,
          "--hole": !welcome && area.width ? holeOf(
                  (JSON.parse(frames) as { page: string; x: number; y: number; width: number; height: number }[]).filter(
                    // Only a page the host has begun (its first state came back): the page is made after the window first
                    // paints, and a hole over a place with no page yet shows the desktop through the window.
                    (f) => !!pages[f.page] && !isShellURL(tabs.tabs.find((t) => t.id === f.page)?.url ?? ""),
                  ),
                  PAGE_RADIUS,
                ) : "none",
          // The command bar's selected row: a readable version of the Space's hue (Theme.selectionFill).
          "--selection": css(meshPalette(preview ? preview.accent : painted?.accent, null, false).primary),
          "--surface-solid": css(frameColor(accentRGB(preview ? preview.accent : painted?.accent), background.tone === "light")),
          "--panel-tint": css(panelTint(accentRGB(preview ? preview.accent : painted?.accent), surface.dark)),
        } as React.CSSProperties
      }
    >
      {background.style === "glass" && onWallpaper && windowState.monitorWidth ? (
        // Windows can't blur the desktop on every machine (a virtual GPU): the wallpaper, blurred here, stands in for it.
        <div className="wallpaper-blur" aria-hidden>
          <div
            style={{
              backgroundImage: `url(${wallpaper})`,
              backgroundSize: `${windowState.monitorWidth}px ${windowState.monitorHeight}px`,
              backgroundPosition: `${(windowState.monitorX ?? 0) - (windowState.x ?? 0) + WALLPAPER_BLEED}px ${(windowState.monitorY ?? 0) - (windowState.y ?? 0) + WALLPAPER_BLEED}px`,
            }}
          />
        </div>
      ) : null}
      <header className="titlebar">
        <div className="toolbar" ref={setSlot} />
        <button
          className="toggle"
          aria-label={toggleLabel}
          title={withKeys(toggleLabel, "toggleSidebar")}
          onClick={toggleSidebar}
        >
          <Icon name="sidebar.left" />
        </button>
        <button
          className="toggle menu-button"
          aria-label={tr("Menu")}
          title={tr("Menu (Alt+F)")}
          onClick={openMenu}
        >
          <MenuFace />
        </button>
        <DownloadsToggle downloads={downloads} show={() => setShowDownloads((open) => !open)} />
        <WindowButtons host={host} maximized={maximized} platform={windowState?.platform} buttons={windowState?.buttons} side="right" />
      </header>
      <WindowButtons host={host} maximized={maximized} platform={windowState?.platform} buttons={windowState?.buttons} side="left" />
      {collapsed && !peek && !welcome && <div className="sb-edge" onPointerEnter={() => setPeek(true)} />}
      {ownsLeftEdge && !welcome && resizeStrip}
      <ToolbarContext.Provider
        value={{
          asking: !!ask,
          splitEdge: (edge) => activeId && splitEdge(activeId, edge),
          canSplit: (edge) => !!activeId && canSplitPane(tabs, activeId, edge),
          split: split && shown && settings.addressBar === "sidebar" ? { tree: shown, focused: activeId } : undefined,
          inSidebar: settings.addressBar === "sidebar",
        }}
      >
        <Sidebar
          tabMenuRef={tabMenuRef}
          reveal={() => setPeek(true)}
          hideSidebar={hideSidebar}
          // With the sidebar away the window's top strip carries the toolbar, wherever the address normally sits.
          slot={settings.addressBar === "top" || collapsed ? slot : undefined}
          addressBar={settings.addressBar}
          hidden={collapsed && !peek && !railOnly}
          railOnly={railOnly && !peek}
          floating={collapsed && peek}
          grows={railOnly}
          floatButtons={
            // The floating sidebar's own pair, sliding in with it; the window's (hidden meanwhile, as on macOS) never move.
            <>
              <button className="toggle menu-button own" aria-label={tr("Menu")} title={tr("Menu (Alt+F)")} onClick={openMenu}>
                <MenuFace />
              </button>
              <button className="toggle own" aria-label={tr("Show sidebar")} title={withKeys(tr("Show sidebar"), "toggleSidebar")} onClick={() => keepSidebar("shown")}>
                <Icon name="sidebar.left" />
              </button>
              <DownloadsToggle own downloads={downloads} show={() => setShowDownloads((open) => !open)} />
            </>
          }
          unfloat={() => setPeek(false)}
          tabs={tabs}
          windowCommand={(type) => command({ type })}
          spaces={shownSpaces}
          space={shownSpaces.find((s) => s.id === tabs.space)}
          connection={connection}
          update={appUpdate.status?.phase === "ready" ? appUpdate.status.release?.version : undefined}
          restartToUpdate={() => void appUpdate.apply(true).then(() => command({ type: "window.close" }))}
          coreBanner={IS_PRIVATE ? undefined : <CoreStatusBanner status={coreStatus} retry={() => command({ type: "core.retry" })} />}
          cloudNotice={
            notice.message && !IS_PRIVATE ? (
              <CloudNoticeCard
                key={notice.message.id}
                message={notice.message}
                dismiss={() => notice.message && notice.dismiss(notice.message)}
                open={(url) => {
                  if (notice.message) notice.clicked(notice.message);
                  openTab(url, "tab");
                }}
              />
            ) : undefined
          }
          crashNotice={crash.crash ? <CrashNoticeRow sending={crash.sending} send={crash.send} dismiss={crash.dismiss} /> : undefined}
          setConnected={(on) => remoteId && void setSpaceConnected(host, remoteId, on)}
          newSpace={() => setBar({ target: "space" })}
          editSpace={(id) => setBar({ target: "space", id })}
          renameSpace={(id, name) => void update(id, { name }).catch((error) => console.error(error))}
          reorderSpaces={(order) => void callCore(host, "spaces.reorder", { order }).then(reload, (error) => console.error(error))}
          goTo={(id, url) => navigate(id, url)}
          openSettings={() => setShowSettings(true)}
          pages={pages}
          extensions={(activeId && extensions[activeId]) || []}
          runExtension={(id, rect) => activeId && command({ type: "extension.act", page: activeId, id, x: Math.round(rect.x), y: Math.round(rect.bottom), width: Math.round(rect.width), height: 0 })}
          extensionMenu={(id, e) => {
            const x = activeId ? (extensions[activeId] ?? []).find((y) => y.id === id) : undefined;
            if (activeId && x) showMenu(command, e, extensionMenu(menus.ctx, activeId, x, false));
          }}
          openExtensions={() => openTab("chrome://extensions", "tab")}
          dragging={setDragTab}
          mute={(id, muted) => command({ type: "page.mute", page: id, muted })}
          menu={(at, entries) => showMenu(command, at, entries)}
          menus={menus.ctx}
          page={page}
          dispatch={dispatch}
          newTab={newTab}
          editAddress={() => run(active ? "location" : "newTab")}
          navigate={(type) => activeId && command({ type, page: activeId })}
          split={splitWithPrevious}
          reload={(id) => command({ type: "page.reload", page: id })}
          devtools={(id) => command({ type: "page.devtools", page: id })}
          showArchive={() => setShowArchive((open) => !open)}
          showControls={() => {
            if (activeId) command({ type: "page.zoom", page: activeId, action: "refresh" });
            setShowControls((open) => !open);
          }}
          media={(id, action) => command({ type: "page.media", page: id, action })}
        />
      </ToolbarContext.Provider>
      <main ref={content}>
        {!shown && <StartPage empty host={host} profile={startProfile} search={searchURL(settings)} tabs={tabs.tabs} archive={tabs.archive} open={(url) => openTab(url, "tab")} />}
        {(JSON.parse(frames) as { page: string; x: number; y: number; width: number; height: number }[]).map((f) =>
          internalPage(tabs.tabs.find((t) => t.id === f.page)?.url ?? "") === "history" ? (
            <HistoryPage
              key={f.page}
              frame={{ left: f.x - area.x, top: f.y - area.y, width: f.width, height: f.height }}
              host={host}
              profile={startProfile}
              tabs={tabs.tabs}
              archive={tabs.archive}
              open={(url) => {
                dispatch({ type: "select", id: f.page });
                navigate(f.page, url);
              }}
            />
          ) : isStartURL(tabs.tabs.find((t) => t.id === f.page)?.url ?? "") ? (
            <StartPage
              key={f.page}
              frame={{ left: f.x - area.x, top: f.y - area.y, width: f.width, height: f.height }}
              host={host}
              profile={startProfile}
              cloud={notice}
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
      {!dragTab &&
        shares.map((s) => (
          <div key={s.page} className="share-bar" role="status" style={{ right: "auto", left: s.x, top: s.y, width: s.width, height: SHARE_BAR - 6 }}>
            <span className="dot" aria-hidden />
            <span className="text" title={s.text}>{s.text}</span>
            {s.shareHere && <button onClick={() => command({ type: "page.tabShare", page: s.page, action: "here" })}>{s.shareHere}</button>}
            <button onClick={() => command({ type: "page.tabShare", page: s.page, action: "stop" })}>{s.stop}</button>
          </div>
        ))}
      {/* The page card's soft shadow and hairline, and in a split the focused pane's accent ring (TabHostView). */}
      {!dragTab &&
        (JSON.parse(frames) as { page: string; x: number; y: number; width: number; height: number }[]).map((f) =>
          isShellURL(tabs.tabs.find((t) => t.id === f.page)?.url ?? "") && !(split && f.page === activeId) ? null : (
            <div
              key={f.page}
              className={split && f.page === activeId ? "page-card focused" : "page-card"}
              style={{ right: "auto", left: f.x, top: f.y, width: f.width, height: f.height }}
            />
          ),
        )}
      {split &&
        HEADER > 0 &&
        layout.panes.map((p) => {
          const tab = tabs.tabs.find((t) => t.id === p.tab);
          const current = p.tab === activeId;
          // With the address in the sidebar, the header is only a label saying what's in the pane (PaneHeader
          // labelOnly): the sidebar field speaks for the focused pane, so a click on another label just focuses it.
          const labelOnly = settings.addressBar === "sidebar" && !collapsed;
          // As on macOS, the top row's headers take the title strip (the toolbar goes away in a split); the others
          // sit just above their page.
          const top = p.y <= area.y;
          const { left, right } = headerSpan(p, top);
          const narrow = paneIsNarrow(p);
          return (
            <div
              key={p.tab}
              className={`pane-header${current ? " current" : ""}${labelOnly ? " label" : ""}`}
              // Hidden, not removed, while a tab is dragged: the header that started the drag must still get its end.
              style={{ right: "auto", left: left + 8, top: top ? 7 : p.y, width: Math.max(0, right - left - 16), height: HEADER, visibility: dragTab ? "hidden" : undefined }}
              onPointerDown={() => dispatch({ type: "select", id: p.tab })}
              // Right-click: the tab's menu, as on its row in the sidebar. A button or the address with a menu of its
              // own has taken the click already.
              onContextMenu={(e) => {
                if (!e.defaultPrevented) tabMenuRef.current?.(p.tab, e);
              }}
              // Dragging a pane's header moves the pane to an edge of another (TabHostView pane-header drag).
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData("text/melon-tab", p.tab);
                e.dataTransfer.effectAllowed = "move";
                setTimeout(() => setDragTab(true));
              }}
              onDragEnd={() => {
                setDragTab(false);
                setEdge(null);
              }}
            >
              {current && !labelOnly && !narrow && (
                <>
                  <button aria-label={tr("Back")} title={tr("Back")} disabled={!pages[p.tab]?.canGoBack} onClick={() => command({ type: "page.back", page: p.tab })} {...paneHistory("back")}>
                    <Icon name="chevron.backward" size={13} weight="medium" />
                  </button>
                  <button aria-label={tr("Forward")} title={tr("Forward")} disabled={!pages[p.tab]?.canGoForward} onClick={() => command({ type: "page.forward", page: p.tab })} {...paneHistory("forward")}>
                    <Icon name="chevron.forward" size={13} weight="medium" />
                  </button>
                  <button
                    aria-label={pages[p.tab]?.loading ? tr("Stop Loading") : tr("Reload")}
                    title={pages[p.tab]?.loading ? tr("Stop Loading") : tr("Reload")}
                    onClick={() => command({ type: pages[p.tab]?.loading ? "page.stop" : "page.reload", page: p.tab })}
                  >
                    <Icon name={pages[p.tab]?.loading ? "xmark" : "arrow.clockwise"} size={13} weight="medium" />
                  </button>
                </>
              )}
              <button
                className="pill"
                title={tab?.url}
                onClick={() => {
                  dispatch({ type: "select", id: p.tab });
                  if (!labelOnly || current) run("location");
                }}
              >
                {tab && isStartURL(tab.url) ? (
                  <>
                    <span className="lead">
                      <Icon name="magnifyingglass" size={10} />
                    </span>
                    <span className="empty">{tr("Search or enter address")}</span>
                  </>
                ) : tab && !isToolURL(tab.url) ? <AddressText url={tab.url} /> : tab ? (toolFor(tab.url)?.name ?? tab.title) : ""}
              </button>
              {current && !labelOnly && (
                <button
                  aria-label={tr("Controls and Extensions")}
                  title={tr("Controls & Extensions")}
                  className={ask ? "page-controls asking" : "page-controls"}
                  onClick={() => setShowControls((open) => !open)}
                >
                  <Icon name="slider.horizontal.3" size={13} weight="medium" />
                </button>
              )}
              <button
                aria-label={tr("Split options")}
                title={tr("Split options")}
                onClick={(e) => {
                  const r = e.currentTarget.getBoundingClientRect();
                  showMenu(command, { clientX: r.left, clientY: r.bottom + 4 }, paneMenu(menus.ctx, p.tab));
                }}
              >
                <Icon name="square.split.2x2" size={13} weight="medium" />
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
                style={{ right: "auto", left: x, top: y, width: w, height: h }}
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
                  if (!id || id === p.tab) return;
                  // A Favorite split with a tab comes down from Favorites.
                  if (tabs.tabs.find((t) => t.id === id)?.favorite) dispatch({ type: "reorder", id, favorite: false, pinned: false });
                  dispatch({ type: "split", id, target: p.tab, edge: side });
                }}
              />
            );
          }),
        )}
      {layout.dividers.map((d) => (
        <div
          key={d.path.join(".")}
          className={`divider ${d.axis}`}
          style={{ right: "auto", left: d.x, top: d.y, width: d.width, height: d.height }}
          onPointerDown={dragDivider(d)}
          // A splitter the keyboard and screen readers can find: arrows resize by 16 px (Shift 64), as macOS's (TabHostView).
          tabIndex={0}
          role="separator"
          aria-orientation={d.axis === "horizontal" ? "vertical" : "horizontal"}
          aria-label={d.axis === "horizontal" ? tr("Resize panes side by side") : tr("Resize panes top and bottom")}
          onKeyDown={(e) => {
            const horizontal = d.axis === "horizontal";
            const step = (e.shiftKey ? 64 : 16) * (e.key === (horizontal ? "ArrowLeft" : "ArrowUp") ? -1 : e.key === (horizontal ? "ArrowRight" : "ArrowDown") ? 1 : 0);
            if (!step) return;
            e.preventDefault();
            dispatch({ type: "resize", path: d.path, delta: step / (horizontal ? area.width : area.height) });
          }}
        />
      ))}
      {showSettings && !bar && (
        <>
          <div className="scrim sheet-dim" onPointerDown={() => setShowSettings(false)} />
          <SettingsPanel
            ref={card}
            initialPane={settingsPane}
            host={host}
            update={appUpdate}
            quit={() => command({ type: "app.quit" })}
            settings={settings}
            change={change}
            spaces={spaces}
            currentSpace={tabs.space}
            tabCounts={tabs.tabs.reduce<Record<string, number>>((n, t) => ((n[t.space] = (n[t.space] ?? 0) + 1), n), {})}
            switchSpace={(id) => dispatch({ type: "space", space: id })}
            reloadSpaces={reload}
            deleteSpace={async (id) => setAskDelete(id)}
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
            reportProblem={() => {
              // The report's window would open behind Settings.
              setShowSettings(false);
              setFeedback({ kind: "bug", picture: activeId ? thumbs[activeId] : undefined });
            }}
          />
        </>
      )}
      {hoverFrame && hoverURL && (
        <div ref={hoverPill} className="hover-pill" style={{ right: "auto", left: hoverFrame.x, top: hoverFrame.y + hoverFrame.height, maxWidth: hoverFrame.width * 0.6 }}>
          {hoverURL}
        </div>
      )}
      {showArrival && arrival && arrived && arrival.phase === "fly" && <DownloadFly ref={card} item={arrived} to={arrival.to} />}
      {showArrival && arrival && arrived && arrival.phase !== "fly" && (
        <DownloadToast
          ref={card}
          item={arrived}
          under={arrival.to}
          leaving={arrival.phase === "leaving"}
          hover={(inside) => {
            arrivalHover.current = inside;
            if (inside) clearTimeout(arrivalTimer.current);
            else hideArrival(1200);
          }}
          open={() => {
            clearTimeout(arrivalTimer.current);
            setArrival(undefined);
            setShowDownloads(true);
          }}
        />
      )}
      {showDownloads && !bar && (
        <>
          <div className="scrim" onPointerDown={() => setShowDownloads(false)} />
          <Downloads
            ref={card}
            at={anchor}
            items={downloads}
            act={(id, action) => {
              host.send({ type: "download.act", id, action });
              // A file being dragged out: the popover goes, so that the page under it can take the drop.
              if (action === "drag") setShowDownloads(false);
            }}
            menu={(at, entries) => showMenu(command, at, entries)}
            openSource={(url) => {
              setShowDownloads(false);
              openTab(url, "tab");
            }}
          />
        </>
      )}
      {showControls && !bar && (
        <>
          <div className="scrim" onPointerDown={() => setShowControls(false)} />
          <PageControls
            ref={card}
            at={anchor}
            request={ask}
            answer={(allow, once) => {
              if (!ask) return;
              answer(ask.id, allow, once);
              if (allow && ask.kinds.includes("notifications")) prompts.checkNotifications(ask.origin);
            }}
            page={{ ...(page ?? {}), blockingAds: isBlockingOn(settings.blockAds, hostOf(page?.url)) }}
            blockAds={
              settings.blockAds && activeId && page?.url && /^https?:/.test(page.url)
                ? (on) => {
                    setBlockingFor(hostOf(page.url), on);
                    // The engine reloads the page once the new rules are in force.
                    applyBlocking(host.send, settings.blockAds, activeId);
                  }
                : undefined
            }
            nav={
              split && HEADER > 0 && activeId && layout.panes.some((p) => p.tab === activeId && paneIsNarrow(p))
                ? {
                    back: () => command({ type: "page.back", page: activeId }),
                    forward: () => command({ type: "page.forward", page: activeId }),
                    reload: () => command({ type: page?.loading ? "page.stop" : "page.reload", page: activeId }),
                    canBack: !!page?.canGoBack,
                    canForward: !!page?.canGoForward,
                    loading: !!page?.loading,
                  }
                : undefined
            }
            extensions={(activeId && extensions[activeId]) || []}
            runExtension={(id, rect) => command({ type: "extension.act", page: activeId ?? "", id, x: Math.round(rect.x), y: Math.round(rect.bottom), width: Math.round(rect.width), height: 0 })}
            extensionMenu={(id, e) => {
              const x = activeId ? (extensions[activeId] ?? []).find((y) => y.id === id) : undefined;
              if (activeId && x) showMenu(command, e, extensionMenu(menus.ctx, activeId, x, true));
            }}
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
              // The system's share sheet (Windows Share), as macOS's sharing services.
              if (activeId && page?.url) command({ type: "page.share", page: activeId });
              setShowControls(false);
            }}
            screenshot={() => {
              setShowControls(false);
              setCapture("shot");
            }}
            cast={() => {
              setShowControls(false);
              command({ type: "capture.cast", page: activeId ?? "" });
            }}
            recording={recording}
            record={() => {
              setShowControls(false);
              if (recording) command({ type: "capture.stop", page: activeId ?? "" });
              else setCapture("record");
            }}
            addExtension={(at) => {
              showMenu(command, { clientX: at.left, clientY: at.bottom + 4 }, [
                { label: tr("Open Web Store"), run: () => { setShowControls(false); openTab("https://chromewebstore.google.com", "tab"); } },
                { label: tr("Load Unpacked Extension…"), disabled: !activeId, run: () => { setShowControls(false); if (activeId) command({ type: "extension.loadUnpacked", page: activeId }); } },
                { label: tr("Install from ID / URL…"), disabled: !activeId, run: () => { setShowControls(false); if (activeId) prompts.askInstall(activeId); } },
              ]);
            }}
            more={(at) => {
              // Every row ends the popover, as it does on macOS (a tab opened by "Show History" would otherwise sit under it).
              const rows = pageControlsMore(menus.ctx, { loadUnpacked: activeId ? () => command({ type: "extension.loadUnpacked", page: activeId }) : undefined, installFromId: activeId ? () => prompts.askInstall(activeId) : undefined });
              showMenu(command, { clientX: at.left, clientY: at.bottom + 4 }, rows.map((row) => (row?.run ? { ...row, run: (how) => { setShowControls(false); row.run?.(how); } } : row)));
            }}
            devtools={() => {
              setShowControls(false);
              command({ type: "page.devtools", page: activeId ?? "" });
            }}
            permission={(kind, value) => command({ type: "page.permission", page: activeId ?? "", kind, value })}
          />
        </>
      )}
      {(capture === "shot" || capture === "record") && activeId && (
        <CaptureChooser
          ref={card}
          step={capture}
          cancel={() => setCapture(null)}
          shot={(mode) => {
            setCapture(mode === "region" ? "region" : null);
            if (mode === "region") return;
            // After the chooser is gone, so the picture is of the page alone; an element is picked on the page itself.
            if (mode === "element") command({ type: "page.focus", page: activeId });
            setTimeout(() => command({ type: "capture.shot", page: activeId, mode, context: { spaceId: tabs.space, theme: toolThemeFor(space), language: language() } }), 120);
          }}
          record={(scope, camera, systemAudio) => {
            setCapture(null);
            setFlatTab(scope === "tab");
            setTimeout(() => command({ type: "capture.record", page: activeId, scope, context: { spaceId: tabs.space, theme: toolThemeFor(space), language: language() }, ...(camera ? { camera } : {}), ...(systemAudio ? { systemAudio } : {}) }), 120);
          }}
        />
      )}
      {capture === "region" && activeId && (
        <RegionSelect
          page={(JSON.parse(frames) as { page: string; x: number; y: number; width: number; height: number }[]).find((f) => f.page === activeId) ?? area}
          done={(rect, frame) => {
            setCapture(null);
            if (rect) setTimeout(() => command({ type: "capture.shot", page: activeId, mode: "region", rect, frame, context: { spaceId: tabs.space, theme: toolThemeFor(space), language: language() } }), 60);
          }}
        />
      )}
      {showArchive && !bar && (
        <>
          <div className="scrim" onPointerDown={() => setShowArchive(false)} />
          <Archive
            ref={card}
            at={archiveAt()}
            items={tabs.archive.filter((a) => a.space === tabs.space)}
            open={(id) => {
              dispatch({ type: "unarchive", id, tab: crypto.randomUUID() });
              setShowArchive(false);
            }}
            remove={(id) => dispatch({ type: "archive.remove", id })}
            clear={() => dispatch({ type: "archive.clear", space: tabs.space })}
          />
        </>
      )}
      {finding && !bar && activeId && (
        <FindBar
          ref={card}
          at={(() => {
            const f = (JSON.parse(frames) as { page: string; x: number; y: number; width: number }[]).find((p) => p.page === activeId);
            return f ? { left: "auto", top: f.y + 10, right: Math.max(0, window.innerWidth - (f.x + f.width) + 18) } : undefined;
          })()}
          matches={found?.page === activeId ? found.matches : -1}
          active={found?.page === activeId ? found.active : 0}
          search={(text, forward) => {
            menus.search(text);
            command({ type: "find.start", page: activeId, text, forward });
          }}
          close={() => {
            command({ type: "find.stop", page: activeId });
            setFinding(false);
          }}
        />
      )}
      {moveAsk && bar?.target === "space" && (
        <>
          <div className="scrim dim" style={{ zIndex: 44 }} onPointerDown={() => setMoveAsk(undefined)} />
          <ConfirmDialog
            title={moveAsk.title}
            message={moveAsk.message}
            action={moveAsk.button}
            close={() => setMoveAsk(undefined)}
            confirm={() => {
              setMoveAsk(undefined);
              moveAsk.go();
            }}
          />
        </>
      )}
      {clearAsk && (
        <>
          <div className="scrim dim" onPointerDown={() => setClearAsk(false)} />
          <ConfirmDialog
            ref={card as unknown as RefObject<HTMLDivElement>}
            title={tr("Clear this profile's browsing history?")}
            message={tr("The pages visited in this Space's profile are removed from History. This can't be undone.")}
            action={tr("Clear History")}
            close={() => setClearAsk(false)}
            confirm={() => {
              setClearAsk(false);
              command({ type: "history.clear", profile: space?.profileId ?? space?.id ?? "" });
            }}
          />
        </>
      )}
      {awake && (
        <>
          <div className="scrim dim" onPointerDown={() => setAwake(null)} />
          <AlertDialog
            ref={card as unknown as RefObject<HTMLDivElement>}
            title={awake.title}
            message={awake.message}
            buttons={[{ label: tr("OK"), run: () => setAwake(null) }]}
          />
        </>
      )}
      {editPinned && tabs.tabs.some((t) => t.id === editPinned) && (
        <>
          <div className="scrim dim" onPointerDown={() => setEditPinned(null)} />
          <EditPinned
            ref={card as unknown as RefObject<HTMLFormElement>}
            tab={tabs.tabs.find((t) => t.id === editPinned)!}
            close={() => setEditPinned(null)}
            save={(url, name) => {
              dispatch({ type: "home", id: editPinned, url });
              dispatch({ type: "rename", id: editPinned, name: name || undefined });
              setEditPinned(null);
            }}
          />
        </>
      )}
      {menus.holding && <div className={`quit-hud${menus.holding === "out" ? " out" : ""}`}>{tr("Hold Ctrl+Shift+Q to Quit")}</div>}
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
      {picker && space && (
        <>
          <div className="scrim dim file-picker-dim" onPointerDown={() => setPicker(false)} />
          <FilePicker
            ref={card}
            host={host}
            spaceId={space.id}
            remote={space.folder?.ssh}
            openTool={(kind, params) => {
              const q = new URLSearchParams(params).toString();
              openTab(`melon://${kind}/${q ? `?${q}` : ""}`, "tab");
            }}
            close={() => setPicker(false)}
          />
        </>
      )}
      {feedback && (
        <>
          <div className="scrim dim" onPointerDown={() => setFeedback(null)} />
          <FeedbackDialog ref={card} host={host} kind={feedback.kind} picture={feedback.picture} demo={feedback.demo} close={() => setFeedback(null)} />
        </>
      )}
      {checkIn && !feedback && (
        <>
          <div className="scrim dim" />
          <CheckInDialog ref={card} host={host} close={closeCheckIn} />
        </>
      )}
      {switcher && !bar && (
        <div ref={card} className="switcher" role="listbox">
          {switcher.list.map((id, i) => {
            // As many cards as fit in the window (macOS: up to 8, 184 + 10 apart, 16 padding, 28 of air), the chosen
            // one always among them.
            const fit = Math.max(1, Math.min(8, Math.floor((window.innerWidth - 56 - 32 + 10) / 194)));
            const first = Math.max(0, Math.min(switcher.at - fit + 1, switcher.list.length - fit));
            if (i < first || i >= first + fit) return null;
            const t = tabs.tabs.find((x) => x.id === id);
            const tool = t && toolFor(t.url);
            return t ? (
              <div key={id} className={i === switcher.at ? "chosen" : undefined} role="option" aria-selected={i === switcher.at}>
                <span className="thumb">
                  {thumbs[id] ? (
                    <img src={thumbs[id]} alt="" />
                  ) : isStartURL(t.url) && area.width ? (
                    // A start tab has no page to capture: its start page, drawn small (the Mac's snapshot of it).
                    <span
                      className="start-thumb"
                      style={{ width: area.width, height: area.height, transform: `scale(${Math.max(168 / area.width, 104 / area.height)})` }}
                    >
                      <StartPage host={host} profile={startProfile} search={searchURL(settings)} tabs={tabs.tabs} archive={tabs.archive} open={() => {}} />
                    </span>
                  ) : tool ? (
                    <Icon name={tool.icon} size={28} />
                  ) : isShellURL(t.url) && !isStartURL(t.url) ? (
                    <Icon name="clock.arrow.circlepath" size={28} />
                  ) : (
                    <Favicon src={t.icon} size={28} />
                  )}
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
      {/* Delete Space asks first (SpaceDeleteDialog), over everything, Settings included. */}
      {deletingSpace && (
        <>
          <div className="ssh-scrim" />
          <SpaceDeleteDialog
            ref={card}
            host={host}
            space={deletingSpace}
            tabCount={tabs.tabs.filter((t) => t.space === deletingSpace.id).length}
            remove={remove}
            done={() => setAskDelete(null)}
          />
        </>
      )}
      {/* A cloud message that asks once, over the window. */}
      {notice.dialog && !deletingSpace && (
        <>
          <div className="ssh-scrim" />
          <CloudMessageDialog
            ref={card}
            message={notice.dialog}
            close={notice.closeDialog}
            open={(url) => {
              if (notice.dialog) notice.clicked(notice.dialog);
              openTab(url, "tab");
            }}
          />
        </>
      )}
      {/* The Core's questions: an SSH password (modal, like the Mac's sheet), else the approval cards in the top right. */}
      {deletingSpace ? null : asks.password && !feedback && !checkIn && !welcome ? (
        <>
          <div className="ssh-scrim" />
          <SshPasswordDialog ref={card} host={host} request={asks.password} answer={(pw) => asks.answerPassword(asks.password!.requestId, pw)} />
        </>
      ) : (
        asks.any &&
        !save && !ask && !bar && !panel && !finding && !showSettings && !feedback && !checkIn && !welcome && !picker && !switcher && <ApprovalStack
          ref={card}
          host={host}
          asks={asks}
          useRecoveryKey={() => {
            setSettingsPane("account");
            setShowSettings(true);
          }}
        />
      )}
      {save && !ask && !bar && !panel && !finding && !showSettings && (
        // PasswordSaveBanner: a glass card over the top right of the page.
        <div
          ref={card}
          className="prompt-card card-glass"
          role="dialog"
          aria-label={save.update ? (save.username ? tr("Update password for {username} on {site}", { username: save.username, site: save.site }) : tr("Update password for {site}", { site: save.site })) : save.username ? tr("Save password for {username} on {site}", { username: save.username, site: save.site }) : tr("Save password for {site}", { site: save.site })}
          tabIndex={-1}
          onKeyDown={(e) => e.key === "Escape" && passwordAct(save.page, "dismiss")}
          style={(() => {
            const f = (JSON.parse(frames) as { page: string; y: number; x: number; width: number }[]).find((x) => x.page === activeId);
            // macOS pins it 16 from the content view's top-right corner, which puts its right edge 8 inside the page's;
            // here the window's own buttons hold that corner, so it hangs 8 inside the page's top-right instead.
            return f ? { left: "auto", top: f.y + 8, right: Math.max(0, window.innerWidth - (f.x + f.width) + 8) } : undefined;
          })()}
        >
          <div className="head">
            <Icon name="key.fill" size={15} weight="semibold" />
            {save.update ? tr("Update password?") : tr("Save password?")}
          </div>
          <p className="sub">{save.username ? `${save.username} · ${save.site}` : save.site}</p>
          <div className="buttons">
            <button className="primary" autoFocus onClick={() => passwordAct(save.page, "save")}>
              {save.update ? tr("Update") : tr("Save")}
            </button>
            <button onClick={() => passwordAct(save.page, "dismiss")}>{tr("Not now")}</button>
            {!save.update && <button onClick={() => passwordAct(save.page, "never")}>{tr("Never")}</button>}
          </div>
          <button className="dismiss" aria-label={tr("Dismiss")} title={tr("Dismiss")} onClick={() => passwordAct(save.page, "dismiss")}>
            <Icon name="xmark" size={11} weight="semibold" />
          </button>
        </div>
      )}
      {appAsk && !save && !bar && !panel && !showSettings && (
        <div
          ref={card}
          className="prompt-card card-glass"
          role="dialog"
          aria-label={appAsk.error ? tr("Couldn't install app") : tr("Install {name}?", { name: appAsk.name })}
          tabIndex={-1}
          onKeyDown={(e) => e.key === "Escape" && decideApp(false)}
          style={(() => {
            const f = (JSON.parse(frames) as { page: string; y: number; x: number; width: number }[]).find((x) => x.page === activeId);
            return f ? { left: "auto", top: f.y + 8, right: Math.max(0, window.innerWidth - (f.x + f.width) + 8) } : undefined;
          })()}
        >
          <div className="head">
            {appAsk.icon ? <img src={appAsk.icon} width={18} height={18} alt="" /> : <Icon name="square.and.arrow.down.fill" size={15} weight="semibold" />}
            {appAsk.error ? tr("Couldn't install app") : tr("Install {name}?", { name: appAsk.name })}
          </div>
          {appAsk.error ? (
            <p className="sub">{appAsk.error}</p>
          ) : (
            <>
              <p className="sub">{(() => { try { return new URL(appAsk.url).host; } catch { return appAsk.url; } })()}</p>
              <p className="sub wrap">{tr("It will be added to Web Apps in this Space and open in its own tab.")}</p>
            </>
          )}
          <div className="buttons">
            <button className="primary" autoFocus onClick={() => decideApp(!appAsk.error)}>
              {appAsk.error ? tr("OK") : tr("Install")}
            </button>
            {!appAsk.error && <button onClick={() => decideApp(false)}>{tr("Cancel")}</button>}
          </div>
        </div>
      )}
      {(prompts.active || translator.active) && !bar && !panel && !showSettings && (
        (prompts.active ? prompts : translator).render(
          card,
          (() => {
            const f = (JSON.parse(frames) as { page: string; y: number; x: number; width: number }[]).find((x) => x.page === activeId);
            return f ? { left: "auto", top: f.y + 8, right: Math.max(0, window.innerWidth - (f.x + f.width) + 8) } : undefined;
          })(),
        )
      )}
      {bar && (
        <>
          {/* The command bar dims the window (WindowScrim, 24 %, no fade); the Space editor floats with nothing dimmed. */}
          <div
            className={bar.target === "space" ? "scrim" : "scrim dim"}
            // A click outside the Space editor never discards the edits: the card nudges to say Save or Cancel
            // (SpaceEditor.swift:190-244).
            onPointerDown={() => (bar.target === "space" ? nudgeEditor(barBox.current) : setBar(null))}
          />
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
                const editing = spaces.find((x) => x.id === bar.id);
                const deviceOf = () => (input.server?.deviceId ? { id: input.server.deviceId, name: input.server.deviceName, serverId: input.server.environmentId } : undefined);
                const go = () => {
                const importInto = (profile?: string) => profile && input.importExtensions && command({ type: "extensions.importDefault", profile });
                const done = bar.id
                  ? (async () => {
                      const patch = patchOf(input);
                      const target = deviceOf();
                      // On another device's server the Space is a copy there: this device reaches it by its id.
                      if (target && patch.folder) patch.folder = { ...patch.folder, remoteSpaceId: bar.id! };
                      // A location chosen here is the newest for every device of the account (spaceLocation.ts).
                      const location = patch.folder !== undefined ? await locationForEdit(host, editing, bar.id!, patch.folder, target) : undefined;
                      // Before the Space is saved: what happens to its synced records and copies.
                      if (input.stopSync) await setSpaceSync(host, bar.id!, input.stopSync);
                      await update(bar.id!, location ? { ...patch, location } : patch);
                      if (location && relinquishes(editing, location, location.setBy)) await callCore(host, "remote.revokeSpaceAccess", { spaceId: bar.id! }, 30_000).catch(() => undefined);
                      importInto(input.ownProfile ? bar.id! : (input.profileId ?? editing?.profileId));
                    })()
                  : create(input).then(async (made) => {
                      // A folder chosen at creation is the Space's location for every device of the account, as an edit's is;
                      // without it the other devices get the Space with no folder.
                      const location = made.folder ? await locationForEdit(host, made, made.id, made.folder).catch(() => undefined) : undefined;
                      if (location) await update(made.id, { location }).catch(() => undefined);
                      importInto(made.profileId);
                      dispatch({ type: "space", space: made.id });
                    });
                done.catch((error) => console.error(error));
                setPreview(undefined);
                setBar(null);
                };
                // Moving a Space off the computer that hosts it ends what runs there: say so first.
                if (!editing || locationOf(editing)?.kind !== "device") return go();
                void callCore<{ deviceId?: string | null }>(host, "cloud.status", {}, 4000)
                  .catch(() => undefined)
                  .then((status) => {
                    const warning = locationMoveWarning(locationOf(editing), patchOf(input).folder, deviceOf(), status?.deviceId ?? undefined);
                    if (warning && editing.sync?.enabled !== false) setMoveAsk({ ...warning, go });
                    else go();
                  });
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
                if (internal === "history") url = "melon://history";
                else if (internal && internal !== "start") url = internal;
                // A tool's address opens that tool's tab (macOS openToolURL); any other melon:// address goes nowhere.
                else if (!internal && isToolURL(url)) return void (toolFor(url) && openTab(url, how === "here" ? "tab" : how));
                // A Favorite or pinned tab keeps its place, as in Arc: another page opens in a new tab (TabModel.openFromAddressBar).
                const samePage = (a: string, b: string) => a.replace(/#.*$|\/$/g, "") === b.replace(/#.*$|\/$/g, "");
                const keepsHome = !!active && (active.pinned || active.favorite || !!active.folder) && !!active.url && !isShellURL(active.url) && !isToolURL(active.url);
                if (how === "here" && bar.target === "current" && activeId && keepsHome && !samePage(active!.url, url)) {
                  openTab(url, "tab");
                } else if (how === "here" && bar.target === "current" && activeId) {
                  navigate(activeId, url);
                } else {
                  openTab(url, how);
                }
              }}
              // Find File… is Melon's file picker, as on macOS.
              openTool={(kind, how) => {
                if (kind === "search" && space?.folder) return setPicker(true);
                if (how !== "little") return openTab(toolURL(kind), how);
                // Shift: a look in Little Melon, which can still keep it as a tab (macOS openTool's .little).
                if (!space) return;
                const peek = { url: toolURL(kind), context: { spaceId: space.id, theme: toolThemeFor(space), language: language() } };
                if (activeId && active && !isShellURL(active.url)) command({ type: "page.peek", page: activeId, ...peek });
                else command({ type: "little.open", profile: space.profileId, ...peek });
              }}
              peek={(url, ask) => activeId && command({ type: "page.peek", page: activeId, url, ...(ask ? { ask } : {}) })}
              ask={settings.askProvider}
            />
          )}
        </>
      )}
    </div>
  );
}
