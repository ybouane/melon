import type { Command, MenuItem } from "@melon/bridge";

/** A row of a context menu: what it says and what it does; `null` is a separator. */
export type MenuEntry = { label: string; run(): void; disabled?: boolean } | null;

const waiting = new Map<string, MenuEntry[]>();

/** Asks Windows to show the menu where the pointer is; only a chosen entry runs. */
export function showMenu(send: (c: Command) => void, at: { clientX: number; clientY: number }, entries: MenuEntry[]) {
  const token = crypto.randomUUID();
  waiting.clear();
  waiting.set(token, entries);
  const items: MenuItem[] = entries.map((e) => (e ? { label: e.label, disabled: e.disabled } : { separator: true }));
  send({ type: "menu.show", token, x: Math.round(at.clientX), y: Math.round(at.clientY), items });
}

export function picked(token: string, index: number) {
  const entry = waiting.get(token)?.[index];
  waiting.delete(token);
  entry?.run();
}
