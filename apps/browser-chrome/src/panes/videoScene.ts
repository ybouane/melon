/**
 * The Video Studio's scene, as a VideoFlow project (VideoJSON) built from editor state. Pure (no DOM), so it's
 * unit-tested; the runtime side (vfLayers) draws it, in the live preview (DomRenderer) and the export
 * (BrowserRenderer) alike.
 *
 * One group holds the stack, bottom to top:
 *   bg       the framing plate: background preset + layered shadow + title/subtitle (a canvas, see editorCompose)
 *   glass    a glass recording only: the background blurred + the window's tint, clipped to its rounded rect
 *   rec      the recording (trim → source start/end), placed and rounded as the card; stacked-alpha files composited
 *   cam      the webcam bubble (circle / rounded square, mirrored) on the camera's own clock, carrying the voice
 *   overlay  annotations + watermark
 * The static layers are canvases handed over by key (`role: "canvas"`), so an edit repaints one canvas instead of
 * encoding an image. Video layers carry their geometry in `settings.melon`, so moving/rounding them is a JSON patch.
 */
import type { LayerJSON, VideoJSON } from "@videoflow/core/types";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type CamShape = "circle" | "rounded" | "off";
export type CamCorner = "tl" | "tr" | "bl" | "br";

/** Our per-layer extension block (`settings.melon`), read by the custom runtime layers in vfLayers. */
export type MelonLayerSpec =
  | { role: "canvas"; key: string }
  | {
      role: "video";
      /** Where the frame goes, in project pixels. */
      rect: Rect;
      /** Corner radius in project pixels (0 = square; ≥ half the short side = a circle). */
      radius: number;
      /** The file is stacked alpha (top half premultiplied colour, bottom half alpha). */
      alpha: boolean;
      /** Draw mirrored (the webcam, as it looked while recording). */
      mirror: boolean;
      /** Use a centred square of the frame (the webcam bubble). */
      cropSquare: boolean;
      /** The camera bubble's soft shadow and light ring. */
      decorate: boolean;
      /** Before its first / after its last frame, keep showing that frame (no pop-in). */
      hold: boolean;
      /** Draw the picture at all (a hidden camera still carries the voice). */
      visible: boolean;
      /** Take part in the audio mix. */
      audio: boolean;
    };

export interface SceneCamera {
  url: string;
  /** Seconds after the screen recording began that the camera started. */
  offset: number;
  duration: number;
  shape: CamShape;
  /** Bubble size as a share of the recording's shorter side (0…1). */
  size: number;
  corner: CamCorner;
  /** The camera clip has a microphone track and it's on. */
  voice: boolean;
}

export interface SceneInput {
  name?: string;
  width: number;
  height: number;
  fps: number;
  /** Project background (`transparent` in the preview, so the stage's checkerboard shows through). */
  background: string;
  /** The recording's source range in seconds (the trim; the preview uses the whole clip). */
  range: [number, number];
  rec: { url: string; duration: number; alpha: boolean };
  /** The recording's placement and corner radius in project pixels. */
  rect: Rect;
  radius: number;
  camera?: SceneCamera | null;
  /** Keys of the static canvases (null/absent = no such layer). */
  canvases: { bg?: string | null; glass?: string | null; overlay?: string | null };
}

export const SCENE_GROUP_ID = "scene";

/** The webcam bubble inside the recording's box: a square `d` from the chosen corner, with a small margin, and its
 *  corner radius (a circle, or a rounded square). Same units as `box`. */
export function cameraBubble(
  box: Rect,
  shape: "circle" | "rounded",
  size: number,
  corner: CamCorner,
): { x: number; y: number; d: number; r: number } {
  const short = Math.min(box.w, box.h);
  const d = short * size;
  const m = short * 0.035;
  const x = box.x + (corner.endsWith("l") ? m : box.w - m - d);
  const y = box.y + (corner.startsWith("t") ? m : box.h - m - d);
  return { x, y, d, r: shape === "circle" ? d / 2 : d * 0.16 };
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

function canvasLayer(id: string, key: string, duration: number): LayerJSON {
  const melon: MelonLayerSpec = { role: "canvas", key };
  return {
    id,
    type: "image",
    settings: { enabled: true, startTime: 0, sourceDuration: duration, melon },
    properties: { fit: "cover" },
    animations: [],
  };
}

export function buildScene(i: SceneInput): VideoJSON {
  const duration = Math.max(1 / i.fps, i.range[1] - i.range[0]);
  const children: LayerJSON[] = [];
  if (i.canvases.bg) children.push(canvasLayer("bg", i.canvases.bg, duration));
  if (i.canvases.glass) children.push(canvasLayer("glass", i.canvases.glass, duration));

  const rec: MelonLayerSpec = {
    role: "video",
    rect: i.rect,
    radius: i.radius,
    alpha: i.rec.alpha,
    mirror: false,
    cropSquare: false,
    decorate: false,
    hold: true,
    visible: true,
    audio: false,
  };
  children.push({
    id: "rec",
    type: "video",
    settings: {
      enabled: true,
      startTime: 0,
      sourceStart: i.range[0],
      sourceDuration: duration,
      mediaDuration: i.rec.duration,
      source: i.rec.url,
      melon: rec,
    },
    // The screen recording's own sound never goes in (the voice is the camera's microphone).
    properties: { fit: "cover", mute: true },
    animations: [],
  });

  const cam = i.camera;
  const timing = cam ? cameraTiming(i.range, cam.offset, cam.duration) : null;
  if (cam && timing && (cam.shape !== "off" || cam.voice)) {
    const shape = cam.shape === "off" ? "circle" : cam.shape;
    const b = cameraBubble(i.rect, shape, cam.size, cam.corner);
    const spec: MelonLayerSpec = {
      role: "video",
      rect: { x: b.x, y: b.y, w: b.d, h: b.d },
      radius: b.r,
      alpha: false,
      mirror: true,
      cropSquare: true,
      decorate: true,
      hold: true,
      visible: cam.shape !== "off",
      audio: cam.voice,
    };
    children.push({
      id: "cam",
      type: "video",
      settings: {
        enabled: true,
        startTime: timing.startTime,
        sourceStart: timing.sourceStart,
        sourceDuration: timing.sourceDuration,
        mediaDuration: cam.duration,
        source: cam.url,
        melon: spec,
      },
      properties: { fit: "cover", mute: !cam.voice },
      animations: [],
    });
  }
  if (i.canvases.overlay) children.push(canvasLayer("overlay", i.canvases.overlay, duration));

  return {
    name: i.name ?? "Melon Recording",
    duration,
    width: i.width,
    height: i.height,
    fps: i.fps,
    backgroundColor: i.background,
    layers: [
      {
        id: SCENE_GROUP_ID,
        type: "group",
        settings: { enabled: true, startTime: 0, sourceDuration: duration },
        properties: {},
        animations: [],
        children,
      },
    ],
  };
}

export interface InstantSaveState {
  /** Any framing at all (background, padding, text, aspect, watermark). */
  framed: boolean;
  out: { w: number; h: number };
  clip: { w: number; h: number; duration: number; alpha: boolean };
  trim: [number, number];
  fps: number;
  cameraShown: boolean;
  voice: boolean;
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

/** Same project and the same layers (by id, type and source): settings can be patched in place. */
export function sameShape(a: VideoJSON, b: VideoJSON): boolean {
  if (a.width !== b.width || a.height !== b.height || a.fps !== b.fps || a.duration !== b.duration) return false;
  if (a.backgroundColor !== b.backgroundColor) return false;
  const ca = a.layers[0]?.children ?? [];
  const cb = b.layers[0]?.children ?? [];
  if (ca.length !== cb.length) return false;
  return ca.every((l, i) => {
    const m = cb[i]!;
    return (
      l.id === m.id &&
      l.type === m.type &&
      l.settings.source === m.settings.source &&
      l.settings.startTime === m.settings.startTime &&
      l.settings.sourceStart === m.settings.sourceStart &&
      l.settings.sourceDuration === m.settings.sourceDuration
    );
  });
}
