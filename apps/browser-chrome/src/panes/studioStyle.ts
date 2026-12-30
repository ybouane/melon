/**
 * The studios' persisted STYLE (everything about the look that should carry over to the next capture) plus the
 * pure helpers both editors share: aspect/social presets, export sizing and video-export progress math. Kept
 * DOM-free so it's unit-tested.
 */
import { isKnownBg, normHex, type BgSpec } from "./studioBackgrounds.js";
import { DEFAULT_LOOK_ID, LOOKS, NONE_LOOK, applyLook, isKnownLook, lookBg, lookById } from "./studioPresets.js";
import { t } from "@melon/i18n";

export type ShadowLevel = "none" | "soft" | "medium" | "strong";
export type TextPos = "top" | "bottom";
export type TextAlign = "center" | "left";
export type TextInk = "auto" | "light" | "dark";
export type MarkPos = "bl" | "bc" | "br";

export interface StudioStyle {
  /** The chosen look (studioPresets). It owns the background; the rest below are its values plus the user's tweaks. */
  preset: string;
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

const BASE_STYLE: StudioStyle = {
  preset: NONE_LOOK.id,
  bg: lookBg(NONE_LOOK),
  padding: 0,
  radius: 0,
  shadow: "none",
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

/** First run: the default look applied to the base style. */
export const DEFAULT_STYLE: StudioStyle = applyLook(BASE_STYLE, lookById(DEFAULT_LOOK_ID));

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
  { id: "auto", get label() { return t("Auto"); }, group: "ratio", ratio: null },
  { id: "16:9", label: "16:9", group: "ratio", ratio: 16 / 9 },
  { id: "4:3", label: "4:3", group: "ratio", ratio: 4 / 3 },
  { id: "1:1", label: "1:1", group: "ratio", ratio: 1 },
  { id: "4:5", label: "4:5", group: "ratio", ratio: 4 / 5 },
  { id: "3:4", label: "3:4", group: "ratio", ratio: 3 / 4 },
  { id: "9:16", label: "9:16", group: "ratio", ratio: 9 / 16 },
  { id: "x", get label() { return t("X post"); }, hint: "1600 × 900", group: "social", ratio: 16 / 9, exact: [1600, 900] },
  { id: "ig-portrait", get label() { return t("Instagram"); }, hint: "1080 × 1350", group: "social", ratio: 4 / 5, exact: [1080, 1350] },
  { id: "ig-square", get label() { return t("Square post"); }, hint: "1080 × 1080", group: "social", ratio: 1, exact: [1080, 1080] },
  { id: "story", get label() { return t("Story / Reel"); }, hint: "1080 × 1920", group: "social", ratio: 9 / 16, exact: [1080, 1920] },
  { id: "linkedin", get label() { return t("LinkedIn"); }, hint: "1200 × 627", group: "social", ratio: 1200 / 627, exact: [1200, 627] },
  { id: "youtube", get label() { return t("YouTube"); }, hint: "1280 × 720", group: "social", ratio: 16 / 9, exact: [1280, 720] },
];

export function aspectById(id: string): AspectPreset {
  return ASPECTS.find((a) => a.id === id) ?? ASPECTS[0]!;
}

// ── Persistence ─────────────────────────────────────────────────────────────────────────────────────

const KEY = "melon.studio.style.v2"; // v2 styles predate presets: normalizeStyle infers one
const OLD_SHOT_KEY = "melon.shotStudio.prefs";

const pick = <T extends string>(v: unknown, allowed: readonly T[], def: T): T =>
  typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : def;
const num = (v: unknown, lo: number, hi: number, def: number): number =>
  typeof v === "number" && isFinite(v) ? Math.max(lo, Math.min(hi, v)) : def;
const str = (v: unknown, def: string, max = 80): string => (typeof v === "string" ? v.slice(0, max) : def);

/** Validate anything read from storage into a complete style (unknown/garbage fields fall back to defaults). The
 *  background always belongs to the preset: a style saved before presets existed gets the preset whose background
 *  it used (transparent → None), or the default look. */
export function normalizeStyle(raw: unknown): StudioStyle {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const b = (r.bg && typeof r.bg === "object" ? r.bg : {}) as Record<string, unknown>;
  let presetId = typeof r.preset === "string" && isKnownLook(r.preset) ? r.preset : null;
  if (!presetId && typeof b.id === "string" && isKnownBg(b.id)) {
    presetId = LOOKS.find((l) => l.bg === b.id)?.id ?? null;
  }
  // A pre-preset style whose background no longer exists (or nothing saved): the default look; the user's own
  // fields below are kept.
  presetId ??= DEFAULT_LOOK_ID;
  const look = lookById(presetId);
  const d = applyLook(DEFAULT_STYLE, look);
  const lb = d.bg;
  return {
    preset: look.id,
    bg: {
      id: lb.id,
      hue: num(b.id === lb.id ? b.hue : undefined, -180, 180, lb.hue),
      grain: num(b.id === lb.id ? b.grain : undefined, 0, 100, lb.grain),
      soften: num(b.id === lb.id ? b.soften : undefined, 0, 100, lb.soften),
      custom: (typeof b.custom === "string" && normHex(b.custom)) || lb.custom,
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

/**
 * Export progress with a steadier "time left". The whole-run average (`exportProgress`) is thrown off by the start
 * (decoders warming up) and by a section that renders slower than the rest, so this one follows the speed of the last
 * few seconds, eases from one estimate to the next, and counts down in between instead of jumping about.
 */
export function createEtaTracker(): (fraction: number, nowMs: number) => ExportProgress {
  const samples: { t: number; f: number }[] = [];
  let t0: number | null = null;
  let shown: { at: number; left: number } | null = null;
  return (fraction, nowMs) => {
    const f = Math.max(0, Math.min(1, fraction));
    if (t0 == null) t0 = nowMs;
    const elapsedSec = Math.max(0, (nowMs - t0) / 1000);
    if (f >= 1) return { fraction: 1, elapsedSec, remainingSec: 0 };
    samples.push({ t: nowMs, f });
    while (samples.length > 2 && nowMs - samples[0]!.t > 12_000) samples.shift();
    const first = samples[0]!;
    const recentRate = nowMs - first.t >= 3000 ? (f - first.f) / ((nowMs - first.t) / 1000) : 0; // fraction per second
    const overallRate = elapsedSec > 0 ? f / elapsedSec : 0;
    const rate = recentRate > 0 ? recentRate : overallRate;
    let remainingSec: number | null = null;
    if (elapsedSec >= 3 && f >= 0.02 && rate > 0) {
      const raw = (1 - f) / rate;
      if (shown) {
        const counted = Math.max(0, shown.left - (nowMs - shown.at) / 1000);
        shown = { at: nowMs, left: counted * 0.5 + raw * 0.5 };
      } else shown = { at: nowMs, left: raw };
      remainingSec = shown.left;
    }
    return { fraction: f, elapsedSec, remainingSec };
  };
}

/** "45 s" / "2 min 10 s" / "1 h 5 min": a length of time in words, for "about … left". */
export function fmtLeft(sec: number): string {
  const s = Math.max(1, Math.round(sec));
  if (s < 60) return `${s < 10 ? s : Math.round(s / 5) * 5} s`;
  const m = Math.floor(s / 60);
  if (m < 60) {
    const r = Math.round((s % 60) / 10) * 10;
    return r === 0 || r === 60 ? `${r === 60 ? m + 1 : m} min` : `${m} min ${r} s`;
  }
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** "0:07" style duration for the progress UI. */
export function fmtDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

// ── Video export container ──────────────────────────────────────────────────────────────────────────

// Prefer MP4 (H.264) so exports play everywhere; fall back to WebM only if the engine can't mux MP4. With a voice
// track, ask for an audio codec the container carries (AAC, else Opus).
export const MIME_CANDIDATES = {
  video: ["video/mp4;codecs=h264", "video/mp4;codecs=avc1.42E01E", "video/mp4"],
  voice: [
    "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
    "video/mp4;codecs=h264,aac",
    "video/mp4;codecs=avc1.42E01E,opus",
    "video/mp4;codecs=h264,opus",
  ],
  webm: ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"],
  webmVoice: ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus"],
};
export function pickMime(withAudio = false, supported?: (m: string) => boolean): { mime: string; ext: string } {
  const ok = supported ?? ((m: string) => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(m));
  const C = MIME_CANDIDATES;
  const mp4 = withAudio ? [...C.voice, ...C.video] : C.video;
  for (const m of mp4) if (ok(m)) return { mime: m, ext: "mp4" };
  const webm = withAudio ? [...C.webmVoice, ...C.webm] : C.webm;
  for (const m of webm) if (ok(m)) return { mime: m, ext: "webm" };
  return { mime: "video/webm", ext: "webm" };
}
