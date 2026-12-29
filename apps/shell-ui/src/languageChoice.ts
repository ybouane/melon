// The window's own Language setting. Kept apart from settings.ts, which builds translated text as it loads.
const KEY = "melon.shell.language";

/** A language code, or "system". */
export function languageChoice(): string {
  return localStorage.getItem(KEY) ?? "system";
}

export function saveLanguageChoice(choice: string): void {
  localStorage.setItem(KEY, choice);
}
