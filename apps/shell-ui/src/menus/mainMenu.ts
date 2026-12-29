import type { MenuEntry } from "../menu.js";
import { keysFor } from "../shortcuts.js";
import { canRun, runCommand, type CommandContext } from "./commands.js";
import { onLinux } from "../os";
import { t } from "@melon/i18n";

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
    row(t("About Melon"), "about"),
    ...(state.canUpdate ? [row(t("Check for Updates…"), "checkUpdates")] : []),
    null,
    row(t("Settings…"), "settings"),
    row(t("Passwords…"), "passwords"),
    null,
    {
      label: t("Warn Before Quitting ({value})", { value: keysFor("quit") ?? "" }),
      checked: state.warnBeforeQuitting,
      run: () => state.setWarnBeforeQuitting(!state.warnBeforeQuitting),
    },
    // A click quits at once; the key is held when the warning is on (QuitConfirm).
    { label: t("Quit Melon"), keys: keysFor("quit"), run: () => ctx.command({ type: "app.quit" }) },
  ];

  const file: MenuEntry[] = [
    row(t("New Tab"), "newTab"),
    row(t("New Window"), "newWindow"),
    row(t("New Private Window"), "newPrivateWindow"),
    row(t("New Space"), "newSpace"),
    null,
    row(t("Open Location…"), "openLocation"),
    row(t("Open File…"), "openFile"),
    null,
    row(t("Save"), "save"),
    null,
    row(t("Import From Browser…"), "importBrowser"),
    null,
    row(t("Install Page as App…"), "installApp"),
    {
      label: t("Web Apps"),
      submenu: state.webApps.length
        ? state.webApps.map((app): MenuEntry => ({
            label: app.name,
            submenu: [
              { label: t("Open"), run: () => ctx.openTab(app.url, "tab") },
              { label: t("Uninstall"), run: () => state.uninstallWebApp(app.id) },
            ],
          }))
        : [{ label: t("No apps installed in this Space"), disabled: true }],
    },
    null,
    row(t("Print…"), "print"),
    null,
    row(t("Reopen Closed Tab"), "reopenTab"),
    row(t("Pin or Unpin Tab"), "pinTab"),
    row(t("Close Tab"), "closeTab"),
    row(t("Close Window"), "closeWindow"),
  ];

  const editMenu: MenuEntry[] = [
    edit(t("Undo"), "undo", "Ctrl+Z"),
    edit(t("Redo"), "redo", "Ctrl+Y"),
    null,
    edit(t("Cut"), "cut", "Ctrl+X"),
    edit(t("Copy"), "copy", "Ctrl+C"),
    edit(t("Paste"), "paste", "Ctrl+V"),
    edit(t("Paste and Match Style"), "pasteAndMatchStyle", "Ctrl+Shift+V"),
    edit(t("Select All"), "selectAll", "Ctrl+A"),
    null,
    {
      label: t("Find"),
      submenu: [row(t("Find…"), "find"), row(t("Find Next"), "findNext"), row(t("Find Previous"), "findPrevious")],
    },
  ];

  const view: MenuEntry[] = [
    row(t("Reload Page"), "reload"),
    row(t("Force Reload"), "forceReload"),
    row(t("Stop"), "stop"),
    null,
    row(t("Actual Size"), "zoomReset"),
    row(t("Zoom In"), "zoomIn"),
    row(t("Zoom Out"), "zoomOut"),
    null,
    row(t("Reader Mode"), "readerMode"),
    row(t("Translate Page"), "translatePage"),
    row(t("Toggle Sidebar"), "toggleSidebar"),
    row(t("Toggle Split View"), "toggleSplit"),
    row(t("Enter Full Screen"), "fullScreen"),
    null,
    row(t("Take Screenshot…"), "screenshot"),
  ];

  const develop: MenuEntry[] = [
    row(t("Toggle Developer Tools"), "devTools"),
    row(t("View Source"), "viewSource"),
    null,
    row(t("Experimental Features (chrome://flags)"), "flags"),
    null,
    { label: t("Inspect Element — right-click any page (opens DevTools)"), disabled: true },
  ];

  const history: MenuEntry[] = [
    row(t("Back"), "back"),
    row(t("Forward"), "forward"),
    row(t("Home"), "home"),
    null,
    row(t("Show All History"), "history"),
    row(t("Archived Tabs…"), "archive"),
    { label: t("Clear History…"), run: state.clearHistory },
    null,
    ...(state.history.length
      ? state.history.map((h): MenuEntry => ({ label: h.title || h.url, run: () => ctx.openTab(h.url, "tab") }))
      : [{ label: t("No history yet"), disabled: true }]),
  ];

  const numbered = (prefix: "tab" | "space", noun: string): MenuEntry[] =>
    Array.from({ length: 9 }, (_, i) => {
      const n = i + 1;
      return row(n === 9 ? t("Last {noun}", { noun }) : `${noun} ${n}`, `${prefix}${n}`);
    });

  const windowMenu: MenuEntry[] = [
    row(t("Minimize"), "minimize"),
    row(t("Zoom"), "zoomWindow"),
    null,
    row(t("Show Next Tab"), "nextTab"),
    row(t("Show Previous Tab"), "previousTab"),
    null,
    row(t("Next Space"), "nextSpace"),
    row(t("Previous Space"), "previousSpace"),
    { label: t("Go to Space"), submenu: numbered("space", t("Space")) },
    null,
    row(t("Task Manager"), "taskManager"),
    // macOS has Bring All to Front here, then the Go to Tab rows (AccessibilityMenu).
    null,
    { label: t("Go to Tab"), submenu: numbered("tab", "Tab") },
    row(t("Move Tab Up"), "moveTabUp"),
    row(t("Move Tab Down"), "moveTabDown"),
  ];

  const help: MenuEntry[] = [
    row(t("Keyboard Shortcuts"), "help"),
    null,
    ...(state.canSendFeedback
      ? [
          { label: t("Report a Problem…"), run: () => state.reportProblem?.("bug") },
          { label: t("Request a Feature…"), run: () => state.reportProblem?.("feature") },
        ]
      : []),
    { label: onLinux ? t("Show Logs in File Manager") : t("Show Logs in Explorer"), disabled: !state.showLogs, run: state.showLogs },
  ];

  return [
    { label: "Melon", submenu: melon },
    { label: t("File"), submenu: file },
    { label: t("Edit"), submenu: editMenu },
    { label: t("View"), submenu: view },
    { label: t("Develop"), submenu: develop },
    { label: t("History"), submenu: history },
    { label: t("Window"), submenu: windowMenu },
    { label: t("Help"), submenu: help },
  ];
}
