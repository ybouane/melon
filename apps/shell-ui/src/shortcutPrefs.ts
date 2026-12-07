import type { Combo, Priority } from "./shortcuts.js";

/**
 * The person's changes to the shortcut table (Settings ▸ Shortcuts, as macOS's Shortcuts.shared overrides): new keys
 * for a command (an empty list removes its shortcut) and who wins when a website uses them. Kept in localStorage;
 * shortcuts.ts reads them, and the menus send the table again when they change.
 */
interface Prefs {
  keys: Record<string, Combo[]>;
  priority: Record<string, Priority>;
}

const KEY = "melon.shortcuts";
const listeners = new Set<() => void>();

function load(): Prefs {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Prefs>;
    return { keys: raw.keys ?? {}, priority: raw.priority ?? {} };
  } catch {
    return { keys: {}, priority: {} };
  }
}
let prefs = load();

function save(next: Prefs) {
  prefs = next;
  localStorage.setItem(KEY, JSON.stringify(next));
  for (const f of listeners) f();
}

export const customKeys = (id: string): Combo[] | undefined => prefs.keys[id];
export const customPriority = (id: string): Priority | undefined => prefs.priority[id];
export const isCustomized = (id: string) => id in prefs.keys || id in prefs.priority;

/** New keys for a command; `[]` removes its shortcut, `undefined` puts the default back. */
export function setCustomKeys(id: string, keys: Combo[] | undefined) {
  const next = { ...prefs.keys };
  if (keys) next[id] = keys;
  else delete next[id];
  save({ ...prefs, keys: next });
}
export function setCustomPriority(id: string, p: Priority | undefined) {
  const next = { ...prefs.priority };
  if (p) next[id] = p;
  else delete next[id];
  save({ ...prefs, priority: next });
}
export function resetShortcut(id: string) {
  const keys = { ...prefs.keys };
  const priority = { ...prefs.priority };
  delete keys[id];
  delete priority[id];
  save({ keys, priority });
}
export const resetAllShortcuts = () => save({ keys: {}, priority: {} });

export function onShortcutsChange(f: () => void): () => void {
  listeners.add(f);
  return () => listeners.delete(f);
}
