import { describe, expect, it } from "vitest";
import {
  ASPECTS,
  DEFAULT_STYLE,
  aspectById,
  exportProgress,
  exportSize,
  fmtDuration,
  normalizeStyle,
  pickMime,
} from "./studioStyle.js";

describe("style persistence", () => {
  it("fills missing fields with defaults", () => {
    expect(normalizeStyle({})).toEqual(DEFAULT_STYLE);
    expect(normalizeStyle(null)).toEqual(DEFAULT_STYLE);
  });
  it("rejects garbage and clamps ranges", () => {
    const s = normalizeStyle({
      padding: 9999,
      radius: -4,
      shadow: "huge",
      aspect: "7:3",
      bg: { id: "not-a-preset", hue: 999, custom: "blue" },
      annColor: "#ABC",
      textPos: "bottom",
    });
    expect(s.padding).toBe(240);
    expect(s.radius).toBe(0);
    expect(s.shadow).toBe(DEFAULT_STYLE.shadow);
    expect(s.aspect).toBe("auto");
    expect(s.preset).toBe(DEFAULT_STYLE.preset);
    expect(s.bg.id).toBe(DEFAULT_STYLE.bg.id);
    expect(s.bg.custom).toBe(DEFAULT_STYLE.bg.custom);
    expect(s.annColor).toBe("#aabbcc");
    expect(s.textPos).toBe("bottom");
  });
  it("round-trips a saved style", () => {
    const s = {
      ...DEFAULT_STYLE,
      preset: "ember",
      padding: 30,
      aspect: "x",
      bg: { ...DEFAULT_STYLE.bg, id: "dither-ember", hue: 20 },
    };
    expect(normalizeStyle(JSON.parse(JSON.stringify(s)))).toEqual(s);
  });
  it("the background always belongs to the preset", () => {
    const s = normalizeStyle({ preset: "lake", bg: { id: "energy-sonoma", hue: 30 } });
    expect(s.bg.id).toBe("pixel-lake");
    expect(s.bg.hue).toBe(0); // a hue made for another background doesn't carry over
  });
  it("migrates a style saved before presets", () => {
    expect(normalizeStyle({ bg: { id: "standard-none" }, padding: 0 }).preset).toBe("none");
    const golden = normalizeStyle({ bg: { id: "sunset-golden", hue: 12 }, padding: 50 });
    expect([golden.preset, golden.bg.hue, golden.padding]).toEqual(["golden", 12, 50]);
    expect(normalizeStyle({ bg: { id: "energy-neon" } }).preset).toBe(DEFAULT_STYLE.preset);
  });
});

describe("aspect presets", () => {
  it("has the ratio and social presets, ids unique", () => {
    const ids = ASPECTS.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ["auto", "16:9", "4:3", "1:1", "9:16", "3:4", "4:5", "x", "ig-portrait"])
      expect(ids).toContain(id);
    for (const a of ASPECTS.filter((x) => x.exact)) expect(a.exact![0] / a.exact![1]).toBeCloseTo(a.ratio!, 2);
  });
  it("unknown id → Auto", () => {
    expect(aspectById("zzz").id).toBe("auto");
  });
});

describe("export size", () => {
  it("is 1:1 by default", () => {
    expect(exportSize(1001, 701, aspectById("auto"))).toEqual({ w: 1001, h: 701, scale: 1 });
  });
  it("social presets export at the exact platform size", () => {
    const s = exportSize(2000, 1125, aspectById("x"));
    expect([s.w, s.h]).toEqual([1600, 900]);
    expect(s.scale).toBeCloseTo(0.8);
  });
  it("video: capped and even", () => {
    const s = exportSize(5001, 3001, aspectById("auto"), { maxLong: 3840, even: true });
    expect(s.w).toBeLessThanOrEqual(3840);
    expect(s.w % 2).toBe(0);
    expect(s.h % 2).toBe(0);
  });
});

describe("export progress", () => {
  it("tracks the playhead within the trim range", () => {
    expect(exportProgress(2, 12, 2, 0).fraction).toBe(0);
    expect(exportProgress(2, 12, 7, 5000).fraction).toBeCloseTo(0.5);
    expect(exportProgress(2, 12, 20, 9000).fraction).toBe(1);
    expect(exportProgress(2, 12, 1, 0).fraction).toBe(0);
  });
  it("estimates remaining time from the observed rate", () => {
    expect(exportProgress(0, 10, 0.01, 100).remainingSec).toBeNull(); // not enough signal yet
    expect(exportProgress(0, 10, 5, 5000).remainingSec).toBeCloseTo(5); // real time
    expect(exportProgress(0, 10, 5, 10000).remainingSec).toBeCloseTo(10); // running at half speed
    expect(exportProgress(0, 10, 10, 10000).remainingSec).toBe(0);
  });
  it("formats durations", () => {
    expect(fmtDuration(0)).toBe("0:00");
    expect(fmtDuration(65.4)).toBe("1:05");
  });
});

describe("video export container", () => {
  const only =
    (...ok: string[]) =>
    (m: string) =>
      ok.includes(m);
  it("prefers MP4/H.264, with an audio codec when there's a voice", () => {
    expect(pickMime(false, only("video/mp4;codecs=h264")).ext).toBe("mp4");
    expect(pickMime(true, only("video/mp4;codecs=h264", "video/mp4;codecs=avc1.42E01E,mp4a.40.2")).mime).toBe(
      "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
    );
    expect(pickMime(true, only("video/mp4;codecs=h264,opus", "video/mp4")).mime).toBe("video/mp4;codecs=h264,opus");
  });
  it("falls back to WebM (Opus for a voice)", () => {
    expect(pickMime(true, only("video/webm;codecs=vp9,opus", "video/webm")).mime).toBe("video/webm;codecs=vp9,opus");
    expect(pickMime(false, () => false)).toEqual({ mime: "video/webm", ext: "webm" });
  });
});
