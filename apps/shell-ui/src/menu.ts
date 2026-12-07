import type { Command, MenuItem } from "@melon/bridge";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Icon, type IconName } from "./icons.js";

/**
 * A row of a native menu: what it says and what it does; `null` is a separator. A row with `submenu` opens it; one
 * with `checked` shows a check mark when true. `keys` is the shortcut shown at its end ("Ctrl+T"). `icon` is a glyph
 * of icons.tsx (or a data: URL, such as a favicon). Rows built as macOS builds its menus: same order, titles,
 * separators, submenus and check marks.
 */
export type MenuEntry = {
  label: string;
  /** `how.newTab`: chosen with Ctrl held (Chrome opens a history row in a new tab then). */
  run?(how?: { newTab?: boolean }): void;
  disabled?: boolean;
  checked?: boolean;
  keys?: string;
  icon?: IconName | string;
  destructive?: boolean;
  submenu?: MenuEntry[];
} | null;

const waiting = new Map<string, MenuEntry[]>();

/** Separators where macOS would draw none: at either end, or two together. */
export function tidy(entries: MenuEntry[]): MenuEntry[] {
  const out: MenuEntry[] = [];
  for (const e of entries) {
    if (e === null && (out.length === 0 || out[out.length - 1] === null)) continue;
    out.push(e);
  }
  while (out.length && out[out.length - 1] === null) out.pop();
  return out;
}

// The menu's ink: Windows draws Chromium's menus light or dark with the system.
const ink = () => (matchMedia("(prefers-color-scheme: dark)").matches ? "#f2f2f2" : "#1f1f1f");
const icons = new Map<string, string>();

/** A glyph as a 32-pixel PNG (16 DIPs at 2x), drawn from the same outlines the shell shows. */
function iconURL(name: string): Promise<string | undefined> {
  if (name.startsWith("data:")) return Promise.resolve(name);
  const key = `${name}|${ink()}`;
  const known = icons.get(key);
  if (known) return Promise.resolve(known);
  const svg = renderToStaticMarkup(createElement(Icon, { name: name as IconName, size: 32, style: { color: ink() } })).replace(
    "<svg ",
    `<svg xmlns="http://www.w3.org/2000/svg" color="${ink()}" `,
  );
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 32;
      canvas.getContext("2d")!.drawImage(img, 0, 0, 32, 32);
      const url = canvas.toDataURL("image/png");
      icons.set(key, url);
      resolve(url);
    };
    img.onerror = () => resolve(undefined);
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  });
}

async function toItems(entries: MenuEntry[]): Promise<MenuItem[]> {
  return Promise.all(
    tidy(entries).map(async (e): Promise<MenuItem> => {
      if (!e) return { separator: true };
      const item: MenuItem = { label: e.label };
      if (e.disabled) item.disabled = true;
      if (e.checked !== undefined) item.checked = e.checked;
      if (e.keys) item.accelerator = e.keys;
      if (e.destructive) item.destructive = true;
      if (e.icon) {
        const url = await iconURL(e.icon);
        if (url) item.icon = url;
      }
      if (e.submenu) item.submenu = await toItems(e.submenu);
      return item;
    }),
  );
}

/** The rows in the order the native side numbers them: depth first, separators and submenu rows included. */
function flatten(entries: MenuEntry[], out: MenuEntry[] = []): MenuEntry[] {
  for (const e of tidy(entries)) {
    out.push(e);
    if (e?.submenu) flatten(e.submenu, out);
  }
  return out;
}

/** Asks Windows to show the menu at a point of the window; only a chosen row runs. */
export async function showMenu(send: (c: Command) => void, at: { clientX: number; clientY: number }, entries: MenuEntry[]) {
  const token = crypto.randomUUID();
  const items = await toItems(entries);
  if (!items.length) return;
  waiting.clear();
  waiting.set(token, flatten(entries));
  send({ type: "menu.show", token, x: Math.round(at.clientX), y: Math.round(at.clientY), items });
}

export function picked(token: string, index: number, how?: { newTab?: boolean }) {
  const entry = waiting.get(token)?.[index];
  waiting.delete(token);
  entry?.run?.(how);
}
