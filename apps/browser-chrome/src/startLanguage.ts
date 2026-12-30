/**
 * The language of this page (docs/I18N.md). Loaded and set before the rest of the app is imported, since some of its
 * text is built as its modules load.
 */
import { isRightToLeft, language, pickLanguage, setLanguage, type Catalog, type Language } from "@melon/i18n";
import { currentTool } from "./toolUrl.js";

// Only the chosen language's catalog is loaded; a language with none yet shows English.
const catalogs = import.meta.glob<Catalog>("../../../packages/i18n/locales/*.json", { import: "default" });

/** `choice`: a language code, or "system" (or nothing) for the first of the device's languages Melon speaks. */
export async function startLanguage(choice: string | null | undefined): Promise<void> {
  const chosen: Language = pickLanguage(choice && choice !== "system" ? [choice] : navigator.languages);
  const load = catalogs[`../../../packages/i18n/locales/${chosen}.json`];
  const translations = load ? await load().catch(() => ({})) : {};
  setLanguage(chosen, translations);
  document.documentElement.lang = chosen;
  document.documentElement.dir = isRightToLeft(chosen) ? "rtl" : "ltr";
}

/**
 * Loads the page again in another language, once nothing would be lost: an editor with unsaved changes waits for the
 * save. A screenshot or recording studio holds work that a load would drop, so it is drawn again where it is.
 */
export function reloadForLanguage(code: string): void {
  clearTimeout(waiting);
  if (code === language()) return;
  if (/^(screenshot|videostudio)$/.test(currentTool() ?? "")) {
    void startLanguage(code).then(() => window.dispatchEvent(new Event("melon:language")));
    return;
  }
  if ((window as unknown as { __melonDirty?: boolean }).__melonDirty) waiting = setTimeout(() => reloadForLanguage(code), 1000);
  else window.location.reload();
}
let waiting: ReturnType<typeof setTimeout> | undefined;
