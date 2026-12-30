/**
 * The studios' PRESETS: one click applies a whole look — background, padding, corner radius, shadow and the
 * title/subtitle fonts with their text colour. The user can still tweak padding/corners/shadow/text afterwards;
 * the background always stays the preset's own (only its hue, or a solid's colour, is adjustable).
 *
 * The first preset is "None": the capture itself, no frame at all, so the export is the raw screenshot/recording.
 */
import type { BgSpec } from "./studioBackgrounds.js";
import { studioFont } from "./studioFonts.js";
import type { ShadowLevel, StudioStyle, TextInk } from "./studioStyle.js";
import { t } from "@melon/i18n";

export interface LookPreset {
  id: string;
  name: string;
  /** studioBackgrounds preset id. */
  bg: string;
  padding: number;
  radius: number;
  shadow: ShadowLevel;
  /** Title face; the subtitle uses its pairing (studioFonts). */
  font: string;
  titleSize: number;
  textInk: TextInk;
  grain?: number;
  /** Blur for smooth backgrounds, pixel size for pixel/dither ones. */
  soften?: number;
  custom?: string;
}

const L = (x: LookPreset): LookPreset => x;

export const LOOKS: LookPreset[] = [
  L({
    id: "none",
    get name() { return t("None"); },
    bg: "standard-none",
    padding: 0,
    radius: 0,
    shadow: "none",
    font: "Inter",
    titleSize: 46,
    textInk: "auto",
  }),
  L({
    id: "sonoma",
    get name() { return t("Sonoma"); },
    bg: "energy-sonoma",
    padding: 72,
    radius: 14,
    shadow: "medium",
    font: "Inter",
    titleSize: 46,
    textInk: "auto",
    grain: 14,
    soften: 45,
  }),
  L({
    id: "aurora",
    get name() { return t("Aurora"); },
    bg: "energy-aurora",
    padding: 80,
    radius: 16,
    shadow: "strong",
    font: "Sora",
    titleSize: 46,
    textInk: "auto",
    grain: 14,
    soften: 45,
  }),
  L({
    id: "glacier",
    get name() { return t("Glacier"); },
    bg: "energy-glacier",
    padding: 72,
    radius: 14,
    shadow: "soft",
    font: "Manrope",
    titleSize: 46,
    textInk: "auto",
    grain: 10,
    soften: 50,
  }),
  L({
    id: "peach",
    get name() { return t("Peach"); },
    bg: "radiant-peach",
    padding: 84,
    radius: 18,
    shadow: "soft",
    font: "Fraunces",
    titleSize: 50,
    textInk: "dark",
    grain: 16,
    soften: 55,
  }),
  L({
    id: "nebula",
    get name() { return t("Nebula"); },
    bg: "radiant-nebula",
    padding: 76,
    radius: 14,
    shadow: "strong",
    font: "Space Grotesk",
    titleSize: 48,
    textInk: "light",
    grain: 18,
    soften: 50,
  }),
  L({
    id: "golden",
    get name() { return t("Golden hour"); },
    bg: "sunset-golden",
    padding: 88,
    radius: 16,
    shadow: "medium",
    font: "Instrument Serif",
    titleSize: 62,
    textInk: "light",
    grain: 12,
    soften: 20,
  }),
  L({
    id: "dusk",
    get name() { return t("Dusk"); },
    bg: "sunset-dusk",
    padding: 80,
    radius: 14,
    shadow: "strong",
    font: "Playfair Display",
    titleSize: 50,
    textInk: "light",
    grain: 12,
    soften: 20,
  }),
  L({
    id: "ember",
    get name() { return t("Ember"); },
    bg: "dither-ember",
    padding: 72,
    radius: 10,
    shadow: "strong",
    font: "Space Grotesk",
    titleSize: 48,
    textInk: "light",
    grain: 0,
    soften: 55,
  }),
  L({
    id: "lake",
    get name() { return t("Moonlit lake"); },
    bg: "pixel-lake",
    padding: 84,
    radius: 12,
    shadow: "strong",
    font: "Instrument Serif",
    titleSize: 60,
    textInk: "light",
    grain: 0,
    soften: 35,
  }),
  L({
    id: "city",
    get name() { return t("Neon city"); },
    bg: "pixel-city",
    padding: 84,
    radius: 12,
    shadow: "strong",
    font: "JetBrains Mono",
    titleSize: 42,
    textInk: "light",
    grain: 0,
    soften: 35,
  }),
  L({
    id: "alpine",
    get name() { return t("Alpine dawn"); },
    bg: "pixel-alpine",
    padding: 84,
    radius: 12,
    shadow: "medium",
    font: "Sora",
    titleSize: 46,
    textInk: "auto",
    grain: 0,
    soften: 35,
  }),
  L({
    id: "paper",
    get name() { return t("Paper"); },
    bg: "standard-custom",
    padding: 64,
    radius: 12,
    shadow: "soft",
    font: "Instrument Serif",
    titleSize: 60,
    textInk: "dark",
    grain: 8,
    custom: "#f3efe7",
  }),
  L({
    id: "carbon",
    get name() { return t("Carbon"); },
    bg: "standard-carbon",
    padding: 64,
    radius: 12,
    shadow: "medium",
    font: "JetBrains Mono",
    titleSize: 40,
    textInk: "light",
    grain: 10,
  }),
];

export const NONE_LOOK = LOOKS[0]!;
/** First-run default: a framed look (None stays first in the grid). */
export const DEFAULT_LOOK_ID = "sonoma";

const BY_ID = new Map(LOOKS.map((l) => [l.id, l]));
export function lookById(id: string): LookPreset {
  return BY_ID.get(id) ?? BY_ID.get(DEFAULT_LOOK_ID)!;
}
export function isKnownLook(id: string): boolean {
  return BY_ID.has(id);
}

/** The background a look starts with. */
export function lookBg(look: LookPreset, prev?: BgSpec): BgSpec {
  return {
    id: look.bg,
    hue: 0,
    grain: look.grain ?? 0,
    soften: look.soften ?? 45,
    custom: look.custom ?? prev?.custom ?? "#f3efe7",
  };
}

/** Apply a look to a style: everything the look owns is replaced; the user's own things (annotation ink, watermark,
 *  text position/alignment, sizes they didn't touch) are kept. None also drops the aspect so the export is raw. */
export function applyLook(s: StudioStyle, look: LookPreset): StudioStyle {
  const font = studioFont(look.font);
  return {
    ...s,
    preset: look.id,
    bg: lookBg(look),
    padding: look.padding,
    radius: look.radius,
    shadow: look.shadow,
    titleFont: font.family,
    captionFont: font.pair,
    titleSize: look.titleSize,
    textInk: look.textInk,
    aspect: look.id === NONE_LOOK.id ? "auto" : s.aspect,
  };
}

/** Whether the user has tweaked the look since applying it (offers "Reset"). */
export function isLookEdited(s: StudioStyle): boolean {
  const look = lookById(s.preset);
  const base = applyLook(s, look);
  return (
    s.padding !== base.padding ||
    s.radius !== base.radius ||
    s.shadow !== base.shadow ||
    s.titleFont !== base.titleFont ||
    s.captionFont !== base.captionFont ||
    s.titleSize !== base.titleSize ||
    s.textInk !== base.textInk ||
    s.bg.hue !== 0 ||
    (look.custom != null && s.bg.custom !== look.custom)
  );
}
