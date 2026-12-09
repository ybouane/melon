import type { MenuEntry } from "../menu.js";
import { keysFor } from "../shortcuts.js";
import { canRun, runCommand, type CommandContext } from "./commands.js";
import { onLinux } from "../os";

/**
 * macOS's menu bar (AppDelegate.installMenu, macos/Sources/Melon/AppDelegate.swift:198-341, with
 * AccessibilityMenu.install's rows and MenuValidation's enable rules), as the burger menu's submenus: Melon, File,
 * Edit, View, Develop, History, Window, Help, row for row. Keys are the Windows ones of the shortcut table. Rows that
 * only make sense on a Mac (Hide Melon, Hide Others, Show All, Bring All to Front) are left out.
 */
export interface MainMenuState {
  /** The History tail: the last pages visited, newest first (AppDelegate.menuNeedsUpdate). */
  history: readonly { url: string; title: string }[];
  /** File ▸ Web Apps: the Space's installed apps (WebAppsController.menuNeedsUpdate). */
  webApps: readonly { id: string; name: string; url: string }[];
  uninstallWebApp(id: string): void;
  /** Settings ▸ General "Warn Before Quitting". */
  warnBeforeQuitting: boolean;
  setWarnBeforeQuitting(on: boolean): void;
  /** An update can be looked for (Updater.isAvailable). */
  canUpdate: boolean;
  /** Report a Problem / Request a Feature can be sent (Diagnostics.canSend). */
  canSendFeedback: boolean;
  reportProblem?(kind: "bug" | "feature"): void;
  showLogs?(): void;
  clearHistory(): void;
  /** Edit rows: what the focused page or field does with them. */
  edit(action: "undo" | "redo" | "cut" | "copy" | "paste" | "pasteAndMatchStyle" | "selectAll"): void;
}

export function mainMenu(ctx: CommandContext, state: MainMenuState): MenuEntry[] {
  /** A row that runs a command of the table, showing its key and greyed out when it would do nothing. */
  const row = (label: string, id: string, extra: Partial<NonNullable<MenuEntry>> = {}): MenuEntry => ({
    label,
    keys: keysFor(id),
    disabled: !canRun(id, ctx),
    run: () => runCommand(id, ctx),
    ...extra,
  });
  const edit = (label: string, action: Parameters<MainMenuState["edit"]>[0], keys: string): MenuEntry => ({
    label,
    keys,
    run: () => state.edit(action),
  });

  const melon: MenuEntry[] = [
    row("About Melon", "about"),
    ...(state.canUpdate ? [row("Check for Updates…", "checkUpdates")] : []),
    null,
    row("Settings…", "settings"),
    row("Passwords…", "passwords"),
    null,
    {
      label: `Warn Before Quitting (${keysFor("quit")})`,
      checked: state.warnBeforeQuitting,
      run: () => state.setWarnBeforeQuitting(!state.warnBeforeQuitting),
    },
    // A click quits at once; the key is held when the warning is on (QuitConfirm).
    { label: "Quit Melon", keys: keysFor("quit"), run: () => ctx.command({ type: "app.quit" }) },
  ];

  const file: MenuEntry[] = [
    row("New Tab", "newTab"),
    row("New Window", "newWindow"),
    row("New Private Window", "newPrivateWindow"),
    row("New Space", "newSpace"),
    null,
    row("Open Location…", "openLocation"),
    row("Open File…", "openFile"),
    null,
    row("Save", "save"),
    null,
    row("Import From Browser…", "importBrowser"),
    null,
    row("Install Page as App…", "installApp"),
    {
      label: "Web Apps",
      submenu: state.webApps.length
        ? state.webApps.map((app): MenuEntry => ({
            label: app.name,
            submenu: [
              { label: "Open", run: () => ctx.openTab(app.url, "tab") },
              { label: "Uninstall", run: () => state.uninstallWebApp(app.id) },
            ],
          }))
        : [{ label: "No apps installed in this Space", disabled: true }],
    },
    null,
    row("Print…", "print"),
    null,
    row("Reopen Closed Tab", "reopenTab"),
    row("Pin or Unpin Tab", "pinTab"),
    row("Close Tab", "closeTab"),
    row("Close Window", "closeWindow"),
  ];

  const editMenu: MenuEntry[] = [
    edit("Undo", "undo", "Ctrl+Z"),
    edit("Redo", "redo", "Ctrl+Y"),
    null,
    edit("Cut", "cut", "Ctrl+X"),
    edit("Copy", "copy", "Ctrl+C"),
    edit("Paste", "paste", "Ctrl+V"),
    edit("Paste and Match Style", "pasteAndMatchStyle", "Ctrl+Shift+V"),
    edit("Select All", "selectAll", "Ctrl+A"),
    null,
    {
      label: "Find",
      submenu: [row("Find…", "find"), row("Find Next", "findNext"), row("Find Previous", "findPrevious")],
    },
  ];

  const view: MenuEntry[] = [
    row("Reload Page", "reload"),
    row("Force Reload", "forceReload"),
    row("Stop", "stop"),
    null,
    row("Actual Size", "zoomReset"),
    row("Zoom In", "zoomIn"),
    row("Zoom Out", "zoomOut"),
    null,
    row("Reader Mode", "readerMode"),
    row("Translate Page", "translatePage"),
    row("Toggle Sidebar", "toggleSidebar"),
    row("Toggle Split View", "toggleSplit"),
    row("Enter Full Screen", "fullScreen"),
    null,
    row("Take Screenshot…", "screenshot"),
  ];

  const develop: MenuEntry[] = [
    row("Toggle Developer Tools", "devTools"),
    row("View Source", "viewSource"),
    null,
    row("Experimental Features (chrome://flags)", "flags"),
    null,
    { label: "Inspect Element — right-click any page (opens DevTools)", disabled: true },
  ];

  const history: MenuEntry[] = [
    row("Back", "back"),
    row("Forward", "forward"),
    row("Home", "home"),
    null,
    row("Show All History", "history"),
    row("Archived Tabs…", "archive"),
    { label: "Clear History…", run: state.clearHistory },
    null,
    ...(state.history.length
      ? state.history.map((h): MenuEntry => ({ label: h.title || h.url, run: () => ctx.openTab(h.url, "tab") }))
      : [{ label: "No history yet", disabled: true }]),
  ];

  const numbered = (prefix: "tab" | "space", noun: string): MenuEntry[] =>
    Array.from({ length: 9 }, (_, i) => {
      const n = i + 1;
      return row(n === 9 ? `Last ${noun}` : `${noun} ${n}`, `${prefix}${n}`);
    });

  const windowMenu: MenuEntry[] = [
    row("Minimize", "minimize"),
    row("Zoom", "zoomWindow"),
    null,
    row("Show Next Tab", "nextTab"),
    row("Show Previous Tab", "previousTab"),
    null,
    row("Next Space", "nextSpace"),
    row("Previous Space", "previousSpace"),
    { label: "Go to Space", submenu: numbered("space", "Space") },
    null,
    row("Task Manager", "taskManager"),
    // macOS has Bring All to Front here, then the Go to Tab rows (AccessibilityMenu).
    null,
    { label: "Go to Tab", submenu: numbered("tab", "Tab") },
    row("Move Tab Up", "moveTabUp"),
    row("Move Tab Down", "moveTabDown"),
  ];

  const help: MenuEntry[] = [
    row("Keyboard Shortcuts", "help"),
    null,
    ...(state.canSendFeedback
      ? [
          { label: "Report a Problem…", run: () => state.reportProblem?.("bug") },
          { label: "Request a Feature…", run: () => state.reportProblem?.("feature") },
        ]
      : []),
    { label: `Show Logs in ${onLinux ? "File Manager" : "Explorer"}`, disabled: !state.showLogs, run: state.showLogs },
  ];

  return [
    { label: "Melon", submenu: melon },
    { label: "File", submenu: file },
    { label: "Edit", submenu: editMenu },
    { label: "View", submenu: view },
    { label: "Develop", submenu: develop },
    { label: "History", submenu: history },
    { label: "Window", submenu: windowMenu },
    { label: "Help", submenu: help },
  ];
}
