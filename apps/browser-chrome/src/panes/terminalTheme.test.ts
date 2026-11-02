import { describe, expect, it } from "vitest";
import {
  ansiPalette,
  buildTheme,
  contrast,
  hslToHex,
  mixHex,
  searchDecorations,
  type TermMode,
} from "./terminalTheme.js";

// The `--bg` token in each theme.
const SURFACE: Record<TermMode, string> = { dark: "#1a1b1e", light: "#f6f6f7" };
const tokens = { bg: "#1a1b1e", text: "#e6e7ea", muted: "#9a9ba2", accent: "#5b8cff", warning: "#e0a84a" };

describe("ANSI palette", () => {
  for (const mode of ["dark", "light"] as const) {
    it(`${mode}: ordinary colors clear 4.5:1 on the surface`, () => {
      const p = ansiPalette(mode);
      // Black is a background color in dark mode; bright black is the "dim" slot and only needs 3:1.
      const { black, brightBlack, ...rest } = p;
      for (const [name, color] of Object.entries(rest)) {
        expect(contrast(color, SURFACE[mode]), `${name} ${color}`).toBeGreaterThanOrEqual(4.5);
      }
      expect(contrast(brightBlack, SURFACE[mode])).toBeGreaterThanOrEqual(3);
      if (mode === "light") expect(contrast(black, SURFACE.light)).toBeGreaterThanOrEqual(4.5);
    });
  }
});

describe("color helpers", () => {
  it("converts HSL", () => {
    expect(hslToHex([0, 0, 100])).toBe("#ffffff");
    expect(hslToHex([0, 100, 50])).toBe("#ff0000");
  });
  it("mixes", () => {
    expect(mixHex("#ffffff", "#000000", 0.5)).toBe("#808080");
  });
  it("measures contrast", () => {
    expect(contrast("#ffffff", "#000000")).toBeCloseTo(21, 1);
  });
});

describe("theme", () => {
  it("takes surface and cursor from the tokens", () => {
    const t = buildTheme(tokens, "dark");
    expect(t.background).toBe(tokens.bg);
    expect(t.cursor).toBe(tokens.accent);
    expect(t.selectionBackground).toMatch(/^#[0-9a-f]{8}$/);
  });
  it("gives the search addon solid colors", () => {
    const d = searchDecorations(tokens);
    expect(d.matchBackground).toMatch(/^#[0-9a-f]{6}$/);
    expect(d.activeMatchBackground).toMatch(/^#[0-9a-f]{6}$/);
  });
});
