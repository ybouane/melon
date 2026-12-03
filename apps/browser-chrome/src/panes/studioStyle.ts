/**
 * The studios' persisted STYLE (everything about the look that should carry over to the next capture) plus the
 * pure helpers both editors share: aspect/social presets, export sizing and video-export progress math. Kept
 * DOM-free so it's unit-tested.
 */
import { DEFAULT_BG, bgPreset, normHex, type BgSpec } from "./studioBackgrounds.js";

export type ShadowLevel = "none" | "soft" | "medium" | "strong";
export type TextPos = "top" | "bottom";
export type TextAlign = "center" | "left";
export type TextInk = "auto" | "light" | "dark";
export type MarkPos = "bl" | "bc" | "br";

export interface StudioStyle {
  bg: BgSpec;
  /** Breathing room around the card, in reference units (scaled with the media, see `unitFor`). */
  padding: number;
  /** Card corner radius, reference units. Ignored when the media brings its own corners (a window capture). */
  radius: number;
  shadow: ShadowLevel;
  aspect: string; // AspectPreset id
  titleFont: string;
  captionFont: string;
  titleSize: number;
  captionSize: number;
  textPos: TextPos;
  textAlign: TextAlign;
  textInk: TextInk;
  watermark: string;
  markPos: MarkPos;
  annColor: string;
  annWidth: number;
}

export const DEFAULT_STYLE: StudioStyle = {
  bg: DEFAULT_BG,
  padding: 72,
  radius: 14,
  shadow: "medium",
  aspect: "auto",
  titleFont: "Inter",
  captionFont: "Inter",
  titleSize: 46,
  captionSize: 22,
  textPos: "top",
  textAlign: "center",
  textInk: "auto",
  watermark: "",
  markPos: "br",
  annColor: "#ff3b30",
  annWidth: 6,
};

// ── Aspect presets ──────────────────────────────────────────────────────────────────────────────────

export interface AspectPreset {
  id: string;
  label: string;
  /** Small secondary text (pixel size for social presets). */
  hint?: string;
  group: "ratio" | "social";
  ratio: number | null;
  /** Social presets export at the platform's exact pixel size. */
  exact?: [number, number];
}

export const ASPECTS: AspectPreset[] = [
  { id: "auto", label: "Auto", group: "ratio", ratio: null },
  { id: "16:9", label: "16:9", group: "ratio", ratio: 16 / 9 },
  { id: "4:3", label: "4:3", group: "ratio", ratio: 4 / 3 },
  { id: "1:1", label: "1:1", group: "ratio", ratio: 1 },
  { id: "4:5", label: "4:5", group: "ratio", ratio: 4 / 5 },
  { id: "3:4", label: "3:4", group: "ratio", ratio: 3 / 4 },
  { id: "9:16", label: "9:16", group: "ratio", ratio: 9 / 16 },
  { id: "x", label: "X post", hint: "1600 × 900", group: "social", ratio: 16 / 9, exact: [1600, 900] },
  { id: "ig-portrait", label: "Instagram", hint: "1080 × 1350", group: "social", ratio: 4 / 5, exact: [1080, 1350] },
  { id: "ig-square", label: "Square post", hint: "1080 × 1080", group: "social", ratio: 1, exact: [1080, 1080] },
  { id: "story", label: "Story / Reel", hint: "1080 × 1920", group: "social", ratio: 9 / 16, exact: [1080, 1920] },
  { id: "linkedin", label: "LinkedIn", hint: "1200 × 627", group: "social", ratio: 1200 / 627, exact: [1200, 627] },
  { id: "youtube", label: "YouTube", hint: "1280 × 720", group: "social", ratio: 16 / 9, exact: [1280, 720] },
];

export function aspectById(id: string): AspectPreset {
  return ASPECTS.find((a) => a.id === id) ?? ASPECTS[0]!;
}

// ── Persistence ─────────────────────────────────────────────────────────────────────────────────────

const KEY = "melon.studio.style.v2";
const OLD_SHOT_KEY = "melon.shotStudio.prefs";

const pick = <T extends string>(v: unknown, allowed: readonly T[], def: T): T =>
  typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : def;
const num = (v: unknown, lo: number, hi: number, def: number): number =>
  typeof v === "number" && isFinite(v) ? Math.max(lo, Math.min(hi, v)) : def;
const str = (v: unknown, def: string, max = 80): string => (typeof v === "string" ? v.slice(0, max) : def);

/** Validate anything read from storage into a complete style (unknown/garbage fields fall back to defaults). */
export function normalizeStyle(raw: unknown): StudioStyle {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_STYLE;
  const b = (r.bg && typeof r.bg === "object" ? r.bg : {}) as Record<string, unknown>;
  const bgId = typeof b.id === "string" && bgPreset(b.id).id === b.id ? b.id : d.bg.id;
  return {
    bg: {
      id: bgId,
      hue: num(b.hue, -180, 180, d.bg.hue),
      grain: num(b.grain, 0, 100, d.bg.grain),
      soften: num(b.soften, 0, 100, d.bg.soften),
      custom: (typeof b.custom === "string" && normHex(b.custom)) || d.bg.custom,
    },
    padding: num(r.padding, 0, 240, d.padding),
    radius: num(r.radius, 0, 60, d.radius),
    shadow: pick(r.shadow, ["none", "soft", "medium", "strong"] as const, d.shadow),
    aspect: typeof r.aspect === "string" && ASPECTS.some((a) => a.id === r.aspect) ? r.aspect : d.aspect,
    titleFont: str(r.titleFont, d.titleFont),
    captionFont: str(r.captionFont, d.captionFont),
    titleSize: num(r.titleSize, 16, 140, d.titleSize),
    captionSize: num(r.captionSize, 10, 80, d.captionSize),
    textPos: pick(r.textPos, ["top", "bottom"] as const, d.textPos),
    textAlign: pick(r.textAlign, ["center", "left"] as const, d.textAlign),
    textInk: pick(r.textInk, ["auto", "light", "dark"] as const, d.textInk),
    watermark: str(r.watermark, d.watermark, 60),
    markPos: pick(r.markPos, ["bl", "bc", "br"] as const, d.markPos),
    annColor: (typeof r.annColor === "string" && normHex(r.annColor)) || d.annColor,
    annWidth: num(r.annWidth, 1, 20, d.annWidth),
  };
}

export function loadStyle(): StudioStyle {
  try {
    const s = localStorage.getItem(KEY);
    if (s) return normalizeStyle(JSON.parse(s));
    // First run of the new studio: keep the annotation colour/width + fonts the old screenshot editor remembered.
    const old = JSON.parse(localStorage.getItem(OLD_SHOT_KEY) || "{}") as Record<string, unknown>;
    return normalizeStyle({
      annColor: old.color,
      annWidth: old.width,
      titleFont: old.titleFont,
      captionFont: old.captionFont,
    });
  } catch {
    return DEFAULT_STYLE;
  }
}
export function saveStyle(s: StudioStyle): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* storage can be unavailable */
  }
}

// ── Export sizing ───────────────────────────────────────────────────────────────────────────────────

/** Output pixel size for a composition of `w×h` units. Social presets are exact; otherwise 1:1, optionally capped
 *  (video encoders choke on huge canvases) and rounded to even numbers (H.264 needs even dimensions). */
export function exportSize(
  w: number,
  h: number,
  aspect: AspectPreset,
  opts: { maxLong?: number; even?: boolean } = {},
): { w: number; h: number; scale: number } {
  if (aspect.exact) {
    const [ew, eh] = aspect.exact;
    return { w: ew, h: eh, scale: ew / w };
  }
  let scale = 1;
  if (opts.maxLong && Math.max(w, h) > opts.maxLong) scale = opts.maxLong / Math.max(w, h);
  let ow = Math.max(1, Math.round(w * scale));
  let oh = Math.max(1, Math.round(h * scale));
  if (opts.even) {
    ow = Math.max(2, ow - (ow % 2));
    oh = Math.max(2, oh - (oh % 2));
  }
  return { w: ow, h: oh, scale: ow / w };
}

// ── Video export progress ───────────────────────────────────────────────────────────────────────────

export interface ExportProgress {
  /** 0…1 through the trimmed range. */
  fraction: number;
  elapsedSec: number;
  /** Estimated seconds left (null until there's enough signal). */
  remainingSec: number | null;
}

/** Progress of a real-time export: where the export video's playhead is within [start, end], and a remaining-time
 *  estimate from the observed rate (so a stalled/slow decode is reflected, not just the nominal 1×). */
export function exportProgress(start: number, end: number, current: number, elapsedMs: number): ExportProgress {
  const span = Math.max(0.001, end - start);
  const done = Math.max(0, Math.min(span, current - start));
  const fraction = done / span;
  const elapsedSec = Math.max(0, elapsedMs / 1000);
  let remainingSec: number | null = null;
  if (fraction >= 1) remainingSec = 0;
  else if (elapsedSec > 0.5 && done > 0.05) {
    const rate = done / elapsedSec; // media seconds per wall second
    remainingSec = (span - done) / Math.max(0.05, rate);
  }
  return { fraction, elapsedSec, remainingSec };
}

/** "0:07" style duration for the progress UI. */
export function fmtDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
