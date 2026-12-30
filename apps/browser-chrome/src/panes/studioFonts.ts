import { t } from "@melon/i18n";
/**
 * The typefaces the Screenshot + Video studios offer for titles and subtitles. Every face is bundled as a local woff2
 * (public/fonts, declared in public/fonts/fonts.css) so it works offline in the melon:// tool origin and in canvas
 * export — never a network font. Canvas can only draw a face that's already LOADED, so export paths await
 * `loadStudioFonts` first.
 */

export type FontGroup = "sans" | "serif" | "mono" | "display";

export interface StudioFont {
  family: string;
  group: FontGroup;
  /** Title weight that looks designed in this face (a single-weight serif must not get a faux bold). */
  titleWeight: number;
  /** Headline tracking in em (display serifs want less tightening than a grotesk). */
  track: number;
  /** The subtitle face a preset pairs with this title face. */
  pair: string;
}

export const STUDIO_FONTS: StudioFont[] = [
  { family: "Inter", group: "sans", titleWeight: 700, track: -0.022, pair: "Inter" },
  { family: "Manrope", group: "sans", titleWeight: 750, track: -0.025, pair: "Manrope" },
  { family: "Sora", group: "sans", titleWeight: 600, track: -0.025, pair: "Inter" },
  { family: "Space Grotesk", group: "sans", titleWeight: 650, track: -0.03, pair: "Space Grotesk" },
  { family: "Instrument Serif", group: "serif", titleWeight: 400, track: -0.01, pair: "Inter" },
  { family: "Fraunces", group: "serif", titleWeight: 600, track: -0.02, pair: "Inter" },
  { family: "Playfair Display", group: "serif", titleWeight: 700, track: -0.012, pair: "Inter" },
  { family: "JetBrains Mono", group: "mono", titleWeight: 700, track: -0.03, pair: "JetBrains Mono" },
  { family: "Bebas Neue", group: "display", titleWeight: 400, track: 0.01, pair: "Inter" },
  { family: "Caveat", group: "display", titleWeight: 700, track: 0, pair: "Inter" },
  { family: "Permanent Marker", group: "display", titleWeight: 400, track: 0, pair: "Inter" },
];

export const FONT_GROUPS: { id: FontGroup; label: string }[] = [
  { id: "sans", get label() { return t("Sans"); } },
  { id: "serif", get label() { return t("Serif"); } },
  { id: "mono", get label() { return t("Mono"); } },
  { id: "display", get label() { return t("Display"); } },
];

const FALLBACK: StudioFont = STUDIO_FONTS[0]!;

/** The font's metadata; an unknown family (an older remembered style) gets sensible defaults. */
export function studioFont(family: string): StudioFont {
  return STUDIO_FONTS.find((f) => f.family === family) ?? { ...FALLBACK, family, pair: family };
}

/** Subtitle weight (one weight for every face keeps captions calm). */
export const CAPTION_WEIGHT = 400;

/** CSS font shorthands for the title and caption of a given pair. */
export function titleFont(family: string, px: number): string {
  return `${studioFont(family).titleWeight} ${px}px "${family}", "Inter", sans-serif`;
}
export function captionFont(family: string, px: number): string {
  return `${CAPTION_WEIGHT} ${px}px "${family}", "Inter", sans-serif`;
}

/** Load the faces a composition needs (resolves even if a face fails: canvas then falls back to Inter). Returns
 *  true if anything had to be loaded — callers re-measure text and drop cached plates in that case. */
export async function loadStudioFonts(families: string[]): Promise<boolean> {
  if (typeof document === "undefined" || !document.fonts) return false;
  const specs = [...new Set(families)].flatMap((f) => [titleFont(f, 24), captionFont(f, 24)]);
  specs.push(`600 24px "Inter"`); // the watermark
  const missing = specs.filter((s) => {
    try {
      return !document.fonts.check(s);
    } catch {
      return true;
    }
  });
  if (!missing.length) return false;
  await Promise.all(missing.map((s) => document.fonts.load(s).catch(() => [])));
  return true;
}
