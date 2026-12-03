/**
 * Procedural backgrounds for the Screenshot + Video studios. Every preset is drawn from code (no network, no
 * bundled images) so it renders crisply at any output size and identically in the swatch, the preview, the PNG
 * and every video frame.
 *
 * How "identical" is guaranteed: a background is first rendered into a SOURCE canvas whose size depends only on
 * the output's aspect ratio (smooth kinds at a fixed long side; pixel kinds at a fixed cell grid), with a seeded
 * PRNG. The preview and the export then just scale that same source to their size. Sources are cached (LRU) by
 * spec + quantised aspect, so the video editor draws one cached bitmap per frame instead of re-rendering.
 */

// ── Model ───────────────────────────────────────────────────────────────────────────────────────────

export type BgCategory = "energy" | "radiant" | "sunset" | "pixel" | "dither" | "standard";
export type BgKind = "transparent" | "solid" | "custom" | "linear" | "waves" | "mesh" | "sunset" | "pixel" | "dither";

export interface BgPreset {
  id: string;
  category: BgCategory;
  name: string;
  kind: BgKind;
  /** Palette, in the order the kind's painter expects (see each painter). */
  colors: string[];
  seed: number;
  /** Painter-specific variant (dither direction, pixel-art scene features…). */
  variant?: string;
}

/** The user's background choice: a preset plus its adjustments. Persisted, so keep it plain data. */
export interface BgSpec {
  id: string;
  /** Hue rotation in degrees (−180…180) applied to the preset's palette. */
  hue: number;
  /** Film grain 0…100. */
  grain: number;
  /** Blur for smooth kinds, pixel size for pixel/dither kinds (0…100). */
  soften: number;
  /** The colour of the "Custom" solid preset. */
  custom: string;
}

export const BG_CATEGORIES: { id: BgCategory; label: string }[] = [
  { id: "energy", label: "Energy" },
  { id: "radiant", label: "Radiant" },
  { id: "sunset", label: "Sunset" },
  { id: "pixel", label: "Pixel art" },
  { id: "dither", label: "Dither" },
  { id: "standard", label: "Standard" },
];

export const DEFAULT_BG: BgSpec = { id: "energy-sonoma", hue: 0, grain: 14, soften: 45, custom: "#3b5bdb" };

let _seed = 11;
const p = (
  category: BgCategory,
  kind: BgKind,
  id: string,
  name: string,
  colors: string[],
  variant?: string,
): BgPreset => ({
  id: `${category}-${id}`,
  category,
  name,
  kind,
  colors,
  seed: (_seed = (_seed * 48271) % 2147483647),
  variant,
});

/** Energy: flowing ribbons (colours: base, base2, then ribbon colours). */
const ENERGY: BgPreset[] = [
  p("energy", "waves", "sonoma", "Sonoma", ["#0a1640", "#1b2f8a", "#3d7bff", "#7c4dff", "#ff5fa8", "#ffb36b"]),
  p("energy", "waves", "aurora", "Aurora", ["#03131c", "#073b4c", "#12b5a5", "#43e8b0", "#3a7bd5", "#9ff7d3"]),
  p("energy", "waves", "flare", "Flare", ["#1a0629", "#4a0d4f", "#e0245e", "#ff6b3d", "#ffb000", "#ffe29a"]),
  p("energy", "waves", "lagoon", "Lagoon", ["#041d33", "#05406b", "#0096c7", "#48cae4", "#90e0ef", "#e0fbff"]),
  p("energy", "waves", "berry", "Berry", ["#17001f", "#3d0a4f", "#9d1f8f", "#ff4fa0", "#ff8cc6", "#ffd1ea"]),
  p("energy", "waves", "citrus", "Citrus", ["#052a20", "#0e5a3a", "#2fb36b", "#b5e655", "#ffe66d", "#ff9f1c"]),
  p("energy", "waves", "ember", "Ember", ["#120604", "#3a0f07", "#a8321e", "#ff6a3d", "#ffb36b", "#ffe1bd"]),
  p("energy", "waves", "neon", "Neon", ["#06020f", "#1d0b45", "#5b18c9", "#f72585", "#4cc9f0", "#b5f2ff"]),
  p("energy", "waves", "glacier", "Glacier", ["#dfe9ff", "#c4d6ff", "#7aa6ff", "#a78bfa", "#f2b6ff", "#ffffff"]),
  p("energy", "waves", "mint", "Mint", ["#eafff6", "#c6f5e4", "#58d3b0", "#62a8ff", "#b8e1ff", "#ffffff"]),
  p("energy", "waves", "dune", "Dune", ["#f6ead8", "#f0d7b6", "#e9a46a", "#d9673c", "#8c3b2a", "#fff4e2"]),
  p("energy", "waves", "midnight", "Midnight", ["#05060c", "#0d1024", "#2a3a8f", "#4f6bd8", "#9aa8ff", "#e1e6ff"]),
];

/** Radiant: soft mesh gradients (colours: base, then blobs). */
const RADIANT: BgPreset[] = [
  p("radiant", "mesh", "peach", "Peach", ["#ffd9c2", "#ff9a8b", "#ffcf71", "#ff6a88", "#fff1e6"]),
  p("radiant", "mesh", "iris", "Iris", ["#1b1446", "#6a4cff", "#2fd1ff", "#ff6ad5", "#3d2c9e"]),
  p("radiant", "mesh", "sorbet", "Sorbet", ["#fde2f3", "#ffb4d1", "#b8c0ff", "#9ee6ff", "#fff3b0"]),
  p("radiant", "mesh", "ocean", "Ocean", ["#021b2d", "#0353a4", "#00b4d8", "#2ec4b6", "#023e8a"]),
  p("radiant", "mesh", "rose", "Rose", ["#2b0a1e", "#c2185b", "#ff8a80", "#7b1fa2", "#ff5252"]),
  p("radiant", "mesh", "lime", "Lime", ["#f4ffe0", "#c6f68d", "#68e3a5", "#ffe86b", "#9be7ff"]),
  p("radiant", "mesh", "nebula", "Nebula", ["#08051a", "#4b1d8f", "#e0399a", "#2f5bd8", "#14b8c4"]),
  p("radiant", "mesh", "cream", "Cream", ["#f7f1e8", "#efd9c3", "#d9e4f5", "#f2c6c2", "#fdfbf7"]),
  p("radiant", "mesh", "forest", "Forest", ["#06140e", "#1f6f4a", "#9bd770", "#0b3d2e", "#2fa36b"]),
  p("radiant", "mesh", "mango", "Mango", ["#ffb347", "#ff6f3c", "#ffd56b", "#ff3c6f", "#ffe9a8"]),
  p("radiant", "mesh", "steel", "Steel", ["#1c2230", "#3a4a66", "#7d8fb3", "#2a3346", "#b8c4dc"]),
  p("radiant", "mesh", "candy", "Candy", ["#ffe5f1", "#ff8fc7", "#8fd3ff", "#c3a6ff", "#fff0b3"]),
];

/** Sunset: sky top → mid → low → horizon, sun, sea. */
const SUNSET: BgPreset[] = [
  p("sunset", "sunset", "golden", "Golden hour", ["#2b3a8c", "#9b4f96", "#ff8c6b", "#ffd18c", "#fff1c4", "#3a2a5c"]),
  p("sunset", "sunset", "dusk", "Dusk", ["#0c1033", "#3b2667", "#bc4e9c", "#f8a07a", "#ffd9a0", "#1a1638"]),
  p("sunset", "sunset", "miami", "Miami", ["#3a1c71", "#d76d77", "#ff9a8b", "#ffc988", "#fff3d6", "#2a1b4d"]),
  p("sunset", "sunset", "desert", "Desert", ["#5b8bd6", "#f2a76b", "#f7c48b", "#fde3b0", "#fff7e0", "#a8573a"]),
  p("sunset", "sunset", "pastel", "Pastel", ["#a9c4ff", "#d8b4fe", "#fbc2d4", "#ffe1c4", "#fffaf0", "#8d97c9"]),
  p("sunset", "sunset", "tropic", "Tropic", ["#003f5c", "#7a5195", "#ef5675", "#ffa600", "#fff0b8", "#00324a"]),
  p("sunset", "sunset", "mars", "Mars", ["#1a0a0a", "#5e1a12", "#c2401c", "#ff7a2f", "#ffd27a", "#2a0e09"]),
  p("sunset", "sunset", "afterglow", "Afterglow", ["#111827", "#3b3266", "#875a9c", "#e3879e", "#fec7a8", "#141a2e"]),
  p("sunset", "sunset", "morning", "Morning", ["#7fb2f0", "#b9d3f5", "#f6d7c3", "#fbe8cf", "#ffffff", "#5c86b8"]),
  p("sunset", "sunset", "lava", "Lava", ["#0a0505", "#3d0c11", "#9e1b32", "#ff4e2a", "#ffcc66", "#180608"]),
];

/** Pixel art: sky bands (top→horizon), far, mid, near hills, celestial, extra (clouds/stars colour). */
const PIXEL: BgPreset[] = [
  p(
    "pixel",
    "pixel",
    "night",
    "Night",
    ["#0b0f2a", "#141b47", "#233072", "#34479a", "#2a2f5e", "#1b1f40", "#0e1026", "#f4f1c9", "#ffffff"],
    "stars moon",
  ),
  p(
    "pixel",
    "pixel",
    "dawn",
    "Dawn",
    ["#3d4e9e", "#8a6bbf", "#e88fb0", "#ffc6a5", "#6b5a9c", "#4a3d78", "#2b2450", "#fff2c2", "#ffe9f1"],
    "sun clouds",
  ),
  p(
    "pixel",
    "pixel",
    "desert",
    "Desert",
    ["#4a90d9", "#7ab8ef", "#b9dcf7", "#fde9c9", "#d9925b", "#b86b3a", "#8a4a26", "#fff6d6", "#ffffff"],
    "sun",
  ),
  p(
    "pixel",
    "pixel",
    "forest",
    "Forest",
    ["#5fa8e8", "#8cc6f2", "#c2e3f8", "#e8f5fb", "#7aa36a", "#4f7d4a", "#2e5233", "#fff7cf", "#ffffff"],
    "sun clouds",
  ),
  p(
    "pixel",
    "pixel",
    "synth",
    "Synthwave",
    ["#12002b", "#2d0a5e", "#7a1fa2", "#ff3d8b", "#3a1470", "#24104f", "#13072e", "#ffcf4a", "#ff9ee0"],
    "sun grid stars",
  ),
  p(
    "pixel",
    "pixel",
    "snow",
    "Snow peaks",
    ["#8fb8e8", "#b5d2f2", "#d9e9f9", "#f2f8ff", "#a9bcd6", "#7f95b5", "#55698a", "#ffffff", "#ffffff"],
    "snow clouds",
  ),
  p(
    "pixel",
    "pixel",
    "ocean",
    "Coast",
    ["#1f6fb2", "#4a9ad6", "#86c3ec", "#c9e8fa", "#3f7f8f", "#2b5d6b", "#1e4450", "#fff3c4", "#ffffff"],
    "sun water clouds",
  ),
  p(
    "pixel",
    "pixel",
    "lavender",
    "Lavender",
    ["#2a1f4f", "#4b3a82", "#8a6fc4", "#d8b4f0", "#5a4a8f", "#3f3470", "#2a2350", "#ffeef7", "#ffffff"],
    "moon stars",
  ),
  p(
    "pixel",
    "pixel",
    "autumn",
    "Autumn",
    ["#f29e6b", "#f7bf86", "#fad8a8", "#fdeccb", "#c76b3a", "#9c4a2a", "#6b2f1e", "#fff2cf", "#ffffff"],
    "sun clouds",
  ),
];

/** Dither: a 5-stop ramp (base/shadow → deep → mid → warm → hot core), lit along one sine contour. Variant =
 *  "tilt,baseY,freq,spread" for the contour's shape. */
const DITHER: BgPreset[] = [
  p(
    "dither",
    "dither",
    "ember",
    "Ember",
    ["#0a0506", "#3a0c08", "#d11d10", "#ff6a2a", "#ffe6c8"],
    "0.22,0.46,1.05,0.55",
  ),
  p("dither", "dither", "ocean", "Ocean", ["#03070d", "#082440", "#0f6ab0", "#33b6e6", "#d8f6ff"], "-0.2,0.5,0.9,0.6"),
  p(
    "dither",
    "dither",
    "violet",
    "Violet",
    ["#07040d", "#24093f", "#7a1fd1", "#e04fd8", "#ffe0f6"],
    "0.3,0.42,1.2,0.5",
  ),
  p("dither", "dither", "acid", "Acid", ["#040703", "#0f2a08", "#4fa80f", "#c5f01d", "#f6ffd0"], "0.1,0.5,1.4,0.45"),
  p("dither", "dither", "gold", "Gold", ["#080604", "#2e1d06", "#a8700f", "#f2b632", "#fff3cf"], "-0.28,0.44,1.0,0.6"),
  p("dither", "dither", "mono", "Mono", ["#050505", "#1e1e1e", "#6e6e6e", "#c4c4c4", "#ffffff"], "0.22,0.5,0.8,0.7"),
  p("dither", "dither", "rose", "Rose", ["#0b0407", "#3d0b1f", "#c2245e", "#ff7aa2", "#ffe3ec"], "0.36,0.4,1.3,0.5"),
  p("dither", "dither", "ice", "Ice", ["#060a10", "#14273b", "#3f7cb0", "#9cd3f5", "#ffffff"], "-0.12,0.52,1.6,0.42"),
  p(
    "dither",
    "dither",
    "forest",
    "Forest",
    ["#030604", "#0b2414", "#1f7a45", "#7fd08b", "#eaffde"],
    "0.18,0.48,0.7,0.65",
  ),
  p("dither", "dither", "paper", "Paper", ["#f4efe4", "#e2d6bf", "#b59a6e", "#5c4630", "#1d150e"], "0.24,0.5,1.0,0.6"),
];

/** Standard: transparent, solids, the classic two-colour gradients. */
const STANDARD: BgPreset[] = [
  p("standard", "transparent", "none", "Transparent", []),
  p("standard", "custom", "custom", "Custom colour", []),
  p("standard", "solid", "white", "White", ["#ffffff"]),
  p("standard", "solid", "snow", "Snow", ["#f2f2f5"]),
  p("standard", "solid", "sand", "Sand", ["#efe8dc"]),
  p("standard", "solid", "graphite", "Graphite", ["#2a2b30"]),
  p("standard", "solid", "black", "Black", ["#0b0b0d"]),
  p("standard", "linear", "violet", "Violet", ["#667eea", "#764ba2"]),
  p("standard", "linear", "pink", "Pink", ["#f093fb", "#f5576c"]),
  p("standard", "linear", "sky", "Sky", ["#4facfe", "#00f2fe"]),
  p("standard", "linear", "mint", "Mint", ["#43e97b", "#38f9d7"]),
  p("standard", "linear", "sunrise", "Sunrise", ["#fa709a", "#fee140"]),
  p("standard", "linear", "deep", "Deep sea", ["#30cfd0", "#330867"]),
  p("standard", "linear", "carbon", "Carbon", ["#0b0b0d", "#3a3a40"]),
  p("standard", "linear", "pearl", "Pearl", ["#e2e2e7", "#ffffff"]),
  p("standard", "linear", "royal", "Royal", ["#141e30", "#243b55"]),
  p("standard", "linear", "peach", "Peach", ["#ffecd2", "#fcb69f"]),
  p("standard", "linear", "lilac", "Lilac", ["#e0c3fc", "#8ec5fc"]),
];

export const BG_PRESETS: BgPreset[] = [...ENERGY, ...RADIANT, ...SUNSET, ...PIXEL, ...DITHER, ...STANDARD];
const BY_ID = new Map(BG_PRESETS.map((x) => [x.id, x]));

export function presetsIn(cat: BgCategory): BgPreset[] {
  return BG_PRESETS.filter((x) => x.category === cat);
}
export function bgPreset(id: string): BgPreset {
  return BY_ID.get(id) ?? BY_ID.get(DEFAULT_BG.id)!;
}
export function isTransparentBg(spec: BgSpec): boolean {
  return bgPreset(spec.id).kind === "transparent";
}
/** Which adjustments make sense for a preset (the inspector hides the others). */
export function bgAdjustments(id: string): {
  hue: boolean;
  grain: boolean;
  soften: "blur" | "pixel" | null;
  custom: boolean;
} {
  const k = bgPreset(id).kind;
  return {
    hue: k !== "transparent" && k !== "custom",
    grain: k !== "transparent",
    soften: k === "waves" || k === "mesh" || k === "sunset" ? "blur" : k === "pixel" || k === "dither" ? "pixel" : null,
    custom: k === "custom",
  };
}

/** The palette a spec actually paints with (hue shift applied). */
export function bgPalette(spec: BgSpec): string[] {
  const pr = bgPreset(spec.id);
  if (pr.kind === "custom") return [normHex(spec.custom) ?? "#3b5bdb"];
  return spec.hue ? pr.colors.map((c) => shiftHue(c, spec.hue)) : pr.colors.slice();
}

// ── Colour helpers (pure) ───────────────────────────────────────────────────────────────────────────

export function normHex(s: string): string | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s.trim());
  if (!m) return null;
  let h = m[1]!.toLowerCase();
  if (h.length === 3) h = h.replace(/./g, (c) => c + c);
  return `#${h}`;
}
export function hexToRgb(hex: string): [number, number, number] {
  const h = normHex(hex) ?? "#000000";
  const n = parseInt(h.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
export function rgbToHex(r: number, g: number, b: number): string {
  const c = (v: number) =>
    Math.round(Math.max(0, Math.min(255, v)))
      .toString(16)
      .padStart(2, "0");
  return `#${c(r)}${c(g)}${c(b)}`;
}
function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b),
    min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h *= 60;
  return [h, s, l];
}
function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  h = ((h % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] =
    h < 60
      ? [c, x, 0]
      : h < 120
        ? [x, c, 0]
        : h < 180
          ? [0, c, x]
          : h < 240
            ? [0, x, c]
            : h < 300
              ? [x, 0, c]
              : [c, 0, x];
  return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
}
export function shiftHue(hex: string, deg: number): string {
  const [h, s, l] = rgbToHsl(...hexToRgb(hex));
  return rgbToHex(...hslToRgb(h + deg, s, l));
}
export function mixHex(a: string, b: string, t: number): string {
  const x = hexToRgb(a),
    y = hexToRgb(b);
  return rgbToHex(x[0] + (y[0] - x[0]) * t, x[1] + (y[1] - x[1]) * t, x[2] + (y[2] - x[2]) * t);
}
/** Perceived lightness 0…1 (Rec.601 weights; good enough for "is dark ink readable here"). */
export function luma(hex: string): number {
  const [r, g, b] = hexToRgb(hex);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}
function rgba(hex: string, a: number): string {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r},${g},${b},${a})`;
}

/** Seeded PRNG (mulberry32): the same preset always paints the same picture. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 8×8 Bayer threshold matrix, values 0…63. */
export const BAYER8: number[][] = (() => {
  const m = [
    [0, 2],
    [3, 1],
  ];
  let cur = m;
  for (let size = 2; size < 8; size *= 2) {
    const next: number[][] = Array.from({ length: size * 2 }, () => new Array<number>(size * 2).fill(0));
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const v = cur[y]![x]! * 4;
        next[y]![x] = v;
        next[y]![x + size] = v + 2;
        next[y + size]![x] = v + 3;
        next[y + size]![x + size] = v + 1;
      }
    cur = next;
  }
  return cur;
})();

/** Ordered-dither pick among `n` colours for a 0…1 value at cell (x, y). Pure, so it's unit-tested. */
export function ditherIndex(t: number, n: number, x: number, y: number): number {
  const v = Math.max(0, Math.min(1, t)) * (n - 1);
  const i = Math.floor(v);
  const f = v - i;
  const thr = (BAYER8[y & 7]![x & 7]! + 0.5) / 64;
  return Math.min(n - 1, f > thr ? i + 1 : i);
}

/** Size of the pixel grid (long side, in cells) for pixel/dither kinds; `soften` = pixel size. */
export function pixelGridLong(kind: BgKind, soften: number): number {
  const s = Math.max(0, Math.min(100, soften)) / 100;
  return kind === "dither" ? Math.round(640 - s * 480) : Math.round(260 - s * 170);
}

/** Aspect ratios are quantised (≈1.5 % steps) so dragging padding doesn't re-render a background every tick;
 *  the source is stretched by < 1 % to the exact size — invisible, and the export uses the very same source. */
export function quantizeAspect(a: number): number {
  const step = 0.015;
  return Math.exp(Math.round(Math.log(Math.max(0.05, Math.min(20, a))) / step) * step);
}

/** Source canvas size for a kind at an aspect ratio. Smooth kinds render at `long` px; pixel kinds at their grid. */
export function sourceSize(kind: BgKind, aspect: number, soften: number, long = SOURCE_LONG): { w: number; h: number } {
  // Pixel kinds render at their cell grid (capped for small thumbnails, which only need a hint of the pattern).
  const L = kind === "pixel" || kind === "dither" ? Math.min(pixelGridLong(kind, soften), long * 2) : long;
  return aspect >= 1
    ? { w: L, h: Math.max(1, Math.round(L / aspect)) }
    : { w: Math.max(1, Math.round(L * aspect)), h: L };
}
const SOURCE_LONG = 1280;

// ── Rendering ───────────────────────────────────────────────────────────────────────────────────────

export interface BgSource {
  canvas: HTMLCanvasElement | null; // null = transparent
  pixelated: boolean;
  /** 8×8 grid of perceived lightness, row-major (for picking readable text colours). */
  lum: number[];
}

const cache = new Map<string, BgSource>();
const CACHE_MAX = 24;

function key(spec: BgSpec, aspect: number, long: number): string {
  const k = bgPreset(spec.id).kind;
  const custom = k === "custom" ? spec.custom : "";
  return `${spec.id}|${spec.hue}|${spec.grain}|${spec.soften}|${custom}|${aspect.toFixed(4)}|${long}`;
}

/** The cached source for a spec at an output aspect ratio. */
export function getBgSource(spec: BgSpec, outAspect: number, long = SOURCE_LONG): BgSource {
  const aspect = quantizeAspect(outAspect);
  const k = key(spec, aspect, long);
  const hit = cache.get(k);
  if (hit) {
    cache.delete(k);
    cache.set(k, hit);
    return hit;
  }
  const src = renderSource(spec, aspect, long);
  cache.set(k, src);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  return src;
}

/** Draw `spec` filling (x, y, w, h). `pxScale` = device pixels per unit (decides nearest-neighbour upscaling). */
export function drawBackground(
  ctx: CanvasRenderingContext2D,
  spec: BgSpec,
  x: number,
  y: number,
  w: number,
  h: number,
  pxScale = 1,
): BgSource {
  const src = getBgSource(spec, w / h);
  if (!src.canvas) return src;
  ctx.save();
  // Pixel kinds upscale with nearest-neighbour (crisp blocks); downscaling (thumbnails) stays smooth.
  ctx.imageSmoothingEnabled = !(src.pixelated && w * pxScale >= src.canvas.width);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(src.canvas, x, y, w, h);
  ctx.restore();
  return src;
}

/** Average lightness of a region (fractions of the canvas) from a source's lum grid; transparent → null. */
export function lumIn(src: BgSource, fx0: number, fy0: number, fx1: number, fy1: number): number | null {
  if (!src.canvas || !src.lum.length) return null;
  const c = (v: number) => Math.max(0, Math.min(7, Math.floor(v * 8)));
  let sum = 0,
    n = 0;
  for (let y = c(fy0); y <= c(fy1 - 1e-6); y++)
    for (let x = c(fx0); x <= c(fx1 - 1e-6); x++) {
      sum += src.lum[y * 8 + x]!;
      n++;
    }
  return n ? sum / n : null;
}

function makeCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

function renderSource(spec: BgSpec, aspect: number, long: number): BgSource {
  const pr = bgPreset(spec.id);
  if (pr.kind === "transparent") return { canvas: null, pixelated: false, lum: [] };
  const { w, h } = sourceSize(pr.kind, aspect, spec.soften, long);
  const cv = makeCanvas(w, h);
  const ctx = cv.getContext("2d");
  if (!ctx) return { canvas: null, pixelated: false, lum: [] };
  const cols = bgPalette(spec);
  const rnd = rng(pr.seed);
  const soft = Math.max(0, Math.min(100, spec.soften)) / 100;
  switch (pr.kind) {
    case "solid":
    case "custom":
      ctx.fillStyle = cols[0]!;
      ctx.fillRect(0, 0, w, h);
      break;
    case "linear":
      paintLinear(ctx, w, h, cols);
      break;
    case "waves":
      paintWaves(ctx, w, h, cols, rnd, soft);
      break;
    case "mesh":
      paintMesh(ctx, w, h, cols, rnd, soft);
      break;
    case "sunset":
      paintSunset(ctx, w, h, cols, rnd, soft);
      break;
    case "pixel":
      paintPixel(ctx, w, h, cols, rnd, pr.variant ?? "");
      break;
    case "dither":
      paintDither(ctx, w, h, cols, rnd, pr.variant ?? "diag");
      break;
  }
  const pixelated = pr.kind === "pixel" || pr.kind === "dither";
  if (spec.grain > 0) applyGrain(ctx, w, h, spec.grain / 100, pixelated);
  return { canvas: cv, pixelated, lum: sampleLum(cv) };
}

function sampleLum(cv: HTMLCanvasElement): number[] {
  const s = makeCanvas(8, 8);
  const c = s.getContext("2d", { willReadFrequently: true });
  if (!c) return [];
  c.imageSmoothingEnabled = true;
  c.imageSmoothingQuality = "high";
  c.drawImage(cv, 0, 0, 8, 8);
  const d = c.getImageData(0, 0, 8, 8).data;
  const out: number[] = [];
  for (let i = 0; i < d.length; i += 4) out.push((0.299 * d[i]! + 0.587 * d[i + 1]! + 0.114 * d[i + 2]!) / 255);
  return out;
}

/** A blurred layer drawn with a margin so the blur never fades out at the canvas edges. */
function blurredLayer(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  blurPx: number,
  draw: (l: CanvasRenderingContext2D, ox: number, oy: number) => void,
  opts: { alpha?: number; op?: GlobalCompositeOperation } = {},
): void {
  const m = Math.ceil(blurPx * 3);
  const layer = makeCanvas(w + m * 2, h + m * 2);
  const l = layer.getContext("2d")!;
  draw(l, m, m);
  ctx.save();
  ctx.globalAlpha = opts.alpha ?? 1;
  if (opts.op) ctx.globalCompositeOperation = opts.op;
  if (blurPx > 0.3) ctx.filter = `blur(${blurPx}px)`;
  ctx.drawImage(layer, -m, -m);
  ctx.restore();
}

function paintLinear(ctx: CanvasRenderingContext2D, w: number, h: number, cols: string[]): void {
  // 135°, like the CSS swatches the old editor used.
  const d = Math.max(w, h);
  const g = ctx.createLinearGradient(w / 2 - d / 2, h / 2 - d / 2, w / 2 + d / 2, h / 2 + d / 2);
  cols.forEach((c, i) => g.addColorStop(cols.length === 1 ? 0 : i / (cols.length - 1), c));
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
}

/** Energy: a deep two-tone base, two ambient glows, then 5 layered flowing ribbons (sine sums with varying
 *  thickness), each shaded with a soft drop shadow and a sheen, the whole ribbon layer blurred + a glow pass. */
function paintWaves(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  cols: string[],
  rnd: () => number,
  soft: number,
): void {
  const L = Math.max(w, h);
  const base = ctx.createLinearGradient(0, 0, w, h);
  base.addColorStop(0, cols[0]!);
  base.addColorStop(1, cols[1]!);
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, w, h);
  const rib = cols.slice(2);
  // Ambient glows behind the ribbons.
  blurredLayer(ctx, w, h, L * 0.06, (l, ox, oy) => {
    for (let i = 0; i < 3; i++) {
      const x = ox + w * (0.15 + rnd() * 0.7),
        y = oy + h * (0.15 + rnd() * 0.7),
        r = L * (0.35 + rnd() * 0.3);
      const g = l.createRadialGradient(x, y, 0, x, y, r);
      g.addColorStop(0, rgba(rib[i % rib.length]!, 0.55));
      g.addColorStop(1, rgba(rib[i % rib.length]!, 0));
      l.fillStyle = g;
      l.fillRect(0, 0, l.canvas.width, l.canvas.height);
    }
  });
  const blur = L * (0.001 + soft * 0.012);
  const tall = h > w;
  // Both passes (sharp + glow) must draw the SAME ribbons: take their seed once.
  const ribbonSeed = Math.floor(rnd() * 1e9);
  const drawRibbons = (l: CanvasRenderingContext2D, ox: number, oy: number) => {
    // Ribbons run along the long axis; portrait outputs rotate the field so they still flow.
    l.save();
    l.translate(ox, oy);
    let W = w,
      H = h;
    if (tall) {
      l.translate(w, 0);
      l.rotate(Math.PI / 2);
      W = h;
      H = w;
    }
    // One shared base wave makes the ribbons a coherent flowing bundle (stacked like folded fabric) instead of
    // unrelated bands crossing each other; each ribbon adds only a small wave of its own.
    const n = 6;
    const r2 = rng(ribbonSeed);
    const A = H * (0.1 + r2() * 0.06);
    const F = 0.55 + r2() * 0.35;
    const PH = r2() * Math.PI * 2;
    const tilt = (r2() < 0.5 ? -1 : 1) * H * (0.25 + r2() * 0.25);
    const baseWave = (u: number) =>
      tilt * (u - 0.5) +
      A * Math.sin(Math.PI * 2 * F * u + PH) +
      A * 0.4 * Math.sin(Math.PI * 2 * 2.1 * F * u + PH * 1.6);
    for (let j = 0; j < n; j++) {
      const mid = H * (0.2 + (j / (n - 1)) * 0.62);
      const own = H * (0.015 + r2() * 0.03);
      const f = 0.8 + r2() * 0.9;
      const ph = r2() * Math.PI * 2;
      const thick = H * (0.15 + r2() * 0.08);
      const k = 0.75 + (j / (n - 1)) * 0.5; // the bundle fans out slightly from back to front
      const pts = 90;
      const top: [number, number][] = [];
      const bot: [number, number][] = [];
      for (let i = 0; i <= pts; i++) {
        const x = -W * 0.1 + (i / pts) * W * 1.2;
        const u = x / W;
        const y = mid + baseWave(u) * k + own * Math.sin(Math.PI * 2 * f * u + ph);
        const t = thick * (0.55 + 0.45 * (0.5 + 0.5 * Math.sin(Math.PI * 2 * 0.6 * u + ph * 0.5)));
        top.push([x, y - t / 2]);
        bot.push([x, y + t / 2]);
      }
      const path = new Path2D();
      path.moveTo(top[0]![0], top[0]![1]);
      for (const [x, y] of top) path.lineTo(x, y);
      for (let i = bot.length - 1; i >= 0; i--) path.lineTo(bot[i]![0], bot[i]![1]);
      path.closePath();
      const g = l.createLinearGradient(0, 0, W, 0);
      g.addColorStop(0, rib[j % rib.length]!);
      g.addColorStop(0.5, rib[(j + 1) % rib.length]!);
      g.addColorStop(1, rib[(j + 2) % rib.length]!);
      l.save();
      l.shadowColor = "rgba(0,0,0,0.38)";
      l.shadowBlur = H * 0.05;
      l.shadowOffsetY = -H * 0.012;
      l.globalAlpha = 0.96;
      l.fillStyle = g;
      l.fill(path);
      l.restore();
      // Sheen: a light edge along the top of each ribbon gives it a glossy, folded-fabric feel.
      l.save();
      l.clip(path);
      const sh = new Path2D();
      sh.moveTo(top[0]![0], top[0]![1]);
      for (const [x, y] of top) sh.lineTo(x, y);
      l.strokeStyle = "rgba(255,255,255,0.3)";
      l.lineWidth = H * 0.016;
      l.filter = `blur(${H * 0.007}px)`;
      l.stroke(sh);
      // …and a soft shade along the bottom edge, so each band reads as a curved surface.
      const bs = new Path2D();
      bs.moveTo(bot[0]![0], bot[0]![1]);
      for (const [x, y] of bot) bs.lineTo(x, y);
      l.strokeStyle = "rgba(0,0,0,0.22)";
      l.lineWidth = H * 0.05;
      l.filter = `blur(${H * 0.02}px)`;
      l.stroke(bs);
      l.restore();
    }
    l.restore();
  };
  blurredLayer(ctx, w, h, blur, drawRibbons);
  // Glow pass: the same ribbons, heavily blurred, screened on top for luminous depth.
  blurredLayer(ctx, w, h, blur * 3 + L * 0.025, drawRibbons, { alpha: 0.28, op: "screen" });
}

/** Radiant: a base colour with 6 large soft colour blobs, blurred into a mesh gradient. */
function paintMesh(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  cols: string[],
  rnd: () => number,
  soft: number,
): void {
  const L = Math.max(w, h);
  ctx.fillStyle = cols[0]!;
  ctx.fillRect(0, 0, w, h);
  blurredLayer(ctx, w, h, L * (0.01 + soft * 0.07), (l, ox, oy) => {
    const blobs = cols.slice(1);
    for (let i = 0; i < 7; i++) {
      const c = blobs[i % blobs.length]!;
      const x = ox + w * (-0.1 + rnd() * 1.2),
        y = oy + h * (-0.1 + rnd() * 1.2);
      const r = L * (0.28 + rnd() * 0.32);
      const g = l.createRadialGradient(x, y, 0, x, y, r);
      g.addColorStop(0, rgba(c, 0.95));
      g.addColorStop(0.45, rgba(c, 0.6));
      g.addColorStop(1, rgba(c, 0));
      l.fillStyle = g;
      l.beginPath();
      l.ellipse(x, y, r * (0.8 + rnd() * 0.5), r * (0.7 + rnd() * 0.5), rnd() * Math.PI, 0, Math.PI * 2);
      l.fill();
    }
  });
}

/** Sunset: a sky gradient to the horizon, a setting sun with a wide glow, haze, and a darker sea with shimmering
 *  sun reflections. */
function paintSunset(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  cols: string[],
  rnd: () => number,
  soft: number,
): void {
  const L = Math.max(w, h);
  const S = Math.min(w, h);
  const hz = h * 0.66;
  const [top, mid, low, horizon, sun, sea] = cols as [string, string, string, string, string, string];
  const sky = ctx.createLinearGradient(0, 0, 0, hz);
  sky.addColorStop(0, top);
  sky.addColorStop(0.45, mid);
  sky.addColorStop(0.8, low);
  sky.addColorStop(1, horizon);
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, w, hz + 1);
  const sx = w * (0.38 + rnd() * 0.24);
  const sr = S * 0.13;
  // Wide glow.
  const glow = ctx.createRadialGradient(sx, hz, 0, sx, hz, L * 0.55);
  glow.addColorStop(0, rgba(sun, 0.75));
  glow.addColorStop(0.25, rgba(horizon, 0.35));
  glow.addColorStop(1, rgba(horizon, 0));
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, w, hz);
  // Sun disc (half set), soft edged.
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, w, hz);
  ctx.clip();
  const disc = ctx.createRadialGradient(sx, hz - sr * 0.15, 0, sx, hz - sr * 0.15, sr);
  disc.addColorStop(0, sun);
  disc.addColorStop(0.85, rgba(sun, 0.95));
  disc.addColorStop(1, rgba(sun, 0));
  ctx.fillStyle = disc;
  ctx.fillRect(sx - sr, hz - sr * 1.2, sr * 2, sr * 2.4);
  ctx.restore();
  // Sea.
  const seaG = ctx.createLinearGradient(0, hz, 0, h);
  seaG.addColorStop(0, mixHex(horizon, sea, 0.45));
  seaG.addColorStop(0.35, mixHex(low, sea, 0.7));
  seaG.addColorStop(1, sea);
  ctx.fillStyle = seaG;
  ctx.fillRect(0, hz, w, h - hz);
  // Reflections: short horizontal streaks under the sun, narrowing + fading with depth.
  blurredLayer(ctx, w, h, S * (0.002 + soft * 0.006), (l, ox, oy) => {
    l.fillStyle = sun;
    for (let i = 0; i < 46; i++) {
      const d = rnd();
      const y = hz + Math.pow(d, 1.4) * (h - hz);
      const spread = sr * (1.4 - d * 0.9) * (0.4 + rnd() * 0.9);
      const x = sx + (rnd() - 0.5) * sr * 1.6 * (1 - d * 0.5);
      l.globalAlpha = (1 - d) * 0.55;
      l.fillRect(ox + x - spread / 2, oy + y, spread, Math.max(1, S * 0.006 * (1 - d * 0.6)));
    }
  });
  // Horizon haze.
  const haze = ctx.createLinearGradient(0, hz - h * 0.08, 0, hz + h * 0.05);
  haze.addColorStop(0, rgba(horizon, 0));
  haze.addColorStop(0.62, rgba(mixHex(horizon, "#ffffff", 0.35), 0.45));
  haze.addColorStop(1, rgba(horizon, 0));
  ctx.fillStyle = haze;
  ctx.fillRect(0, hz - h * 0.08, w, h * 0.13);
  if (soft > 0.02) {
    // Global softening (the "Blur" adjustment), redrawn over itself so edges stay opaque.
    const copy = makeCanvas(w, h);
    copy.getContext("2d")!.drawImage(ctx.canvas, 0, 0);
    blurredLayer(ctx, w, h, S * soft * 0.02, (l, ox, oy) => {
      l.drawImage(copy, ox, oy);
      // Fill the margin with edge pixels so blur doesn't pull in transparency.
      l.drawImage(copy, 0, 0, 1, h, 0, oy, ox, h);
      l.drawImage(copy, w - 1, 0, 1, h, ox + w, oy, ox, h);
      l.drawImage(copy, 0, 0, w, 1, ox, 0, w, oy);
      l.drawImage(copy, 0, h - 1, w, 1, ox, oy + h, w, oy);
    });
  }
}

/** 1-D value noise (smooth), seeded: used for pixel-art ridgelines. */
function noise1(rnd: () => number): (x: number) => number {
  const vals = Array.from({ length: 256 }, () => rnd());
  return (x: number) => {
    const i = Math.floor(x);
    const f = x - i;
    const a = vals[((i % 256) + 256) % 256]!;
    const b = vals[(((i + 1) % 256) + 256) % 256]!;
    const t = f * f * (3 - 2 * f);
    return a + (b - a) * t;
  };
}

/** Pixel art: banded (dithered) sky, sun or moon, stars/clouds, three hill layers, optional water or a synth
 *  grid. Drawn at the cell grid; the caller upscales it nearest-neighbour. */
function paintPixel(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  cols: string[],
  rnd: () => number,
  variant: string,
): void {
  const has = (f: string) => variant.split(" ").includes(f);
  const sky = cols.slice(0, 4).map(hexToRgb);
  const far = hexToRgb(cols[4]!),
    midC = hexToRgb(cols[5]!),
    near = hexToRgb(cols[6]!);
  const cel = hexToRgb(cols[7]!),
    extra = hexToRgb(cols[8]!);
  const img = ctx.createImageData(w, h);
  const d = img.data;
  const set = (x: number, y: number, c: [number, number, number]) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const i = (y * w + x) * 4;
    d[i] = c[0];
    d[i + 1] = c[1];
    d[i + 2] = c[2];
    d[i + 3] = 255;
  };
  const hz = Math.round(h * (has("water") || has("grid") ? 0.62 : 0.72));
  // Sky: 4 bands with a dithered seam between each.
  for (let y = 0; y < h; y++) {
    const t = Math.min(1, y / hz);
    for (let x = 0; x < w; x++) set(x, y, sky[ditherIndex(t, sky.length, x, y)]!);
  }
  // Stars.
  if (has("stars")) {
    const n = Math.round(w * h * 0.006);
    for (let i = 0; i < n; i++) {
      const x = Math.floor(rnd() * w),
        y = Math.floor(rnd() * hz * 0.7);
      set(
        x,
        y,
        rnd() < 0.3
          ? extra
          : [Math.min(255, extra[0] * 0.75), Math.min(255, extra[1] * 0.75), Math.min(255, extra[2] * 0.8)],
      );
      if (rnd() < 0.08) {
        set(x - 1, y, sky[1]!);
        set(x + 1, y, extra);
        set(x, y - 1, extra);
        set(x, y + 1, extra);
      }
    }
  }
  // Sun / moon.
  const S = Math.min(w, h);
  if (has("sun") || has("moon")) {
    const cx = Math.round(w * (0.62 + rnd() * 0.16)),
      cy = Math.round(has("sun") ? hz - S * (has("grid") ? 0.3 : 0.36) : h * 0.22);
    const r = Math.max(3, Math.round(S * (has("grid") ? 0.2 : has("sun") ? 0.12 : 0.07)));
    for (let y = -r; y <= r; y++)
      for (let x = -r; x <= r; x++) {
        const dd = x * x + y * y;
        if (dd > r * r) continue;
        // Synthwave sun: horizontal cut-out stripes in its lower half.
        if (has("grid") && y > 0 && Math.floor(y / Math.max(1, r * 0.18)) % 2 === 1) continue;
        let c = cel;
        if (has("moon") && (x + r * 0.3) ** 2 + (y - r * 0.2) ** 2 < (r * 0.28) ** 2) c = shade(cel, 0.86);
        if (has("moon") && (x - r * 0.35) ** 2 + (y + r * 0.35) ** 2 < (r * 0.18) ** 2) c = shade(cel, 0.9);
        set(cx + x, cy + y, c);
      }
    // A one-cell halo ring, dithered.
    for (let y = -r - 2; y <= r + 2; y++)
      for (let x = -r - 2; x <= r + 2; x++) {
        const dd = Math.sqrt(x * x + y * y);
        if (dd > r && dd <= r + 2 && ((x + y) & 1) === 0 && cy + y < hz)
          set(cx + x, cy + y, mixRgb(cel, sky[2]!, 0.55));
      }
  }
  // Clouds: chunky rounded rows.
  if (has("clouds")) {
    for (let k = 0; k < 4; k++) {
      const cw = Math.round(w * (0.1 + rnd() * 0.12));
      const ch = Math.max(2, Math.round(cw * 0.22));
      const cx = Math.round(rnd() * w),
        cy = Math.round(h * (0.08 + rnd() * 0.32));
      for (let y = 0; y < ch; y++) {
        const inset = Math.round(((ch - y) / ch) * cw * 0.25 * (0.6 + 0.4 * Math.sin(y + k)));
        for (let x = inset; x < cw - inset * 0.6; x++) set(cx + x, cy + y, y === ch - 1 ? shade(extra, 0.88) : extra);
      }
    }
  }
  // Hills: far ridged mountains, rolling mid hills, near hills.
  const layers: { c: [number, number, number]; base: number; amp: number; freq: number; ridged: boolean }[] = [
    { c: far, base: hz - S * 0.1, amp: S * 0.24, freq: 0.012, ridged: true },
    { c: midC, base: hz - S * 0.02, amp: S * 0.1, freq: 0.016, ridged: false },
    { c: near, base: hz + S * 0.08, amp: S * 0.07, freq: 0.022, ridged: false },
  ];
  const waterline = has("water") || has("grid") ? hz : h;
  for (const [li, ly] of layers.entries()) {
    if ((has("water") || has("grid")) && li === 2) continue; // the sea/grid replaces the nearest hills
    if (has("grid") && li === 0) continue; // keep the synthwave sun clear: low hills only
    const n = noise1(rnd);
    const scale = 240 / Math.max(w, 1); // keep feature sizes stable across grid sizes
    for (let x = 0; x < w; x++) {
      const u = x * scale;
      let v = n(u * ly.freq * 4) * 0.68 + n(u * ly.freq * 9 + 50) * 0.24 + n(u * ly.freq * 26 + 99) * 0.08;
      if (ly.ridged) v = 1 - Math.abs(v * 2 - 1);
      const top = Math.round(ly.base - v * ly.amp + (li === 0 ? S * 0.05 : 0));
      for (let y = Math.max(0, top); y < waterline; y++) {
        let c = ly.c;
        if (has("snow") && li === 0 && y < top + Math.max(1, S * 0.03) && v > 0.55) c = extra;
        else if (y === top) c = shade(ly.c, 1.12); // a lit ridge line
        set(x, y, c);
      }
    }
  }
  // Water with sun-coloured glints, or a synthwave perspective grid.
  if (has("water")) {
    const wa = mixRgb(sky[1]!, near, 0.55);
    for (let y = hz; y < h; y++)
      for (let x = 0; x < w; x++) {
        const t = (y - hz) / (h - hz);
        set(x, y, ditherIndex(t, 2, x, y) ? shade(wa, 0.78) : wa);
      }
    for (let i = 0; i < w * 0.25; i++) {
      const y = hz + 1 + Math.floor(rnd() * (h - hz - 1));
      const x = Math.floor(rnd() * w);
      const len = 1 + Math.floor(rnd() * 4);
      for (let k = 0; k < len; k++) set(x + k, y, mixRgb(cel, wa, 0.35));
    }
  }
  if (has("grid")) {
    const floor = shade(near, 0.8);
    for (let y = hz; y < h; y++) for (let x = 0; x < w; x++) set(x, y, floor);
    const line = extra;
    for (let k = 1; k < 14; k++) {
      const y = Math.round(hz + Math.pow(k / 14, 2) * (h - hz));
      for (let x = 0; x < w; x++) set(x, y, line);
    }
    for (let k = -14; k <= 14; k++) {
      for (let y = hz; y < h; y++) {
        const t = (y - hz) / (h - hz);
        set(Math.round(w / 2 + k * (w / 14) * t * 1.4), y, line);
      }
    }
    for (let x = 0; x < w; x++) set(x, hz, cel);
  }
  ctx.putImageData(img, 0, 0);
}

function shade(c: [number, number, number], f: number): [number, number, number] {
  return [Math.min(255, c[0] * f), Math.min(255, c[1] * f), Math.min(255, c[2] * f)];
}
function mixRgb(a: [number, number, number], b: [number, number, number], t: number): [number, number, number] {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

/** Dither gradient. Inspired by and implemented after https://crazygl.com/hero/dither-gradient (original WebGL
 *  implementation by @ybouane, https://x.com/ybouane), ported to a CPU raster so it renders identically in the
 *  PNG and every video frame: one sine contour `yc(x)`, a ONE-SIDED ramp `g = (yc − y)/spread` below/above it,
 *  quantised into `bands` steps with an Interleaved-Gradient-Noise (+ a little white noise) dither offset, then
 *  mapped through a 256-entry LUT baked from the 5 colour stops. The grid is the source size, so "Pixel size"
 *  is the stipple scale. */
function paintDither(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  cols: string[],
  rnd: () => number,
  variant: string,
): void {
  const [tilt, baseY, freq, spread] = variant.split(",").map(Number) as [number, number, number, number];
  const lut = rampLut(cols);
  const img = ctx.createImageData(w, h);
  const d = img.data;
  const phase = rnd() * Math.PI * 2;
  const amp = 0.16 * (0.75 + rnd() * 0.5);
  const intensity = 1.25;
  const bands = 12;
  const dither = 3;
  // The contour per column (sin is per column, not per pixel). uv has a bottom-left origin as in the original.
  const yc = new Float32Array(w);
  for (let x = 0; x < w; x++) {
    const u = x / Math.max(1, w - 1);
    yc[x] =
      baseY +
      tilt * (u - 0.5) +
      amp * Math.sin(u * freq * Math.PI * 2 + phase) +
      amp * 0.34 * Math.sin(u * freq * 2 * Math.PI * 2 - phase * 1.27 + 1.7);
  }
  const hash = (x: number, y: number) => {
    const v = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
    return v - Math.floor(v);
  };
  for (let y = 0; y < h; y++) {
    const v = 1 - y / Math.max(1, h - 1);
    for (let x = 0; x < w; x++) {
      const g = Math.max(0, Math.min(1, (yc[x]! - v) / Math.max(0.03, spread) + 0.12)) * intensity;
      const ign = fract(52.9829189 * fract(x * 0.06711056 + y * 0.00583715));
      const t = ign + (hash(x * 1.37 + 19.1, y * 1.37 + 19.1) - ign) * 0.35;
      const q = Math.max(0, Math.min(1, Math.floor(g * bands + 0.5 + (t - 0.5) * dither) / bands));
      const li = Math.round(q * 255) * 3;
      const i = (y * w + x) * 4;
      d[i] = lut[li]!;
      d[i + 1] = lut[li + 1]!;
      d[i + 2] = lut[li + 2]!;
      d[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
}
function fract(v: number): number {
  return v - Math.floor(v);
}
/** 256-entry RGB lookup baked from evenly spaced colour stops. */
export function rampLut(stops: string[]): Uint8ClampedArray {
  const rgb = stops.map(hexToRgb);
  const out = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const t = (i / 255) * (rgb.length - 1);
    const k = Math.min(rgb.length - 2, Math.floor(t));
    const f = t - k;
    for (let c = 0; c < 3; c++) out[i * 3 + c] = rgb[k]![c]! + (rgb[k + 1]![c]! - rgb[k]![c]!) * f;
  }
  return out;
}

let _grain: HTMLCanvasElement | null = null;
/** Seeded noise tile (so preview, swatch and export get the same grain). */
function grainTile(): HTMLCanvasElement {
  if (_grain) return _grain;
  const t = makeCanvas(128, 128);
  const c = t.getContext("2d")!;
  const id = c.createImageData(128, 128);
  const r = rng(424242);
  for (let i = 0; i < id.data.length; i += 4) {
    const v = (r() * 255) | 0;
    id.data[i] = id.data[i + 1] = id.data[i + 2] = v;
    id.data[i + 3] = 255;
  }
  c.putImageData(id, 0, 0);
  _grain = t;
  return t;
}

function applyGrain(ctx: CanvasRenderingContext2D, w: number, h: number, amount: number, pixelated: boolean): void {
  const pat = ctx.createPattern(grainTile(), "repeat");
  if (!pat) return;
  ctx.save();
  // Grain is defined relative to the source's resolution; smooth sources are ~1280px so it reads as fine film
  // grain at typical output sizes.
  ctx.globalAlpha = amount * (pixelated ? 0.12 : 0.22);
  ctx.globalCompositeOperation = "overlay";
  ctx.fillStyle = pat;
  ctx.fillRect(0, 0, w, h);
  ctx.restore();
}

/** Thumbnail for the inspector's swatch grid (cached via the same source cache, at a small long side). */
export function bgThumb(spec: BgSpec): BgSource {
  return getBgSource(spec, 1.5, 180);
}
