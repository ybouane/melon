/**
 * Melon's translations (docs/I18N.md). The English text is the key; a catalog maps it to another language. Anything
 * missing shows in English.
 */
export const LANGUAGES = [
  { code: "en", name: "English" },
  { code: "fr", name: "Français" },
  { code: "es", name: "Español" },
  { code: "pt-BR", name: "Português (Brasil)" },
  { code: "de", name: "Deutsch" },
  { code: "ru", name: "Русский" },
  { code: "zh-Hans", name: "简体中文" },
  { code: "ja", name: "日本語" },
  { code: "ar", name: "العربية" },
] as const;

export type Language = (typeof LANGUAGES)[number]["code"];

/** A plural entry holds one text per CLDR category the language has. */
export type Entry = string | Partial<Record<Intl.LDMLPluralRule, string>>;
export type Catalog = Record<string, Entry>;
export type Vars = Record<string, string | number>;

/** The language for a list of preferences (`navigator.languages`, or one chosen in Settings): the first Melon speaks. */
export function pickLanguage(preferred: readonly string[]): Language {
  for (const tag of preferred) {
    const base = tag.toLowerCase().split(/[-_]/)[0];
    // Only Simplified Chinese: a Traditional reader is better served by their next preference.
    if (base === "zh") {
      if (/[-_](hant|tw|hk|mo)\b/i.test(tag)) continue;
      return "zh-Hans";
    }
    if (base === "pt") return "pt-BR";
    const found = LANGUAGES.find((l) => l.code === base);
    if (found) return found.code;
  }
  return "en";
}

export const isRightToLeft = (language: Language): boolean => language === "ar";

let current: Language = "en";
let catalog: Catalog = {};

/** A size, a shortcut or the like that reads left to right inside right-to-left text ("39 B", never "B 39"). */
export const ltr = (text: string): string => (isRightToLeft(current) ? `\u2066${text}\u2069` : text);

export function setLanguage(language: Language, translations: Catalog = {}): void {
  current = language;
  catalog = translations;
}

export const language = (): Language => current;

/** For `toLocale…` and `Intl`: the system's own formats while Melon speaks its language, else the chosen one's. */
export function locale(): string | undefined {
  const system = typeof navigator === "undefined" ? "en" : navigator.language;
  // Named even then: the engine's own default is the language it started in, which may no longer be this one.
  return pickLanguage([system]) === current ? system : current;
}

const fill = (text: string, vars?: Vars): string => (vars ? text.replace(/\{(\w+)\}/g, (all, name) => (name in vars ? String(vars[name]) : all)) : text);

/** `t("Open {name}", { name })`. */
export function t(english: string, vars?: Vars): string {
  const entry = catalog[english];
  return fill(typeof entry === "string" ? entry : english, vars);
}

/** `tn(count, "{count} tab", "{count} tabs")`: the English "other" text is the key. */
export function tn(count: number, one: string, other: string, vars?: Vars): string {
  const entry = catalog[other];
  const all = { count, ...vars };
  if (typeof entry === "object") {
    const form = entry[new Intl.PluralRules(current).select(count)] ?? entry.other;
    if (form !== undefined) return fill(form, all);
  }
  return fill(count === 1 ? one : other, all);
}

/** A translated sentence with things in it that aren't text (a link, a key cap): the pieces in the language's order. */
export function tParts<T>(english: string, vars: Record<string, T>): (string | T)[] {
  return t(english)
    .split(/(\{\w+\})/)
    .filter(Boolean)
    .map((piece) => {
      const name = /^\{(\w+)\}$/.exec(piece)?.[1];
      return name !== undefined && name in vars ? vars[name]! : piece;
    });
}
