/**
 * Native macOS context menus for the Melon web tools — a shared helper so every tool uses a real NSMenu
 * instead of a fake HTML menu. The engine (MelonWebContentsDelegate::DidAddMessageToConsole, gated to
 * melon:// tool origins) intercepts a magic console line, shows an NSMenu at the click point, and resolves
 * the pick via window.__melonMenu.pick. Off-engine (e.g. a tool opened in a normal browser during dev) it
 * resolves to null after a short timeout, so callers can fall back.
 */
export type MenuItem =
  | { id: string; label: string; enabled?: boolean }
  | { type: "separator" };

/** Prefix the engine matches on the console line (must stay in sync with melon_engine.mm). */
const MARKER = "__MELON_NATIVE_MENU__";

let seq = 0;
const pending = new Map<number, (id: string | null) => void>();

interface MelonMenuHook {
  pick(reqId: number, actionId: string): void;
}
declare global {
  interface Window {
    __melonMenu?: MelonMenuHook;
  }
}

if (typeof window !== "undefined" && !window.__melonMenu) {
  window.__melonMenu = {
    pick(reqId, actionId) {
      const resolve = pending.get(reqId);
      if (resolve) {
        pending.delete(reqId);
        resolve(actionId || null);
      }
    },
  };
}

/** Show a native context menu at viewport coords (clientX, clientY); resolves to the picked item id (or null
 *  if dismissed / off-engine). `items` are simple {id,label} entries or {type:"separator"}. */
export function nativeMenu(items: MenuItem[], clientX: number, clientY: number): Promise<string | null> {
  return new Promise((resolve) => {
    const id = ++seq;
    pending.set(id, resolve);
    // Engine-intercepted console line (tool origins only).
    // eslint-disable-next-line no-console
    console.log(MARKER + JSON.stringify({ id, x: Math.round(clientX), y: Math.round(clientY), items }));
    // Off-engine safety net: if no pick arrives, resolve null so the UI doesn't hang.
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        resolve(null);
      }
    }, 8000);
  });
}
