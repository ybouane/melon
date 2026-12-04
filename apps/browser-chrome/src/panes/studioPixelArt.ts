/**
 * Pixel-art scenes for the studios' backgrounds. Each scene is a layered, parallax-style landscape painted at a low
 * cell grid (the caller upscales it nearest-neighbour): an ordered-dither banded sky, glows rendered as dithered
 * rings, stars, a moon or sun, ridged mountains lit along the light direction (with snow caps and haze between
 * layers), pine forests, city skylines with lit windows, and water that reflects everything above it. The last pass
 * snaps every cell to the scene's own limited palette, so a scene reads as hand-pixelled whatever got mixed.
 *
 * Everything is driven by the preset's seeded PRNG and sized from the grid, so the swatch, the preview and the
 * export paint the same picture.
 */
import { BAYER8, hexToRgb } from "./studioBackgrounds.js";

type RGB = [number, number, number];

/** Palette layout per scene (index → role). The preset's colours must come in exactly this order. */
export const PIXEL_SCENES = {
  lake: [
    "skyTop",
    "sky2",
    "sky3",
    "sky4",
    "skyLow",
    "glowOuter",
    "glowInner",
    "moon",
    "moonShade",
    "starDim",
    "star",
    "farLit",
    "farShade",
    "snowLit",
    "snowShade",
    "midLit",
    "midShade",
    "forest",
    "forestDark",
    "water",
    "waterDark",
    "shore",
  ],
  city: [
    "skyTop",
    "sky2",
    "sky3",
    "sky4",
    "sky5",
    "skyLow",
    "sunTop",
    "sunLow",
    "star",
    "farCity",
    "farLight",
    "midCity",
    "nearCity",
    "rim",
    "winWarm",
    "winCool",
    "winPink",
    "water",
    "waterDark",
  ],
  alpine: [
    "skyTop",
    "sky2",
    "sky3",
    "sky4",
    "skyLow",
    "sun",
    "sunGlow",
    "cloudLit",
    "cloud",
    "cloudShade",
    "farLit",
    "farShade",
    "snowLit",
    "snowShade",
    "midLit",
    "midShade",
    "forestLit",
    "forest",
    "meadow",
    "meadowLit",
    "bird",
  ],
} as const;
export type PixelScene = keyof typeof PIXEL_SCENES;

type Pal<S extends PixelScene> = Record<(typeof PIXEL_SCENES)[S][number], RGB>;
function palette<S extends PixelScene>(scene: S, cols: string[]): Pal<S> {
  const out = {} as Record<string, RGB>;
  PIXEL_SCENES[scene].forEach((role, i) => (out[role] = hexToRgb(cols[i] ?? "#000000")));
  return out as Pal<S>;
}

// ── Raster + dithering primitives ───────────────────────────────────────────────────────────────────

const thr = (x: number, y: number): number => (BAYER8[y & 7]![x & 7]! + 0.5) / 64;

class Raster {
  constructor(
    readonly w: number,
    readonly h: number,
    readonly d: Uint8ClampedArray,
  ) {}
  set(x: number, y: number, c: RGB): void {
    x = Math.round(x);
    y = Math.round(y);
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return;
    const i = (y * this.w + x) * 4;
    this.d[i] = c[0];
    this.d[i + 1] = c[1];
    this.d[i + 2] = c[2];
    this.d[i + 3] = 255;
  }
  get(x: number, y: number): RGB {
    x = Math.max(0, Math.min(this.w - 1, Math.round(x)));
    y = Math.max(0, Math.min(this.h - 1, Math.round(y)));
    const i = (y * this.w + x) * 4;
    return [this.d[i]!, this.d[i + 1]!, this.d[i + 2]!];
  }
  /** Ordered-dither blend: paint `c` where the Bayer threshold is under `t` (0…1). Keeps the palette exact. */
  mix(x: number, y: number, c: RGB, t: number): void {
    if (t > thr(Math.round(x) & 7, Math.round(y) & 7)) this.set(x, y, c);
  }
}

function mixRgb(a: RGB, b: RGB, t: number): RGB {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}
const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));

/** Smooth seeded 1-D value noise. */
function noise1(rnd: () => number): (x: number) => number {
  const vals = Array.from({ length: 512 }, () => rnd());
  return (x: number) => {
    const i = Math.floor(x);
    const f = x - i;
    const a = vals[((i % 512) + 512) % 512]!;
    const b = vals[(((i + 1) % 512) + 512) % 512]!;
    const t = f * f * (3 - 2 * f);
    return a + (b - a) * t;
  };
}
function fbm(n: (x: number) => number, x: number, oct: number): number {
  let v = 0,
    a = 0.5,
    f = 1,
    norm = 0;
  for (let o = 0; o < oct; o++) {
    v += a * n(x * f + o * 37.13);
    norm += a;
    a *= 0.5;
    f *= 2.03;
  }
  return v / norm;
}

/** A banded sky: solid bands with a short dithered seam between each (the classic pixel-art gradient). */
function skyBands(r: Raster, stops: RGB[], y0: number, y1: number, seam = 0.45): void {
  const n = stops.length;
  for (let y = Math.max(0, Math.floor(y0)); y < Math.min(r.h, y1); y++) {
    const t = clamp01((y - y0) / Math.max(1, y1 - y0 - 1));
    const v = t * (n - 1);
    const i = Math.min(n - 1, Math.floor(v));
    const f = v - i;
    for (let x = 0; x < r.w; x++) {
      let k = i;
      if (i < n - 1 && f > 1 - seam && (f - (1 - seam)) / seam > thr(x & 7, y & 7)) k = i + 1;
      r.set(x, y, stops[k]!);
    }
  }
}

/** A glow as dithered rings between radius r0 and r1 (falls off quadratically). */
function glow(
  r: Raster,
  cx: number,
  cy: number,
  r0: number,
  r1: number,
  c: RGB,
  strength: number,
  maxY = r.h,
  sy = 1,
): void {
  for (let y = Math.floor(cy - r1 * sy); y <= cy + r1 * sy && y < maxY; y++)
    for (let x = Math.floor(cx - r1); x <= cx + r1; x++) {
      const d = Math.hypot(x - cx, (y - cy) / sy);
      if (d < r0 || d >= r1) continue;
      r.mix(x, y, c, Math.pow((r1 - d) / (r1 - r0), 2) * strength);
    }
}

function stars(r: Raster, rnd: () => number, yMax: number, density: number, dim: RGB, bright: RGB): void {
  const n = Math.round(r.w * yMax * density);
  for (let i = 0; i < n; i++) {
    const x = Math.floor(rnd() * r.w);
    const y = Math.floor(Math.pow(rnd(), 1.5) * yMax);
    const b = rnd();
    r.set(x, y, b < 0.72 ? dim : bright);
    if (b > 0.975) {
      // A few bright stars get a little cross sparkle.
      r.set(x - 1, y, dim);
      r.set(x + 1, y, dim);
      r.set(x, y - 1, dim);
      r.set(x, y + 1, dim);
    }
  }
}

/** Ridge heights (the y of the top edge per column). `feature` = rough feature width in cells. */
function ridgeTops(
  w: number,
  rnd: () => number,
  base: number,
  amp: number,
  feature: number,
  ridged: boolean,
  oct = 5,
): Float32Array {
  const n = noise1(rnd);
  const off = rnd() * 200;
  const top = new Float32Array(w);
  for (let x = 0; x < w; x++) {
    let v = fbm(n, x / feature + off, oct);
    if (ridged) v = Math.pow(1 - Math.abs(v * 2 - 1), 1.35);
    top[x] = base - v * amp;
  }
  return top;
}

interface RockPal {
  lit: RGB;
  shade: RGB;
  snowLit?: RGB;
  snowShade?: RGB;
  haze?: RGB;
}
/** A mountain layer lit from one side, the classic pixel-art way: every peak splits into a lit face (toward the light)
 *  and a shaded face, the split running diagonally down and away from the light. Faces are read from a SMOOTHED ridge
 *  (so small notches don't streak), the silhouette keeps the detailed one. Snow caps above a gently wavy snow line;
 *  haze dithered in toward the layer's foot. */
function mountains(
  r: Raster,
  top: Float32Array,
  bottom: number,
  pal: RockPal,
  lightDx: 1 | -1,
  smooth: number,
  snowY: number,
  rnd: () => number,
  hazeFrom = Infinity,
  hazeTo = Infinity,
  hazeMax = 0.6,
): void {
  const w = r.w;
  // Box-smoothed ridge for the shading.
  const k = Math.max(1, Math.round(smooth));
  const sm = new Float32Array(w);
  for (let x = 0; x < w; x++) {
    let acc = 0,
      n = 0;
    for (let i = -k; i <= k; i++) {
      const xx = Math.max(0, Math.min(w - 1, x + i));
      acc += top[xx]!;
      n++;
    }
    sm[x] = acc / n;
  }
  const slope = (x: number) => {
    const a = sm[Math.max(0, Math.min(w - 1, x - 1))]!,
      b = sm[Math.max(0, Math.min(w - 1, x + 1))]!;
    return (b - a) * lightDx; // > 0: the ridge descends toward the light → this face looks at it
  };
  const n = noise1(rnd);
  for (let x = 0; x < w; x++) {
    const t0 = Math.max(0, Math.ceil(top[x]!));
    const snowLine = snowY + (fbm(n, x / Math.max(4, smooth * 1.6), 3) - 0.5) * smooth * 2.4;
    for (let y = t0; y < bottom && y < r.h; y++) {
      // The face boundary leans away from the light as it goes down.
      const sx = Math.round(x - lightDx * (y - top[x]!) * 0.55);
      const lit = slope(Math.max(0, Math.min(w - 1, sx))) <= 0.02 ? false : true;
      let c = lit ? pal.lit : pal.shade;
      if (pal.snowLit && pal.snowShade && y < snowLine) c = lit ? pal.snowLit : pal.snowShade;
      if (pal.haze && y > hazeFrom) {
        const t = clamp01((y - hazeFrom) / Math.max(1, hazeTo - hazeFrom)) * hazeMax;
        if (t > thr(x & 7, y & 7)) c = pal.haze;
      }
      r.set(x, y, c);
    }
  }
}

/** A tiered pine: a pointed top, zig-zag tiers widening downward, the side toward the light one shade lighter. */
function pine(r: Raster, x0: number, base: number, hgt: number, lit: RGB, body: RGB, lightDx: 1 | -1): void {
  hgt = Math.max(5, Math.round(hgt));
  const tiers = Math.max(2, Math.round(hgt / 6));
  const tierLen = hgt / tiers;
  const maxHalf = Math.max(2, hgt * 0.24);
  for (let i = 0; i < hgt; i++) {
    const y = Math.round(base - hgt + i);
    const tier = Math.floor(i / tierLen);
    const within = (i - tier * tierLen) / tierLen;
    // Each tier flares out then steps back in a little: the saw-tooth outline of a fir.
    const half = Math.round(maxHalf * (i / hgt) * (0.72 + 0.28 * within) + (tier > 0 && within < 0.2 ? -0.5 : 0));
    for (let dx = -half; dx <= half; dx++) r.set(x0 + dx, y, dx * lightDx > 0 && i > 1 ? lit : body);
  }
  r.set(x0, base, body);
  r.set(x0, base + 1, body);
}

/** A band of forest: a low ridge filled with `body`, pines standing up out of it. */
function forest(
  r: Raster,
  rnd: () => number,
  base: number,
  bottom: number,
  hMin: number,
  hMax: number,
  lit: RGB,
  body: RGB,
  lightDx: 1 | -1,
  gap = 0.7,
): void {
  const top = ridgeTops(r.w, rnd, base, hMin * 0.6, hMax * 3, false, 3);
  for (let x = 0; x < r.w; x++) for (let y = Math.ceil(top[x]!); y < bottom; y++) r.set(x, y, body);
  let x = -2;
  while (x < r.w + 2) {
    const xi = Math.max(0, Math.min(r.w - 1, Math.round(x)));
    pine(r, Math.round(x), top[xi]! + 1, hMin + Math.pow(rnd(), 1.3) * (hMax - hMin), lit, body, lightDx);
    x += Math.max(1.5, hMin * gap * (0.5 + rnd()));
  }
}

/** Fluffy pixel clouds: bumps on a flat base; the edge toward the light lit, the underside shaded. */
function cloud(
  r: Raster,
  rnd: () => number,
  cx: number,
  cy: number,
  width: number,
  pal: { lit: RGB; body: RGB; shade: RGB },
  lightDx: 1 | -1,
): void {
  const bumps: [number, number, number][] = [];
  const nb = 3 + Math.floor(rnd() * 3);
  for (let i = 0; i < nb; i++) {
    const u = (i + 0.5) / nb;
    const rad = width * (0.16 + 0.16 * Math.sin(Math.PI * u) + rnd() * 0.06);
    bumps.push([cx - width / 2 + u * width, cy, rad]);
  }
  const inside = (x: number, y: number) =>
    y <= cy && bumps.some(([bx, by, br]) => (x - bx) ** 2 + (y - by) ** 2 <= br * br);
  const x0 = Math.floor(cx - width),
    x1 = Math.ceil(cx + width);
  const y0 = Math.floor(cy - width * 0.5);
  for (let y = y0; y <= cy; y++)
    for (let x = x0; x <= x1; x++) {
      if (!inside(x, y)) continue;
      let c = pal.body;
      if (!inside(x + lightDx * 2, y - 2)) c = pal.lit;
      else if (y >= cy - 1 || !inside(x - lightDx * 2, y + 2)) c = pal.shade;
      r.set(x, y, c);
    }
}

interface CityPal {
  body: RGB;
  rim: RGB;
  windows: RGB[];
}
/** A skyline: buildings of varied widths/heights with roof details (antennas with a beacon, stepped tops, spires),
 *  a rim of light on the side facing the light, and lit windows grouped by floor. */
function skyline(
  r: Raster,
  rnd: () => number,
  base: number,
  hMin: number,
  hMax: number,
  wMin: number,
  wMax: number,
  pal: CityPal,
  lightDx: 1 | -1,
  winRate: number,
): void {
  const rect = (x0: number, y0: number, x1: number, y1: number, c: RGB) => {
    for (let y = Math.round(y0); y < y1; y++) for (let x = Math.round(x0); x < x1; x++) r.set(x, y, c);
  };
  let x = -Math.round(rnd() * wMax);
  while (x < r.w) {
    const bw = Math.round(wMin + rnd() * (wMax - wMin));
    const centre = 1 - Math.abs((x + bw / 2) / r.w - 0.5) * 1.1; // taller towards the middle
    const bh = Math.round(hMin + Math.pow(rnd(), 1.4) * (hMax - hMin) * (0.55 + 0.45 * centre));
    const top = base - bh;
    rect(x, top, x + bw, base + 1, pal.body);
    const roof = rnd();
    if (roof < 0.22 && bw >= 3) {
      const ax = x + Math.floor(bw / 2);
      const ah = Math.round(bh * (0.15 + rnd() * 0.2));
      for (let y = top - ah; y < top; y++) r.set(ax, y, pal.body);
      r.set(ax, top - ah - 1, pal.windows[2 % pal.windows.length]!);
    } else if (roof < 0.42 && bw >= 5) {
      const inset = Math.max(1, Math.round(bw * 0.2));
      const sh = Math.max(2, Math.round(bh * 0.1));
      rect(x + inset, top - sh, x + bw - inset, top, pal.body);
    } else if (roof < 0.52 && bw >= 5) {
      const sh = Math.round(bw * 0.9);
      for (let i = 0; i < sh; i++) {
        const half = Math.round(((i + 1) / sh) * (bw / 2 - 1));
        rect(x + bw / 2 - half, top - sh + i, x + bw / 2 + half + 1, top - sh + i + 1, pal.body);
      }
    }
    // Rim light on the side facing the light.
    const rx = lightDx > 0 ? x + bw - 1 : x;
    for (let y = top; y <= base; y++) r.set(rx, y, pal.rim);
    // Windows: 1-cell lights on a 2-cell pitch, lit in runs per floor.
    if (pal.windows.length && bw >= 4) {
      const wc = pal.windows[Math.floor(rnd() * pal.windows.length)]!;
      for (let y = top + 2; y < base - 1; y += 2) {
        const floorLit = rnd() < winRate * 1.6;
        for (let xx = x + 1 + ((y >> 1) & 0); xx < x + bw - 1; xx += 2)
          if (floorLit ? rnd() < 0.75 : rnd() < winRate * 0.25) r.set(xx, y, rnd() < 0.85 ? wc : pal.rim);
      }
    }
    x += bw + (rnd() < 0.25 ? 1 + Math.round(rnd() * 2) : 0);
  }
}

/** Water below `hz`: the scene above mirrored, with growing ripple wobble, tinted toward the water colour, plus
 *  darker ripple dashes. */
function reflect(r: Raster, rnd: () => number, hz: number, water: RGB, dark: RGB, tint: number): void {
  const depth = Math.max(1, r.h - hz);
  const phase = rnd() * 10;
  for (let y = hz; y < r.h; y++) {
    const dy = y - hz;
    const f = dy / depth;
    const srcY = Math.max(0, hz - 1 - dy * 1.05);
    const wob = Math.round(Math.sin(dy * 0.9 + phase) * (0.4 + f * 1.8));
    for (let x = 0; x < r.w; x++) {
      let c = mixRgb(r.get(x + wob, srcY), water, Math.min(0.9, tint + f * 0.3));
      const dash = (x + Math.floor(Math.sin(y * 1.7 + phase) * 6) + y * 3) % Math.max(5, Math.round(12 - f * 6));
      if (dy % 3 === 1 && dash === 0) c = mixRgb(c, dark, 0.7);
      r.set(x, y, c);
    }
  }
}

/** Light on water under a moon/sun: dashes that widen and thin out with depth. */
function shimmer(r: Raster, rnd: () => number, hz: number, cx: number, w0: number, c: RGB, c2: RGB): void {
  const depth = Math.max(1, r.h - hz);
  for (let y = hz + 1; y < r.h; y++) {
    const f = (y - hz) / depth;
    const half = w0 * (0.5 + f * 2.2);
    const n = Math.round(1 + half * 0.25);
    for (let i = 0; i < n; i++) {
      if (rnd() > 0.6 - f * 0.35) continue;
      const x = Math.round(cx + (rnd() - 0.5) * 2 * half * Math.pow(rnd(), 0.6));
      const len = 1 + Math.floor(rnd() * (2 + f * 4));
      const col = rnd() < 0.35 + (1 - f) * 0.3 ? c : c2;
      for (let k = 0; k < len; k++) r.set(x + k, y, col);
    }
  }
}

/** Snap every cell to the nearest palette colour (perceptually weighted). */
function quantize(r: Raster, pal: RGB[]): void {
  const d = r.d;
  for (let i = 0; i < d.length; i += 4) {
    let best = 0,
      bd = Infinity;
    for (let k = 0; k < pal.length; k++) {
      const p = pal[k]!;
      const dr = d[i]! - p[0],
        dg = d[i + 1]! - p[1],
        db = d[i + 2]! - p[2];
      const dist = 2 * dr * dr + 4 * dg * dg + 3 * db * db;
      if (dist < bd) {
        bd = dist;
        best = k;
      }
    }
    const p = pal[best]!;
    d[i] = p[0];
    d[i + 1] = p[1];
    d[i + 2] = p[2];
    d[i + 3] = 255;
  }
}

// ── Scenes ──────────────────────────────────────────────────────────────────────────────────────────

/** Moonlit lake: banded night sky, stars, a moon with a dithered halo, snowy moonlit peaks, a forested far shore,
 *  the lake mirroring it all with a moon path, pines framing the near shore. */
function sceneLake(r: Raster, P: Pal<"lake">, rnd: () => number): void {
  const { w, h } = r;
  const S = Math.min(w, h);
  const hz = Math.round(h * 0.66);
  skyBands(r, [P.skyTop, P.sky2, P.sky3, P.sky4, P.skyLow], 0, hz);
  stars(r, rnd, hz * 0.75, 0.012, P.starDim, P.star);
  const mx = w * (0.66 + rnd() * 0.1),
    my = h * 0.2,
    mr = Math.max(3, S * 0.075);
  glow(r, mx, my, mr, mr * 4.2, P.glowOuter, 0.75, hz);
  glow(r, mx, my, mr, mr * 2, P.glowInner, 0.6, hz);
  for (let y = -mr; y <= mr; y++)
    for (let x = -mr; x <= mr; x++) {
      if (x * x + y * y > mr * mr) continue;
      let c = P.moon;
      // Terminator: the side away from the light source is a touch shaded; craters in the shade tone.
      if ((x + mr * 0.55) ** 2 + (y + mr * 0.1) ** 2 > (mr * 1.25) ** 2) c = P.moonShade;
      if ((x + mr * 0.3) ** 2 + (y - mr * 0.25) ** 2 < (mr * 0.26) ** 2) c = P.moonShade;
      if ((x - mr * 0.35) ** 2 + (y + mr * 0.35) ** 2 < (mr * 0.16) ** 2) c = P.moonShade;
      if ((x - mr * 0.1) ** 2 + (y - mr * 0.55) ** 2 < (mr * 0.1) ** 2) c = P.moonShade;
      r.set(mx + x, my + y, c);
    }
  const light: 1 | -1 = mx > w / 2 ? 1 : -1;
  const far = ridgeTops(w, rnd, hz - S * 0.05, S * 0.36, S * 0.42, true);
  mountains(
    r,
    far,
    hz,
    { lit: P.farLit, shade: P.farShade, snowLit: P.snowLit, snowShade: P.snowShade, haze: P.sky4 },
    light,
    S * 0.025,
    hz - S * 0.26,
    rnd,
    hz - S * 0.1,
    hz,
    0.55,
  );
  const mid = ridgeTops(w, rnd, hz + 1, S * 0.12, S * 0.3, false);
  mountains(r, mid, hz, { lit: P.midLit, shade: P.midShade }, light, S * 0.02, -1, rnd);
  forest(r, rnd, hz, hz, S * 0.04, S * 0.09, P.forest, P.forestDark, light, 0.45);
  reflect(r, rnd, hz, P.water, P.waterDark, 0.42);
  shimmer(r, rnd, hz, mx, mr, P.moon, P.glowInner);
  // Near shore framing: a dark bank with tall pines at both sides.
  const bank = ridgeTops(w, rnd, h + S * 0.01, S * 0.07, S * 0.5, false, 3);
  for (let x = 0; x < w; x++) {
    const edge = Math.pow(Math.abs(x / w - 0.5) * 2, 3);
    const top = bank[x]! - edge * S * 0.08;
    for (let y = Math.ceil(top); y < h; y++) r.set(x, y, P.shore);
  }
  for (const side of [0, 1]) {
    const n = 2 + Math.floor(rnd() * 3);
    for (let i = 0; i < n; i++) {
      const x = side ? w - 1 - rnd() * w * 0.12 : rnd() * w * 0.12;
      pine(r, Math.round(x), h - S * 0.02, S * (0.2 + rnd() * 0.22), P.forestDark, P.shore, light);
    }
  }
  quantize(r, Object.values(P));
}

/** Neon city: a dusk gradient, a striped retro sun, two parallax skylines (hazy far, lit near) and a bay
 *  reflecting the lights. */
function sceneCity(r: Raster, P: Pal<"city">, rnd: () => number): void {
  const { w, h } = r;
  const S = Math.min(w, h);
  const hz = Math.round(h * 0.7);
  skyBands(r, [P.skyTop, P.sky2, P.sky3, P.sky4, P.sky5, P.skyLow], 0, hz, 0.5);
  stars(r, rnd, hz * 0.45, 0.006, P.sky3, P.star);
  const sx = w * 0.5,
    sr = Math.max(4, S * 0.2),
    sy = hz - sr * 0.85 - S * 0.06;
  glow(r, sx, sy, sr, sr * 2.2, P.sky5, 0.7, hz);
  glow(r, sx, sy, sr, sr * 1.35, P.skyLow, 0.65, hz);
  for (let y = -sr; y <= sr; y++) {
    const fy = (y + sr) / (2 * sr);
    // Cut-out stripes in the lower half, thicker toward the bottom.
    if (y > 0) {
      const band = Math.max(2, Math.round(sr * 0.2));
      const gap = Math.round(((y / sr) * band) / 1.4);
      if (y % band < gap) continue;
    }
    for (let x = -sr; x <= sr; x++) {
      if (x * x + y * y > sr * sr) continue;
      // Two clean bands with a short dithered seam (yellow crown, pink base).
      const seam = clamp01((fy - 0.46) / 0.12);
      const c = seam > thr(Math.round(sx + x) & 7, Math.round(sy + y) & 7) ? P.sunLow : P.sunTop;
      r.set(sx + x, sy + y, c);
    }
  }
  const light: 1 | -1 = 1;
  skyline(
    r,
    rnd,
    hz,
    S * 0.08,
    S * 0.24,
    S * 0.04,
    S * 0.1,
    { body: P.farCity, rim: P.farLight, windows: [P.farLight] },
    light,
    0.1,
  );
  skyline(
    r,
    rnd,
    hz,
    S * 0.04,
    S * 0.17,
    S * 0.04,
    S * 0.1,
    { body: P.midCity, rim: P.rim, windows: [P.winWarm, P.winCool, P.winPink] },
    light,
    0.3,
  );
  skyline(
    r,
    rnd,
    hz,
    S * 0.015,
    S * 0.06,
    S * 0.05,
    S * 0.12,
    { body: P.nearCity, rim: P.midCity, windows: [P.winWarm, P.winPink] },
    -1,
    0.18,
  );
  for (let x = 0; x < w; x++) r.set(x, hz, P.nearCity); // the quay
  reflect(r, rnd, hz + 1, P.water, P.waterDark, 0.35);
  shimmer(r, rnd, hz + 1, sx, sr * 0.6, P.sunTop, P.winPink);
  quantize(r, Object.values(P));
}

/** Alpine dawn: a pastel morning sky, low sun with a wide glow, lit clouds, three mountain ranges with snow and haze,
 *  a pine forest, a meadow and birds. */
function sceneAlpine(r: Raster, P: Pal<"alpine">, rnd: () => number): void {
  const { w, h } = r;
  const S = Math.min(w, h);
  skyBands(r, [P.skyTop, P.sky2, P.sky3, P.sky4, P.skyLow], 0, h * 0.72);
  for (let y = Math.floor(h * 0.72); y < h; y++) for (let x = 0; x < w; x++) r.set(x, y, P.skyLow);
  const sx = w * (0.24 + rnd() * 0.1),
    sy = h * 0.47,
    sr = Math.max(3, S * 0.07);
  glow(r, sx, sy, sr, sr * 6, P.sky4, 0.7);
  glow(r, sx, sy, sr, sr * 3, P.sunGlow, 0.7);
  for (let y = -sr; y <= sr; y++)
    for (let x = -sr; x <= sr; x++) if (x * x + y * y <= sr * sr) r.set(sx + x, sy + y, P.sun);
  const light: 1 | -1 = -1; // the sun sits left
  const cl = { lit: P.cloudLit, body: P.cloud, shade: P.cloudShade };
  const nc = 3 + Math.floor(rnd() * 3);
  for (let i = 0; i < nc; i++)
    cloud(r, rnd, ((i + 0.3 + rnd() * 0.5) / nc) * w, h * (0.12 + rnd() * 0.26), S * (0.14 + rnd() * 0.16), cl, light);
  const far = ridgeTops(w, rnd, h * 0.64, S * 0.4, S * 0.38, true);
  mountains(
    r,
    far,
    h,
    { lit: P.farLit, shade: P.farShade, snowLit: P.snowLit, snowShade: P.snowShade, haze: P.sky3 },
    light,
    S * 0.025,
    h * 0.64 - S * 0.24,
    rnd,
    h * 0.6,
    h * 0.7,
    0.45,
  );
  const mid = ridgeTops(w, rnd, h * 0.76, S * 0.22, S * 0.26, true);
  mountains(
    r,
    mid,
    h,
    { lit: P.midLit, shade: P.midShade, haze: P.farShade },
    light,
    S * 0.02,
    -1,
    rnd,
    h * 0.76,
    h * 0.84,
    0.4,
  );
  forest(r, rnd, h * 0.87, h, S * 0.07, S * 0.15, P.forestLit, P.forest, light, 0.4);
  // Meadow with grass tufts, and big pines framing the left and right.
  const meadow = ridgeTops(w, rnd, h * 0.95, S * 0.05, S * 0.6, false, 3);
  for (let x = 0; x < w; x++)
    for (let y = Math.ceil(meadow[x]!); y < h; y++) {
      const t = (y - meadow[x]!) / Math.max(1, h - meadow[x]!);
      r.set(x, y, t < 0.35 && 0.35 - t > thr(x & 7, y & 7) * 0.35 ? P.meadowLit : P.meadow);
    }
  for (let i = 0; i < w * 0.18; i++) {
    const x = Math.floor(rnd() * w);
    const y = Math.ceil(meadow[x]!) + Math.floor(rnd() * (h - meadow[x]!));
    r.set(x, y - 1, P.meadowLit);
  }
  for (const side of [0, 1]) {
    const n = 1 + Math.floor(rnd() * 3);
    for (let i = 0; i < n; i++) {
      const x = side ? w - 1 - rnd() * w * 0.1 : rnd() * w * 0.1;
      pine(r, Math.round(x), h - 1, S * (0.24 + rnd() * 0.2), P.forestLit, P.forest, light);
    }
  }
  // Birds: little "v" strokes near the sun.
  const nb = 3 + Math.floor(rnd() * 3);
  for (let i = 0; i < nb; i++) {
    const bx = Math.round(sx + (rnd() * 0.5 + 0.1) * w * 0.4),
      by = Math.round(h * (0.2 + rnd() * 0.18));
    const span = rnd() < 0.5 ? 1 : 2;
    for (let k = 1; k <= span; k++) {
      r.set(bx - k, by - (k === span ? 1 : 0), P.bird);
      r.set(bx + k, by - (k === span ? 1 : 0), P.bird);
    }
    r.set(bx, by, P.bird);
  }
  quantize(r, Object.values(P));
}

/** Paint a pixel scene into a w×h cell grid. */
export function paintPixelScene(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  cols: string[],
  rnd: () => number,
  scene: string,
): void {
  const img = ctx.createImageData(w, h);
  const r = new Raster(w, h, img.data);
  if (scene === "city") sceneCity(r, palette("city", cols), rnd);
  else if (scene === "alpine") sceneAlpine(r, palette("alpine", cols), rnd);
  else sceneLake(r, palette("lake", cols), rnd);
  ctx.putImageData(img, 0, 0);
}
