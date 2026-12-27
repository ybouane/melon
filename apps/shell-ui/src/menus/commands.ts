import type { Command, PageState } from "@melon/bridge";
import { cleanLink, leaves, moveTabAction, onScreen, sidebarOrder, type Tab, type TabsAction, type TabsState } from "@melon/shell-model";
import type { SettingsPane } from "../SettingsPanel.js";
import type { Space } from "../spaces.js";
import { isShellURL, isToolURL, toolFor } from "../tools.js";
import { track } from "../telemetry.js";

/**
 * What the shortcut table and the main menu run, as macOS's MainWindowController commands (runShortcut and the
 * `…Command(_:)` actions): one place, so a key and its menu row always do the same thing.
 */
export interface CommandContext {
  command(c: Command): void;
  tabs: TabsState;
  /** `copySession` gives a tab another's Back/Forward lists (Duplicate). */
  dispatch(action: TabsAction | { type: "reopen" } | { type: "copySession"; from: string; to: string }): void;
  spaces: readonly Space[];
  pages: Readonly<Record<string, Partial<PageState>>>;
  /** Command bar: a new tab, or the current tab's address. */
  newTab(): void;
  openLocation(): void;
  newSpace(): void;
  openTab(url: string, how: "tab" | "background" | "split"): void;
  /** Takes the tab somewhere (a start tab gets a page; a page's tab can't go back to the start page). */
  navigate(id: string, url: string): void;
  showSettings(pane?: SettingsPane): void;
  showArchive(): void;
  /** Translate Page: translate the page in front, or show its original. */
  translate(): void;
  /** The "Take Screenshot" or "Record Screen" chooser over the window (Capture.tsx). */
  capture(step: "shot" | "record"): void;
  toggleSidebar(): void;
  /** Opens the find bar; `again` repeats the last search (forward or back) when there is one. */
  find(again?: "next" | "previous"): void;
  /** The ⌃Tab switcher (most recently used order) and letting go of Ctrl. */
  switcher(name: "switcherNext" | "switcherPrevious" | "ctrlUp"): void;
  showMainMenu(): void;
  quit(): void;
  /** Closes what's open over the window (command bar, panels, switcher). */
  dismiss(): void;
  /** Open File…: Melon's file picker in a Space with a folder, else the system's (macOS openFile). */
  openFile?(): void;
  /** Help ▸ Report a Problem… / Request a Feature… (Diagnostics/FeedbackWindow.swift). */
  reportProblem?(kind: "bug" | "feature" | "feedback"): void;
}

/** Set by New Blank Window for the window it opens (both share the UI's storage). */
export const BLANK_WINDOW_KEY = "melon.blankWindow";

export const activeOf = (ctx: Pick<CommandContext, "tabs">) => {
  const id = ctx.tabs.active[ctx.tabs.space];
  return { id, tab: ctx.tabs.tabs.find((t) => t.id === id) };
};

/** A page with an address of its own: not a tool, not the start page (macOS `isWebPage`). */
export const isWebPage = (tab?: Tab) => !!tab && !!tab.url && !isToolURL(tab.url) && !isShellURL(tab.url);
/** A web site, not one of Chrome's or Melon's own pages (macOS `isRealSite`). */
export const isRealSite = (tab?: Tab) =>
  isWebPage(tab) && !/^(chrome|view-source|chrome-extension|about|data):/.test(tab!.url);
/** A tab whose link can be copied and shared (macOS `hasShareableLink`). */
export const hasShareableLink = (tab?: Tab) => !!tab && /^(https?|file):/.test(tab.url);

/** Whether a command would do something now (macOS MenuValidation.swift); menus grey out the others. */
export function canRun(id: string, ctx: CommandContext): boolean {
  const { id: activeId, tab } = activeOf(ctx);
  const page = activeId ? ctx.pages[activeId] : undefined;
  switch (id) {
    case "back":
    case "backAlt":
      return !!page?.canGoBack;
    case "forward":
    case "forwardAlt":
      return !!page?.canGoForward;
    case "stop":
      return !!page?.loading;
    case "pinTab":
      return !!tab;
    case "reload":
    case "forceReload":
    case "print":
      return isWebPage(tab);
    case "viewSource":
      return isRealSite(tab);
    case "devTools":
    case "copyURL":
    case "zoomIn":
    case "zoomOut":
    case "zoomReset":
    case "findNext":
    case "findPrevious":
      return !!tab;
    case "nextSpace":
    case "previousSpace":
      return ctx.spaces.length > 1;
    case "readerMode":
    case "installApp":
    case "translatePage":
      return isRealSite(tab);
    default: {
      const space = /^space(\d)$/.exec(id);
      if (space) return space[1] === "9" ? ctx.spaces.length > 1 : ctx.spaces.length >= Number(space[1]);
      return true;
    }
  }
}

/** The Space beside the current one (Next/Previous Space stop at either end, as Arc's). */
function stepSpace(ctx: CommandContext, dir: number) {
  const i = ctx.spaces.findIndex((s) => s.id === ctx.tabs.space);
  const next = ctx.spaces[i + dir];
  if (i >= 0 && next) ctx.dispatch({ type: "space", space: next.id });
}

/** Steps through the sidebar's order, wrapping (macOS BrowserModel.cycle). */
function cycle(ctx: CommandContext, dir: number) {
  const pool = sidebarOrder(ctx.tabs);
  if (!pool.length) return;
  const { id } = activeOf(ctx);
  const i = pool.findIndex((t) => t.id === id);
  const next = i < 0 ? pool[0]! : pool[(i + dir + pool.length) % pool.length]!;
  ctx.dispatch({ type: "select", id: next.id });
}

/** The clipboard's text: an address opens as it is, anything else is searched (the command bar decides). */
async function openClipboard(ctx: CommandContext) {
  const text = (await navigator.clipboard.readText().catch(() => "")).trim();
  if (text) ctx.openTab(text, "tab");
}

/**
 * Runs a command of the shortcut table or the main menu. False when it doesn't apply, so nothing happens (macOS
 * returns the key to the page then; here the native side has already decided by the key's priority).
 */
export function runCommand(id: string, ctx: CommandContext): boolean {
  const { id: activeId, tab } = activeOf(ctx);
  const page = activeId ? ctx.pages[activeId] : undefined;
  const web = isWebPage(tab);
  const send = (type: "page.back" | "page.forward" | "page.reload" | "page.stop" | "page.reader" | "page.installApp") => activeId && ctx.command({ type, page: activeId });
  switch (id) {
    case "newTab":
      ctx.newTab();
      return true;
    case "reopenTab":
      ctx.dispatch({ type: "reopen" });
      return true;
    case "closeTab":
      if (activeId) ctx.dispatch({ type: "close", id: activeId });
      else ctx.command({ type: "window.close" });
      return true;
    case "pinTab":
      if (!tab) return false;
      ctx.dispatch({ type: "pin", id: tab.id, pinned: !tab.pinned || !!tab.favorite });
      return true;
    case "nextTab":
    case "nextTabAlt":
      cycle(ctx, 1);
      return true;
    case "previousTab":
    case "previousTabAlt":
      cycle(ctx, -1);
      return true;
    case "moveTabUp":
    case "moveTabDown": {
      const action = activeId && moveTabAction(ctx.tabs, activeId, id === "moveTabUp" ? -1 : 1);
      if (action) ctx.dispatch(action);
      return !!activeId;
    }
    case "openLocation":
      ctx.openLocation();
      return true;
    case "openClipboard":
      void openClipboard(ctx);
      return true;
    case "copyURL":
      if (!hasShareableLink(tab)) return false;
      void navigator.clipboard.writeText(cleanLink(tab!.url)).catch(() => {});
      return true;
    case "taskManager":
      ctx.command({ type: "window.taskManager" });
      return true;
    case "closeWindow":
      ctx.command({ type: "window.close" });
      return true;
    case "minimize":
      ctx.command({ type: "window.minimize" });
      return true;
    case "zoomWindow":
      ctx.command({ type: "window.toggleMaximize" });
      return true;
    case "fullScreen":
      ctx.command({ type: "window.fullscreen" });
      return true;
    case "newSpace":
      ctx.newSpace();
      return true;
    case "nextSpace":
      stepSpace(ctx, 1);
      return true;
    case "previousSpace":
      stepSpace(ctx, -1);
      return true;
    case "back":
    case "backAlt":
      if (!page?.canGoBack) return false;
      send("page.back");
      return true;
    case "forward":
    case "forwardAlt":
      if (!page?.canGoForward) return false;
      send("page.forward");
      return true;
    case "reload":
      if (!web) return false;
      send("page.reload");
      return true;
    case "forceReload":
      if (!web || !activeId) return false;
      ctx.command({ type: "page.reload", page: activeId, bypassCache: true });
      return true;
    case "stop":
      if (!page?.loading) return false;
      send("page.stop");
      return true;
    case "readerMode":
      if (!isRealSite(tab)) return false;
      send("page.reader");
      return true;
    case "translatePage":
      if (!isRealSite(tab)) return false;
      ctx.translate();
      return true;
    case "installApp":
      if (!isRealSite(tab)) return false;
      send("page.installApp");
      return true;
    case "find":
      if (!activeId) return false;
      ctx.find();
      return true;
    case "findNext":
    case "findPrevious":
      if (!activeId) return false;
      ctx.find(id === "findNext" ? "next" : "previous");
      return true;
    case "print":
      if (!web || !activeId) return false;
      ctx.command({ type: "page.print", page: activeId });
      return true;
    case "zoomIn":
    case "zoomOut":
    case "zoomReset":
      // A tool sets its own text size; the page zoom is for web pages.
      if (!activeId || (tab && isToolURL(tab.url))) return false;
      ctx.command({ type: "page.zoom", page: activeId, action: id === "zoomIn" ? "in" : id === "zoomOut" ? "out" : "reset" });
      return true;
    case "toggleSidebar":
      ctx.toggleSidebar();
      return true;
    case "toggleSplit": {
      // Split or unsplit the tab in front (macOS BrowserModel.toggleSplit): a split opens a new tab beside it.
      if (!activeId) return false;
      track("split_view_toggle");
      const shown = onScreen(ctx.tabs);
      if (shown && !("tab" in shown)) leaves(shown).forEach((leaf) => leaf !== activeId && ctx.dispatch({ type: "unsplit", id: leaf }));
      else ctx.openTab("melon://start", "split");
      return true;
    }
    case "addSplit":
      if (!activeId) return false;
      ctx.openTab("melon://start", "split");
      return true;
    case "screenshot":
      if (!activeId) return false;
      ctx.capture("shot");
      return true;
    case "settings":
      ctx.showSettings();
      return true;
    case "about":
    case "checkUpdates":
      ctx.showSettings("about");
      return true;
    case "help":
      ctx.showSettings("shortcuts");
      return true;
    case "passwords":
      ctx.openTab("chrome://password-manager", "tab");
      return true;
    case "importBrowser":
      ctx.showSettings("importing");
      return true;
    case "quit":
      ctx.quit();
      return true;
    case "newWindow":
      ctx.command({ type: "window.new" });
      return true;
    case "newPrivateWindow":
      ctx.command({ type: "window.new", private: true });
      return true;
    case "blankWindow":
      // The new window reads this once: sidebar hidden, the command bar open (macOS newBlankWindowCommand).
      localStorage.setItem(BLANK_WINDOW_KEY, String(Date.now()));
      ctx.command({ type: "window.new" });
      return true;
    case "openFile":
      if (ctx.openFile) ctx.openFile();
      else ctx.command({ type: "app.openFile" });
      return true;
    case "home":
      if (activeId) ctx.navigate(activeId, "melon://start");
      else ctx.newTab();
      return true;
    case "history":
      ctx.openTab("melon://history", "tab");
      return true;
    case "archive":
      ctx.showArchive();
      return true;
    case "flags":
      ctx.openTab("chrome://flags", "tab");
      return true;
    case "devTools":
      if (!activeId || !tab || isToolURL(tab.url) || isShellURL(tab.url)) return false;
      ctx.command({ type: "page.devtools", page: activeId });
      return true;
    case "viewSource":
      if (!isRealSite(tab)) return false;
      ctx.openTab(`view-source:${tab!.url}`, "tab");
      return true;
    case "mainMenu":
      ctx.showMainMenu();
      return true;
    case "save":
      // The editor saves itself on Ctrl+S; nothing else to do here.
      return false;
    case "switcherNext":
    case "switcherPrevious":
    case "ctrlUp":
      ctx.switcher(id);
      return true;
    case "dismiss":
      ctx.dismiss();
      return true;
    default: {
      const n = /^(tab|space)(\d)$/.exec(id);
      if (n?.[1] === "tab") {
        const pool = sidebarOrder(ctx.tabs);
        const i = n[2] === "9" ? pool.length - 1 : Math.min(Number(n[2]) - 1, pool.length - 1);
        if (pool[i]) ctx.dispatch({ type: "select", id: pool[i]!.id });
        return true;
      }
      if (n?.[1] === "space") {
        const i = n[2] === "9" ? ctx.spaces.length - 1 : Number(n[2]) - 1;
        const s = ctx.spaces[i];
        if (s) ctx.dispatch({ type: "space", space: s.id });
        return true;
      }
      return false;
    }
  }
}

/** A tool tab's name, else the page's title, else its address (the History menu and tab rows). */
/** (A mini app that hadn't named itself yet was saved under its address: it goes by its own name, as on the Mac.) */
export const titleOf = (tab: Tab) =>
  tab.name || (/^melon:\/\//i.test(tab.title ?? "") ? "" : tab.title) || toolFor(tab.url)?.name || tab.title || tab.url;
