/**
 * Shared composition pipeline for the Screenshot AND Video studios. Both render the SAME way: a background preset
 * (studioBackgrounds) → a soft multi-layer drop shadow → title/subtitle → the media as a rounded card → annotations
 * → an optional watermark. The ONLY difference is the media source — an <img> (screenshot, with an optional
 * source-crop) or a <video> frame.
 *
 * Everything that doesn't change frame to frame (background, shadow, text) is baked into a cached "plate" bitmap at
 * the destination's device resolution, so the video editor (preview + export) only draws plate + frame +
 * annotations per frame — no per-frame blur or background rendering.
 *
 * Units: the composition is laid out in MEDIA pixels (the media is drawn 1:1). Sizes the user picks (padding,
 * radius, text sizes) are "reference units" multiplied by `unitFor(media)`, so a small region capture and a Retina
 * full-window capture come out with the same proportions.
 */
import { drawBackground, getBgSource, isTransparentBg, lumIn } from "./studioBackgrounds.js";
import { captionFont, studioFont, titleFont } from "./studioFonts.js";
import type { ShadowLevel, StudioStyle } from "./studioStyle.js";

export interface Pt {
  x: number;
  y: number;
}

import { drawHidden, type HideMode } from "./hideRegions.js";

export type Annotation =
  | { kind: "pen"; color: string; width: number; points: Pt[] }
  | { kind: "highlight"; color: string; width: number; points: Pt[] }
  | { kind: "arrow"; color: string; width: number; a: Pt; b: Pt }
  | { kind: "rect"; color: string; width: number; a: Pt; b: Pt }
  /** Hides what is under it (screenshots; a video keeps its hidden areas apart, with a time span). */
  | { kind: "hide"; mode: HideMode; a: Pt; b: Pt };

/** What the composition needs: the persisted style plus this capture's text/aspect and its own corners. */
export interface FrameOpts {
  style: StudioStyle;
  title: string;
  caption: string;
  ratio: number | null;
  /** The media's own corner radius in its pixels (a captured/recorded window). The card keeps exactly that. */
  mediaRadius?: number;
  /** The media already has transparent rounded corners (a window PNG): never clip it, the shadow follows them. */
  ownCorners?: boolean;
  /** A see-through (glass) window: under it the background shows BLURRED and saturated, clipped to the window's
   *  rounded rect, the way macOS draws a behind-window material. */
  glass?: GlassOpts | null;
}

/** The glass backdrop: how many media pixels make a point (the capture's backing scale), and an optional tint
 *  (CSS colour, its alpha = strength) laid over the blur — or on its own when there's no background to blur. */
export interface GlassOpts {
  pxPerPt: number;
  tint?: string | null;
}

/** macOS behind-window material, roughly: a ~28 pt Gaussian blur and a saturation boost. */
export const GLASS_BLUR_PT = 28;
export const GLASS_SATURATE = 1.7;

/** Blur radius (standard deviation) in composition units (= media pixels) for a capture at `pxPerPt`. */
export function glassBlurUnits(pxPerPt: number): number {
  return GLASS_BLUR_PT * Math.max(0.5, Math.min(4, pxPerPt || 1));
}

/** Whether a composition gets the blurred glass backdrop: only a framed glass capture over a real background. */
export function hasGlassBackdrop(geo: Geo, o: FrameOpts): boolean {
  return !!o.glass && geo.framed && !isTransparentBg(o.style.bg);
}

export interface Geo {
  w: number;
  h: number;
  imgX: number;
  imgY: number;
  framed: boolean;
  /** Reference-unit scale for this media. */
  u: number;
  /** Card corner radius (media px) and whether the media must be clipped to it. */
  radius: number;
  clip: boolean;
  titleLines: string[];
  captionLines: string[];
  titleLineH: number;
  captionLineH: number;
  titlePx: number;
  captionPx: number;
  titleStartY: number;
  captionStartY: number;
  /** The text block's box (for picking a readable ink colour from the background behind it). */
  textBox: { x: number; y: number; w: number; h: number } | null;
  textX: number;
  markPx: number;
  markX: number;
  markY: number;
}

// Stroke sizes (annotations) scale off a 1200px-wide reference so a thumbnail and a Retina capture both get
// proportionate strokes.
const SIZE_REF = 1200;
export function rscaleFor(mediaW: number): number {
  return (mediaW || SIZE_REF) / SIZE_REF;
}

/** Reference unit for frame sizes: the geometric mean of the media's sides (≈1 for a 1200×830 shot), so tall and
 *  wide captures get comparable padding and text. */
export function unitFor(mediaW: number, mediaH: number): number {
  return Math.max(0.25, Math.sqrt(Math.max(1, mediaW) * Math.max(1, mediaH)) / 1000);
}

export function isFramed(o: FrameOpts): boolean {
  const s = o.style;
  return (
    s.padding > 0 ||
    !isTransparentBg(s.bg) ||
    o.title.trim() !== "" ||
    o.caption.trim() !== "" ||
    o.ratio != null ||
    s.watermark.trim() !== ""
  );
}

export function titleFontCss(o: FrameOpts, px: number): string {
  return titleFont(o.style.titleFont, px);
}
export function captionFontCss(o: FrameOpts, px: number): string {
  return captionFont(o.style.captionFont, px);
}
/** Headline tracking in px for the title face (a designed headline is tightened; display serifs less so). */
function titleTrack(o: FrameOpts, px: number): number {
  return px * studioFont(o.style.titleFont).track;
}

/** Output geometry: margins, a title/subtitle block above (or below) the card, the card, grown to a preset aspect
 *  ratio with the content centred. */
export function computeGeo(mediaW: number, mediaH: number, o: FrameOpts): Geo {
  const sw = mediaW || 1;
  const sh = mediaH || 1;
  const s = o.style;
  const framed = isFramed(o);
  const u = unitFor(sw, sh);
  const own = o.mediaRadius ?? 0;
  // A window brings its own corners: keep exactly them (clip only when they aren't in the pixels — a video).
  const radius = own > 0 ? own : framed ? s.radius * u : 0;
  const clip = radius > 0 && !o.ownCorners;
  const geo: Geo = {
    w: sw,
    h: sh,
    imgX: 0,
    imgY: 0,
    framed,
    u,
    radius,
    clip,
    titleLines: [],
    captionLines: [],
    titleLineH: 0,
    captionLineH: 0,
    titlePx: 0,
    captionPx: 0,
    titleStartY: 0,
    captionStartY: 0,
    textBox: null,
    textX: sw / 2,
    markPx: 0,
    markX: 0,
    markY: 0,
  };
  if (!framed) return geo;
  const pad = s.padding * u;
  const titlePx = s.titleSize * u;
  const captionPx = s.captionSize * u;
  const titleLineH = titlePx * 1.14;
  const captionLineH = captionPx * 1.42;
  const wrapW = Math.max(sw * 0.96, 200 * u);
  const titleLines = wrapLines(o.title, titleFontCss(o, titlePx), wrapW, titleTrack(o, titlePx));
  const captionLines = wrapLines(o.caption, captionFontCss(o, captionPx), wrapW);
  const hasText = titleLines.length + captionLines.length > 0;
  const innerGap = titleLines.length && captionLines.length ? captionPx * 0.6 : 0;
  const textH = titleLines.length * titleLineH + innerGap + captionLines.length * captionLineH;
  // Gap between the text block and the card: proportional to the text so it reads as one unit, never cramped.
  const gapToCard = hasText ? Math.max(22 * u, (titleLines.length ? titlePx : captionPx) * 0.8) : 0;
  // The text side keeps a minimum margin even with zero padding, so a headline never touches the edge.
  const edge = hasText ? Math.max(pad, 40 * u) : pad;
  const baseW = sw + pad * 2;
  const baseH = sh + pad + edge + textH + gapToCard;
  let w = baseW;
  let h = baseH;
  if (o.ratio != null) {
    if (baseW / baseH < o.ratio) w = baseH * o.ratio;
    else h = baseW / o.ratio;
  }
  const ex = (w - baseW) / 2;
  const ey = (h - baseH) / 2;
  const imgX = pad + ex;
  let imgY: number, textTop: number;
  if (s.textPos === "bottom") {
    imgY = ey + pad;
    textTop = imgY + sh + gapToCard;
  } else {
    textTop = ey + edge;
    imgY = textTop + textH + gapToCard;
  }
  const markPx = 15 * u;
  const markMargin = Math.max(Math.min(pad * 0.42, 34 * u), 14 * u);
  return {
    ...geo,
    w,
    h,
    imgX,
    imgY,
    titleLines,
    captionLines,
    titleLineH,
    captionLineH,
    titlePx,
    captionPx,
    titleStartY: textTop + titleLineH / 2,
    captionStartY: textTop + titleLines.length * titleLineH + innerGap + captionLineH / 2,
    textBox: hasText ? { x: imgX, y: textTop, w: sw, h: textH } : null,
    textX: s.textAlign === "left" ? imgX : w / 2,
    markPx,
    markX: s.markPos === "bl" ? markMargin : s.markPos === "bc" ? w / 2 : w - markMargin,
    markY: h - markMargin - markPx / 2,
  };
}

/** Multi-layer shadow recipes in reference units: a tight contact shadow, a mid shadow and a wide ambient one —
 *  layered like a real soft light, instead of one big blurry blob. */
export const SHADOWS: Record<ShadowLevel, { blur: number; y: number; a: number }[]> = {
  none: [],
  soft: [
    { blur: 3, y: 1, a: 0.1 },
    { blur: 18, y: 6, a: 0.1 },
    { blur: 56, y: 22, a: 0.12 },
  ],
  medium: [
    { blur: 4, y: 2, a: 0.14 },
    { blur: 26, y: 10, a: 0.17 },
    { blur: 80, y: 34, a: 0.24 },
  ],
  strong: [
    { blur: 6, y: 3, a: 0.22 },
    { blur: 38, y: 16, a: 0.26 },
    { blur: 120, y: 54, a: 0.36 },
  ],
};

export interface PaintArgs {
  geo: Geo;
  opts: FrameOpts;
  /** The media to draw: an <img> (screenshot) or a <video> element (current frame). */
  media: CanvasImageSource;
  mediaW: number; // displayed media size (crop.w for screenshots, video width for video)
  mediaH: number;
  /** Source-crop rect in the media's own pixels (screenshots); null draws the whole media (video). */
  crop?: { x: number; y: number; w: number; h: number } | null;
  annotations: Annotation[];
  draft?: Annotation | null;
}

/** Bumped when web fonts finish loading so cached plates re-render their text. */
let fontEpoch = 0;
export function invalidatePlates(): void {
  fontEpoch++;
  plates.clear();
  glassCache.clear();
}

/** Paint one composed frame. `scale` is the view scale (the canvas may already be DPR-transformed by the caller). */
export function paintComposition(ctx: CanvasRenderingContext2D, scale: number, a: PaintArgs): void {
  const { geo, opts, media, mediaW, mediaH, crop } = a;
  ctx.save();
  ctx.scale(scale, scale);
  ctx.clearRect(0, 0, geo.w, geo.h);
  const S = Math.abs(ctx.getTransform().a) || 1; // device pixels per composition unit

  paintPlate(ctx, geo, opts, mediaW, mediaH, S);
  paintGlass(ctx, geo, opts, mediaW, mediaH, S);

  if (a.annotations.some((an) => an.kind === "hide")) {
    // Hidden areas replace pixels of the picture, so it is put together on its own layer and laid over the backdrop.
    const layer = document.createElement("canvas");
    layer.width = Math.max(1, Math.ceil(geo.w * S));
    layer.height = Math.max(1, Math.ceil(geo.h * S));
    const lc = layer.getContext("2d")!;
    lc.scale(S, S);
    paintMedia(lc, a);
    ctx.drawImage(layer, 0, 0, layer.width / S, layer.height / S);
  } else paintMedia(ctx, a);

  paintAnnotations(ctx, a);
  paintWatermark(ctx, geo, opts, S);
  ctx.restore();
}

/** The picture and its hidden areas, in composition units. `ctx` holds nothing else (see drawHidden). */
export function paintMedia(ctx: CanvasRenderingContext2D, a: PaintArgs): void {
  const { geo, media, mediaW, mediaH, crop } = a;
  ctx.save();
  if (geo.clip) {
    roundRect(ctx, geo.imgX, geo.imgY, mediaW, mediaH, geo.radius);
    ctx.clip();
  }
  ctx.imageSmoothingQuality = "high";
  if (crop) ctx.drawImage(media, crop.x, crop.y, crop.w, crop.h, geo.imgX, geo.imgY, mediaW, mediaH);
  else ctx.drawImage(media, geo.imgX, geo.imgY, mediaW, mediaH);
  // Hidden areas are made from the media itself, under every other mark.
  paintHides(ctx, a, a.draft ? [...a.annotations, a.draft] : a.annotations);
  ctx.restore();
}

export function paintHides(
  ctx: CanvasRenderingContext2D,
  a: Pick<PaintArgs, "geo" | "media" | "mediaW" | "crop">,
  annotations: Annotation[],
): void {
  const { geo, media, mediaW, crop } = a;
  for (const an of annotations) {
    if (an.kind !== "hide") continue;
    const x = Math.min(an.a.x, an.b.x),
      y = Math.min(an.a.y, an.b.y);
    const w = Math.abs(an.b.x - an.a.x),
      h = Math.abs(an.b.y - an.a.y);
    const k = crop ? mediaW / crop.w : 1;
    const cx = crop?.x ?? 0,
      cy = crop?.y ?? 0;
    drawHidden(ctx, media, { x, y, w, h }, { x: geo.imgX + (x - cx) * k, y: geo.imgY + (y - cy) * k, w: w * k, h: h * k }, an.mode);
  }
}

/* The pieces below draw in COMPOSITION units on a context already scaled by the caller (S = device px per unit).
 * The screenshot paints them all at once; the video scene bakes the static ones into its own layers. */

/** Background + layered shadow + title/subtitle (the cached plate). */
export function paintPlate(
  ctx: CanvasRenderingContext2D,
  geo: Geo,
  opts: FrameOpts,
  mediaW: number,
  mediaH: number,
  S: number,
): void {
  if (!geo.framed) return;
  const plate = getPlate(geo, opts, mediaW, mediaH, S);
  if (plate) ctx.drawImage(plate, 0, 0, geo.w, geo.h);
}

/** What shows through a see-through window: the blurred background and its tint, clipped to its rounded rect. */
export function paintGlass(
  ctx: CanvasRenderingContext2D,
  geo: Geo,
  opts: FrameOpts,
  mediaW: number,
  mediaH: number,
  S: number,
): void {
  if (!opts.glass) return;
  if (hasGlassBackdrop(geo, opts)) {
    const g = getGlassBackdrop(geo, opts, mediaW, mediaH, S);
    if (g) ctx.drawImage(g.canvas, g.x, g.y, g.w, g.h);
  }
  // The window's own tint (a recorded glass window brings it): over the blur, or over nothing.
  if (opts.glass.tint) {
    ctx.save();
    roundRect(ctx, geo.imgX, geo.imgY, mediaW, mediaH, geo.radius);
    ctx.fillStyle = opts.glass.tint;
    ctx.fill();
    ctx.restore();
  }
}

/** Annotations (+ the one being drawn), in the media's own coordinates, inside the card's clip. */
export function paintAnnotations(
  ctx: CanvasRenderingContext2D,
  a: Pick<PaintArgs, "geo" | "mediaW" | "mediaH" | "crop" | "annotations" | "draft">,
): void {
  const { geo, mediaW, mediaH, crop, annotations, draft } = a;
  if (!annotations.length && !draft) return;
  ctx.save();
  if (geo.clip) {
    roundRect(ctx, geo.imgX, geo.imgY, mediaW, mediaH, geo.radius);
    ctx.clip();
  }
  // Annotations live in the media's own coordinate space → offset into the placed media.
  ctx.translate(geo.imgX - (crop?.x ?? 0), geo.imgY - (crop?.y ?? 0));
  for (const an of annotations) if (an.kind !== "hide") drawAnnotation(ctx, an);
  if (draft) drawAnnotation(ctx, draft);
  ctx.restore();
}

/** The watermark — drawn after the media: with little padding the corner overlaps the card, and it must stay on top. */
export function paintWatermark(ctx: CanvasRenderingContext2D, geo: Geo, opts: FrameOpts, S: number): void {
  const mark = opts.style.watermark.trim();
  if (!geo.framed || !mark) return;
  ctx.save();
  ctx.font = `600 ${geo.markPx}px "Inter", sans-serif`;
  ctx.textBaseline = "middle";
  ctx.textAlign = opts.style.markPos === "bl" ? "left" : opts.style.markPos === "bc" ? "center" : "right";
  const light = inkFor(opts, geo, "mark") === "light";
  ctx.fillStyle = light ? "rgba(255,255,255,0.78)" : "rgba(17,17,20,0.62)";
  if (light) {
    ctx.shadowColor = "rgba(0,0,0,0.25)";
    ctx.shadowBlur = geo.markPx * 0.5 * S;
  }
  ctx.fillText(mark, geo.markX, geo.markY);
  ctx.restore();
}

// ── The static plate (background + shadow + text), cached ───────────────────────────────────────────

const plates = new Map<string, HTMLCanvasElement>();

function getPlate(geo: Geo, o: FrameOpts, mw: number, mh: number, S: number): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;
  const s = o.style;
  const key = JSON.stringify([
    geo.w,
    geo.h,
    geo.imgX,
    geo.imgY,
    geo.radius,
    mw,
    mh,
    S,
    s.bg,
    s.shadow,
    s.titleFont,
    s.captionFont,
    s.textAlign,
    s.textInk,
    geo.titleLines,
    geo.captionLines,
    geo.titlePx,
    geo.captionPx,
    geo.titleStartY,
    o.ownCorners ?? false,
    fontEpoch,
  ]);
  const hit = plates.get(key);
  if (hit) return hit;
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.ceil(geo.w * S));
  c.height = Math.max(1, Math.ceil(geo.h * S));
  const ctx = c.getContext("2d");
  if (!ctx) return null;
  ctx.scale(c.width / geo.w, c.height / geo.h);
  drawBackground(ctx, s.bg, 0, 0, geo.w, geo.h, S);
  drawShadow(ctx, geo, mw, mh, s.shadow, S);
  drawText(ctx, geo, o, S);
  plates.set(key, c);
  // Keep a few (preview + export sizes) — each is a full-size bitmap.
  while (plates.size > 4) plates.delete(plates.keys().next().value!);
  return c;
}

// ── The glass backdrop, cached ──────────────────────────────────────────────────────────────────────

const glassCache = new Map<string, GlassBackdrop>();
interface GlassBackdrop {
  canvas: HTMLCanvasElement;
  /** Where it goes, in composition units (the window's bounds). */
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The background as macOS shows it through a glass window: blurred (~28 pt) and saturated, clipped EXACTLY to the
 *  window's rounded rect, so its transparent corners still show the sharp background with a clean edge. Built once
 *  per background/frame (it only covers the window's bounds) and cached. The blur runs on a downsampled copy — a
 *  wide Gaussian has no detail to lose — and on a margin of real background around the window, so its edges don't
 *  fade in from transparent. */
function getGlassBackdrop(geo: Geo, o: FrameOpts, mw: number, mh: number, S: number): GlassBackdrop | null {
  if (typeof document === "undefined" || !o.glass) return null;
  const s = o.style;
  const blur = glassBlurUnits(o.glass.pxPerPt);
  const key = JSON.stringify([geo.w, geo.h, geo.imgX, geo.imgY, geo.radius, mw, mh, S, s.bg, blur]);
  const hit = glassCache.get(key);
  if (hit) return hit;
  const src = getBgSource(s.bg, geo.w / geo.h);
  if (!src.canvas) return null;
  // The region the blur reads: the window plus 3σ of background around it.
  const m = blur * 3;
  const rx = geo.imgX - m,
    ry = geo.imgY - m,
    rw = mw + m * 2,
    rh = mh + m * 2;
  // Downsample so the blur is ~6 device px wide in the work canvas (cheap, and indistinguishable once upscaled).
  const k = Math.max(1, Math.min(16, (blur * S) / 6));
  const ws = S / k; // work px per unit
  const work = document.createElement("canvas");
  work.width = Math.max(1, Math.ceil(rw * ws));
  work.height = Math.max(1, Math.ceil(rh * ws));
  const wc = work.getContext("2d");
  if (!wc) return null;
  wc.scale(ws, ws);
  wc.translate(-rx, -ry);
  wc.imageSmoothingEnabled = true;
  wc.imageSmoothingQuality = "high";
  // Past the composition's edges, a slightly enlarged copy stands in for "more background" (edge clamp).
  wc.drawImage(src.canvas, -m, -m, geo.w + m * 2, geo.h + m * 2);
  wc.drawImage(src.canvas, 0, 0, geo.w, geo.h);
  const blurred = document.createElement("canvas");
  blurred.width = work.width;
  blurred.height = work.height;
  const bc = blurred.getContext("2d");
  if (!bc) return null;
  bc.filter = `blur(${blur * ws}px) saturate(${GLASS_SATURATE})`;
  bc.drawImage(work, 0, 0);
  // Final: the window's bounds at device resolution, clipped to its exact rounded rect.
  const out = document.createElement("canvas");
  out.width = Math.max(1, Math.ceil(mw * S));
  out.height = Math.max(1, Math.ceil(mh * S));
  const oc = out.getContext("2d");
  if (!oc) return null;
  oc.scale(out.width / mw, out.height / mh);
  roundRect(oc, 0, 0, mw, mh, geo.radius);
  oc.clip();
  oc.imageSmoothingEnabled = true;
  oc.imageSmoothingQuality = "high";
  oc.drawImage(blurred, -m, -m, rw, rh);
  const g: GlassBackdrop = { canvas: out, x: geo.imgX, y: geo.imgY, w: mw, h: mh };
  glassCache.set(key, g);
  while (glassCache.size > 4) glassCache.delete(glassCache.keys().next().value!);
  return g;
}

/** Layered drop shadow that follows the card's rounded shape. The shape itself is drawn far off-canvas and only its
 *  shadow is shifted back in, clipped to OUTSIDE the card — so a see-through (glass) window capture doesn't get a
 *  dark slab behind it, and the shadow follows a window's own corners exactly. */
function drawShadow(
  ctx: CanvasRenderingContext2D,
  geo: Geo,
  mw: number,
  mh: number,
  level: ShadowLevel,
  S: number,
): void {
  const layers = SHADOWS[level];
  if (!layers.length) return;
  const { u, imgX: x, imgY: y, radius: r } = geo;
  const inset = 1 / S; // let the shadow tuck one device pixel under the card edge (no light seam)
  ctx.save();
  const outside = new Path2D();
  outside.rect(0, 0, geo.w, geo.h);
  outside.roundRect(x + inset, y + inset, mw - inset * 2, mh - inset * 2, Math.max(0, r - inset));
  ctx.clip(outside, "evenodd");
  const off = geo.w + 100;
  ctx.fillStyle = "#000";
  for (const l of layers) {
    ctx.shadowColor = `rgba(0,0,0,${l.a})`;
    ctx.shadowBlur = l.blur * u * S;
    ctx.shadowOffsetX = off * S;
    ctx.shadowOffsetY = l.y * u * S;
    ctx.beginPath();
    ctx.roundRect(x - off, y, mw, mh, r);
    ctx.fill();
  }
  ctx.restore();
}

/** "light" or "dark" ink for the text block or the watermark, from the style or the background behind it. */
export function inkFor(o: FrameOpts, geo: Geo, what: "text" | "mark"): "light" | "dark" {
  if (o.style.textInk !== "auto" && what === "text") return o.style.textInk;
  if (isTransparentBg(o.style.bg)) return "dark";
  const src = getBgSource(o.style.bg, geo.w / geo.h);
  let l: number | null;
  if (what === "text" && geo.textBox) {
    const b = geo.textBox;
    l = lumIn(src, b.x / geo.w, b.y / geo.h, (b.x + b.w) / geo.w, (b.y + b.h) / geo.h);
  } else {
    const fx = geo.markX / geo.w;
    l = lumIn(src, Math.max(0, fx - 0.12), 0.85, Math.min(1, fx + 0.12), 1);
  }
  return l == null || l < 0.6 ? "light" : "dark";
}

function drawText(ctx: CanvasRenderingContext2D, geo: Geo, o: FrameOpts, S: number): void {
  if (!geo.titleLines.length && !geo.captionLines.length) return;
  const light = inkFor(o, geo, "text") === "light";
  ctx.save();
  ctx.textAlign = o.style.textAlign === "left" ? "left" : "center";
  ctx.textBaseline = "middle";
  if (light) {
    // A faint, wide shadow keeps white type legible over bright parts of a busy background.
    ctx.shadowColor = "rgba(0,0,0,0.22)";
    ctx.shadowBlur = geo.titlePx * 0.35 * S;
    ctx.shadowOffsetY = geo.titlePx * 0.04 * S;
  }
  if (geo.titleLines.length) {
    ctx.fillStyle = light ? "#ffffff" : "#111114";
    ctx.font = titleFontCss(o, geo.titlePx);
    setTracking(ctx, titleTrack(o, geo.titlePx));
    geo.titleLines.forEach((ln, i) => ctx.fillText(ln, geo.textX, geo.titleStartY + i * geo.titleLineH));
    setTracking(ctx, 0);
  }
  if (geo.captionLines.length) {
    ctx.fillStyle = light ? "rgba(255,255,255,0.8)" : "rgba(17,17,20,0.68)";
    ctx.font = captionFontCss(o, geo.captionPx);
    geo.captionLines.forEach((ln, i) => ctx.fillText(ln, geo.textX, geo.captionStartY + i * geo.captionLineH));
  }
  ctx.restore();
}

function setTracking(ctx: CanvasRenderingContext2D, px: number): void {
  if ("letterSpacing" in ctx) ctx.letterSpacing = `${px}px`;
}

// ── Canvas helpers (shared) ─────────────────────────────────────────────────────────────────────────
const _measure: CanvasRenderingContext2D | null =
  typeof document !== "undefined" ? document.createElement("canvas").getContext("2d") : null;

export function wrapLines(text: string, font: string, maxWidth: number, tracking = 0): string[] {
  if (!text.trim()) return [];
  if (!_measure) return text.split("\n");
  _measure.font = font;
  setTracking(_measure, tracking);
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
  setTracking(_measure, 0);
  return lines;
}

export function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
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
  } else if (a.kind === "hide") {
    // Only ever seen while being drawn (a finished hidden area is the hidden picture itself).
    const x = Math.min(a.a.x, a.b.x),
      y = Math.min(a.a.y, a.b.y),
      w = Math.abs(a.b.x - a.a.x),
      h = Math.abs(a.b.y - a.a.y);
    ctx.save();
    ctx.lineWidth = 2;
    ctx.setLineDash([8, 6]);
    ctx.strokeStyle = "rgba(0,0,0,0.55)";
    ctx.strokeRect(x, y, w, h);
    ctx.lineDashOffset = 7;
    ctx.strokeStyle = "rgba(255,255,255,0.95)";
    ctx.strokeRect(x, y, w, h);
    ctx.restore();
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
