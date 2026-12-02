/**
 * Shared composition pipeline for the Screenshot AND Video studios. Both render the SAME
 * way: a base composition (gradient/grain background → wrapped title → the media → caption) with the
 * media drawn rounded+shadowed, then annotations on top. The ONLY difference is the media source — an
 * <img> (screenshot, with an optional source-crop) or a <video> frame. Keeping one renderer means text
 * wrapping, spacing, fonts, grain, and annotation geometry are identical across both.
 */

export interface Pt {
  x: number;
  y: number;
}

export type Annotation =
  | { kind: "pen"; color: string; width: number; points: Pt[] }
  | { kind: "highlight"; color: string; width: number; points: Pt[] }
  | { kind: "arrow"; color: string; width: number; a: Pt; b: Pt }
  | { kind: "rect"; color: string; width: number; a: Pt; b: Pt };

/** Frame controls shared by both studios. `titleSize`/`captionSize` are BASE sizes (scaled by media width). */
export interface FrameOpts {
  padding: number;
  title: string;
  caption: string;
  titleFont: string;
  captionFont: string;
  titleSize: number;
  captionSize: number;
  gradient: [string, string] | null;
  ratio: number | null; // forced aspect-ratio preset (else null)
}

export interface Geo {
  w: number;
  h: number;
  imgX: number;
  imgY: number;
  framed: boolean;
  titleLines: string[];
  captionLines: string[];
  titleLineH: number;
  captionLineH: number;
  titlePx: number;
  captionPx: number;
  titleStartY: number;
  captionStartY: number;
}

// Title/stroke sizes scale off a 1200px-wide reference so a thumbnail and a full-page/Retina capture
// both get proportionate (never microscopic) text.
const SIZE_REF = 1200;

export function rscaleFor(mediaW: number): number {
  return (mediaW || SIZE_REF) / SIZE_REF;
}

export function isFramed(o: FrameOpts): boolean {
  return o.padding > 0 || o.title.trim() !== "" || o.caption.trim() !== "" || o.ratio != null;
}

/** Output geometry: a wrapped title band + padded media + wrapped caption band, optionally grown to a
 *  preset aspect ratio with the content centered. */
export function computeGeo(mediaW: number, mediaH: number, o: FrameOpts): Geo {
  const sw = mediaW || 1;
  const sh = mediaH || 1;
  const framed = isFramed(o);
  const base: Geo = {
    w: sw,
    h: sh,
    imgX: 0,
    imgY: 0,
    framed,
    titleLines: [],
    captionLines: [],
    titleLineH: 0,
    captionLineH: 0,
    titlePx: 0,
    captionPx: 0,
    titleStartY: 0,
    captionStartY: 0,
  };
  if (!framed) return base;
  const r = rscaleFor(mediaW);
  const titlePx = o.titleSize * r;
  const captionPx = o.captionSize * r;
  const titleLineH = titlePx * 1.18;
  const captionLineH = captionPx * 1.32;
  const titleLines = wrapLines(o.title, `700 ${titlePx}px "${o.titleFont}", sans-serif`, sw);
  const captionLines = wrapLines(o.caption, `400 ${captionPx}px "${o.captionFont}", sans-serif`, sw);
  // Gap between the title/caption and the media — kept tight so the text hugs the shot/video.
  const titleGap = titleLines.length ? titlePx * 0.3 : 0;
  const captionGap = captionLines.length ? captionPx * 0.36 : 0;
  const titleH = titleLines.length * titleLineH + titleGap;
  const captionH = captionLines.length * captionLineH + captionGap;
  const innerTop = o.padding + titleH;
  const innerBottom = o.padding + captionH;
  const baseW = sw + o.padding * 2;
  const baseH = sh + innerTop + innerBottom;
  let w = baseW;
  let h = baseH;
  if (o.ratio != null) {
    if (baseW / baseH < o.ratio) w = baseH * o.ratio;
    else h = baseW / o.ratio;
  }
  const ex = (w - baseW) / 2;
  const ey = (h - baseH) / 2;
  const imgY = innerTop + ey;
  return {
    w,
    h,
    framed,
    imgX: o.padding + ex,
    imgY,
    titleLines,
    captionLines,
    titleLineH,
    captionLineH,
    titlePx,
    captionPx,
    titleStartY: o.padding + ey + titleLineH / 2,
    captionStartY: imgY + sh + captionGap + captionLineH / 2,
  };
}

export interface PaintArgs {
  geo: Geo;
  gradient: [string, string] | null;
  titleFont: string;
  captionFont: string;
  /** The media to draw: an <img> (screenshot) or a <video> element (current frame). */
  media: CanvasImageSource;
  mediaW: number; // displayed media size (crop.w for screenshots, video width for video)
  mediaH: number;
  /** Source-crop rect in the media's own pixels (screenshots); null draws the whole media (video). */
  crop?: { x: number; y: number; w: number; h: number } | null;
  annotations: Annotation[];
  draft?: Annotation | null;
  /** The media's own corner radius in its pixels (a recorded window's rounded corners); it's drawn clipped to it. */
  mediaRadius?: number;
}

/** Paint one composed frame. `scale` is the view scale (canvas already DPR-transformed by the caller). */
export function paintComposition(ctx: CanvasRenderingContext2D, scale: number, a: PaintArgs): void {
  const { geo, gradient, titleFont, captionFont, media, mediaW, mediaH, crop, annotations, draft } = a;
  const radius = Math.max(geo.framed ? 12 : 0, a.mediaRadius ?? 0);
  ctx.save();
  ctx.scale(scale, scale);
  ctx.clearRect(0, 0, geo.w, geo.h);

  if (geo.framed) {
    if (gradient) {
      const g = ctx.createLinearGradient(0, 0, geo.w, geo.h);
      g.addColorStop(0, gradient[0]);
      g.addColorStop(1, gradient[1]);
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, geo.w, geo.h);
      drawGrain(ctx, geo.w, geo.h);
    }
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    if (geo.titleLines.length) {
      ctx.fillStyle = pickInk(gradient);
      ctx.font = `700 ${geo.titlePx}px "${titleFont}", sans-serif`;
      geo.titleLines.forEach((ln, i) => ctx.fillText(ln, geo.w / 2, geo.titleStartY + i * geo.titleLineH));
    }
    if (geo.captionLines.length) {
      ctx.fillStyle = pickInk(gradient, 0.82);
      ctx.font = `400 ${geo.captionPx}px "${captionFont}", sans-serif`;
      geo.captionLines.forEach((ln, i) => ctx.fillText(ln, geo.w / 2, geo.captionStartY + i * geo.captionLineH));
    }
    ctx.save();
    ctx.shadowColor = "rgba(0,0,0,0.34)";
    ctx.shadowBlur = 44;
    ctx.shadowOffsetY = 20;
    roundRect(ctx, geo.imgX, geo.imgY, mediaW, mediaH, radius);
    ctx.fillStyle = "#000";
    ctx.fill();
    ctx.restore();
  }

  ctx.save();
  if (radius > 0) {
    roundRect(ctx, geo.imgX, geo.imgY, mediaW, mediaH, radius);
    ctx.clip();
  }
  if (crop) ctx.drawImage(media, crop.x, crop.y, crop.w, crop.h, geo.imgX, geo.imgY, mediaW, mediaH);
  else ctx.drawImage(media, geo.imgX, geo.imgY, mediaW, mediaH);
  // Annotations live in the media's own coordinate space → offset into the placed media.
  ctx.translate(geo.imgX - (crop?.x ?? 0), geo.imgY - (crop?.y ?? 0));
  for (const an of annotations) drawAnnotation(ctx, an);
  if (draft) drawAnnotation(ctx, draft);
  ctx.restore();

  ctx.restore();
}

// ── Canvas helpers (shared) ─────────────────────────────────────────────────────────────────────────
const _measure: CanvasRenderingContext2D | null =
  typeof document !== "undefined" ? document.createElement("canvas").getContext("2d") : null;

export function wrapLines(text: string, font: string, maxWidth: number): string[] {
  if (!text.trim()) return [];
  if (!_measure) return text.split("\n");
  _measure.font = font;
  const lines: string[] = [];
  for (const para of text.split("\n")) {
    const words = para.split(/\s+/).filter(Boolean);
    if (!words.length) {
      lines.push("");
      continue;
    }
    let cur = words[0]!;
    for (let i = 1; i < words.length; i++) {
      const test = cur + " " + words[i];
      if (_measure.measureText(test).width > maxWidth) {
        lines.push(cur);
        cur = words[i]!;
      } else cur = test;
    }
    lines.push(cur);
  }
  return lines;
}

let _grainTile: HTMLCanvasElement | null = null;
function grainTile(): HTMLCanvasElement {
  if (_grainTile) return _grainTile;
  const t = document.createElement("canvas");
  t.width = t.height = 128;
  const tctx = t.getContext("2d")!;
  const id = tctx.createImageData(128, 128);
  for (let i = 0; i < id.data.length; i += 4) {
    const v = (Math.random() * 255) | 0;
    id.data[i] = id.data[i + 1] = id.data[i + 2] = v;
    id.data[i + 3] = 255;
  }
  tctx.putImageData(id, 0, 0);
  _grainTile = t;
  return t;
}

export function drawGrain(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const pat = ctx.createPattern(grainTile(), "repeat");
  if (!pat) return;
  ctx.save();
  ctx.globalAlpha = 0.045;
  ctx.globalCompositeOperation = "overlay";
  ctx.fillStyle = pat;
  ctx.fillRect(0, 0, w, h);
  ctx.restore();
}

export function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function dist(a: Pt, b: Pt): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function drawAnnotation(ctx: CanvasRenderingContext2D, a: Annotation): void {
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  if (a.kind === "pen" || a.kind === "highlight") {
    ctx.save();
    if (a.kind === "highlight") {
      ctx.lineCap = "butt";
      ctx.globalAlpha = 0.4;
      ctx.globalCompositeOperation = "multiply";
    }
    ctx.strokeStyle = a.color;
    ctx.lineWidth = a.width;
    smoothStroke(ctx, a.points);
    ctx.restore();
  } else if (a.kind === "rect") {
    ctx.strokeStyle = a.color;
    ctx.lineWidth = a.width;
    roundRect(ctx, Math.min(a.a.x, a.b.x), Math.min(a.a.y, a.b.y), Math.abs(a.b.x - a.a.x), Math.abs(a.b.y - a.a.y), 6);
    ctx.stroke();
  } else if (a.kind === "arrow") {
    drawArrow(ctx, a.a, a.b, a.color, a.width);
  }
}

function smoothStroke(ctx: CanvasRenderingContext2D, pts: Pt[]): void {
  if (pts.length < 2) return;
  ctx.beginPath();
  ctx.moveTo(pts[0]!.x, pts[0]!.y);
  for (let i = 1; i < pts.length - 1; i++) {
    const mid = { x: (pts[i]!.x + pts[i + 1]!.x) / 2, y: (pts[i]!.y + pts[i + 1]!.y) / 2 };
    ctx.quadraticCurveTo(pts[i]!.x, pts[i]!.y, mid.x, mid.y);
  }
  ctx.lineTo(pts[pts.length - 1]!.x, pts[pts.length - 1]!.y);
  ctx.stroke();
}

function drawArrow(ctx: CanvasRenderingContext2D, a: Pt, b: Pt, color: string, width: number): void {
  const len = dist(a, b);
  const head = Math.min(len * 0.42, width * 3.2 + 10);
  const ang = Math.atan2(b.y - a.y, b.x - a.x);
  const back = { x: b.x - Math.cos(ang) * head * 0.82, y: b.y - Math.sin(ang) * head * 0.82 };
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(back.x, back.y);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(b.x, b.y);
  ctx.lineTo(b.x - Math.cos(ang - 0.5) * head, b.y - Math.sin(ang - 0.5) * head);
  ctx.lineTo(b.x - Math.cos(ang) * head * 0.7, b.y - Math.sin(ang) * head * 0.7);
  ctx.lineTo(b.x - Math.cos(ang + 0.5) * head, b.y - Math.sin(ang + 0.5) * head);
  ctx.closePath();
  ctx.fill();
}

export function pickInk(g: [string, string] | null, alpha = 1): string {
  if (!g) return `rgba(255,255,255,${alpha})`;
  const lum = (hex: string) => {
    const n = parseInt(hex.slice(1), 16);
    return (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  };
  const dark = (lum(g[0]) + lum(g[1])) / 2 < 0.55;
  return dark ? `rgba(255,255,255,${alpha})` : `rgba(20,20,22,${alpha})`;
}
