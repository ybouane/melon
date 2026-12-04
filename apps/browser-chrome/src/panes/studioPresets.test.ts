import { describe, expect, it } from "vitest";
import { computeGeo, isFramed, type FrameOpts } from "./editorCompose.js";
import { BG_PRESETS, bgPreset } from "./studioBackgrounds.js";
import { STUDIO_FONTS, studioFont } from "./studioFonts.js";
import { DEFAULT_LOOK_ID, LOOKS, NONE_LOOK, applyLook, isLookEdited, lookById } from "./studioPresets.js";
import { DEFAULT_STYLE } from "./studioStyle.js";

const frame = (style = DEFAULT_STYLE, o: Partial<FrameOpts> = {}): FrameOpts => ({
  style,
  title: "",
  caption: "",
  ratio: null,
  ...o,
});

describe("presets", () => {
  it("a curated 10–14, None first, unique ids, every look on a real background and a bundled font", () => {
    expect(LOOKS.length).toBeGreaterThanOrEqual(10);
    expect(LOOKS.length).toBeLessThanOrEqual(14);
    expect(LOOKS[0]).toBe(NONE_LOOK);
    const ids = LOOKS.map((l) => l.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const l of LOOKS) {
      expect(
        BG_PRESETS.some((b) => b.id === l.bg),
        l.id,
      ).toBe(true);
      expect(
        STUDIO_FONTS.some((f) => f.family === l.font),
        l.id,
      ).toBe(true);
    }
    // Covers the styles, with 2–3 pixel scenes.
    const kinds = LOOKS.map((l) => bgPreset(l.bg).kind);
    for (const k of ["waves", "mesh", "sunset", "dither", "pixel"]) expect(kinds).toContain(k);
    const pix = kinds.filter((k) => k === "pixel").length;
    expect(pix).toBeGreaterThanOrEqual(2);
    expect(pix).toBeLessThanOrEqual(3);
  });

  it("None exports the raw capture: no padding, corners, shadow or background", () => {
    const s = applyLook({ ...DEFAULT_STYLE, aspect: "16:9" }, NONE_LOOK);
    expect(s.preset).toBe("none");
    expect([s.padding, s.radius, s.shadow, s.aspect]).toEqual([0, 0, "none", "auto"]);
    const g = computeGeo(1200, 800, frame(s));
    expect(isFramed(frame(s))).toBe(false);
    expect([g.w, g.h, g.imgX, g.imgY, g.radius, g.clip]).toEqual([1200, 800, 0, 0, 0, false]);
  });

  it("a window capture keeps its own corners under any preset", () => {
    for (const l of LOOKS) {
      const g = computeGeo(1600, 1000, frame(applyLook(DEFAULT_STYLE, l), { mediaRadius: 24, ownCorners: true }));
      expect(g.radius, l.id).toBe(24);
      expect(g.clip, l.id).toBe(false);
    }
  });

  it("applying a look sets the whole look and keeps the user's own things", () => {
    const mine = { ...DEFAULT_STYLE, watermark: "@me", annColor: "#00ff00", textPos: "bottom" as const, aspect: "x" };
    const s = applyLook(mine, lookById("golden"));
    expect(s.bg.id).toBe("sunset-golden");
    expect(s.bg.hue).toBe(0);
    expect(s.titleFont).toBe("Instrument Serif");
    expect(s.captionFont).toBe(studioFont("Instrument Serif").pair);
    expect([s.watermark, s.annColor, s.textPos, s.aspect]).toEqual(["@me", "#00ff00", "bottom", "x"]);
  });

  it("tweaks are detected and reset by re-applying the preset", () => {
    const base = applyLook(DEFAULT_STYLE, lookById("lake"));
    expect(isLookEdited(base)).toBe(false);
    const tweaked = { ...base, padding: 10, bg: { ...base.bg, hue: 40 } };
    expect(isLookEdited(tweaked)).toBe(true);
    expect(tweaked.bg.id).toBe("pixel-lake"); // a tweak keeps the preset's background
    expect(isLookEdited(applyLook(tweaked, lookById("lake")))).toBe(false);
  });

  it("the first-run default is a framed look", () => {
    expect(DEFAULT_STYLE.preset).toBe(DEFAULT_LOOK_ID);
    expect(isFramed(frame())).toBe(true);
  });
});

describe("fonts", () => {
  it("6+ premium faces across sans, serif and mono, each with a real pairing", () => {
    const g = (k: string) => STUDIO_FONTS.filter((f) => f.group === k).length;
    expect(g("sans") + g("serif") + g("mono")).toBeGreaterThanOrEqual(6);
    expect(g("serif")).toBeGreaterThanOrEqual(2);
    expect(g("mono")).toBeGreaterThanOrEqual(1);
    for (const f of STUDIO_FONTS)
      expect(
        STUDIO_FONTS.some((x) => x.family === f.pair),
        f.family,
      ).toBe(true);
  });
  it("a single-weight serif never gets a faux bold", () => {
    expect(studioFont("Instrument Serif").titleWeight).toBe(400);
  });
  it("an unknown remembered font still renders (defaults)", () => {
    expect(studioFont("Kalam").family).toBe("Kalam");
  });
});
