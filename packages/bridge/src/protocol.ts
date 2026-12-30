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
 * The Core methods the shell UI may call: Spaces, the remote environments, device pairing, the cloud account, updates,
 * the MCP clients allowed to manage Melon's agents (Settings ▸ Agents), what runs where (the agents' badges), and a
 * Space's files (Melon's file picker).
 */
export type CoreMethod = `${"spaces" | "profiles" | "remote" | "ssh" | "pairing" | "devices" | "cloud" | "appupdate" | "agentMcp" | "browser" | "activity" | "fs" | "search" | "local"}.${string}`;

export type CaptureMode = "viewport" | "window" | "screen" | "fullPage" | "region" | "element";

export interface PageContext {
  spaceId: string;
  theme: "light" | "dark";
  /** The language code the shell shows (docs/I18N.md). */
  language?: string;
}

export type CoreReply = { ok: true; result?: unknown } | { ok: false; error?: { message?: string } };

export type Command =
  /** `context` is for a tool page (melon://<tool>/): its Space and theme, which the page can't change. */
  | {
      type: "page.create";
      page: PageId;
      profile: string;
      url: string;
      context?: PageContext;
      /** The Back and Forward lists to bring back (a restart, Reopen Closed Tab, Duplicate), with the current entry. */
      history?: readonly SessionEntry[];
      historyIndex?: number;
    }
  /** Another window: the same Spaces (or a private one, off the record), optionally opening `url`. */
  | { type: "window.new"; private?: boolean; url?: string }
  /** Quit: every window asks its pages (beforeunload) in turn, then all close. */
  | { type: "app.quit" }
  /** Settings ▸ General ▸ Language: a language code or "system". Applies at once (`app.relanguage`). */
  | { type: "app.language"; value: string }
  /** The UI is about to load again in a new language and takes its pages back: they stay. */
  | { type: "ui.willReload" }
  /** Open File…: the system's file picker; the chosen file opens as a tab (an `app.open` event). */
  | { type: "app.openFile" }
  /** A system notification (an agent needs you or finished, a Core `notify`), as macOS's Notifier.post. */
  | { type: "app.notify"; title: string; body: string; inactiveOnly?: boolean }
  /**
   * The taskbar button's overlay badge for the agents (macOS DockBadge): nothing when `attention` is "none" and nothing
   * runs; else a dot in the attention's colour (needsYou #FF9F0A, failed #FF453A, done #30D158, running only white)
   * carrying "!" (needsYou, or failed and not running), or `count` (1…99) when given. `label` is its accessible text.
   */
  | { type: "app.badge"; attention: "none" | "done" | "failed" | "needsYou"; running: boolean; count?: number; label: string }
  /**
   * Downloads running, on the taskbar button (Windows ITaskbarList3 progress) and the launcher entry (Linux Unity
   * LauncherEntry): `fraction` 0…1 for the bytes received over the bytes expected, -1 to clear, -2 when no size is known.
   */
  | { type: "app.progress"; fraction: number }
  /** Start the Core again after it gave up (the sidebar's Retry). */
  | { type: "core.retry" }
  /** Little Melon for an address with no page behind it (a link from another app), in a Space's profile. */
  | { type: "little.open"; url: string; profile: string; context?: PageContext }
  /**
   * Shows a native context menu at a point of the shell UI; `menu.picked` answers with the chosen item's position,
   * counted depth first through the submenus (separators and submenu rows count), or does not come if the menu is
   * dismissed.
   */
  | { type: "menu.show"; token: string; x: number; y: number; items: readonly MenuItem[] }
  /**
   * The keys Melon takes, in the shortcut table's order (Settings ▸ Shortcuts): each sends `shortcut` with its id while
   * a page has the keyboard. "melon" keys never reach the page; "website" ones go to the page first and come back
   * only if it doesn't use them; "both" need a second press within 0.45 s when the page uses them.
   */
  | { type: "keys.set"; keys: readonly KeyBinding[] }
  /** The last pages visited in a Space's profile (answered by `history.recent`), newest first; 2000 for the History page. */
  | { type: "history.recent"; profile: string; max: number }
  /** Removes one address, with all its visits, from a Space's history. */
  | { type: "history.delete"; profile: string; url: string }
  /** Clears the browsing history of a Space's profile. */
  | { type: "history.clear"; profile: string }
  | { type: "window.fullscreen" }
  /** Asks for the extensions with a toolbar action in the profile of a page; they come back as `extensions.list`. */
  | { type: "extensions.query"; page: PageId }
  /** Clicks an extension's action for a page. The rectangle is its button, which a popup opens beside. */
  | { type: "extension.act"; page: PageId; id: string; x: number; y: number; width: number; height: number }
  /** Looks at an address in Little Melon (a small window of its own), in the profile of a page. */
  /** Little Melon; with `ask`, Quick Ask (the question answered by `provider` in a small card). */
  | { type: "page.peek"; page: PageId; url: string; ask?: { question: string; provider: string }; context?: PageContext }
  /** A Favorite's or pinned tab keeps its page: a link to another site opens in Little Melon instead (macOS keepsHomePage). */
  | { type: "page.home"; page: PageId; keeps: boolean }
  /** The Spaces Little Melon's Open in Space menu (Ctrl+Shift+O) lists. */
  | { type: "peek.spaces"; spaces: { id: string; name: string }[] }
  /** The window's look, for what the native shell draws itself (Little Melon, Quick Ask). */
  | { type: "window.look"; light: boolean }
  | { type: "page.mute"; page: PageId; muted: boolean }
  /** The sharing bar's buttons: stop the tab share, or switch it to this page. */
  | { type: "page.tabShare"; page: PageId; action: "stop" | "here" }
  /** Hibernate Tab: unload a hidden page unless something keeps it (page.awake says what). `quiet` never answers. */
  | { type: "page.hibernate"; page: PageId; quiet?: boolean }
  /** Why Is This Tab Awake?: answered by page.awake. */
  | { type: "page.awake"; page: PageId }
  | { type: "page.zoom"; page: PageId; action: "in" | "out" | "reset" | "refresh" }
  | { type: "page.print"; page: PageId }
  /** Share…: the system's share sheet for the page's address and title. */
  | { type: "page.share"; page: PageId }
  /** Load Unpacked Extension…: a folder picker, then the extension loads into the page's profile. */
  | { type: "extension.loadUnpacked"; page: PageId }
  /** The system's folder chooser, starting at `initial`; answered by `dialog.folder` with the same token. */
  | { type: "dialog.pickFolder"; token: string; initial?: string }
  | { type: "page.permission"; page: PageId; kind: string; value: "ask" | "allow" | "block" }
  | { type: "page.devtools"; page: PageId }
  | { type: "page.media"; page: PageId; action: "play" | "pause" | "next" | "previous" | "pip" }
  /** The answer to a password.save: save it (or the update), never for this site, or not now. */
  | { type: "password.act"; page: PageId; action: "save" | "never" | "dismiss" }
  /** Act on a download: cancel, pause, resume, open the file, show it in its folder, or forget it. */
  /** "folder" opens the Downloads folder (any id). */
  | { type: "download.act"; id: string; action: "cancel" | "pause" | "resume" | "open" | "show" | "remove" | "folder" | "openWith" | "copy" | "trash" | "retry" | "thumbnail" | "drag" | "share" | "keep" }
  /** The answer to a permission.request. */
  | { type: "permission.respond"; id: string; allow: boolean; once?: boolean }
  /** Automatic Picture in Picture on a tab switch: `enter` on the tab left behind, not on the one in front. */
  | { type: "page.autoPip"; page: PageId; enter: boolean }
  /** File ▸ Web Apps: the Space's installed apps (answered by webapp.list), or uninstalling one. */
  | { type: "webapp.list"; profile: string }
  | { type: "webapp.uninstall"; profile: string; app: string }
  /** The answer to a webapp.prompt. */
  | { type: "webapp.decide"; id: string; accept: boolean }
  /** Install from ID / URL…: a Web Store address or extension id, into the page's profile (`extension.installed` follows). */
  | { type: "extension.install"; page: PageId; input: string }
  /** The answer to `extension.confirm`. */
  | { type: "extension.confirm.respond"; request: string; accept: boolean }
  /** The answer to a page.closeTimeout: close the page without waiting, wait longer, or leave it open. */
  | { type: "page.closeAnyway" | "page.closeWait" | "page.closeCancel"; page: PageId }
  /** Asks whether a tool tab has unsaved work (its `window.__melonDirty`); answered by `page.dirty`. */
  | { type: "page.dirty"; page: PageId }
  /** The answer to an autofill.prompt: "accept" (with the fields it asked for), "decline" or "closed". */
  | { type: "autofill.respond"; id: string; action: "accept" | "decline" | "closed"; values?: Record<string, string> }
  /** `check` asks whether the OS shows notifications (answered by `os.notifications`); `open` opens its settings. */
  | { type: "os.notifications"; action: "check" | "open" }
  /** One Core call; the native side allows only those groups of methods and answers with core.result. */
  | { type: "core.call"; id: string; method: CoreMethod; params?: object }
  | { type: "page.close"; page: PageId }
  /** The Space or the light/dark choice of an open tool page changed. */
  | { type: "page.context"; page: PageId; context: PageContext }
  /** A tab dragged in from another window: its page moves to this one (it comes back as page.adopted). */
  | { type: "page.transfer"; page: PageId }
  | { type: "page.navigate"; page: PageId; url: string }
  /** Search the page; the same text again moves to the next match. */
  | { type: "find.start"; page: PageId; text: string; forward: boolean }
  | { type: "find.stop"; page: PageId }
  | { type: "page.back" | "page.forward" | "page.reload" | "page.stop" | "page.focus" | "page.reader" | "page.installApp"; page: PageId }
  /** Ad and tracker blocking on or off, and the hosts where nothing is blocked (macOS ContentBlocker.apply). */
  | { type: "content.blocking"; enabled: boolean; exceptions: readonly string[]; /** Reload this page once the rules apply. */ reload?: PageId }
  /** Melon's own Safe Browsing list on or off, and Google's (only a build with a key has it; macOS GoogleServices.apply). */
  | { type: "safeBrowsing.local"; enabled: boolean; google?: boolean }
  /** The Chrome Web Store update check, on or off (macOS setExtensionUpdatesEnabled). */
  | { type: "extensions.updates"; enabled: boolean }
  /** Page translation (translator.ts): run a script in the page's own translation world ("translate.result"), tell a
   * text's language on this computer ("translate.language"), and Google Translate's request ("translate.translated"). */
  | { type: "translate.eval"; id: string; page: PageId; code: string }
  | { type: "translate.detect"; id: string; text: string }
  | { type: "translate.request"; id: string; segments: readonly string[]; target: string }
  /** Fills a Space's profile with the Default profile's extensions (macOS importExtensions(intoProfileId:)). */
  | { type: "extensions.importDefault"; profile: string }
  /** Account sync reads of a Space's profile (answered by `sync.history`, `sync.passwords`, `sync.extensions`) and writes. */
  | { type: "sync.history.export"; profile: string; max?: number; days?: number }
  | { type: "sync.history.import"; profile: string; items: readonly SyncVisit[] }
  | { type: "sync.passwords.export"; profile: string }
  | { type: "sync.passwords.import" | "sync.passwords.remove"; profile: string; items: readonly SyncLogin[] }
  | { type: "sync.extensions.list"; profile: string }
  /** Installs a Web Store extension into a profile (asked first with `extension.confirm` unless `quiet`) or removes it. */
  /** `quiet`: no Keep / Remove card, for an extension the person already runs in the browser it is imported from. */
  | { type: "sync.extension.install" | "sync.extension.remove"; profile: string; id: string; quiet?: boolean }
  /** Shows the log in Explorer (Help ▸ Show Logs in Explorer). */
  | { type: "app.revealLogs" }
  /** ~/.ssh/config in Notepad, made (with a commented example) first if there's none (macOS SshConfigFile.open). */
  | { type: "app.editSshConfig" }
  /** Asks for the Back and Forward lists (answered by a `page.history` event). */
  | { type: "page.history.list"; page: PageId }
  /** Goes to an entry of those lists: `offset` as the list gave it (-1 is one back, 2 two forward). */
  | { type: "page.history"; page: PageId; offset: number }
  /** Reload without the cache (Force Reload). */
  | { type: "page.reload"; page: PageId; bypassCache: true }
  /** Edit commands on whatever has the keyboard in the page. */
  | { type: "page.edit"; page: PageId; action: EditAction }
  /** An extension of a page's profile: open its options page in a tab (`page.open`), or remove it. */
  | { type: "extension.manage"; page: PageId; id: string; action: "options" | "remove" | "enable" | "disable" }
  | { type: "extension.sidepanel"; page: PageId; id: string }
  /** The pages on screen, all of them: a page not listed is hidden. */
  | { type: "layout.set"; frames: (Rect & { page: PageId; radius: number; /** `#rrggbb`: fills the page's place until it has painted. */ color?: string })[] }
  /** Lifts the UI over the pages (`up`), or puts the pages back on top. The UI takes the keyboard unless `focus` is false
   * (a hover-revealed sidebar); `passthrough` leaves the mouse with the pages too (the hovered-link pill). */
  | { type: "overlay.set"; up: boolean; focus?: boolean; passthrough?: boolean }
  /** Where the UI has buttons in the title strip; the rest of the strip drags the window. */
  | { type: "window.noDrag"; rects: { x: number; y: number; width: number; height: number }[] }
  | { type: "window.minimize" | "window.taskManager" | "window.toggleMaximize" | "window.close" }
  /** The pointer is dragging a part of the UI that moves the window (the sidebar's blank space), the button still held. */
  | { type: "window.startDrag" }
  /** Windows, hidden sidebar: the UI takes the left resize edge (the pointer there reveals the sidebar, as the Mac's edge
   * does) and starts the resize itself with `window.startResize` while the button is held. */
  | { type: "window.leftEdge"; ui: boolean }
  | { type: "window.startResize" }
  /** The first-run guide is a window of its own (a fixed card); "browser" gives the window back its bounds. */
  | { type: "window.mode"; mode: "guide" | "browser" }
  /** The browsers Chrome's importer finds here (answered by "import.sources"), and an import from one of them. */
  /** A small JPEG of what the page shows (answered by "page.thumbnail"), for the tab switcher. */
  | { type: "page.thumbnail"; page: PageId; /** Pixels across (480 by default; up to 1600): the browser agent asks for a legible one. */ width?: number }
  /** The page at full size saved to Downloads as a PNG (answered by "page.screenshot" with its file URL). */
  | { type: "page.screenshot"; page: PageId }
  /**
   * A screenshot of a page (macOS ScreenshotCapture): what shows, the whole window, the whole page, the rectangle `rect`
   * dragged over it (its DIPs), or an element picked on it. The studio opens in Little Melon in the tab's `context`.
   */
  | { type: "capture.shot"; page: PageId; mode: CaptureMode; rect?: Rect; frame?: Rect; context: PageContext }
  /** Records the page's tab, the window or the whole display (RecordingController); `capture.recording` follows. With
   *  `camera`, the webcam (and microphone, or "none") is recorded beside it in a bubble (CameraRecorder), by device name. */
  | {
      type: "capture.record";
      page: PageId;
      scope: "tab" | "window" | "display";
      context: PageContext;
      camera?: { camera: string; mic: string };
      /** The system's sound is recorded in the file too (the Studio mixes it with the microphone). */
      systemAudio?: boolean;
    }
  /** Stops the recording; the video studio opens in Little Melon. */
  | { type: "capture.stop"; page: PageId }
  /** Chrome's Cast picker for the page's tab (casting the tab or the screen). */
  | { type: "capture.cast"; page: PageId }
  | { type: "import.list" }
  | { type: "import.run"; index: number; items: ImportItem[]; profile: string }
  /** What the Core read from another Chromium browser (import.chromiumRead), for the engine to write into the Space's profile. */
  | { type: "import.write"; profile: string; data: ImportWrite }
  /** Whether Melon is the default browser (answered by "browser.default"); making it one opens Windows' settings. */
  | { type: "browser.default" | "browser.makeDefault" }
  /** Chromium's own preferences behind Settings ▸ General (answered by "prefs.state"). */
  | { type: "prefs.get" }
  | { type: "prefs.set"; name: ChromePref | ChromePrivacyPref; value: boolean }
  | { type: "window.material"; material: Material };

/** What Chrome's autofill controllers say about a save offer (macOS AutofillPrompts.swift's details). */
export interface AutofillDetails {
  title?: string;
  body?: string;
  summary?: string;
  original?: string;
  footer?: string;
  holder?: string;
  expiry?: string;
  ok?: string;
  cancel?: string;
  requestName?: boolean;
  requestExpiry?: boolean;
}

export interface PageState {
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /** Playing sound now, and whether the person has muted the tab. */
  audible?: boolean;
  muted?: boolean;
  /** The page is using the camera, the microphone or capturing the screen now (macOS's TabInfo.isCapturing). */
  capturing?: { camera?: boolean; microphone?: boolean; screen?: boolean };
  /** A tab is being shared: the bar to show over this page (no `text` when nothing is). `shareHere` is empty on a
      page that can't take the share over. */
  tabShare?: { text?: string; stop?: string; shareHere?: string };
  /** The page is served over https. */
  secure?: boolean;
  /** Zoom in percent. */
  zoom?: number;
  /** What the site may do: camera, microphone, location, notifications, clipboard. */
  permissions?: Record<string, "ask" | "allow" | "block">;
  /** A data: URL, fetched by the native side so the shell UI never loads anything from the web itself. */
  favicon?: string;
  /** Loading progress, 0…1 (1 when done). */
  progress?: number;
  /** The link under the pointer ("" when none), for the bottom-left link pill. */
  hoverURL?: string;
  /** The page is in full screen (a video, requestFullscreen): it fills the window and the shell hides its chrome. */
  fullscreen?: boolean;
  /** What the page's media session plays (null once there is nothing to control), for the now-playing card. */
  media?: { playing: boolean; title: string; hasPrevious: boolean; hasNext: boolean; hasVideo: boolean; pip: boolean } | null;
}

/** A row of a page's Back or Forward list. */
/** One visited page for the account sync (`date`: epoch seconds). */
export interface SyncVisit {
  url: string;
  title: string;
  date: number;
  visits?: number;
}
/** One saved login (or a "never save" entry) for the account sync. */
export interface SyncLogin {
  origin: string;
  username: string;
  password: string;
  blocked: boolean;
}

export interface HistoryEntry {
  offset: number;
  url: string;
  title: string;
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
  /** The page the download started from. */
  source?: string;
  /** Finished, but the file is no longer where it was saved. */
  missing?: boolean;
  /** The file's thumbnail or icon, a data: URL (asked for with `download.act` "thumbnail"). */
  thumbnail?: string;
}

export type Event =
  /** The shell now speaks `language` (`value`: what was chosen, a code or "system"); every window reloads in it. */
  | { type: "app.relanguage"; value: string; language: string }
  | { type: "ready"; materials: Material[] }
  | ({ type: "page.state"; page: PageId } & Partial<PageState>)
  /** A page asked for another (a link opening a tab, window.open). */
  | { type: "page.open"; opener: PageId; url: string; background: boolean; split?: boolean }
  /** Little Melon's Open in Space menu chose a Space: the page's address opens there as a tab. */
  | { type: "peek.toSpace"; space: string; url: string }
  /** The browser opened a page by itself (a popup or a link, keeping its opener): the UI gives it a tab, and does not
   * create it. `opener` is empty when none is known. */
  /** `split`: put it in a split beside its opener (Little Melon's and Quick Ask's Open in Split View). */
  | { type: "page.adopted"; page: PageId; opener: string; url: string; background: boolean; split?: boolean; kept?: boolean }
  /** The page closed itself or its process is gone for good. */
  | { type: "page.closed"; page: PageId }
  | { type: "page.focused"; page: PageId }
  | ({ type: "download.state" } & DownloadState)
  | { type: "download.removed"; id: string }
  | { type: "download.thumbnail"; id: string; data: string }
  | { type: "extensions.list"; page: PageId; items: readonly { id: string; name: string; icon: string; enabled?: boolean; hasOptions?: boolean; hasSidePanel?: boolean; panelOpen?: boolean }[] }
  /** `newTab`: chosen with a middle click or Ctrl; `shift`: with Shift. */
  | { type: "menu.picked"; token: string; index: number; newTab?: boolean; shift?: boolean }
  /** Chrome offers to save (or update) a password the person just used; the password itself stays native. */
  | { type: "password.save"; page: PageId; site: string; username: string; update: boolean }
  /** `matches` and `active` (1-based) are -1 until the page has answered. */
  | { type: "find.result"; page: PageId; matches: number; active: number }
  | { type: "page.thumbnail"; page: PageId; image: string }
  | { type: "page.screenshot"; page: PageId; url: string }
  /** A recording started (the stop HUD is up) or ended. */
  | { type: "capture.recording"; on: boolean }
  | { type: "import.sources"; sources: ImportSource[] }
  | { type: "import.progress"; phase: "started" | "item" | "itemDone"; item?: ImportItem }
  /** The bookmarks Chrome's importer read (Firefox, a bookmarks file): the shell makes them a pinned folder. */
  | { type: "import.bookmarks"; items: readonly { url: string; title: string; path: readonly string[] }[] }
  | { type: "import.done"; ok: boolean; reason?: "locked" | "timeout"; counts?: Partial<Record<ImportItem, number>> }
  | { type: "browser.default"; isDefault: boolean; /** The browser links open in now, when it is not Melon. */ current?: string }
  /** Memory Saver (browser-wide) and search suggestions (every Space's profile), as Chromium has them. */
  | ({ type: "prefs.state"; safeBrowsingKey?: boolean } & Record<ChromePref, boolean> & Partial<Record<ChromePrivacyPref, boolean>>)
  | { type: "translate.result"; id: string; result?: unknown }
  | { type: "translate.language"; id: string; language: string; probability: number }
  | { type: "translate.translated"; id: string; segments?: readonly string[] }
  /** A page asks for a permission; `kinds` are Chrome's names, comma-separated. `page` is empty when it isn't known. */
  | { type: "permission.request"; id: string; page: PageId; origin: string; kinds: string; canAllowOnce?: boolean }
  /** The request is gone: the page left or the tab closed. */
  | { type: "permission.canceled"; id: string }
  | { type: "password.gone"; page: string }
  /** Install Page as App asks first: the app's name, start URL and largest icon (a data: URL). */
  /** A Favorite's or pinned tab that Memory Saver unloaded is about to show again. */
  | { type: "page.discarded"; page: PageId }
  /** What keeps a page loaded, in words (empty: nothing does). `asleep`: it is already unloaded. */
  | { type: "page.awake"; page: PageId; asked: "hibernate" | "why"; asleep: boolean; reasons: string[] }
  | { type: "webapp.prompt"; id: string; name: string; url: string; icon?: string }
  /** An extension is about to be installed (what it can do) or removed: nothing happens until the person answers. */
  | { type: "extension.confirm"; request: string; kind: "install" | "remove"; id: string; name?: string; icon?: string; warnings?: string[] }
  /** An extension couldn't be installed. */
  | { type: "extension.installed"; error?: string }
  | { type: "sync.history"; profile: string; items: readonly SyncVisit[] }
  | { type: "sync.passwords"; profile: string; items: readonly SyncLogin[] }
  | { type: "sync.extensions"; profile: string; items: readonly { id: string; name: string }[] }
  /** A page asked "Leave site?" on close and has not answered for four seconds. */
  | { type: "page.closeTimeout"; page: PageId; title: string }
  | { type: "page.dirty"; page: PageId; dirty: boolean }
  /** The folder chooser closed; `path` is empty when nothing was chosen. */
  | { type: "dialog.folder"; token: string; path: string }
  /** Chrome offers to save a card, an IBAN or an address (kind: card-save, iban-save, address-save, address-update). */
  | { type: "autofill.prompt"; id: string; page: PageId; kind: string; details: AutofillDetails }
  /** The offer is gone: the page left or the tab closed. */
  | { type: "autofill.canceled"; id: string }
  /** Whether Windows shows notifications for Melon at all. */
  | { type: "os.notifications"; off: boolean }
  /** The installed apps of a profile, for File ▸ Web Apps. */
  | { type: "webapp.list"; profile: string; apps: readonly { id: string; name: string; url: string }[] }
  /** The install's end: the new app's id, or an error, or `cancelled`. */
  | { type: "webapp.installed"; app?: string; error?: string; cancelled?: boolean }
  /** `reply` is absent when the Core could not be reached. */
  | { type: "core.result"; id: string; reply?: CoreReply }
  /** A key of the table (`keys.set`) or a fixed one ("switcherNext", "switcherPrevious", "ctrlUp"). `repeat` is a held key's
   * auto-repeat. "keyUp" says Ctrl, Shift or Alt was let go (`key` is its Windows key code). */
  | { type: "shortcut"; name: string; repeat?: boolean; key?: number }
  | { type: "history.recent"; profile: string; max: number; items: readonly { url: string; title: string; time: number }[] }
  /** An event of the Core's bus (remote status, askpass, approvals, pairing, cloud…), pushed as it happens. */
  | { type: "core.event"; event: string; payload?: unknown }
  /**
   * The Core process (macOS CoreProcess.Status): starting, ready, restarting after a crash (`attempt`, `delay` in
   * seconds), or given up (`message`: too many crashes in a row, or it can't be found).
   */
  | { type: "core.status"; state: "starting" | "ready" | "restarting" | "failed"; attempt?: number; delay?: number; message?: string }
  /** Melon quit unexpectedly last time (a crash dump from the previous run), and a report can be sent. */
  | { type: "app.crashed"; id: string; process: string; message: string; stack?: string }
  /** The browser's UI thread did not answer for `seconds` (the hang watchdog); `frames` are "module+0xoffset" lines, innermost first. */
  | { type: "app.hang"; seconds: number; frames: string[] }
  /** The command line Melon started with (after the program), for the `--melon-*` launch hooks. */
  | { type: "launch"; args: readonly string[] }
  | {
      type: "window.state";
      width: number;
      height: number;
      maximized: boolean;
      active: boolean;
      fullscreen?: boolean;
      /** The OS the shell runs on: the window's buttons are drawn like its desktop's. */
      platform?: "windows" | "linux";
      /** Linux: where the desktop puts the window buttons, "left|right" with minimize, maximize, close (GNOME button-layout, KDE). */
      buttons?: string;
      /** The window's top-left and its monitor's bounds, in screen DIPs. */
      x?: number;
      y?: number;
      monitorX?: number;
      monitorY?: number;
      monitorWidth?: number;
      monitorHeight?: number;
      /** Who blurs the desktop behind a Glass window: the system, or the shell UI itself with the wallpaper (a virtual GPU can't). */
      backdrop?: "system" | "wallpaper";
      /** Whether the system blurs what is behind the translucent window (acrylic, KWin). False: it is see-through only. */
      blur?: boolean;
      /** Windows' "Transparency effects" setting: off means the UI draws its opaque Flat look (never a simulated blur). */
      transparency?: boolean;
    }
  /** The wallpaper on the window's monitor, shrunk and cropped to its aspect, as a data: URL (when `backdrop` is "wallpaper"). */
  | { type: "window.backdrop"; image: string }
  /** A page's Back and Forward lists, nearest first. */
  | { type: "page.history"; page: PageId; back: HistoryEntry[]; forward: HistoryEntry[] }
  /** A page's whole Back/Forward list (at most 50 entries) and where it is in it, kept with its tab. */
  | { type: "page.session"; page: PageId; entries: SessionEntry[]; index: number }
  /** Addresses from other apps (Melon is the default browser) or a second start of the program. */
  /** `launch`: the addresses Melon was started with (they open as tabs, not in Little Melon). */
  | { type: "app.open"; urls: readonly string[]; launch?: boolean };

export interface SessionEntry {
  url: string;
  title: string;
}

export interface Host {
  send(command: Command): void;
  /** Returns the function that stops listening. */
  listen(listener: (event: Event) => void): () => void;
}

/** The Chromium preferences Settings shows: Memory Saver unloads tabs left alone; search suggestions as you type. */
export type ChromePref = "memorySaver" | "searchSuggestions";
/** The engine's Privacy switches (Cast, Widevine); left out of prefs.state when this build lacks them. */
export type ChromePrivacyPref = "cast" | "widevine";

/**
 * One row of a native menu: a command, a check item (`checked` set), a submenu (`submenu`), or a separator.
 * `accelerator` is the key shown at the row's end ("Ctrl+T"); `icon` a PNG data: URL; `destructive` a row that removes
 * something (macOS draws it red).
 */
export type MenuItem =
  | {
      label: string;
      disabled?: boolean;
      checked?: boolean;
      accelerator?: string;
      icon?: string;
      destructive?: boolean;
      submenu?: readonly MenuItem[];
    }
  | { separator: true };

/** The Edit menu's rows; "find" opens a terminal's own find bar. */
export type EditAction = "undo" | "redo" | "cut" | "copy" | "paste" | "pasteAndMatchStyle" | "selectAll" | "find";

/** A key Melon takes: a Windows virtual-key code with its modifiers, and who has it first. */
export interface KeyBinding {
  id: string;
  key: number;
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
  priority: "melon" | "website" | "both";
  /** Not while a terminal has the keyboard (its Ctrl keys are the shell's). */
  notInTerminal?: boolean;
}

/** What an import brings; `spaces` is Arc's sidebar (read by the Core, never sent to Chrome's importer). */
export type ImportItem = "favorites" | "history" | "passwords" | "cookies" | "extensions" | "search" | "autofill" | "spaces";

/** A browser profile Chrome's importer can read. */
export interface ImportSource {
  index: number;
  name: string;
  profile: string;
  kind: "edge" | "firefox" | "ie" | "safari" | "file" | "other" | "arc" | "chromium" | "passwords";
  items: ImportItem[];
}

/** Bookmarks, history and logins the Core read from a Chromium-family browser, for the engine's profile writer. */
export interface ImportWrite {
  name: string;
  history?: { url: string; title: string; visits: number; typed: number; last: number }[];
  passwords?: { origin: string; action: string; usernameElement: string; username: string; passwordElement: string; password: string; realm: string }[];
  /** `host` has a leading dot for a cookie its whole domain gets; `expires` is Unix ms, 0 for the session. */
  cookies?: { host: string; path: string; name: string; value: string; secure: boolean; httpOnly: boolean; expires: number; sameSite: "unspecified" | "none" | "lax" | "strict" }[];
}
