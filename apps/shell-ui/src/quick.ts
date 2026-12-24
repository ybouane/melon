import type { Event, Host } from "@melon/bridge";
import { readQuick, type Quick } from "@melon/shell-model";
import { useSyncExternalStore } from "react";

/** The person's own words for the command bar (packages/shell-model quick.ts), kept in localStorage. */
const KEY = "melon.quick";

function load(): Quick[] {
  try {
    return readQuick(JSON.parse(localStorage.getItem(KEY) ?? "[]"));
  } catch {
    return [];
  }
}
let list = load();
const listeners = new Set<() => void>();

export function saveQuick(next: Quick[]): void {
  list = readQuick(next);
  localStorage.setItem(KEY, JSON.stringify(list));
  for (const f of listeners) f();
}

export const useQuick = (): readonly Quick[] =>
  useSyncExternalStore(
    (f) => {
      listeners.add(f);
      return () => listeners.delete(f);
    },
    () => list,
  );

/** The text selected on a page, read when the command bar opens over it and kept only for its rows. */
export function selectionOn(host: Host, page: string): Promise<string> {
  return new Promise((resolve) => {
    const id = crypto.randomUUID();
    const done = (text: unknown) => {
      clearTimeout(timer);
      stop();
      resolve(typeof text === "string" ? text.trim() : "");
    };
    const timer = setTimeout(() => done(""), 1500);
    const stop = host.listen((e: Event) => {
      if (e.type === "translate.result" && e.id === id) done((e.result as { text?: unknown } | undefined)?.text);
    });
    host.send({ type: "translate.eval", id, page, code: "({ text: String(getSelection() || '').slice(0, 4000) })" });
  });
}

/** Copy text (the shell page may not hold the clipboard permission: fall back to a selection copy). */
export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const t = document.createElement("textarea");
    t.value = text;
    document.body.append(t);
    t.select();
    document.execCommand("copy");
    t.remove();
  }
}
