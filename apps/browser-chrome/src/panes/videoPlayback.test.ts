import { describe, expect, it } from "vitest";
import { followRate, playableFrom } from "./videoPlayer.js";
import { Mixer, RATE, resize, type Voice } from "./videoAudio.js";

const seg = (a: number, b: number, cut = false, speed = 1) => ({ a, b, cut, speed });

describe("where playback plays", () => {
  const segs = [seg(0, 2, true), seg(2, 4), seg(4, 6, true), seg(6, 8), seg(8, 10, true)];
  it("jumps over cut pieces and loops the kept stretch", () => {
    expect(playableFrom(segs, 0, 1 / 30)).toBe(2);
    expect(playableFrom(segs, 3, 1 / 30)).toBe(3);
    expect(playableFrom(segs, 4.5, 1 / 30)).toBe(6);
    expect(playableFrom(segs, 8, 1 / 30)).toBe(2);
  });
});

/** A file whose every sample is `value`, remembering what was asked of it. */
function voice(value: number, o: Partial<Voice> = {}): Voice & { spans: [number, number][] } {
  const spans: [number, number][] = [];
  return {
    spans,
    gain: 1,
    offset: 0,
    duration: 100,
    reader: {
      read: async (a: number, b: number) => {
        spans.push([a, b]);
        const n = Math.round((b - a) * RATE);
        return { channels: [new Float32Array(n).fill(value), new Float32Array(n).fill(value)], rate: RATE };
      },
    },
    ...o,
  };
}

describe("keeping the clips together", () => {
  it("speeds up a follower that is behind and slows one that is ahead", () => {
    expect(followRate(0.1, 1, false)).toBeGreaterThan(1);
    expect(followRate(-0.1, 2, false)).toBeLessThan(2);
    expect(followRate(0, 1.5, true)).toBe(1.5);
  });
  it("changes a sounding clip by 5% at most, a silent one by 25%", () => {
    expect(followRate(2, 1, true)).toBeCloseTo(1.05);
    expect(followRate(-2, 1, false)).toBeCloseTo(0.75);
  });
});

describe("export sound", () => {
  it("reads only what each piece keeps, block by block, and adds the voices", async () => {
    const sys = voice(0.25, { gain: 0.5 });
    const mic = voice(0.5, { offset: 3 });
    const mix = new Mixer([{ at: 0, a: 10, b: 11, speed: 1 }, { at: 1, a: 20, b: 21, speed: 1 }], [sys, mic]);
    const first = await mix.block(0, RATE);
    const second = await mix.block(RATE, 2 * RATE);
    expect(first[0][RATE / 2]).toBeCloseTo(0.625);
    expect(second[1][RATE / 2]).toBeCloseTo(0.625);
    expect(first[0][0]).toBe(0); // faded in at the cut
    expect(sys.spans).toEqual([[10, 11], [20, 21]]);
    expect(mic.spans).toEqual([[7, 8], [17, 18]]);
  });
  it("is silent before a late camera and past four times the speed", async () => {
    const mic = voice(0.5, { offset: 0.5 });
    const [l] = await new Mixer([{ at: 0, a: 0, b: 1, speed: 1 }], [mic]).block(0, RATE);
    expect(l[RATE / 4]).toBe(0);
    expect(l[(RATE * 3) / 4]).toBeCloseTo(0.5);
    const fast = voice(0.5);
    await new Mixer([{ at: 0, a: 0, b: 8, speed: 8 }], [fast]).block(0, RATE);
    expect(fast.spans).toEqual([]);
  });
  it("keeps a stretched piece level across block boundaries", async () => {
    const mix = new Mixer([{ at: 0, a: 0, b: 4, speed: 2 }], [voice(0.5)]);
    const a = await mix.block(0, RATE);
    const b = await mix.block(RATE, 2 * RATE);
    expect(a[0][RATE - 1]).toBeCloseTo(0.5, 1);
    expect(b[0][0]).toBeCloseTo(0.5, 1);
    expect(b[0][RATE / 2]).toBeCloseTo(0.5, 1);
  });
  it("resamples to a length", () => {
    expect(Array.from(resize(new Float32Array([0, 1]), 4))).toEqual([0, 0.5, 1, 1]);
  });
});
