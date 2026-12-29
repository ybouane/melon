import type { KeyBinding } from "@melon/bridge";
import { onLinux } from "./os.js";
import { customKeys, customPriority } from "./shortcutPrefs.js";
import { t } from "@melon/i18n";

/**
 * Melon's keyboard shortcuts: the macOS table (macos/Sources/Melon/Browser/Shortcuts.swift:137-195, same ids, titles,
 * groups and website priority) with the Windows keys of docs/WINDOWS-PARITY.md §8.0. The first key of a command is
 * the one menus show; the others work too. Keys run through `keys.set` while a page has the keyboard (the native side
 * matches them before or after the page, by priority) and through `matchKey` while the shell UI has it.
 */

/** A key: a Windows virtual-key code (KeyboardEvent.keyCode) and its modifiers. */
export interface Combo {
  key: number;
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
}

/** Who has a key first when a page uses it too (Settings ▸ Shortcuts): Prefer Melon, Prefer Websites, Use Both. */
export type Priority = KeyBinding["priority"];

export interface Shortcut {
  id: string;
  title: string;
  group: "Tabs" | "Windows" | "Spaces" | "Page" | "View" | "Melon" | "History" | "Developer" | "Help";
  keys: Combo[];
  priority: Priority;
}

export const VK = {
  Tab: 9,
  Enter: 13,
  Esc: 27,
  PgUp: 33,
  PgDn: 34,
  End: 35,
  Home: 36,
  Left: 37,
  Up: 38,
  Right: 39,
  Down: 40,
  Numpad0: 96,
  Add: 107,
  Subtract: 109,
  F1: 112,
  F3: 114,
  F5: 116,
  F6: 117,
  F10: 121,
  F11: 122,
  F12: 123,
  Plus: 187,
  Comma: 188,
  Minus: 189,
  Period: 190,
  Slash: 191,
  BracketLeft: 219,
  Backslash: 220,
  BracketRight: 221,
} as const;

const letter = (c: string) => c.toUpperCase().charCodeAt(0);
const digit = (n: number) => 48 + n;
const ctrl = (key: number, more: Omit<Combo, "key" | "ctrl"> = {}): Combo => ({ key, ctrl: true, ...more });

const list: Shortcut[] = [
  { id: "newTab", title: t("New Tab"), group: "Tabs", keys: [ctrl(letter("t")), ctrl(letter("k"))], priority: "melon" },
  { id: "reopenTab", title: t("Reopen Closed Tab"), group: "Tabs", keys: [ctrl(letter("t"), { shift: true })], priority: "melon" },
  { id: "closeTab", title: t("Close Tab"), group: "Tabs", keys: [ctrl(letter("w"))], priority: "melon" },
  { id: "pinTab", title: t("Pin or Unpin Tab"), group: "Tabs", keys: [ctrl(letter("d"))], priority: "website" },
  { id: "nextTab", title: t("Next Tab"), group: "Tabs", keys: [ctrl(VK.Down, { alt: true }), ctrl(VK.PgDn)], priority: "melon" },
  { id: "previousTab", title: t("Previous Tab"), group: "Tabs", keys: [ctrl(VK.Up, { alt: true }), ctrl(VK.PgUp)], priority: "melon" },
  { id: "nextTabAlt", title: t("Next Tab (Alternate)"), group: "Tabs", keys: [ctrl(VK.BracketRight, { shift: true })], priority: "melon" },
  { id: "previousTabAlt", title: t("Previous Tab (Alternate)"), group: "Tabs", keys: [ctrl(VK.BracketLeft, { shift: true })], priority: "melon" },
  { id: "moveTabUp", title: t("Move Tab Up"), group: "Tabs", keys: [ctrl(VK.PgUp, { shift: true })], priority: "melon" },
  { id: "moveTabDown", title: t("Move Tab Down"), group: "Tabs", keys: [ctrl(VK.PgDn, { shift: true })], priority: "melon" },
  { id: "openLocation", title: t("Open Location"), group: "Tabs", keys: [ctrl(letter("l")), { key: letter("d"), alt: true }, { key: VK.F6 }], priority: "melon" },
  { id: "openClipboard", title: t("Open Clipboard URL or Search"), group: "Tabs", keys: [ctrl(letter("v"), { alt: true })], priority: "melon" },
  { id: "copyURL", title: t("Copy URL"), group: "Tabs", keys: [ctrl(letter("c"), { shift: true })], priority: "melon" },
  { id: "newWindow", title: t("New Window"), group: "Windows", keys: [ctrl(letter("n"))], priority: "melon" },
  { id: "newPrivateWindow", title: t("New Private Window"), group: "Windows", keys: [ctrl(letter("n"), { shift: true })], priority: "melon" },
  { id: "blankWindow", title: t("New Blank Window"), group: "Windows", keys: [ctrl(letter("n"), { alt: true, shift: true })], priority: "melon" },
  { id: "taskManager", title: t("Task Manager"), group: "Windows", keys: [{ key: VK.Esc, shift: true }], priority: "melon" },
  { id: "closeWindow", title: t("Close Window"), group: "Windows", keys: [ctrl(letter("w"), { shift: true })], priority: "melon" },
  { id: "fullScreen", title: t("Enter Full Screen"), group: "Windows", keys: [{ key: VK.F11 }], priority: "melon" },
  { id: "newSpace", title: t("New Space"), group: "Spaces", keys: [ctrl(letter("n"), { alt: true })], priority: "melon" },
  { id: "nextSpace", title: t("Next Space"), group: "Spaces", keys: [ctrl(VK.Right, { alt: true })], priority: "melon" },
  { id: "previousSpace", title: t("Previous Space"), group: "Spaces", keys: [ctrl(VK.Left, { alt: true })], priority: "melon" },
  { id: "back", title: t("Back"), group: "Page", keys: [{ key: VK.Left, alt: true }], priority: "website" },
  { id: "forward", title: t("Forward"), group: "Page", keys: [{ key: VK.Right, alt: true }], priority: "website" },
  { id: "backAlt", title: t("Back (Alternate)"), group: "Page", keys: [ctrl(VK.BracketLeft)], priority: "website" },
  { id: "forwardAlt", title: t("Forward (Alternate)"), group: "Page", keys: [ctrl(VK.BracketRight)], priority: "website" },
  { id: "reload", title: t("Reload Page"), group: "Page", keys: [ctrl(letter("r")), { key: VK.F5 }], priority: "melon" },
  { id: "forceReload", title: t("Force Reload"), group: "Page", keys: [ctrl(letter("r"), { shift: true }), ctrl(VK.F5), { key: VK.F5, shift: true }], priority: "melon" },
  { id: "stop", title: t("Stop"), group: "Page", keys: [{ key: VK.Esc }], priority: "website" },
  { id: "find", title: t("Find…"), group: "Page", keys: [ctrl(letter("f"))], priority: "website" },
  { id: "findNext", title: t("Find Next"), group: "Page", keys: [ctrl(letter("g")), { key: VK.F3 }], priority: "website" },
  { id: "findPrevious", title: t("Find Previous"), group: "Page", keys: [ctrl(letter("g"), { shift: true }), { key: VK.F3, shift: true }], priority: "website" },
  { id: "print", title: t("Print…"), group: "Page", keys: [ctrl(letter("p"))], priority: "website" },
  // The editor saves its own file; a web page keeps Ctrl+S (macOS: "save" runs only in the editor, else the page has it).
  { id: "save", title: t("Save"), group: "Page", keys: [ctrl(letter("s"))], priority: "website" },
  { id: "openFile", title: t("Open File…"), group: "Page", keys: [ctrl(letter("o"))], priority: "website" },
  { id: "zoomReset", title: t("Actual Size"), group: "Page", keys: [ctrl(digit(0)), ctrl(VK.Numpad0)], priority: "website" },
  { id: "zoomIn", title: t("Zoom In"), group: "Page", keys: [ctrl(VK.Plus), ctrl(VK.Plus, { shift: true }), ctrl(VK.Add)], priority: "website" },
  { id: "zoomOut", title: t("Zoom Out"), group: "Page", keys: [ctrl(VK.Minus), ctrl(VK.Subtract)], priority: "website" },
  { id: "readerMode", title: t("Reader Mode"), group: "Page", keys: [ctrl(letter("r"), { alt: true })], priority: "melon" },
  // The Mac's ⌥⌘T; Linux desktops take Ctrl+Alt+T for a terminal.
  { id: "translatePage", title: t("Translate Page"), group: "Page", keys: [ctrl(letter("t"), onLinux ? { alt: true, shift: true } : { alt: true })], priority: "melon" },
  { id: "toggleSidebar", title: t("Toggle Sidebar"), group: "View", keys: [ctrl(VK.Slash)], priority: "both" },
  { id: "toggleSplit", title: t("Toggle Split View"), group: "View", keys: [ctrl(VK.Backslash)], priority: "website" },
  { id: "addSplit", title: t("Add Split View"), group: "View", keys: [ctrl(VK.Plus, { alt: true })], priority: "melon" },
  { id: "screenshot", title: t("Take Screenshot"), group: "View", keys: [ctrl(letter("s"), { shift: true })], priority: "melon" },
  { id: "settings", title: t("Settings…"), group: "Melon", keys: [ctrl(VK.Comma)], priority: "melon" },
  { id: "quit", title: t("Quit Melon"), group: "Melon", keys: [ctrl(letter("q"), { shift: true })], priority: "melon" },
  { id: "home", title: t("Home"), group: "History", keys: [{ key: VK.Home, alt: true }], priority: "melon" },
  { id: "history", title: t("Show All History"), group: "History", keys: [ctrl(letter("h"))], priority: "melon" },
  { id: "devTools", title: t("Toggle Developer Tools"), group: "Developer", keys: [{ key: VK.F12 }, ctrl(letter("i"), { shift: true })], priority: "melon" },
  { id: "viewSource", title: t("View Source"), group: "Developer", keys: [ctrl(letter("u"))], priority: "melon" },
  // Help ▸ Keyboard Shortcuts (⌘? on macOS, a menu key rather than a Shortcuts row there).
  { id: "help", title: t("Keyboard Shortcuts"), group: "Help", keys: [{ key: VK.F1 }, ctrl(VK.Slash, { shift: true })], priority: "melon" },
  // The main menu (the burger button), as Alt+F / F10 open Chrome's.
  { id: "mainMenu", title: t("Main Menu"), group: "Melon", keys: [{ key: letter("f"), alt: true }, { key: VK.F10 }], priority: "melon" },
];
for (let n = 1; n <= 9; n++) {
  list.push({ id: `tab${n}`, title: n === 9 ? t("Go to Last Tab") : t("Go to Tab {n}", { n }), group: "Tabs", keys: [ctrl(digit(n))], priority: "melon" });
}
for (let n = 1; n <= 9; n++) {
  list.push({ id: `space${n}`, title: n === 9 ? t("Go to Last Space") : t("Go to Space {n}", { n }), group: "Spaces", keys: [{ key: digit(n), alt: true }], priority: "melon" });
}

export const SHORTCUTS: readonly Shortcut[] = list;

export const shortcut = (id: string) => SHORTCUTS.find((s) => s.id === id);

/** A command's keys and website priority with the person's changes (Settings ▸ Shortcuts) applied. */
export const effectiveKeys = (s: Shortcut): Combo[] => customKeys(s.id) ?? s.keys;
export const effectivePriority = (s: Shortcut): Priority => customPriority(s.id) ?? s.priority;

const NAMES: Record<number, string> = {
  [VK.Tab]: "Tab",
  [VK.Enter]: "Enter",
  [VK.Esc]: "Esc",
  [VK.PgUp]: "PgUp",
  [VK.PgDn]: "PgDn",
  [VK.End]: "End",
  [VK.Home]: "Home",
  [VK.Left]: "Left",
  [VK.Up]: "Up",
  [VK.Right]: "Right",
  [VK.Down]: "Down",
  [VK.Numpad0]: "Num 0",
  [VK.Add]: "Num +",
  [VK.Subtract]: "Num -",
  [VK.Plus]: "=",
  [VK.Comma]: ",",
  [VK.Minus]: "-",
  [VK.Period]: ".",
  [VK.Slash]: "/",
  [VK.BracketLeft]: "[",
  [VK.Backslash]: "\\",
  [VK.BracketRight]: "]",
};

/** How Windows writes a key: "Ctrl+Shift+T", "Alt+Left", "F11". */
export function keyLabel(c: Combo): string {
  let name = NAMES[c.key];
  if (!name) name = c.key >= 112 && c.key <= 135 ? `F${c.key - 111}` : String.fromCharCode(c.key);
  // Ctrl+Shift+= reads as Ctrl++, and Ctrl+Shift+/ as Ctrl+?, as Windows labels them.
  if (c.shift && c.key === VK.Plus) return `${c.ctrl ? "Ctrl+" : ""}${c.alt ? "Alt+" : ""}+`;
  return [c.ctrl && "Ctrl", c.alt && "Alt", c.shift && "Shift", name].filter(Boolean).join("+");
}

/** The key a menu row shows for a command, if it has one. */
export const keysFor = (id: string) => {
  const s = shortcut(id);
  const k = s && effectiveKeys(s)[0];
  return k ? keyLabel(k) : undefined;
};

/** A button's tooltip with the key that does the same: "Hide sidebar (Ctrl+/)". */
export const withKeys = (title: string, id: string) => {
  const k = keysFor(id);
  return k ? `${title} (${k})` : title;
};

/** The table as the native side takes it. A terminal keeps its own Ctrl keys, except the ones that open tabs. */
export function bindings(extra: readonly KeyBinding[] = []): KeyBinding[] {
  const out: KeyBinding[] = [...extra];
  for (const s of SHORTCUTS) {
    for (const k of effectiveKeys(s)) {
      out.push({
        id: s.id,
        key: k.key,
        ...(k.ctrl ? { ctrl: true } : {}),
        ...(k.shift ? { shift: true } : {}),
        ...(k.alt ? { alt: true } : {}),
        priority: effectivePriority(s),
        ...(k.ctrl && !k.alt && k.key !== letter("t") ? { notInTerminal: true } : {}),
      });
    }
  }
  return out;
}

/** The command a key runs while the shell UI itself has the keyboard. */
export function matchKey(e: KeyboardEvent): Shortcut | undefined {
  return SHORTCUTS.find((s) =>
    effectiveKeys(s).some((k) => k.key === e.keyCode && !!k.ctrl === e.ctrlKey && !!k.shift === e.shiftKey && !!k.alt === e.altKey),
  );
}
