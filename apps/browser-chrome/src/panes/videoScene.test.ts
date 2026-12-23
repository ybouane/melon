import { describe, expect, it } from "vitest";
import {
  buildScene,
  cameraBubble,
  clampCameraAt,
  snapCameraAt,
  cameraTiming,
  canInstantSave,
  parseFps,
  parseTint,
  sceneFrames,
  type InstantSaveState,
  cameraTimeAt,
  pieceAt,
  type SceneInput,
} from "./videoScene.js";

const piece = (a: number, b: number, speed = 1) => ({ a, b, speed, cut: false });
const base = (o: Partial<SceneInput> = {}): SceneInput => ({
  width: 1920,
  height: 1080,
  fps: 60,
  segments: [piece(0, 10)],
  rec: { url: "/clip/r", duration: 10, alpha: false },
  rect: { x: 100, y: 80, w: 1720, h: 920 },
  radius: 24,
  ...o,
});
const cam = { url: "/clip/c", offset: 0.5, duration: 9, style: "circle-ring" as const, size: 0.25, at: { x: 0.1, y: 0.9 }, voice: true };

describe("scene", () => {
  it("puts the recording at its rect and radius, silent unless its sound is asked for", () => {
    const s = buildScene(base());
    expect([s.width, s.height, s.fps, s.duration]).toEqual([1920, 1080, 60, 10]);
    expect(s.rec).toMatchObject({ rect: { x: 100, y: 80, w: 1720, h: 920 }, radius: 24, alpha: false, gain: 0 });
    expect(s.cam).toBeNull();
    expect(buildScene(base({ rec: { url: "/clip/r", duration: 10, alpha: false, sound: true, level: 0.5 } })).rec.gain).toBe(0.5);
  });
  it("lays the pieces back to back, each at its speed", () => {
    const s = buildScene(base({ segments: [piece(0, 2), piece(2, 6, 2), piece(6, 10)] }));
    expect(s.duration).toBeCloseTo(8);
    expect(s.pieces).toEqual([
      { at: 0, a: 0, b: 2, speed: 1 },
      { at: 2, a: 2, b: 6, speed: 2 },
      { at: 4, a: 6, b: 10, speed: 1 },
    ]);
    expect(pieceAt(s.pieces, 0)!.a).toBe(0);
    expect(pieceAt(s.pieces, 3.9)!.a).toBe(2);
    expect(pieceAt(s.pieces, 99)!.a).toBe(6);
  });
  it("shows the camera mirrored in its bubble and carries its voice", () => {
    const c = buildScene(base({ camera: cam })).cam!;
    expect(c).toMatchObject({ picture: { url: "/clip/c", alpha: false }, voiceUrl: "/clip/c", offset: 0.5, ring: true, shadow: true });
    // A hidden bubble keeps the voice; hidden and muted is no camera at all.
    expect(buildScene(base({ camera: { ...cam, style: "off" } })).cam).toMatchObject({ picture: null, voiceUrl: "/clip/c" });
    expect(buildScene(base({ camera: { ...cam, style: "off", voice: false } })).cam).toBeNull();
    expect(buildScene(base({ camera: { ...cam, voice: false } })).cam!.voiceUrl).toBeNull();
  });
  it("puts the camera on its own clock", () => {
    expect(cameraTimeAt(2, 0.5, 9, false)).toBe(1.5);
    expect(cameraTimeAt(0.2, 0.5, 9, false)).toBeNull();
    expect(cameraTimeAt(20, 0.5, 9, false)).toBeNull();
    expect(cameraTimeAt(0.2, 0.5, 9, true)).toBe(0);
    expect(cameraTimeAt(20, 0.5, 9, true)).toBe(9);
  });
  it("camera bubble goes where it was put, inside the recording", () => {
    const box = { x: 0, y: 0, w: 1000, h: 500 };
    const b = cameraBubble(box, "circle", 0.2, { x: 0.5, y: 0.5 });
    expect(b).toEqual({ x: 450, y: 200, d: 100, r: 50 });
    // Past the edge: it stops at the edge.
    const e = cameraBubble(box, "squircle-ring", 0.2, { x: 1, y: 0 });
    expect(e.x).toBe(900);
    expect(e.y).toBe(0);
    expect(e.r).toBeCloseTo(32);
    expect(cameraBubble(box, "cutout", 0.2, { x: 0.5, y: 0.5 }).r).toBe(0);
    expect(clampCameraAt(box, 0.2, { x: 0, y: 2 })).toEqual({ x: 0.05, y: 0.9 });
    // On a bigger canvas it may leave the recording, up to the canvas edge.
    const canvas = { x: -100, y: -100, w: 1200, h: 700 };
    expect(cameraBubble(box, "circle", 0.2, { x: -1, y: 0.5 }, canvas).x).toBe(-100);
    expect(clampCameraAt(box, 0.2, { x: -1, y: 0.5 }, canvas).x).toBeCloseTo(-0.05);
  });
  it("cutout uses the clip without its background, no frame; falls back until it's there", () => {
    const cut = { ...cam, style: "cutout" as const };
    const ready = buildScene(base({ camera: { ...cut, cutoutUrl: "/clip/m" } })).cam!;
    expect(ready).toMatchObject({ picture: { url: "/clip/m", alpha: true }, voiceUrl: "/clip/c", ring: false, shadow: false, radius: 0 });
    expect(buildScene(base({ camera: cut })).cam).toMatchObject({ picture: { url: "/clip/c", alpha: false }, ring: true });
  });
  it("frames and params", () => {
    expect(sceneFrames(60, 60)).toBe(3600);
    expect(sceneFrames(0.001, 30)).toBe(1);
    expect(parseFps("60")).toBe(60);
    expect(parseFps(null)).toBe(30);
    expect(parseFps("abc")).toBe(30);
    expect(parseTint("FF000080")).toBe("rgba(255, 0, 0, 0.502)");
    expect(parseTint("#336699")).toBe("rgba(51, 102, 153, 1)");
    expect(parseTint("FF000000")).toBeNull();
    expect(parseTint("nope")).toBeNull();
  });
});

describe("dragging the camera", () => {
  // A 1000×600 canvas with the recording inset in it; the bubble is 120 across.
  const canvas = { x: 0, y: 0, w: 1000, h: 600 };
  const box = { x: 100, y: 100, w: 800, h: 400 };
  /** Drag to a centre on the canvas, and say where on the canvas the bubble's centre lands. */
  const drag = (x: number, y: number) => {
    const at = snapCameraAt(box, 0.3, { x: (x - box.x) / box.w, y: (y - box.y) / box.h }, canvas);
    return [Math.round(box.x + at.x * box.w), Math.round(box.y + at.y * box.h)];
  };

  it("pulls lightly onto the middle, each way on its own", () => {
    expect(drag(508, 150)).toEqual([500, 150]);
    expect(drag(240, 291)).toEqual([240, 300]);
    expect(drag(520, 320)).toEqual([520, 320]);
  });

  it("evens out the two edges near a corner, and nowhere else", () => {
    expect(drag(80, 90)).toEqual([85, 85]);
    expect(drag(920, 510)).toEqual([915, 515]);
    expect(drag(80, 130)).toEqual([80, 130]); // too far off the diagonal
    expect(drag(300, 308)).toEqual([300, 300]); // not in a corner: only the middle pulls
    expect(drag(-50, -50)).toEqual([60, 60]);
  });
});

describe("instant save", () => {
  const s = (o: Partial<InstantSaveState> = {}): InstantSaveState => ({
    framed: false,
    out: { w: 2560, h: 1440 },
    clip: { w: 2560, h: 1440, duration: 12, alpha: false },
    trim: [0, 12],
    fps: 60,
    cameraShown: false,
    voice: false,
    annotations: 0,
    ...o,
  });
  it("when nothing would change the video", () => {
    expect(canInstantSave(s())).toBe(true);
    expect(canInstantSave(s({ trim: [0.004, 11.996] }))).toBe(true); // within half a frame
  });
  it("not when anything changes it", () => {
    expect(canInstantSave(s({ framed: true }))).toBe(false);
    expect(canInstantSave(s({ trim: [1, 12] }))).toBe(false);
    expect(canInstantSave(s({ trim: [0, 11] }))).toBe(false);
    expect(canInstantSave(s({ cameraShown: true }))).toBe(false);
    expect(canInstantSave(s({ voice: true }))).toBe(false);
    expect(canInstantSave(s({ soundChanged: true }))).toBe(false);
    expect(canInstantSave(s({ annotations: 1 }))).toBe(false);
    expect(canInstantSave(s({ out: { w: 1280, h: 720 } }))).toBe(false);
    expect(canInstantSave(s({ clip: { w: 2560, h: 1440, duration: 12, alpha: true } }))).toBe(false);
  });
});
