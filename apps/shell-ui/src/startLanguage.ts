/// <reference types="vite/client" />
/**
 * The language of this page (docs/I18N.md). Loaded and set before the rest of the app is imported, since some of its
 * text is built as its modules load.
 */
import { isRightToLeft, pickLanguage, setLanguage, type Catalog, type Language } from "@melon/i18n";

// Only the chosen language's catalog is loaded; a language with none yet shows English.
const catalogs = import.meta.glob<Catalog>("../../../packages/i18n/locales/*.json", { import: "default" });

/** `choice`: a language code, or "system" (or nothing) for the first of the device's languages Melon speaks. */
export async function startLanguage(choice: string | null | undefined): Promise<void> {
  const language: Language = pickLanguage(choice && choice !== "system" ? [choice] : navigator.languages);
  const load = catalogs[`../../../packages/i18n/locales/${language}.json`];
  const translations = load ? await load().catch(() => ({})) : {};
  setLanguage(language, translations);
  document.documentElement.lang = language;
  document.documentElement.dir = isRightToLeft(language) ? "rtl" : "ltr";
}
