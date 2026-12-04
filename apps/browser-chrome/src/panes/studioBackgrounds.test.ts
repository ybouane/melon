import { describe, expect, it } from "vitest";
import {
  BAYER8,
  BG_PRESETS,
  DEFAULT_BG,
  bgPalette,
  bgPreset,
  bgTweak,
  ditherIndex,
  hexToRgb,
  luma,
  normHex,
  pixelGridLong,
  quantizeAspect,
  rampLut,
  rng,
  shiftHue,
  sourceSize,
} from "./studioBackgrounds.js";
import { PIXEL_SCENES } from "./studioPixelArt.js";

describe("background presets", () => {
  it("is a curated set with unique ids", () => {
    const ids = BG_PRESETS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain(DEFAULT_BG.id);
    expect(ids).toContain("standard-none");
    expect(BG_PRESETS.length).toBeLessThanOrEqual(16);
  });

  it("palettes are valid colours, in the count each painter reads", () => {
    const need: Record<string, number> = { waves: 6, mesh: 5, sunset: 6, dither: 5, linear: 2, solid: 1 };
    for (const p of BG_PRESETS) {
      for (const c of p.colors) expect(normHex(c), `${p.id} ${c}`).not.toBeNull();
      if (need[p.kind]) expect(p.colors.length, p.id).toBe(need[p.kind]);
    }
  });

  it("pixel presets are 2–3 scenes, each with its scene's exact palette", () => {
    const pix = BG_PRESETS.filter((p) => p.kind === "pixel");
    expect(pix.length).toBeGreaterThanOrEqual(2);
    expect(pix.length).toBeLessThanOrEqual(3);
    for (const p of pix) {
      const roles = PIXEL_SCENES[p.variant as keyof typeof PIXEL_SCENES];
      expect(roles, p.id).toBeDefined();
      expect(p.colors.length, p.id).toBe(roles.length);
      // A limited palette: no duplicates, small enough to read as pixel art.
      expect(new Set(p.colors).size, p.id).toBe(p.colors.length);
      expect(p.colors.length, p.id).toBeLessThanOrEqual(24);
    }
  });

  it("unknown ids fall back to the default preset", () => {
    expect(bgPreset("nope").id).toBe(DEFAULT_BG.id);
  });

  it("offers one light tweak per background, only where it means something", () => {
    expect(bgTweak("standard-none")).toBeNull();
    expect(bgTweak("standard-custom")).toBe("colour");
    expect(bgTweak("energy-sonoma")).toBe("hue");
    expect(bgTweak("pixel-lake")).toBe("hue");
  });
});

describe("colour helpers", () => {
  it("normalises hex", () => {
    expect(normHex("#ABC")).toBe("#aabbcc");
    expect(normHex("123456")).toBe("#123456");
    expect(normHex("red")).toBeNull();
  });
  it("hue shift keeps greys and rotates colours", () => {
    expect(shiftHue("#808080", 90)).toBe("#808080");
    expect(shiftHue("#ff0000", 120)).toBe("#00ff00");
    expect(shiftHue("#ff0000", 360)).toBe("#ff0000");
  });
  it("the palette applies the hue shift, custom uses the picked colour", () => {
    const base = bgPalette({ ...DEFAULT_BG, id: "standard-carbon" });
    expect(base).toEqual(["#16171b", "#3a3b42"]);
    expect(bgPalette({ ...DEFAULT_BG, id: "energy-sonoma", hue: 180 })[0]).not.toBe("#0a1640");
    expect(bgPalette({ ...DEFAULT_BG, id: "standard-custom", custom: "#00ff00" })).toEqual(["#00ff00"]);
  });
  it("luma orders black < grey < white", () => {
    expect(luma("#000000")).toBe(0);
    expect(luma("#ffffff")).toBeCloseTo(1);
    expect(luma("#808080")).toBeGreaterThan(0.4);
  });
  it("the ramp LUT hits every stop exactly at its end points", () => {
    const lut = rampLut(["#000000", "#ff0000", "#ffffff"]);
    expect(lut.length).toBe(256 * 3);
    expect([...lut.slice(0, 3)]).toEqual([0, 0, 0]);
    expect([...lut.slice(255 * 3)]).toEqual(hexToRgb("#ffffff"));
  });
});

describe("determinism + dithering", () => {
  it("the seeded PRNG repeats", () => {
    const a = rng(42),
      b = rng(42);
    for (let i = 0; i < 5; i++) expect(a()).toBe(b());
  });
  it("Bayer 8×8 is a permutation of 0…63", () => {
    expect(BAYER8.flat().sort((x, y) => x - y)).toEqual(Array.from({ length: 64 }, (_, i) => i));
  });
  it("ordered dither covers a fraction proportional to the value", () => {
    for (const t of [0, 0.25, 0.5, 0.75, 1]) {
      let on = 0;
      for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) on += ditherIndex(t, 2, x, y);
      expect(on / 64).toBeCloseTo(t, 1);
    }
  });
});

describe("source sizing (what makes preview == export)", () => {
  it("smooth kinds render at a fixed long side, pixel kinds at their grid", () => {
    expect(sourceSize("waves", 2, 50)).toEqual({ w: 1280, h: 640 });
    expect(sourceSize("mesh", 0.5, 50)).toEqual({ w: 640, h: 1280 });
    expect(sourceSize("pixel", 1, 0).w).toBe(pixelGridLong("pixel", 0));
    expect(pixelGridLong("dither", 100)).toBeLessThan(pixelGridLong("dither", 0));
  });
  it("aspect quantisation is stable and within ~1%", () => {
    for (const a of [0.5625, 1, 4 / 3, 16 / 9, 3.1]) {
      const q = quantizeAspect(a);
      expect(Math.abs(q / a - 1)).toBeLessThan(0.01);
      expect(quantizeAspect(a * 1.001)).toBeCloseTo(q, 6);
    }
  });
});
