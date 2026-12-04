import { describe, expect, it } from "vitest";
import {
  SHADOWS,
  computeGeo,
  glassBlurUnits,
  hasGlassBackdrop,
  isFramed,
  unitFor,
  type FrameOpts,
} from "./editorCompose.js";
import { DEFAULT_STYLE, type StudioStyle } from "./studioStyle.js";

const opts = (style: Partial<StudioStyle> = {}, o: Partial<FrameOpts> = {}): FrameOpts => ({
  style: { ...DEFAULT_STYLE, ...style },
  title: "",
  caption: "",
  ratio: null,
  ...o,
});
const RAW: Partial<StudioStyle> = { padding: 0, bg: { ...DEFAULT_STYLE.bg, id: "standard-none" } };

describe("framing", () => {
  it("no padding + transparent + no text = the raw capture, no rounding", () => {
    const g = computeGeo(1200, 800, opts(RAW));
    expect(g.framed).toBe(false);
    expect([g.w, g.h, g.imgX, g.imgY]).toEqual([1200, 800, 0, 0]);
    expect(g.radius).toBe(0);
    expect(g.clip).toBe(false);
  });
  it("any of background / padding / text / aspect / watermark frames it", () => {
    expect(isFramed(opts(RAW))).toBe(false);
    expect(isFramed(opts({ ...RAW, padding: 10 }))).toBe(true);
    expect(isFramed(opts({ padding: 0 }))).toBe(true); // a background
    expect(isFramed(opts(RAW, { title: "Hi" }))).toBe(true);
    expect(isFramed(opts(RAW, { ratio: 1 }))).toBe(true);
    expect(isFramed(opts({ ...RAW, watermark: "@me" }))).toBe(true);
  });
  it("framed content gets rounded corners that scale with the media", () => {
    const g = computeGeo(1000, 1000, opts({ radius: 14 }));
    expect(g.radius).toBeCloseTo(14 * unitFor(1000, 1000));
    expect(g.clip).toBe(true);
    const big = computeGeo(2000, 2000, opts({ radius: 14 }));
    expect(big.radius / 2000).toBeCloseTo(g.radius / 1000);
  });
  it("a window capture keeps its own corners and is never clipped", () => {
    const g = computeGeo(1600, 1000, opts({ radius: 40 }, { mediaRadius: 24, ownCorners: true }));
    expect(g.radius).toBe(24);
    expect(g.clip).toBe(false);
    // …even unframed, it's exported as-is.
    expect(computeGeo(1600, 1000, opts(RAW, { mediaRadius: 24, ownCorners: true })).clip).toBe(false);
  });
  it("a recorded window (video, no alpha) is clipped to its own radius", () => {
    const g = computeGeo(1600, 1000, opts(RAW, { mediaRadius: 24 }));
    expect(g.radius).toBe(24);
    expect(g.clip).toBe(true);
  });
  it("padding is symmetric and proportional", () => {
    const g = computeGeo(1000, 1000, opts({ padding: 50 }));
    const pad = 50 * unitFor(1000, 1000);
    expect(g.imgX).toBeCloseTo(pad);
    expect(g.w).toBeCloseTo(1000 + pad * 2);
    expect(g.h).toBeCloseTo(1000 + pad * 2);
  });
});

describe("aspect presets", () => {
  for (const ratio of [16 / 9, 4 / 3, 1, 9 / 16, 3 / 4, 4 / 5]) {
    it(`grows to ${ratio.toFixed(3)} with the card centred`, () => {
      for (const [w, h] of [
        [1600, 900],
        [600, 1400],
        [1000, 1000],
      ] as const) {
        const g = computeGeo(w, h, opts({}, { ratio }));
        expect(g.w / g.h).toBeCloseTo(ratio, 6);
        expect(g.imgX + w / 2).toBeCloseTo(g.w / 2, 6);
        expect(g.imgX).toBeGreaterThan(0);
        expect(g.imgY).toBeGreaterThan(0);
        expect(g.imgY + h).toBeLessThanOrEqual(g.h + 1e-6);
      }
    });
  }
});

describe("text layout", () => {
  it("title sits above the card with a gap, inside the canvas", () => {
    const g = computeGeo(1200, 800, opts({}, { title: "Hello", caption: "World" }));
    expect(g.titleLines).toEqual(["Hello"]);
    expect(g.titleStartY).toBeGreaterThan(0);
    expect(g.titleStartY).toBeLessThan(g.captionStartY);
    expect(g.captionStartY + g.captionLineH / 2).toBeLessThan(g.imgY);
    expect(g.imgY + 800).toBeLessThan(g.h);
  });
  it("text scales with the media, so proportions match at any capture size", () => {
    const a = computeGeo(1000, 700, opts({}, { title: "T" }));
    const b = computeGeo(2000, 1400, opts({}, { title: "T" }));
    expect(b.titlePx / a.titlePx).toBeCloseTo(2);
    expect(b.h / a.h).toBeCloseTo(2);
  });
  it("text below puts the card first", () => {
    const g = computeGeo(1200, 800, opts({ textPos: "bottom" }, { title: "Below" }));
    expect(g.titleStartY).toBeGreaterThan(g.imgY + 800);
    expect(g.titleStartY).toBeLessThan(g.h);
  });
  it("keeps a margin for text even without padding", () => {
    const g = computeGeo(1200, 800, opts({ padding: 0 }, { title: "Edge" }));
    expect(g.titleStartY - g.titleLineH / 2).toBeGreaterThan(0);
    expect(g.imgX).toBe(0);
  });
  it("watermark sits in the chosen bottom corner", () => {
    const g = computeGeo(1200, 800, opts({ watermark: "@me", markPos: "bl" }));
    expect(g.markX).toBeLessThan(g.w / 2);
    expect(g.markY).toBeGreaterThan(g.h / 2);
    expect(computeGeo(1200, 800, opts({ watermark: "@me", markPos: "br" })).markX).toBeGreaterThan(g.w / 2);
  });
});

describe("shadow recipes", () => {
  it("are layered and get stronger", () => {
    expect(SHADOWS.none).toHaveLength(0);
    const sum = (l: keyof typeof SHADOWS) => SHADOWS[l].reduce((s, x) => s + x.a * x.blur, 0);
    expect(SHADOWS.soft.length).toBeGreaterThan(1);
    expect(sum("soft")).toBeLessThan(sum("medium"));
    expect(sum("medium")).toBeLessThan(sum("strong"));
  });
});

describe("glass backdrop", () => {
  it("blurs ~28 pt at the capture's scale", () => {
    expect(glassBlurUnits(2)).toBe(56);
    expect(glassBlurUnits(1)).toBe(28);
    expect(glassBlurUnits(0)).toBe(28);
    expect(glassBlurUnits(10)).toBe(112); // clamped
  });
  it("only over a real background, and only for a glass capture", () => {
    const glass = { pxPerPt: 2 };
    const framed = opts({ padding: 40 }, { glass });
    expect(hasGlassBackdrop(computeGeo(1200, 800, framed), framed)).toBe(true);
    const none = opts(RAW, { glass });
    expect(hasGlassBackdrop(computeGeo(1200, 800, none), none)).toBe(false);
    const transparentPadded = opts({ ...RAW, padding: 40 }, { glass });
    expect(hasGlassBackdrop(computeGeo(1200, 800, transparentPadded), transparentPadded)).toBe(false);
    const opaque = opts({ padding: 40 });
    expect(hasGlassBackdrop(computeGeo(1200, 800, opaque), opaque)).toBe(false);
  });
});
