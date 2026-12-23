/**
 * Draws one frame of a Video Studio scene (videoScene) onto a canvas: the only drawing code, shared by the live
 * preview and the export. The pictures of the moment are handed in (a <video> element or a decoded frame).
 */
import { squirclePath } from "./squircle.js";
import { StackedAlphaUnpacker } from "./stackedAlpha.js";
import { drawHidden } from "./hideRegions.js";
import { drawCaption } from "./captionStyles.js";
import type { HideBox, Rect, Scene } from "./videoScene.js";

/** A picture to draw: `w` × `h` are its frame's pixels (a stacked-alpha frame is twice the height it shows at). */
export interface Picture {
  src: CanvasImageSource;
  w: number;
  h: number;
}

export interface Plates {
  bg: CanvasImageSource | null;
  glass: CanvasImageSource | null;
  overlay: CanvasImageSource | null;
}

interface Bubble {
  rect: Rect;
  radius: number;
  squircle?: boolean;
  alpha: boolean;
  mirror?: boolean;
  cropSquare?: boolean;
  shadow?: boolean;
  ring?: boolean;
  hides?: HideBox[];
}

/** Holds what is worth keeping between frames (the GPU unpackers, the bubble's shadow). One per preview/export. */
export class SceneDrawer {
  private unpackers = new Map<string, StackedAlphaUnpacker>();
  private shadow: { key: string; canvas: HTMLCanvasElement; pad: number } | null = null;

  /** `t`: recording (source) seconds, for the hidden areas; `tOut`: output seconds, for the captions. */
  draw(
    ctx: CanvasRenderingContext2D,
    scene: Scene,
    plates: Plates,
    rec: Picture | null,
    cam: Picture | null,
    t: number,
    tOut: number,
  ): void {
    const { width: w, height: h } = scene;
    ctx.clearRect(0, 0, w, h);
    if (plates.bg) ctx.drawImage(plates.bg, 0, 0, w, h);
    if (plates.glass) ctx.drawImage(plates.glass, 0, 0, w, h);
    const r = scene.rec;
    if (rec) this.video(ctx, "rec", rec, { rect: r.rect, radius: r.radius, alpha: r.alpha, hides: r.hides }, t);
    const c = scene.cam;
    if (cam && c?.picture)
      this.video(
        ctx,
        "cam",
        cam,
        { rect: c.rect, radius: c.radius, squircle: c.squircle, alpha: c.picture.alpha, mirror: true, cropSquare: true, shadow: c.shadow, ring: c.ring },
        t,
      );
    if (plates.overlay) ctx.drawImage(plates.overlay, 0, 0, w, h);
    const cap = scene.captions?.items.find((x) => tOut >= x.t0 && tOut < x.t1);
    if (cap) drawCaption(ctx, w, h, cap, tOut, scene.captions!.look);
  }

  private video(ctx: CanvasRenderingContext2D, slot: string, pic: Picture, spec: Bubble, t: number): void {
    const { rect: r, radius } = spec;
    let src = pic.src;
    let sw = pic.w,
      sh = pic.h;
    if (spec.alpha) {
      sh = Math.floor(pic.h / 2);
      let u = this.unpackers.get(slot);
      if (!u || u.w !== sw || u.h !== sh) {
        u?.dispose();
        this.unpackers.set(slot, (u = new StackedAlphaUnpacker(sw, sh)));
      }
      src = u.draw(pic.src as CanvasImageSource & TexImageSource);
    }
    let sx = 0,
      sy = 0;
    if (spec.cropSquare) {
      const side = Math.min(sw, sh);
      sx = (sw - side) / 2;
      sy = (sh - side) / 2;
      sw = sh = side;
    }
    const frame = () => {
      ctx.beginPath();
      if (spec.squircle) squirclePath(ctx, r.x, r.y, r.w, r.h, radius);
      else ctx.roundRect(r.x, r.y, r.w, r.h, Math.min(radius, r.w / 2, r.h / 2));
    };
    if (spec.shadow) {
      const s = this.shadowFor(r.w, radius, !!spec.squircle);
      ctx.drawImage(s.canvas, r.x - s.pad, r.y - s.pad);
    }
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    if (radius > 0) {
      frame();
      ctx.clip();
    }
    if (spec.mirror) {
      ctx.translate(r.x + r.w, r.y);
      ctx.scale(-1, 1);
      ctx.drawImage(src, sx, sy, sw, sh, 0, 0, r.w, r.h);
    } else ctx.drawImage(src, sx, sy, sw, sh, r.x, r.y, r.w, r.h);
    // Hidden areas, made from the picture itself (so nothing of them reaches the output in the clear).
    for (const h of spec.hides ?? []) {
      if (t < h.t0 - 1e-6 || t >= h.t1) continue;
      drawHidden(
        ctx,
        src,
        { x: sx + h.x * sw, y: sy + h.y * sh, w: h.w * sw, h: h.h * sh },
        { x: r.x + h.x * r.w, y: r.y + h.y * r.h, w: h.w * r.w, h: h.h * r.h },
        h.mode,
      );
    }
    ctx.restore();
    if (spec.ring) {
      ctx.save();
      frame();
      ctx.lineWidth = Math.max(1.5, r.w * 0.018);
      ctx.strokeStyle = "rgba(255,255,255,0.85)";
      ctx.stroke();
      ctx.restore();
    }
  }

  /** The bubble's soft shadow (and dark backing), rendered once per size. */
  private shadowFor(d: number, radius: number, squircle: boolean): { canvas: HTMLCanvasElement; pad: number } {
    const key = `${d.toFixed(2)}|${radius.toFixed(2)}|${squircle}`;
    if (this.shadow?.key === key) return this.shadow;
    const pad = Math.ceil(d * 0.2);
    const c = document.createElement("canvas");
    c.width = c.height = Math.max(1, Math.round(d + pad * 2));
    const x = c.getContext("2d")!;
    x.shadowColor = "rgba(0,0,0,0.35)";
    x.shadowBlur = d * 0.08;
    x.shadowOffsetY = d * 0.02;
    x.fillStyle = "#111";
    x.beginPath();
    if (squircle) squirclePath(x, pad, pad, d, d, radius);
    else x.roundRect(pad, pad, d, d, Math.min(radius, d / 2));
    x.fill();
    this.shadow = { key, canvas: c, pad };
    return this.shadow;
  }

  dispose(): void {
    this.unpackers.forEach((u) => u.dispose());
    this.unpackers.clear();
    this.shadow = null;
  }
}
