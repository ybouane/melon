/**
 * The Video Studio's scene: what one frame of the edit shows, built from editor state. Pure (no DOM), so it's
 * unit-tested. The live preview (videoPlayer) and the export (videoExport) both draw it with videoDraw, so what
 * is seen is what is saved.
 *
 * Bottom to top: the framing plate (background preset, shadow, title) and, for a glass recording, the blurred
 * backdrop (static canvases); the recording; the webcam bubble; annotations + watermark (static); captions.
 */
import { starts, totalDurationAll, type Seg } from "./videoSegments.js";
import type { HideMode } from "./hideRegions.js";
import { mapCaptions, type Caption } from "./captions.js";
import type { CaptionLook } from "./captionStyles.js";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** How the webcam shows: a circle or a squircle, each with or without a light ring; the person alone (background
 *  removed, no frame); or not at all (its voice still plays). */
export type CamStyle = "circle-ring" | "circle" | "squircle-ring" | "squircle" | "cutout" | "off";

/** A squircle's corner radius as a share of its side: as large as Apple's continuous corners allow on a square. */
export const SQUIRCLE_RADIUS = 0.32;

/** A hidden area of the recording: a box in shares of the frame (from its top left), over a span of source time. */
export interface HideBox {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  t0: number;
  t1: number;
  mode: HideMode;
  /** What the detector found there ("Email"); a hand-drawn area has none. */
  label?: string;
}

export interface SceneCamera {
  url: string;
  /** Seconds after the screen recording began that the camera started. */
  offset: number;
  duration: number;
  style: CamStyle;
  /** The clip without its background (stacked alpha), for the cutout style. */
  cutoutUrl?: string | null;
  /** Bubble size as a share of the recording's shorter side (0…1). */
  size: number;
  /** The bubble's centre, as shares of the recording's width and height (from the top left). Kept inside it. */
  at: { x: number; y: number };
  /** The camera clip has a microphone track and it's on. */
  voice: boolean;
}

export interface SceneInput {
  width: number;
  height: number;
  fps: number;
  /** The pieces to lay out back to back, each at its own speed (the export passes the kept ones; the preview all). */
  segments: Seg[];
  /** Areas of the recording to hide, with their time spans (source seconds). */
  hides?: HideBox[];
  /** Captions in the recording's own time, and how they look (none = no captions). */
  captions?: { items: Caption[]; look: CaptionLook } | null;
  /** `sound`: the recording's own audio (the system's sound, when it was recorded) is heard, at `level` (0…1). */
  rec: { url: string; duration: number; alpha: boolean; sound?: boolean; level?: number };
  /** The recording's placement and corner radius in project pixels. */
  rect: Rect;
  radius: number;
  camera?: SceneCamera | null;
}

/** One stretch of the project's timeline: it starts `at` seconds in and plays source `a`…`b` at `speed`. */
export interface Piece {
  at: number;
  a: number;
  b: number;
  speed: number;
}

export interface SceneRecording {
  url: string;
  duration: number;
  alpha: boolean;
  rect: Rect;
  radius: number;
  hides: HideBox[];
  /** 0 = not heard. */
  gain: number;
}

export interface SceneBubble {
  /** The file whose picture is shown (the cutout's for the cutout style); null = hidden, only its voice. */
  picture: { url: string; alpha: boolean } | null;
  /** The camera clip itself, when its microphone is on. */
  voiceUrl: string | null;
  offset: number;
  duration: number;
  rect: Rect;
  radius: number;
  squircle: boolean;
  shadow: boolean;
  ring: boolean;
}

export interface Scene {
  width: number;
  height: number;
  fps: number;
  /** Seconds of the output. */
  duration: number;
  pieces: Piece[];
  rec: SceneRecording;
  cam: SceneBubble | null;
  /** On the project's timeline. */
  captions: { items: Caption[]; look: CaptionLook } | null;
}

/** The webcam bubble: a square `d` (a share of the recording `box`'s shorter side) centred at `at` (shares of `box`,
 *  from its top left), kept wholly inside `bounds` (the whole canvas: it may sit on the padding beside the recording),
 *  and its corner radius. Same units as `box`. */
export function cameraBubble(
  box: Rect,
  style: CamStyle,
  size: number,
  at: { x: number; y: number },
  bounds: Rect = box,
): { x: number; y: number; d: number; r: number } {
  const d = Math.min(box.w, box.h, bounds.w, bounds.h) * Math.min(1, size);
  const x = Math.min(Math.max(box.x + at.x * box.w - d / 2, bounds.x), bounds.x + bounds.w - d);
  const y = Math.min(Math.max(box.y + at.y * box.h - d / 2, bounds.y), bounds.y + bounds.h - d);
  const r = style.startsWith("circle") ? d / 2 : style.startsWith("squircle") ? d * SQUIRCLE_RADIUS : 0;
  return { x, y, d, r };
}

/** The centre `at` (shares of `box`) that keeps a bubble of `size` wholly inside `bounds`: one dragged past the edge
 *  stops there. */
export function clampCameraAt(
  box: Rect,
  size: number,
  at: { x: number; y: number },
  bounds: Rect = box,
): { x: number; y: number } {
  const b = cameraBubble(box, "circle", size, at, bounds);
  return { x: box.w > 0 ? (b.x + b.d / 2 - box.x) / box.w : 0.5, y: box.h > 0 ? (b.y + b.d / 2 - box.y) / box.h : 0.5 };
}

/** How close (shares of the canvas's shorter side) a dragged bubble gets before it is pulled into place. */
const CENTRE_PULL = 0.02;
const DIAGONAL_PULL = 0.025;
/** A bubble this near both edges of a corner can be pulled onto that corner's diagonal. */
const CORNER_ZONE = 0.2;

/** `clampCameraAt` for a bubble being dragged, with a light magnetism: onto the canvas's middle (each way on its
 *  own), and near a corner onto its diagonal, the same distance from both edges. */
export function snapCameraAt(
  box: Rect,
  size: number,
  at: { x: number; y: number },
  bounds: Rect = box,
): { x: number; y: number } {
  const b = cameraBubble(box, "circle", size, at, bounds);
  const short = Math.min(bounds.w, bounds.h);
  // The room left on the bubble's two sides, each way.
  const left = b.x - bounds.x;
  const top = b.y - bounds.y;
  const right = bounds.w - b.d - left;
  const bottom = bounds.h - b.d - top;
  let { x, y } = b;
  const mx = Math.min(left, right);
  const my = Math.min(top, bottom);
  if (Math.max(mx, my) < short * CORNER_ZONE && Math.abs(mx - my) < short * DIAGONAL_PULL) {
    const m = (mx + my) / 2;
    x = left <= right ? bounds.x + m : bounds.x + bounds.w - b.d - m;
    y = top <= bottom ? bounds.y + m : bounds.y + bounds.h - b.d - m;
  }
  if (Math.abs(left - right) / 2 < short * CENTRE_PULL) x = bounds.x + (bounds.w - b.d) / 2;
  if (Math.abs(top - bottom) / 2 < short * CENTRE_PULL) y = bounds.y + (bounds.h - b.d) / 2;
  return { x: box.w > 0 ? (x + b.d / 2 - box.x) / box.w : 0.5, y: box.h > 0 ? (y + b.d / 2 - box.y) / box.h : 0.5 };
}

/** Where the camera clip sits on the scene's timeline: it began `offset` s into the recording, the scene starts at
 *  `range[0]` of the recording. Null when it doesn't overlap the range at all. */
export function cameraTiming(
  range: [number, number],
  offset: number,
  camDuration: number,
): { startTime: number; sourceStart: number; sourceDuration: number } | null {
  const dur = Math.max(0, range[1] - range[0]);
  const startTime = Math.max(0, offset - range[0]);
  const sourceStart = Math.max(0, range[0] - offset);
  const sourceDuration = Math.min(camDuration - sourceStart, dur - startTime);
  if (!(sourceDuration > 1e-6) || !(camDuration > 0)) return null;
  return { startTime, sourceStart, sourceDuration };
}

/** Frames in the project (what the export encodes). */
export function sceneFrames(duration: number, fps: number): number {
  return Math.max(1, Math.round(duration * fps));
}

/** The camera's own time at recording time `t`, or null when it has no picture then. With `hold`, its first / last
 *  picture stands in outside its range (a camera that started a moment late doesn't pop in). */
export function cameraTimeAt(t: number, offset: number, duration: number, hold: boolean): number | null {
  const c = t - offset;
  if (!(duration > 0)) return null;
  if (hold) return Math.min(Math.max(c, 0), duration);
  return c >= 0 && c < duration ? c : null;
}

/** The piece playing `t` seconds into the output (the last one at and after the end). */
export function pieceAt(pieces: Piece[], t: number): Piece | null {
  for (let i = pieces.length - 1; i >= 0; i--) if (t >= pieces[i]!.at - 1e-6) return pieces[i]!;
  return pieces[0] ?? null;
}

/** A voice or the system sound is left out above this speed (a stretched chipmunk is noise). */
export const MAX_AUDIO_SPEED = 4;

export function buildScene(i: SceneInput): Scene {
  const st = starts(i.segments);
  const pieces = i.segments.map((s, k) => ({ at: st[k]!, a: s.a, b: s.b, speed: s.speed }));
  const gain = i.rec.sound ? Math.max(0, Math.min(1, i.rec.level ?? 1)) : 0;

  let cam: SceneBubble | null = null;
  const c = i.camera;
  if (c && (c.style !== "off" || c.voice)) {
    const cutout = c.style === "cutout" && !!c.cutoutUrl;
    const style: CamStyle = c.style === "off" || (c.style === "cutout" && !cutout) ? "circle-ring" : c.style;
    const b = cameraBubble(i.rect, style, c.size, c.at, { x: 0, y: 0, w: i.width, h: i.height });
    cam = {
      picture: c.style === "off" ? null : cutout ? { url: c.cutoutUrl!, alpha: true } : { url: c.url, alpha: false },
      voiceUrl: c.voice ? c.url : null,
      offset: c.offset,
      duration: c.duration,
      rect: { x: b.x, y: b.y, w: b.d, h: b.d },
      radius: b.r,
      squircle: style.startsWith("squircle"),
      shadow: !cutout,
      ring: style.endsWith("-ring"),
    };
  }

  return {
    width: i.width,
    height: i.height,
    fps: i.fps,
    duration: Math.max(1 / i.fps, totalDurationAll(i.segments)),
    pieces,
    rec: {
      url: i.rec.url,
      duration: i.rec.duration,
      alpha: i.rec.alpha,
      rect: i.rect,
      radius: i.radius,
      hides: i.hides ?? [],
      gain,
    },
    cam,
    captions: i.captions?.items.length ? { items: mapCaptions(i.captions.items, pieces), look: i.captions.look } : null,
  };
}

export interface InstantSaveState {
  /** Any framing at all (background, padding, text, aspect, watermark). */
  framed: boolean;
  out: { w: number; h: number };
  clip: { w: number; h: number; duration: number; alpha: boolean };
  trim: [number, number];
  /** A middle cut or a speed change (beyond the plain trim). */
  edited?: boolean;
  fps: number;
  cameraShown: boolean;
  voice: boolean;
  /** The recording carries system audio that is muted or turned down (the original file has it as recorded). */
  soundChanged?: boolean;
  annotations: number;
}

/** Save can write the ORIGINAL file, no render: nothing would change the video — no framing (the None preset), the
 *  whole clip, no camera bubble and no voice, no annotations, original size. A stacked-alpha file never qualifies
 *  (it's two pictures until composited). */
export function canInstantSave(s: InstantSaveState): boolean {
  const halfFrame = 0.5 / Math.max(1, s.fps);
  return (
    !s.framed &&
    !s.clip.alpha &&
    !s.cameraShown &&
    !s.voice &&
    !s.soundChanged &&
    !s.edited &&
    s.annotations === 0 &&
    s.out.w === s.clip.w &&
    s.out.h === s.clip.h &&
    s.trim[0] <= halfFrame &&
    s.trim[1] >= s.clip.duration - halfFrame
  );
}

/** `tint=RRGGBBAA` (sRGB, alpha = strength) → a CSS colour, or null when absent/invalid/fully clear. */
export function parseTint(hex: string | null | undefined): string | null {
  const m = /^#?([0-9a-f]{6})([0-9a-f]{2})?$/i.exec((hex ?? "").trim());
  if (!m) return null;
  const n = parseInt(m[1]!, 16);
  const a = m[2] != null ? parseInt(m[2], 16) / 255 : 1;
  if (a <= 0) return null;
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${Math.round(a * 1000) / 1000})`;
}

/** The project fps from the `fps` param (the recording's own rate): 30 unless it's a sane number. */
export function parseFps(v: string | null | undefined): number {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 10 && n <= 120 ? n : 30;
}
