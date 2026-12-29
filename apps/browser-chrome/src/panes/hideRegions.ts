import { t as tr } from "@melon/i18n";
/**
 * Hiding part of a picture: blur, pixelate or a solid block. Used by the screenshot composition and by the video
 * recording layer, so a hidden area never reaches the output in the clear. The blur is made by shrinking the region to a
 * few dozen pixels and enlarging it again — there is not enough left to read, whatever the zoom.
 */
export type HideMode = "blur" | "pixelate" | "solid";

export const HIDE_MODES: { value: HideMode; label: string }[] = [
  { value: "blur", label: tr("Blur") },
  { value: "pixelate", label: tr("Pixelate") },
  { value: "solid", label: tr("Solid") },
];

export const parseHideMode = (v: unknown): HideMode => (v === "pixelate" || v === "solid" ? v : "blur");

let scratch: HTMLCanvasElement | null = null;

function tiny(w: number, h: number): CanvasRenderingContext2D {
  scratch ??= document.createElement("canvas");
  scratch.width = Math.max(1, Math.round(w));
  scratch.height = Math.max(1, Math.round(h));
  return scratch.getContext("2d")!;
}

/** `d` grown to whole device pixels, so no sliver of the original shows along an edge. */
function snap(ctx: CanvasRenderingContext2D, d: { x: number; y: number; w: number; h: number }) {
  const m = ctx.getTransform();
  if (m.b !== 0 || m.c !== 0 || m.a <= 0 || m.d <= 0) return d;
  const x = (Math.floor(d.x * m.a + m.e) - m.e) / m.a;
  const y = (Math.floor(d.y * m.d + m.f) - m.f) / m.d;
  const r = (Math.ceil((d.x + d.w) * m.a + m.e) - m.e) / m.a;
  const b = (Math.ceil((d.y + d.h) * m.d + m.f) - m.f) / m.d;
  return { x, y, w: r - x, h: b - y };
}

/**
 * Draw `src`'s region (sx,sy,sw,sh — in the source's own pixels) hidden into (dx,dy,dw,dh) of `ctx`. The pixels there
 * are REPLACED, not painted over: a see-through capture (a glass window's sidebar) makes a see-through patch, and the
 * original would show through it. So `ctx` should hold only the picture being hidden, with any backdrop on its own layer.
 */
export function drawHidden(
  ctx: CanvasRenderingContext2D,
  src: CanvasImageSource,
  s: { x: number; y: number; w: number; h: number },
  d: { x: number; y: number; w: number; h: number },
  mode: HideMode,
): void {
  if (d.w < 1 || d.h < 1) return;
  d = snap(ctx, d);
  if (mode === "solid") {
    ctx.save();
    ctx.fillStyle = "#16161a";
    ctx.fillRect(d.x, d.y, d.w, d.h);
    ctx.restore();
    return;
  }
  // Cells: a pixelate cell is ~1/7 of the short side; the blur works from a coarser grid still, then smooths it.
  const short = Math.min(d.w, d.h);
  const cell = Math.max(mode === "pixelate" ? 8 : 12, short / (mode === "pixelate" ? 7 : 5));
  const tw = Math.max(2, Math.ceil(d.w / cell));
  const th = Math.max(2, Math.ceil(d.h / cell));
  const t = tiny(tw, th);
  t.imageSmoothingEnabled = true;
  t.imageSmoothingQuality = "medium";
  t.clearRect(0, 0, tw, th);
  t.drawImage(src, s.x, s.y, s.w, s.h, 0, 0, tw, th);
  ctx.save();
  ctx.beginPath();
  ctx.rect(d.x, d.y, d.w, d.h);
  ctx.clip();
  ctx.clearRect(d.x, d.y, d.w, d.h);
  ctx.imageSmoothingEnabled = mode === "blur";
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(scratch!, 0, 0, tw, th, d.x, d.y, d.w, d.h);
  ctx.restore();
}
