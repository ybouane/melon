import { describe, expect, it } from "vitest";
import {
  buildScene,
  cameraBubble,
  clampCameraAt,
  cameraTiming,
  canInstantSave,
  parseFps,
  parseTint,
  sameShape,
  sceneFrames,
  type InstantSaveState,
  type MelonLayerSpec,
  type SceneInput,
} from "./videoScene.js";

const base = (o: Partial<SceneInput> = {}): SceneInput => ({
  width: 1920,
  height: 1080,
  fps: 60,
  background: "#000000",
  range: [0, 10],
  rec: { url: "/clip/r", duration: 10, alpha: false },
  rect: { x: 100, y: 80, w: 1720, h: 920 },
  radius: 24,
  canvases: { bg: "x:bg", glass: null, overlay: "x:overlay" },
  ...o,
});
const kids = (i: SceneInput) => buildScene(i).layers[0]!.children!;
const spec = (l: { settings: Record<string, unknown> }) => l.settings.melon as MelonLayerSpec;

describe("scene", () => {
  it("is one group: plate, recording, overlay — sized and timed from the editor", () => {
    const j = buildScene(base());
    expect([j.width, j.height, j.fps, j.duration]).toEqual([1920, 1080, 60, 10]);
    expect(j.layers).toHaveLength(1);
    expect(j.layers[0]!.type).toBe("group");
    expect(kids(base()).map((l) => l.id)).toEqual(["bg", "rec", "overlay"]);
    expect(spec(kids(base())[0]!)).toEqual({ role: "canvas", key: "x:bg" });
  });
  it("maps the trim to the recording's source range, muted, at its rect and radius", () => {
    const rec = kids(base({ range: [2.5, 7] }))[1]!;
    expect(rec.settings).toMatchObject({ startTime: 0, sourceStart: 2.5, sourceDuration: 4.5, source: "/clip/r" });
    expect(rec.properties.mute).toBe(true);
    expect(spec(rec)).toMatchObject({
      role: "video",
      rect: { x: 100, y: 80, w: 1720, h: 920 },
      radius: 24,
      alpha: false,
    });
    expect(buildScene(base({ range: [2.5, 7] })).duration).toBe(4.5);
  });
  it("mixes the recording's own system audio in at its level, only when asked", () => {
    const on = kids(base({ range: [2, 7], rec: { url: "/clip/r", duration: 10, alpha: false, sound: true, level: 0.5 } }))[1]!;
    expect(on.properties.mute).toBe(false);
    expect(spec(on)).toMatchObject({ audio: true });
    expect(on.animations).toEqual([{ property: "volume", keyframes: [{ time: 2, value: 0.5 }] }]);
    const full = kids(base({ rec: { url: "/clip/r", duration: 10, alpha: false, sound: true, level: 1 } }))[1]!;
    expect(full.animations).toEqual([]);
    expect(spec(kids(base())[1]!)).toMatchObject({ audio: false });
  });
  it("adds the glass layer under a stacked-alpha recording", () => {
    const k = kids(base({ rec: { url: "/clip/r", duration: 10, alpha: true }, canvases: { bg: "b", glass: "g" } }));
    expect(k.map((l) => l.id)).toEqual(["bg", "glass", "rec"]);
    expect(spec(k[2]!)).toMatchObject({ alpha: true });
  });
  it("places the camera on its own clock with its voice", () => {
    const cam = {
      url: "/clip/c",
      offset: 0.5,
      duration: 9,
      style: "circle-ring" as const,
      size: 0.25,
      at: { x: 0.1, y: 0.9 },
      voice: true,
    };
    const c = kids(base({ camera: cam, range: [2, 8] })).find((l) => l.id === "cam")!;
    expect(c.settings).toMatchObject({ startTime: 0, sourceStart: 1.5, sourceDuration: 6 });
    expect(c.properties.mute).toBe(false);
    expect(spec(c)).toMatchObject({ mirror: true, cropSquare: true, visible: true, audio: true, ring: true, shadow: true });
    // Hidden bubble keeps the voice; hidden and muted drops the layer.
    const hidden = kids(base({ camera: { ...cam, style: "off" } })).find((l) => l.id === "cam")!;
    expect(spec(hidden)).toMatchObject({ visible: false, audio: true });
    expect(kids(base({ camera: { ...cam, style: "off", voice: false } })).some((l) => l.id === "cam")).toBe(false);
  });
  it("camera timing: late start, trims, no overlap", () => {
    expect(cameraTiming([0, 10], 0.5, 9)).toEqual({ startTime: 0.5, sourceStart: 0, sourceDuration: 9 });
    expect(cameraTiming([0, 5], 0.5, 9)).toEqual({ startTime: 0.5, sourceStart: 0, sourceDuration: 4.5 });
    expect(cameraTiming([3, 10], 0.5, 9)).toEqual({ startTime: 0, sourceStart: 2.5, sourceDuration: 6.5 });
    expect(cameraTiming([20, 30], 0.5, 9)).toBeNull();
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
    const cam = { url: "/clip/c", offset: 0, duration: 9, style: "cutout" as const, size: 0.25, at: { x: 0.5, y: 0.5 }, voice: true };
    const ready = kids(base({ camera: { ...cam, cutoutUrl: "/clip/m" } })).find((l) => l.id === "cam")!;
    expect(ready.settings.source).toBe("/clip/m");
    expect(spec(ready)).toMatchObject({ alpha: true, ring: false, shadow: false, radius: 0 });
    const waiting = kids(base({ camera: cam })).find((l) => l.id === "cam")!;
    expect(waiting.settings.source).toBe("/clip/c");
    expect(spec(waiting)).toMatchObject({ alpha: false, ring: true });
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
  it("patches in place only when the shape is unchanged", () => {
    expect(sameShape(buildScene(base()), buildScene(base({ rect: { x: 0, y: 0, w: 10, h: 10 }, radius: 0 })))).toBe(
      true,
    );
    expect(sameShape(buildScene(base()), buildScene(base({ width: 1280 })))).toBe(false);
    expect(sameShape(buildScene(base()), buildScene(base({ range: [1, 10] })))).toBe(false);
    expect(sameShape(buildScene(base()), buildScene(base({ canvases: { bg: "x:bg" } })))).toBe(false);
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
