import type { Event, Host } from "@melon/bridge";
import { saveLanguageChoice } from "./languageChoice.js";

/**
 * A new language applies by loading the window again (much of its text is built as its modules load). What it would
 * lose goes across in `window.name`: memory only, so a private window's tabs are never written down.
 */
const MARK = "melon-reload:";
let taken: { state: unknown; settings: boolean } | null | undefined;

function carried(): { state: unknown; settings: boolean } | null {
  if (taken !== undefined) return taken;
  taken = null;
  if (typeof window !== "undefined" && window.name.startsWith(MARK)) {
    try {
      taken = JSON.parse(window.name.slice(MARK.length)) as { state: unknown; settings: boolean };
    } catch {
      // Start as after a restart.
    }
    window.name = "";
  }
  return taken;
}

export const takeReload = <T,>(): T | null => (carried()?.state as T | undefined) ?? null;
/** Whether Settings was open, to come back to it in the new language. */
export const settingsWereOpen = (): boolean => !!carried()?.settings;

let settingsOpen = false;
export const noteSettingsOpen = (open: boolean): void => void (settingsOpen = open);

export function reloadInLanguage(host: Host, event: Extract<Event, { type: "app.relanguage" }>, state: unknown): void {
  saveLanguageChoice(event.value);
  window.name = MARK + JSON.stringify({ state, settings: settingsOpen });
  const url = new URL(window.location.href);
  url.searchParams.set("lang", event.language);
  host.send({ type: "ui.willReload" });
  window.location.replace(url.href);
}
