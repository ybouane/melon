/**
 * How captions look and move: a handful of styles (some highlight the word being spoken), a size, a place on the
 * picture and an accent colour. `drawCaption` paints one caption at one moment onto a canvas the size of the project.
 */
import { wrapWords, type Caption } from "./captions.js";
import { t as tr } from "@melon/i18n";

export type CaptionStyleId = "clean" | "karaoke" | "pop" | "highlight" | "reveal" | "minimal";
export type CaptionSize = "s" | "m" | "l";
export type CaptionPlace = "bottom" | "middle" | "top";

export interface CaptionLook {
  style: CaptionStyleId;
  size: CaptionSize;
  place: CaptionPlace;
  accent: string;
  /** Letters per line a caption is written to (the layout wraps at this). */
  maxChars: number;
  /** Where the caption's middle sits, as shares of the picture (0–1), once it has been dragged there. Until then `place`. */
  x?: number;
  y?: number;
}

export const CAPTION_STYLES: { value: CaptionStyleId; label: string; note: string }[] = [
  { value: "clean", label: tr("Clean"), note: tr("White on a dark bar") },
  { value: "karaoke", label: tr("Karaoke"), note: tr("The spoken word lights up") },
  { value: "pop", label: tr("Pop"), note: tr("Bold, the current word grows") },
  { value: "highlight", label: tr("Marker"), note: tr("A colour box follows the word") },
  { value: "reveal", label: tr("Reveal"), note: tr("Words appear as they are said") },
  { value: "minimal", label: tr("Minimal"), note: tr("Light text with a soft shadow") },
];

export const CAPTION_ACCENTS = ["#FFD60A", "#34C759", "#0A84FF", "#FF453A", "#FFFFFF"] as const;

export const DEFAULT_LOOK: CaptionLook = { style: "karaoke", size: "m", place: "bottom", accent: CAPTION_ACCENTS[0], maxChars: 26 };

const SIZE = { s: 0.04, m: 0.052, l: 0.07 } as const;
const FONT = `-apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, "Helvetica Neue", Arial, sans-serif`;

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const easeOut = (v: number) => 1 - (1 - v) * (1 - v);
const easeBack = (v: number) => {
  const c = 1.9;
  return 1 + (c + 1) * Math.pow(v - 1, 3) + c * Math.pow(v - 1, 2);
};

export function parseCaptionLook(raw: string | null | undefined): CaptionLook {
  try {
    const o = JSON.parse(raw ?? "") as Partial<CaptionLook>;
    return {
      style: CAPTION_STYLES.some((s) => s.value === o.style) ? o.style! : DEFAULT_LOOK.style,
      size: o.size === "s" || o.size === "m" || o.size === "l" ? o.size : DEFAULT_LOOK.size,
      place: o.place === "top" || o.place === "middle" || o.place === "bottom" ? o.place : DEFAULT_LOOK.place,
      accent: typeof o.accent === "string" && /^#[0-9a-f]{6}$/i.test(o.accent) ? o.accent : DEFAULT_LOOK.accent,
      maxChars: Number.isFinite(o.maxChars) ? Math.min(60, Math.max(10, Math.round(o.maxChars!))) : DEFAULT_LOOK.maxChars,
      ...(Number.isFinite(o.x) && Number.isFinite(o.y) ? { x: clamp01(o.x!), y: clamp01(o.y!) } : {}),
    };
  } catch {
    return DEFAULT_LOOK;
  }
}

interface Placed {
  text: string;
  /** Left edge and the line's baseline, before any scaling. */
  x: number;
  y: number;
  w: number;
  i: number;
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

interface Layout {
  px: number;
  style: CaptionStyleId;
  lines: string[][];
  lh: number;
  blockH: number;
  widest: number;
  /** Middle of the block and its top edge, in picture pixels. */
  cx: number;
  top: number;
  setFont: () => void;
  measureLine: (l: string[]) => number;
}

/** Where and how big a caption is on a W×H picture (the context only measures; its font is set here). */
function layoutCaption(ctx: CanvasRenderingContext2D, W: number, H: number, cap: Caption, look: CaptionLook): Layout {
  const style = look.style;
  const upper = style === "pop";
  let px = Math.max(14, H * SIZE[look.size]);
  const weight = style === "pop" || style === "highlight" ? 800 : style === "minimal" ? 500 : 700;
  const texts = cap.words.map((w) => (upper ? w.text.toUpperCase() : w.text));
  const lines = wrapWords(texts, look.maxChars);
  const setFont = () => (ctx.font = `${weight} ${px}px ${FONT}`);
  // Shrink to fit the picture's width.
  const maxW = W * 0.9;
  setFont();
  const measureLine = (l: string[]) => ctx.measureText(l.join(" ")).width;
  let widest = Math.max(...lines.map(measureLine));
  if (widest > maxW) {
    px = Math.max(10, px * (maxW / widest));
    setFont();
    widest = Math.max(...lines.map(measureLine));
  }
  const lh = px * 1.28;
  const blockH = lines.length * lh;
  const margin = H * 0.07;
  let top = look.place === "top" ? margin : look.place === "middle" ? (H - blockH) / 2 : H - margin - blockH;
  let cx = W / 2;
  if (look.x !== undefined && look.y !== undefined) {
    // Dragged there: the block's middle, kept inside the picture.
    const half = (widest + px * 0.6) / 2;
    cx = Math.min(Math.max(look.x * W, half), Math.max(half, W - half));
    top = Math.min(Math.max(look.y * H - blockH / 2, 0), Math.max(0, H - blockH));
  }
  return { px, style, lines, lh, blockH, widest, cx, top, setFont, measureLine };
}

/** The box a caption takes on a W×H picture, in picture pixels (for dragging it). */
export function captionBox(W: number, H: number, cap: Caption, look: CaptionLook): { x: number; y: number; w: number; h: number } | null {
  if (!cap.words.length || typeof document === "undefined") return null;
  const ctx = document.createElement("canvas").getContext("2d");
  if (!ctx) return null;
  const L = layoutCaption(ctx, W, H, cap, look);
  const w = L.widest + L.px * 1.2;
  return { x: L.cx - w / 2, y: L.top - L.px * 0.15, w, h: L.blockH + L.px * 0.3 };
}

/** Paint `cap` as it looks at time `t` (the same clock as the caption's words). Nothing is drawn outside its span. */
export function drawCaption(ctx: CanvasRenderingContext2D, W: number, H: number, cap: Caption, t: number, look: CaptionLook): void {
  if (!cap.words.length || t < cap.t0 || t >= cap.t1) return;
  ctx.save();
  ctx.textBaseline = "alphabetic";
  const { px, style, lines, lh, blockH, cx, top, measureLine } = layoutCaption(ctx, W, H, cap, look);
  const space = ctx.measureText(" ").width;
  // Entry and exit: fade, with a small rise.
  const inP = easeOut(clamp01((t - cap.t0) / 0.18));
  const outP = clamp01((cap.t1 - t) / 0.14);
  const alpha = Math.min(inP, outP);
  const rise = (1 - inP) * px * 0.35;

  const placed: Placed[] = [];
  let idx = 0;
  lines.forEach((line, li) => {
    const lw = measureLine(line);
    let x = cx - lw / 2;
    const y = top + li * lh + px * 0.98 + rise;
    for (const text of line) {
      const w = ctx.measureText(text).width;
      placed.push({ text, x, y, w, i: idx++ });
      x += w + space;
    }
  });

  if (style === "clean") {
    const bw = Math.max(...lines.map(measureLine)) + px * 1.2;
    ctx.globalAlpha = alpha * 0.66;
    ctx.fillStyle = "#000";
    roundRect(ctx, cx - bw / 2, top + rise - px * 0.15, bw, blockH + px * 0.3, px * 0.45);
    ctx.fill();
  }

  for (const p of placed) {
    const w = cap.words[p.i]!;
    const spoken = t >= w.t1;
    const active = t >= w.t0 && t < w.t1;
    const upcoming = t < w.t0;
    let fill = "#fff";
    let a = alpha;
    let scale = 1;
    let box: string | null = null;
    let stroke = false;
    let shadow = true;
    if (style === "karaoke") {
      if (active) fill = look.accent;
      else if (upcoming) a *= 0.5;
    } else if (style === "pop") {
      stroke = true;
      shadow = false;
      if (active) {
        fill = look.accent;
        scale = 1 + 0.2 * easeBack(clamp01((t - w.t0) / 0.14));
      }
    } else if (style === "highlight") {
      if (active) {
        box = look.accent;
        fill = luma(look.accent) > 0.6 ? "#111" : "#fff";
      }
    } else if (style === "reveal") {
      stroke = true;
      shadow = false;
      if (upcoming) continue;
      const k = clamp01((t - w.t0) / 0.16);
      scale = 0.75 + 0.25 * easeBack(k);
      a *= clamp01(k * 1.6);
      if (active) fill = look.accent;
    } else if (style === "clean") {
      shadow = false;
    }
    void spoken;
    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, a));
    const cx = p.x + p.w / 2;
    const cy = p.y - px * 0.32;
    ctx.translate(cx, cy);
    ctx.scale(scale, scale);
    ctx.translate(-cx, -cy);
    if (box) {
      ctx.fillStyle = box;
      roundRect(ctx, p.x - px * 0.16, p.y - px * 0.92, p.w + px * 0.32, px * 1.22, px * 0.28);
      ctx.fill();
    }
    if (stroke) {
      ctx.lineJoin = "round";
      ctx.lineWidth = Math.max(2, px * 0.2);
      ctx.strokeStyle = "rgba(0,0,0,.92)";
      ctx.strokeText(p.text, p.x, p.y);
    }
    if (shadow && !box) {
      ctx.shadowColor = "rgba(0,0,0,.65)";
      ctx.shadowBlur = px * 0.22;
      ctx.shadowOffsetY = px * 0.05;
    }
    ctx.fillStyle = fill;
    ctx.fillText(p.text, p.x, p.y);
    ctx.restore();
  }
  ctx.restore();
}

function luma(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  return (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
}
