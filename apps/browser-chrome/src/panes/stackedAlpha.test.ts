import { describe, expect, it } from "vitest";
import {
  ALPHA_HI,
  ALPHA_LO,
  alphaFromGrey,
  unstackImageData,
  unstackPremultiplied,
  unstackStraight8,
} from "./stackedAlpha.js";

describe("stacked alpha", () => {
  it("maps decoded grey to alpha, clamped and snapped at both ends", () => {
    expect(alphaFromGrey(0)).toBe(0);
    expect(alphaFromGrey(ALPHA_LO)).toBe(0);
    expect(alphaFromGrey(2 / 255)).toBe(0); // compression noise in a clear corner
    expect(alphaFromGrey(1)).toBe(1);
    expect(alphaFromGrey(ALPHA_HI)).toBe(1);
    expect(alphaFromGrey(-0.1)).toBe(0);
    expect(alphaFromGrey(1.2)).toBe(1);
    expect(alphaFromGrey(0.5)).toBeCloseTo((0.5 - ALPHA_LO) / (ALPHA_HI - ALPHA_LO));
  });
  it("keeps premultiplied colour within its alpha", () => {
    const [r, g, b, a] = unstackPremultiplied(0.9, 0.2, 0.4, 0.5);
    expect(a).toBeCloseTo(alphaFromGrey(0.5));
    expect(r).toBeCloseTo(a); // clamped
    expect(g).toBeCloseTo(0.2);
    expect(b).toBeCloseTo(0.4);
    expect(unstackPremultiplied(0.3, 0.3, 0.3, 0)).toEqual([0, 0, 0, 0]);
  });
  it("unpremultiplies for ImageData", () => {
    // 50 % grey alpha (≈128) over premultiplied red 64 → straight red ≈ 128.
    const [r, g, b, a] = unstackStraight8(64, 0, 0, 128);
    expect(a).toBeGreaterThan(126);
    expect(a).toBeLessThan(130);
    expect(r).toBeGreaterThan(124);
    expect(r).toBeLessThan(132);
    expect([g, b]).toEqual([0, 0]);
    expect(unstackStraight8(200, 200, 200, 255)).toEqual([200, 200, 200, 255]);
    expect(unstackStraight8(9, 9, 9, 1)).toEqual([0, 0, 0, 0]);
  });
  it("combines the halves of a W×2H frame", () => {
    // 2×1 picture: top row colours, bottom row alpha greys.
    const src = new Uint8ClampedArray([255, 0, 0, 255, 0, 128, 0, 255, 255, 255, 255, 255, 128, 128, 128, 255]);
    const out = new Uint8ClampedArray(8);
    unstackImageData(src, 2, 1, out);
    expect(Array.from(out.slice(0, 4))).toEqual([255, 0, 0, 255]);
    expect(out[7]).toBeGreaterThan(126);
    expect(out[5]).toBeGreaterThan(250); // 128 premultiplied at ~50 % → full green
  });
});
