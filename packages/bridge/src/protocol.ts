/**
 * What the shell UI (a trusted internal page) and the native shell say to each other. The native side only owns
 * pages and where they are on screen; tabs, Spaces and splits are the UI's. Only the shell's own origin gets this
 * channel: web pages and web tools never do.
 */
export type PageId = string;

/** In window DIPs. */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type Material = "none" | "mica" | "mica-alt" | "acrylic" | "vibrancy" | "blur";

/**
 * The Core methods the shell UI may call: Spaces, the remote environments, device pairing, the cloud account, updates
 * and the MCP clients allowed to manage Melon's agents (Settings ▸ Agents).
 */
export type CoreMethod = `${"spaces" | "remote" | "pairing" | "devices" | "cloud" | "appupdate" | "agentMcp"}.${string}`;

export interface PageContext {
  spaceId: string;
  theme: "light" | "dark";
}

export type CoreReply = { ok: true; result?: unknown } | { ok: false; error?: { message?: string } };

export type Command =
  /** `context` is for a tool page (melon://<tool>/): its Space and theme, which the page can't change. */
  | { type: "page.create"; page: PageId; profile: string; url: string; context?: PageContext }
  /**
   * Shows a native context menu at a point of the shell UI; `menu.picked` answers with the chosen item's position in
   * `items` (separators count), or does not come if the menu is dismissed.
   */
  | { type: "menu.show"; token: string; x: number; y: number; items: readonly MenuItem[] }
  /** Asks for the extensions with a toolbar action in the profile of a page; they come back as `extensions.list`. */
  | { type: "extensions.query"; page: PageId }
  /** Clicks an extension's action for a page. The rectangle is its button, which a popup opens beside. */
  | { type: "extension.act"; page: PageId; id: string; x: number; y: number; width: number; height: number }
  /** Looks at an address in Little Melon (a small window of its own), in the profile of a page. */
  | { type: "page.peek"; page: PageId; url: string }
  | { type: "page.mute"; page: PageId; muted: boolean }
  | { type: "page.zoom"; page: PageId; action: "in" | "out" | "reset" | "refresh" }
  | { type: "page.print"; page: PageId }
  | { type: "page.permission"; page: PageId; kind: string; value: "ask" | "allow" | "block" }
  | { type: "page.devtools"; page: PageId }
  | { type: "page.media"; page: PageId; action: "play" | "pause" | "next" | "previous" }
  /** The answer to a password.save: save it (or the update), never for this site, or not now. */
  | { type: "password.act"; page: PageId; action: "save" | "never" | "dismiss" }
  /** Act on a download: cancel, pause, resume, open the file, show it in its folder, or forget it. */
  /** "folder" opens the Downloads folder (any id). */
  | { type: "download.act"; id: string; action: "cancel" | "pause" | "resume" | "open" | "show" | "remove" | "folder" }
  /** The answer to a permission.request. */
  | { type: "permission.respond"; id: string; allow: boolean }
  /** One Core call; the native side allows only those groups of methods and answers with core.result. */
  | { type: "core.call"; id: string; method: CoreMethod; params?: object }
  | { type: "page.close"; page: PageId }
  | { type: "page.navigate"; page: PageId; url: string }
  /** Search the page; the same text again moves to the next match. */
  | { type: "find.start"; page: PageId; text: string; forward: boolean }
  | { type: "find.stop"; page: PageId }
  | { type: "page.back" | "page.forward" | "page.reload" | "page.stop" | "page.focus"; page: PageId }
  /** The pages on screen, all of them: a page not listed is hidden. */
  | { type: "layout.set"; frames: (Rect & { page: PageId; radius: number })[] }
  /** The UI draws above the pages inside `rect`, with the pages blurred behind it; null takes it down. */
  | { type: "overlay.set"; rect: (Rect & { radius: number }) | null }
  /** Where the UI has buttons in the title strip; the rest of the strip drags the window. */
  | { type: "window.noDrag"; rects: { x: number; y: number; width: number; height: number }[] }
  | { type: "window.minimize" | "window.taskManager" | "window.toggleMaximize" | "window.close" }
  /** The first-run guide is a window of its own (a fixed card); "browser" gives the window back its bounds. */
  | { type: "window.mode"; mode: "guide" | "browser" }
  /** The browsers Chrome's importer finds here (answered by "import.sources"), and an import from one of them. */
  /** A small JPEG of what the page shows (answered by "page.thumbnail"), for the tab switcher. */
  | { type: "page.thumbnail"; page: PageId }
  /** The page at full size saved to Downloads as a PNG (answered by "page.screenshot" with its file URL). */
  | { type: "page.screenshot"; page: PageId }
  | { type: "import.list" }
  | { type: "import.run"; index: number; items: ImportItem[]; profile: string }
  /** Whether Melon is the default browser (answered by "browser.default"); making it one opens Windows' settings. */
  | { type: "browser.default" | "browser.makeDefault" }
  /** Chromium's own preferences behind Settings ▸ General (answered by "prefs.state"). */
  | { type: "prefs.get" }
  | { type: "prefs.set"; name: ChromePref; value: boolean }
  | { type: "window.material"; material: Material };

export interface PageState {
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /** Playing sound now, and whether the person has muted the tab. */
  audible?: boolean;
  muted?: boolean;
  /** The page is served over https. */
  secure?: boolean;
  /** Zoom in percent. */
  zoom?: number;
  /** What the site may do: camera, microphone, location, notifications, clipboard. */
  permissions?: Record<string, "ask" | "allow" | "block">;
  /** A data: URL, fetched by the native side so the shell UI never loads anything from the web itself. */
  favicon?: string;
}

export interface DownloadState {
  id: string;
  name: string;
  path: string;
  url: string;
  state: "active" | "paused" | "done" | "failed" | "cancelled";
  received: number;
  /** -1 when unknown. */
  total: number;
  dangerous: boolean;
}

export type Event =
  | { type: "ready"; materials: Material[] }
  | ({ type: "page.state"; page: PageId } & Partial<PageState>)
  /** A page asked for another (a link opening a tab, window.open). */
  | { type: "page.open"; opener: PageId; url: string; background: boolean }
  /** The browser opened a page by itself (a popup or a link, keeping its opener): the UI gives it a tab, and does not
   * create it. `opener` is empty when none is known. */
  | { type: "page.adopted"; page: PageId; opener: string; url: string; background: boolean }
  /** The page closed itself or its process is gone for good. */
  | { type: "page.closed"; page: PageId }
  | { type: "page.focused"; page: PageId }
  | ({ type: "download.state" } & DownloadState)
  | { type: "download.removed"; id: string }
  | { type: "extensions.list"; page: PageId; items: readonly { id: string; name: string; icon: string }[] }
  | { type: "menu.picked"; token: string; index: number }
  /** Chrome offers to save (or update) a password the person just used; the password itself stays native. */
  | { type: "password.save"; page: PageId; site: string; username: string; update: boolean }
  /** `matches` and `active` (1-based) are -1 until the page has answered. */
  | { type: "find.result"; page: PageId; matches: number; active: number }
  | { type: "page.thumbnail"; page: PageId; image: string }
  | { type: "page.screenshot"; page: PageId; url: string }
  | { type: "import.sources"; sources: ImportSource[] }
  | { type: "import.progress"; phase: "started" | "item" | "itemDone"; item?: ImportItem }
  | { type: "import.done"; ok: boolean }
  | { type: "browser.default"; isDefault: boolean }
  /** Memory Saver (browser-wide) and search suggestions (every Space's profile), as Chromium has them. */
  | ({ type: "prefs.state" } & Record<ChromePref, boolean>)
  /** A page asks for a permission; `kinds` are Chrome's names, comma-separated. `page` is empty when it isn't known. */
  | { type: "permission.request"; id: string; page: PageId; origin: string; kinds: string }
  /** The request is gone: the page left or the tab closed. */
  | { type: "permission.canceled"; id: string }
  /** `reply` is absent when the Core could not be reached. */
  | { type: "core.result"; id: string; reply?: CoreReply }
  | { type: "shortcut"; name: string }
  | { type: "window.state"; width: number; height: number; maximized: boolean; active: boolean };

export interface Host {
  send(command: Command): void;
  /** Returns the function that stops listening. */
  listen(listener: (event: Event) => void): () => void;
}

/** The Chromium preferences Settings shows: Memory Saver unloads tabs left alone; search suggestions as you type. */
export type ChromePref = "memorySaver" | "searchSuggestions";

/** One row of a native context menu. */
export type MenuItem = { label: string; disabled?: boolean } | { separator: true };

export type ImportItem = "favorites" | "history" | "passwords" | "search" | "autofill";

/** A browser profile Chrome's importer can read. */
export interface ImportSource {
  index: number;
  name: string;
  profile: string;
  kind: "edge" | "firefox" | "ie" | "safari" | "file" | "other";
  items: ImportItem[];
}
