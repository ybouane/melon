import { useId, type CSSProperties } from "react";

/**
 * The shell's glyphs, each named after the SF Symbol the macOS app draws in the same place, and drawn to read like it
 * at the same size and weight. SF Symbols may only be used on Apple platforms, so every path here is our own drawing of
 * the same metaphor, on a 16-unit grid (16 units ≈ a 13 pt symbol).
 *
 * A glyph is a stroked outline (a plain string), or a spec mixing outline (`s`), filled (`f`, even-odd) and dashed (`d`)
 * parts, with details knocked out of them (`c` stroked, `cf` filled: they show whatever is behind the icon, as the
 * `.fill` symbols do), plus parts drawn on top of the knock-outs (`os`, `of`). Stroke widths follow SF's weights.
 */

type Spec = {
  s?: string;
  f?: string;
  d?: string;
  c?: string;
  cf?: string;
  os?: string;
  of?: string;
  /** Cut strokes' width, as a multiple of the stroke width. */
  cw?: number;
  /** Extra width around `cf` cuts (a gap between overlapping shapes). */
  gap?: number;
  /** The weight the Mac draws this symbol at most often, when the caller doesn't say. */
  w?: Weight;
  /** A fixed stroke width (Windows caption buttons). */
  fixed?: number;
};

export type Weight = "ultralight" | "thin" | "light" | "regular" | "medium" | "semibold" | "bold" | "heavy" | "black";

/** SF Symbols' stroke is ~8% of the point size at Regular and grows ~1.5 points per 100 of weight. */
const STROKE: Record<Weight, number> = {
  ultralight: 0.45,
  thin: 0.6,
  light: 0.8,
  regular: 1.05,
  medium: 1.25,
  semibold: 1.45,
  bold: 1.7,
  heavy: 1.95,
  black: 2.2,
};

// MARK: - Shape helpers

const r2 = (v: number) => Math.round(v * 100) / 100;
const circle = (cx: number, cy: number, r: number) =>
  `M${r2(cx - r)} ${r2(cy)}a${r} ${r} 0 1 0 ${r2(2 * r)} 0a${r} ${r} 0 1 0 ${r2(-2 * r)} 0z`;
const rr = (x: number, y: number, w: number, h: number, r: number) =>
  `M${r2(x + r)} ${r2(y)}h${r2(w - 2 * r)}a${r} ${r} 0 0 1 ${r} ${r}v${r2(h - 2 * r)}a${r} ${r} 0 0 1 ${-r} ${r}h${r2(-(w - 2 * r))}a${r} ${r} 0 0 1 ${-r} ${-r}v${r2(-(h - 2 * r))}a${r} ${r} 0 0 1 ${r} ${-r}z`;

/** A cog with `n` flat-topped teeth. */
function gear(cx: number, cy: number, ro: number, ri: number, n = 8) {
  const step = (2 * Math.PI) / n;
  const pt = (a: number, r: number) => `${r2(cx + r * Math.sin(a))} ${r2(cy - r * Math.cos(a))}`;
  let d = "";
  for (let i = 0; i < n; i++) {
    const a = i * step;
    d += `${i ? "L" : "M"}${pt(a - step * 0.3, ri)}L${pt(a - step * 0.17, ro)}L${pt(a + step * 0.17, ro)}L${pt(a + step * 0.3, ri)}`;
  }
  return `${d}z`;
}

/** A four-pointed sparkle with concave sides. */
function star(cx: number, cy: number, r: number) {
  const k = r * 0.2;
  return `M${r2(cx)} ${r2(cy - r)}C${r2(cx + k)} ${r2(cy - k)} ${r2(cx + k)} ${r2(cy - k)} ${r2(cx + r)} ${r2(cy)}C${r2(cx + k)} ${r2(cy + k)} ${r2(cx + k)} ${r2(cy + k)} ${r2(cx)} ${r2(cy + r)}C${r2(cx - k)} ${r2(cy + k)} ${r2(cx - k)} ${r2(cy + k)} ${r2(cx - r)} ${r2(cy)}C${r2(cx - k)} ${r2(cy - k)} ${r2(cx - k)} ${r2(cy - k)} ${r2(cx)} ${r2(cy - r)}z`;
}

/** A horizontal slider track at `y` with a capsule knob centred on `x`. */
const slider = (y: number, x: number) => `M2 ${y}H${r2(x - 2)}M${r2(x + 2)} ${y}H14${rr(x - 2, y - 1.3, 4, 2.6, 1.3)}`;

const WIDE = rr(0.9, 2.3, 14.2, 11.4, 2.5); // the window/sidebar rectangle
const SHIELD =
  "M8 1.3c1.6.9 3.3 1.4 5 1.7.3.1.5.3.5.6v3.9c0 3.5-2.2 6-5.2 7.3a.8.8 0 0 1-.6 0C4.7 13.5 2.5 11 2.5 7.5V3.6c0-.3.2-.5.5-.6 1.7-.3 3.4-.8 5-1.7z";
const SHIELD_LEFT = "M8 1.3C6.4 2.2 4.7 2.7 3 3c-.3.1-.5.3-.5.6v3.9c0 3.5 2.2 6 5.2 7.3.1 0 .2.1.3.1z";
const GLOBE_LINES =
  "M8 1.4v13.2M1.4 8h13.2M2.4 4.6h11.2M2.4 11.4h11.2M8 1.4C6 3.2 5.1 5.4 5.1 8s.9 4.8 2.9 6.6M8 1.4c2 1.8 2.9 4 2.9 6.6s-.9 4.8-2.9 6.6";
const FOLDER =
  "M1.2 4.1c0-1 .8-1.8 1.8-1.8h3.1c.5 0 .9.2 1.2.5l1 1.1h4.7c1 0 1.8.8 1.8 1.8v6.4c0 1-.8 1.8-1.8 1.8H3c-1 0-1.8-.8-1.8-1.8z";
const DOC = "M3.2 3.2c0-1 .8-1.8 1.8-1.8h3.9l3.9 3.9v7.5c0 1-.8 1.8-1.8 1.8H5c-1 0-1.8-.8-1.8-1.8z";
const DOC_FOLD = "M8.8 1.5v2.7c0 .6.4 1 1 1h2.7";
const HAND =
  "M3.3 8.6V5.1a1.15 1.15 0 0 1 2.3 0V3.3a1.15 1.15 0 0 1 2.3 0v-.5a1.15 1.15 0 0 1 2.3 0v1a1.15 1.15 0 0 1 2.3 0v4.9l.5-1a1.15 1.15 0 0 1 2 1.1l-1.7 3.1c-.9 1.7-2.5 2.7-4.4 2.7H8c-2.6 0-4.7-2.1-4.7-4.7z";
const HAND_GAPS = "M5.6 5.1V8M7.9 3.3V7.6M10.2 3.8V7.6";
const SPEAKER = "M1.2 6.3c0-.5.4-.9.9-.9h2.2l3.1-2.7c.5-.4 1.3-.1 1.3.6v9.4c0 .7-.8 1-1.3.6L4.3 10.6H2.1c-.5 0-.9-.4-.9-.9z";
const BUBBLE = "M3.1 1.7h9.8c1 0 1.8.8 1.8 1.8v6.6c0 1-.8 1.8-1.8 1.8H7.6l-2.9 2.4c-.4.3-.9 0-.9-.4v-2H3.1c-1 0-1.8-.8-1.8-1.8V3.5c0-1 .8-1.8 1.8-1.8z";
const DRIVE_TOP = "M1.2 9.3 3.3 3.8c.2-.6.8-1 1.5-1h6.4c.7 0 1.3.4 1.5 1l2.1 5.5v2.8c0 1-.8 1.8-1.8 1.8H3c-1 0-1.8-.8-1.8-1.8zM1.4 9.3h13.2";
const KEY = "M8 1.1a3.7 3.7 0 0 0-1.3 7.2v5.5L8 15.1l1.3-1.3-.9-.9.9-.9-.9-.9.9-.9V8.3A3.7 3.7 0 0 0 8 1.1z";
const TRIANGLE = "M6.9 2.1a1.25 1.25 0 0 1 2.2 0l6.1 10.9a1.25 1.25 0 0 1-1.1 1.9H1.9a1.25 1.25 0 0 1-1.1-1.9z";
const PUZZLE =
  "M2.6 2.6h8.1c.6 0 1 .4 1 1v2.6h.4a1.8 1.8 0 0 1 0 3.6h-.4v2.6c0 .6-.4 1-1 1H2.6c-.6 0-1-.4-1-1V9.8h.6a1.8 1.8 0 0 0 0-3.6h-.6V3.6c0-.6.4-1 1-1z";
const PALETTE = "M8 1.6a6.4 6.4 0 1 0 0 12.8c1.1 0 1.7-.7 1.5-1.6-.3-1 .3-1.9 1.4-1.9h1.5c1.5 0 2.3-1 2.3-2.5C14.7 4.6 11.7 1.6 8 1.6z";
const TV = "M2.6 1.9h10.8c.9 0 1.6.7 1.6 1.6v6.2c0 .9-.7 1.6-1.6 1.6H2.6c-.9 0-1.6-.7-1.6-1.6V3.5c0-.9.7-1.6 1.6-1.6z";
const CLOUD = "M4.6 12.6a3.2 3.2 0 0 1-.4-6.4 4.2 4.2 0 0 1 8-.6 3.5 3.5 0 0 1 .2 7z";
const LOCK_SHACKLE = "M5.2 7.2V5a2.8 2.8 0 0 1 5.6 0v2.2";
const LOCK_BODY = rr(3.2, 7, 9.6, 7.8, 1.6);
const TWO_ARROWS = "M3.5 4.1A5.7 5.7 0 0 1 13.6 7.4M2.2 8.6A5.7 5.7 0 0 0 12.4 11.8";
const TWO_HEADS = "M11.6 7.2h4L13.6 9.8zM.2 8.7h4L2.2 6.1z";

// MARK: - Glyphs

const GLYPHS = {
  // Navigation and window
  "chevron.backward": { s: "M10.6 2.4 5 8l5.6 5.6", w: "medium" },
  "chevron.forward": { s: "M5.4 2.4 11 8l-5.4 5.6", w: "medium" },
  "chevron.right": "M5.4 2.4 11 8l-5.4 5.6",
  "chevron.up": "M2.4 10.8 8 5.2l5.6 5.6",
  "chevron.down": "M2.4 5.2 8 10.8l5.6-5.6",
  "chevron.up.chevron.down": "M4.6 5.8 8 2.4l3.4 3.4M4.6 10.2 8 13.6l3.4-3.4",
  "arrow.clockwise": { s: "M12.8 9.3A4.8 4.8 0 1 1 10 4.5M7.8 1.6l2.7 2.7-2.7 2.7", w: "medium" },
  "arrow.up.right": "M3.4 12.6 12.4 3.6M5.4 3.4h7.2v7.2",
  "arrow.down": { s: "M8 1.6v12.6M3.1 9.3 8 14.2l4.9-4.9", w: "semibold" },
  "arrow.right": "M1.6 8h12.6M9.3 3.1 14.2 8l-4.9 4.9",
  // The Return key: a hook down and back to the left, with its arrowhead.
  return: "M13.4 2.6v5.6a1.8 1.8 0 0 1-1.8 1.8H2.8M6.2 6.4 2.6 10l3.6 3.6",
  "arrow.up": { s: "M8 14.4V1.8M3.1 6.7 8 1.8l4.9 4.9", w: "semibold" },
  // A U-turn arrow pointing back (Back to Pinned URL).
  "arrow.uturn.backward": { s: "M5.2 3.4 2.2 6.4l3 3M2.6 6.4h6.9a4 4 0 0 1 0 8H7.4", w: "semibold" },
  "arrow.down.circle": `${circle(8, 8, 6.7)}M8 4.3v7.2M5 8.6l3 3 3-3`,
  "arrow.down.circle.fill": { f: circle(8, 8, 7.1), c: "M8 4.2v7.2M5 8.5l3 3 3-3" },
  "arrow.right.circle": `${circle(8, 8, 6.7)}M4.4 8h7.2M8.4 5l3 3-3 3`,
  "arrow.triangle.2.circlepath": { s: TWO_ARROWS, f: TWO_HEADS },
  "arrow.triangle.branch": { s: "M8 14.6V10c0-2.4-1.3-3.6-4-6.3M8 10c0-2.4 1.3-3.6 4-6.3", f: "M1.6 1.6h4.6L2 5.8zM14.4 1.6H9.8l4.2 4.2z" },
  xmark: { s: "M3 3l10 10M13 3 3 13", w: "semibold" },
  plus: { s: "M8 2.4v11.2M2.4 8h11.2", w: "semibold" },
  minus: "M2.4 8h11.2",
  checkmark: "M2.4 8.6 6.2 12.8 13.6 3",
  "sidebar.left": { s: `${WIDE}M5.8 2.3v11.4M2.8 5h1.3M2.8 6.9h1.3M2.8 8.8h1.3`, w: "medium" },
  "rectangle.split.2x1": `${WIDE}M8 2.3v11.4`,
  "rectangle.split.2x1.fill": { f: `${rr(0.9, 2.3, 6.5, 11.4, 2.2)}${rr(8.6, 2.3, 6.5, 11.4, 2.2)}` },
  "square.split.2x2": { s: `${rr(2.1, 2.1, 11.8, 11.8, 2.6)}M8 2.1v11.8M2.1 8h11.8`, w: "medium" },
  "square.grid.2x2": `${rr(2.2, 2.2, 4.5, 4.5, 1.3)}${rr(9.3, 2.2, 4.5, 4.5, 1.3)}${rr(2.2, 9.3, 4.5, 4.5, 1.3)}${rr(9.3, 9.3, 4.5, 4.5, 1.3)}`,
  "square.grid.2x2.fill": { f: `${rr(1.4, 1.4, 5.8, 5.8, 1.6)}${rr(8.8, 1.4, 5.8, 5.8, 1.6)}${rr(1.4, 8.8, 5.8, 5.8, 1.6)}${rr(8.8, 8.8, 5.8, 5.8, 1.6)}` },
  "slider.horizontal.3": { s: `${slider(3.2, 10.4)}${slider(8, 5.4)}${slider(12.8, 9.4)}`, w: "medium" },
  "ellipsis.circle": { s: circle(8, 8, 6.7), f: `${circle(5, 8, 0.85)}${circle(8, 8, 0.85)}${circle(11, 8, 0.85)}` },
  "info.circle": { s: `${circle(8, 8, 6.7)}M6.8 7.1H8v4.4M6.6 11.5h2.8`, f: circle(8, 4.9, 0.85) },
  "info.circle.fill": { f: circle(8, 8, 7.2), c: "M6.8 7.1H8v4.4M6.6 11.5h2.8", cf: circle(8, 4.8, 0.95), cw: 1 },
  magnifyingglass: { s: `${circle(6.7, 6.7, 5.1)}M10.4 10.4l4 4`, w: "medium" },
  "text.magnifyingglass": `${circle(6.7, 6.7, 5.1)}M10.4 10.4l4 4M4.7 5.6h4M4.7 7.9h4`,
  globe: { s: `${circle(8, 8, 6.6)}${GLOBE_LINES}` },
  network: {
    s: `${circle(8, 8, 6.6)}M2.5 5.2c3 1.3 7 1.4 10.9-.4M1.5 9.6c4.3 1.4 8.6 1.2 13-.6M8.4 1.5C6.4 4.4 5.8 9.6 7.6 14.5M9.2 1.6c2.3 2.6 3 6.2 1.6 9.9`,
    f: `${circle(7.1, 6.1, 1)}${circle(11.7, 5.6, 1)}${circle(6.8, 10.3, 1)}`,
  },
  location: "M13.4 2.6 2.6 7.6l5.6.6.6 5.6z",

  // Tools
  terminal: `${WIDE}M3.6 5.3 5.6 7 3.6 8.7M6.9 8.8h3.2`,
  "terminal.fill": { f: rr(0.9, 2.3, 14.2, 11.4, 2.5), c: "M3.6 5.3 5.6 7 3.6 8.7M6.9 8.8h3.2", cw: 1 },
  sparkles: { f: `${star(9.2, 9.6, 5.5)}${star(3.8, 6, 2.5)}${star(6.8, 2.1, 1.5)}` },
  "chevron.left.forwardslash.chevron.right": "M4.7 3.7 1 8l3.7 4.3M11.3 3.7 15 8l-3.7 4.3M9.4 2.4 6.6 13.6",
  "chevron.left.slash.chevron.right": "M4.7 3.7 1 8l3.7 4.3M11.3 3.7 15 8l-3.7 4.3M9.4 2.4 6.6 13.6",
  doc: `${DOC}${DOC_FOLD}`,
  "doc.text": `${DOC}${DOC_FOLD}M5.7 8.2h4.6M5.7 10.4h4.6M5.7 12.5h2.8`,
  "doc.plaintext": `${rr(3, 1.4, 10, 13.2, 1.9)}M5.6 4.6h4.8M5.6 6.9h4.8M5.6 9.2h4.8M5.6 11.4h3`,
  "doc.on.clipboard": {
    f: rr(6.2, 1, 8.2, 11, 1.7),
    cf: "M1.8 6.4c0-1 .8-1.8 1.8-1.8h3l3.4 3.4v5.4c0 1-.8 1.8-1.8 1.8H3.6c-1 0-1.8-.8-1.8-1.8z",
    gap: 2.2,
    c: "M8.6 2.7h3.4",
    cw: 0.9,
    os: "M1.8 6.4c0-1 .8-1.8 1.8-1.8h3l3.4 3.4v5.4c0 1-.8 1.8-1.8 1.8H3.6c-1 0-1.8-.8-1.8-1.8zM6.4 4.7v2.4c0 .5.3.8.8.8h2.4",
  },
  folder: `${FOLDER}M1.2 6.2h13.6`,
  "folder.fill": { f: FOLDER, c: "M1.2 5.8h13.6", cw: 0.5 },
  "note.text": { s: `${rr(1.4, 2.2, 13.2, 11.6, 2.2)}M4.2 7.4h7.6M4.2 9.5h7.6M4.2 11.5h4.8`, f: "M3.6 2.2h8.8c1.2 0 2.2 1 2.2 2.2v.8H1.4v-.8c0-1.2 1-2.2 2.2-2.2z" },
  checklist: {
    s: `${circle(3.3, 11.4, 2)}M7.6 4.6h7M7.6 11.4h7`,
    f: circle(3.3, 4.6, 2.5),
    c: "M2.2 4.7l.8.8L4.5 3.9",
    cw: 0.8,
  },

  // Page and permissions
  "square.and.arrow.up": "M5.4 6H4.2c-1 0-1.8.8-1.8 1.8v5.4c0 1 .8 1.8 1.8 1.8h7.6c1 0 1.8-.8 1.8-1.8V7.8c0-1-.8-1.8-1.8-1.8h-1.2M8 10V1.2M5.4 3.7 8 1.1l2.6 2.6",
  "square.and.arrow.down.fill": { f: rr(1.8, 5.4, 12.4, 9.4, 2.2), s: "M8 1.2v4.2", c: "M8 5.4v5M5.5 8.1 8 10.6l2.5-2.5" },
  camera: {
    s: "M1.2 5.6c0-1 .8-1.8 1.8-1.8h1.9l1-1.5c.2-.3.5-.5.9-.5h2.4c.4 0 .7.2.9.5l1 1.5H13c1 0 1.8.8 1.8 1.8v6.6c0 1-.8 1.8-1.8 1.8H3c-1 0-1.8-.8-1.8-1.8z" + circle(8, 8.7, 2.7),
    f: circle(12.2, 6, 0.65),
  },
  video: "M1 5c0-1 .8-1.8 1.8-1.8h6.6c1 0 1.8.8 1.8 1.8v6c0 1-.8 1.8-1.8 1.8H2.8C1.8 12.8 1 12 1 11zM11.2 6.8l3-2.1c.4-.3.8 0 .8.4v5.8c0 .4-.4.7-.8.4l-3-2.1",
  mic: `${rr(5.6, 1.1, 4.8, 8.6, 2.4)}M3.5 7.4a4.5 4.5 0 0 0 9 0M8 11.9v2.6M5.7 14.5h4.6`,
  "mic.fill": { f: rr(5.6, 1.1, 4.8, 8.6, 2.4), s: "M3.5 7.4a4.5 4.5 0 0 0 9 0M8 11.9v2.6M5.7 14.5h4.6" },
  "video.fill": { f: "M1 5c0-1 .8-1.8 1.8-1.8h6.6c1 0 1.8.8 1.8 1.8v6c0 1-.8 1.8-1.8 1.8H2.8C1.8 12.8 1 12 1 11zM11.9 6.5l2.3-1.8c.4-.3.8 0 .8.4v5.8c0 .4-.4.7-.8.4l-2.3-1.8z" },
  bell: "M8 1.6c-2.6 0-4.4 2.1-4.4 4.7v2.6c0 .9-.4 1.7-1 2.3l-.5.5v.7h11.8v-.7l-.5-.5c-.6-.6-1-1.4-1-2.3V6.3c0-2.6-1.8-4.7-4.4-4.7zM6.3 14.1a1.8 1.8 0 0 0 3.4 0",
  "lock.fill": { s: LOCK_SHACKLE, f: LOCK_BODY, w: "semibold" },
  "lock.open.fill": { s: "M8.6 7.2V4.6a2.8 2.8 0 0 1 5.6 0v1.4", f: rr(1.4, 7, 9.6, 7.8, 1.6), w: "medium" },
  "lock.open": `M8.6 7.2V4.6a2.8 2.8 0 0 1 5.6 0v1.4${rr(1.4, 7, 9.6, 7.8, 1.6)}`,
  house: { s: "M1.3 7.8 8 2.2l6.7 5.6M3.3 6.4v6.9c0 .6.4 1 1 1h7.4c.6 0 1-.4 1-1V6.4M11.4 4.6V2.8", f: "M6.6 14.3V10.3c0-.4.3-.7.7-.7h1.4c.4 0 .7.3.7.7v4z" },
  "exclamationmark.triangle": { s: `${TRIANGLE}M8 6v3.6`, f: circle(8, 11.8, 0.85) },
  "exclamationmark.triangle.fill": { f: TRIANGLE, c: "M8 6v3.5", cf: circle(8, 11.7, 0.95), cw: 1.25 },
  "record.circle": { s: circle(8, 8, 6.7), f: circle(8, 8, 3.1) },
  "hand.raised": { s: `${HAND}${HAND_GAPS}` },
  "hand.raised.fill": { f: HAND, c: HAND_GAPS, cw: 0.55 },
  "textformat.size": "M1 13.2 3.7 6.4l2.7 6.8M1.8 11.2h3.8M7.4 13.2 11.2 2.8l3.8 10.4M8.7 9.8h5",
  printer: {
    s: "M4.4 5V2.6c0-.6.4-1 1-1h5.2c.6 0 1 .4 1 1V5",
    f: "M3 5.2h10c1 0 1.8.8 1.8 1.8v3.6c0 1-.8 1.8-1.8 1.8h-1.2V9.6H4.2v2.8H3c-1 0-1.8-.8-1.8-1.8V7c0-1 .8-1.8 1.8-1.8z",
    os: `${rr(4.4, 9.6, 7.2, 5.2, 0.8)}M6.2 11.6h3.6M6.2 13.1h2.4`,
  },
  "puzzlepiece.extension": PUZZLE,
  "puzzlepiece.extension.fill": { f: PUZZLE },
  gearshape: `${gear(8, 8, 7.1, 5.5)}${circle(8, 8, 2.3)}`,
  "gearshape.fill": { f: `${gear(8, 8, 7.4, 5.7)}${circle(8, 8, 2.4)}` },
  "gearshape.2": `${gear(6.1, 6.1, 5.1, 3.9)}${circle(6.1, 6.1, 1.5)}${gear(12.3, 12.3, 3.3, 2.5, 7)}${circle(12.3, 12.3, 0.9)}`,
  "shield.lefthalf.filled": { s: SHIELD, f: SHIELD_LEFT },
  "exclamationmark.shield": { s: `${SHIELD}M8 4.8v3.8`, f: circle(8, 10.9, 0.85) },
  "checkmark.shield": `${SHIELD}M5.4 8.1 7.3 10l3.3-3.7`,
  "lock.shield": { s: `${SHIELD}M6.8 7.6v-.9a1.2 1.2 0 0 1 2.4 0v.9`, f: rr(5.7, 7.5, 4.6, 3.6, 0.7) },
  "lock.shield.fill": { f: SHIELD, cf: rr(5.6, 7.4, 4.8, 3.8, 0.7), c: "M6.8 7.6V6.6a1.2 1.2 0 0 1 2.4 0v1", cw: 0.85 },

  // Media
  "play.fill": { f: "M3.8 2.8c0-.8.9-1.3 1.6-.9l7.4 5.2c.6.4.6 1.4 0 1.8l-7.4 5.2c-.7.4-1.6-.1-1.6-.9z" },
  "pause.fill": { f: `${rr(3.4, 2.4, 3.1, 11.2, 0.9)}${rr(9.5, 2.4, 3.1, 11.2, 0.9)}` },
  "backward.end.fill": { f: `${rr(1.6, 2.4, 2.3, 11.2, 0.7)}M14.4 3.4c0-.8-.9-1.2-1.5-.8L5.6 7.2c-.6.4-.6 1.3 0 1.6l7.3 4.6c.6.4 1.5 0 1.5-.8z` },
  "forward.end.fill": { f: `${rr(12.1, 2.4, 2.3, 11.2, 0.7)}M1.6 3.4c0-.8.9-1.2 1.5-.8l7.3 4.6c.6.4.6 1.3 0 1.6l-7.3 4.6c-.6.4-1.5 0-1.5-.8z` },
  "speaker.wave.2.fill": { f: SPEAKER, s: "M10.6 5.7a3.2 3.2 0 0 1 0 4.6M12.6 3.6a6.1 6.1 0 0 1 0 8.8" },
  "speaker.slash.fill": {
    f: "M3.4 6.3c0-.5.4-.9.9-.9h2.2l3.1-2.7c.5-.4 1.3-.1 1.3.6v9.4c0 .7-.8 1-1.3.6l-3.1-2.7H4.3c-.5 0-.9-.4-.9-.9z",
    c: "M2.6 2.2 13.4 13.8",
    cw: 2.6,
    os: "M2.6 2.2 13.4 13.8",
  },
  "play.rectangle": { s: rr(0.9, 2.3, 14.2, 11.4, 2.5), f: "M6.3 5.7c0-.5.5-.8.9-.5l3.4 2.3c.4.3.4.8 0 1.1l-3.4 2.3c-.4.3-.9 0-.9-.5z" },
  // A screen open at its foot, with a triangle rising into it (AirPlay video / Cast).
  airplayvideo: { s: "M4.6 11.8H2.6c-.9 0-1.6-.7-1.6-1.6V3.4c0-.9.7-1.6 1.6-1.6h10.8c.9 0 1.6.7 1.6 1.6v6.8c0 .9-.7 1.6-1.6 1.6h-2", f: "M7.6 9.3c.2-.3.6-.3.8 0l3 3.8c.2.3 0 .7-.4.7H5c-.4 0-.6-.4-.4-.7z" },
  "tv.and.mediabox": { s: TV, cf: rr(8.4, 8.5, 7.6, 6.3, 1.8), gap: 0, f: rr(9.2, 9.3, 6.3, 4.8, 1.2), c: "M11.2 11.7h2.4", cw: 0.8 },
  pip: `M7.6 11.6H2.7c-1 0-1.8-.8-1.8-1.8V3.9c0-1 .8-1.8 1.8-1.8h8.5c1 0 1.8.8 1.8 1.8v3.4${rr(7.6, 7.4, 7.5, 6.3, 1.6)}`,
  "macwindow.on.rectangle": {
    s: `M4.4 10H2.8c-1 0-1.8-.8-1.8-1.8V3.5c0-1 .8-1.8 1.8-1.8h7c1 0 1.8.8 1.8 1.8V5${rr(4.4, 5, 10.7, 8.9, 1.8)}`,
    f: `${circle(6.3, 7.1, 0.55)}${circle(7.8, 7.1, 0.55)}${circle(9.3, 7.1, 0.55)}`,
  },
  macwindow: { s: WIDE, f: `${circle(3.4, 4.7, 0.6)}${circle(5, 4.7, 0.6)}${circle(6.6, 4.7, 0.6)}` },
  "menubar.rectangle": `${WIDE}M0.9 5.4h14.2`,
  "menubar.dock.rectangle": { s: WIDE, f: rr(4.2, 10, 7.6, 1.8, 0.7) },
  "rectangle.topthird.inset.filled": { s: WIDE, f: rr(2.9, 4.2, 10.2, 2.8, 0.9) },
  "rectangle.inset.filled": { s: WIDE, f: rr(2.6, 4, 10.8, 8, 1.2) },
  // The capture choosers (CaptureChooserUI.swift) and the recording controls.
  crop: "M4.4 1.4v8.8c0 .8.6 1.4 1.4 1.4h8.8M1.4 4.4h8.8c.8 0 1.4.6 1.4 1.4v8.8",
  "square.dashed.inset.filled": { d: rr(1.4, 1.4, 13.2, 13.2, 2.6), f: rr(4.1, 4.1, 7.8, 7.8, 1.3) },
  display: { s: rr(1, 1.8, 14, 9.6, 1.8), f: "M7.1 11.4h1.8v2.2H7.1zM5.2 13.4h5.6c.3 0 .5.2.5.5s-.2.5-.5.5H5.2c-.3 0-.5-.2-.5-.5s.2-.5.5-.5z" },
  "web.camera": { s: `${circle(8, 6.4, 4.9)}M5.4 14.4h5.2M8 11.3v3.1`, f: circle(8, 6.4, 1.7) },
  "stop.fill": { f: rr(2.8, 2.8, 10.4, 10.4, 1.9) },
  "video.slash": `${rr(1.2, 4.2, 9.4, 7.6, 1.8)}M10.6 7.2l3.9-2.1v5.8l-3.9-2.1M1.8 2.2l11.8 11.8`,
  capsule: rr(0.9, 2.9, 14.2, 10.2, 5.1),
  app: rr(1.7, 1.7, 12.6, 12.6, 3.6),
  "app.dashed": { d: rr(1.7, 1.7, 12.6, 12.6, 3.6) },
  "square.dashed": { d: rr(1.6, 1.6, 12.8, 12.8, 2.6) },
  "rectangle.dashed.badge.record": {
    d: rr(0.9, 2.3, 12.6, 9.8, 1.8),
    cf: circle(12.4, 12.2, 3.4),
    os: circle(12.4, 12.2, 2.5),
    of: circle(12.4, 12.2, 1.25),
  },
  "list.bullet": { s: "M5.4 3.8h9.2M5.4 8h9.2M5.4 12.2h9.2", f: `${circle(2.3, 3.8, 0.95)}${circle(2.3, 8, 0.95)}${circle(2.3, 12.2, 0.95)}` },
  "list.bullet.rectangle.fill": {
    f: rr(0.9, 2.3, 14.2, 11.4, 2.5),
    c: "M6.4 5.6h5.6M6.4 8h5.6M6.4 10.4h5.6",
    cf: `${circle(4.3, 5.6, 0.8)}${circle(4.3, 8, 0.8)}${circle(4.3, 10.4, 0.8)}`,
    cw: 0.9,
  },
  "line.3.horizontal": "M1.6 3.6h12.8M1.6 8h12.8M1.6 12.4h12.8",
  "circle.grid.2x1": `${circle(4.2, 8, 3.2)}${circle(11.8, 8, 3.2)}`,
  "circle.grid.3x3": [3.3, 8, 12.7].flatMap((y) => [3.3, 8, 12.7].map((x) => circle(x, y, 1.75))).join(""),
  drop: "M8 1.6c-.4 0-4.9 5.1-4.9 8.4a4.9 4.9 0 0 0 9.8 0C12.9 6.7 8.4 1.6 8 1.6z",
  memorychip: `${rr(2.3, 3.6, 11.4, 8.8, 1.4)}M4.6 1.8v1.8M6.9 1.8v1.8M9.1 1.8v1.8M11.4 1.8v1.8M4.6 12.4v1.8M6.9 12.4v1.8M9.1 12.4v1.8M11.4 12.4v1.8`,

  // Lists and settings rows
  clock: `${circle(8, 8, 6.7)}M8 4.1V8h3.1`,
  "clock.fill": { f: circle(8, 8, 7.2), c: "M8 4.1V8h3.1", cw: 1.1 },
  "clock.arrow.circlepath": { s: "M4.3 11.6A5.8 5.8 0 1 0 2.8 7.1M8.3 4.6v3.8l1.9 2.4", f: "M.7 7h4.2L2.8 9.6z" },
  bookmark: "M3.8 2.7c0-.8.6-1.4 1.4-1.4h5.6c.8 0 1.4.6 1.4 1.4v11.9L8 11.5l-4.2 3.1z",
  "bookmark.fill": { f: "M3.8 2.7c0-.8.6-1.4 1.4-1.4h5.6c.8 0 1.4.6 1.4 1.4v11.9L8 11.5l-4.2 3.1z" },
  key: { s: KEY, f: circle(8, 4, 0.9) },
  "key.fill": { f: `${KEY}${circle(8, 3.9, 1)}` },
  link: "M6.9 9.1a2.7 2.7 0 0 0 3.8 0l2.6-2.6a2.7 2.7 0 0 0-3.8-3.8l-1 1M9.1 6.9a2.7 2.7 0 0 0-3.8 0L2.7 9.5a2.7 2.7 0 0 0 3.8 3.8l1-1",
  trash: "M1.8 3.8h12.4M5.8 3.8V2.6c0-.6.4-1 1-1h2.4c.6 0 1 .4 1 1v1.2M3.2 3.8l.7 9.5c.1.9.8 1.5 1.6 1.5h5c.8 0 1.5-.6 1.6-1.5l.7-9.5M6.2 6.6v5.6M9.8 6.6v5.6",
  pencil: "M2.4 13.6l.5-2.3 8.9-8.9a1.1 1.1 0 0 1 1.6 0l.2.2a1.1 1.1 0 0 1 0 1.6l-8.9 8.9z",
  archivebox: `${rr(1.4, 2.2, 13.2, 3.4, 1)}M2.5 5.6v7.6c0 .9.7 1.6 1.6 1.6h7.8c.9 0 1.6-.7 1.6-1.6V5.6M6.2 8.6h3.6`,
  at: `${circle(8, 8, 2.6)}M10.6 8v1.1a1.9 1.9 0 0 0 3.8 0V8a6.4 6.4 0 1 0-2.5 5.1`,
  flag: "M3 15V2.2M3 2.6c1.5-.9 3-.9 4.7 0s3.4.9 5.5-.2v7.5c-2.1 1.1-3.8 1.1-5.5.2s-3.2-.9-4.7 0",
  number: "M6 1.8 4.6 14.2M11.4 1.8 10 14.2M2.2 5.6h12.2M1.6 10.4h12.2",
  envelope: `${rr(1, 3, 14, 10, 1.8)}M1.6 4 8 9.2 14.4 4M1.6 12.4l4.6-4.6M14.4 12.4 9.8 7.8`,
  "checkmark.circle.fill": { f: circle(8, 8, 7.2), c: "M4.8 8.2 7 10.4l4.2-4.8" },
  "character.bubble": `${BUBBLE}M5.6 9.4 8 3.7l2.4 5.7M6.4 7.6h3.2`,
  "creditcard.fill": { f: rr(1, 3, 14, 10, 2), c: "M1 6.3h14M3.6 10.4h3.2", cw: 1.4 },
  "banknote.fill": { f: rr(0.9, 3.4, 14.2, 9.2, 1.8), cf: circle(8, 8, 2), c: "M3.4 6.4v.1M12.6 9.6v.1", cw: 1.6 },
  "location.fill": { f: "M13.4 2.6 2.6 7.6l5.6.6.6 5.6z" },
  "text.bubble": `${BUBBLE}M4.4 5.1h7.2M4.4 8h4.8`,
  "person.badge.key": `${circle(6, 4.6, 2.7)}M1.2 14c0-2.8 2.1-4.6 4.8-4.6 1 0 1.9.2 2.6.7${circle(12.2, 8.9, 1.7)}M12.2 10.6v4.2M12.2 12.7h1.3M12.2 14.2h1.3`,
  "person.crop.circle": `${circle(8, 8, 6.7)}${circle(8, 6.4, 2.4)}M3.6 12.6c1-1.6 2.6-2.5 4.4-2.5s3.4.9 4.4 2.5`,
  "person.crop.circle.fill": {
    f: circle(8, 8, 7.3),
    cf: `${circle(8, 6.3, 2.6)}M3.4 12.7c1-1.8 2.7-2.8 4.6-2.8s3.6 1 4.6 2.8A6.1 6.1 0 0 1 8 14.4a6.1 6.1 0 0 1-4.6-1.7z`,
  },
  "paintpalette.fill": { f: `${PALETTE}${circle(4.5, 7.8, 1.25)}${circle(6.4, 4.7, 1.25)}${circle(9.9, 4.7, 1.25)}${circle(6.6, 11, 1.4)}` },
  "keyboard.fill": {
    f: rr(0.6, 3.1, 14.8, 9.8, 2.2),
    cf: `${[2.9, 4.95, 7, 9.05, 11.1, 13.15].map((x) => rr(x - 0.6, 5.2, 1.2, 1.2, 0.3)).join("")}${[3.9, 5.95, 8, 10.05, 12.1].map((x) => rr(x - 0.6, 7.3, 1.2, 1.2, 0.3)).join("")}${rr(4.6, 9.5, 6.8, 1.2, 0.5)}`,
  },
  "square.stack.3d.up.fill": { f: "M8 1.4 14.6 5 8 8.6 1.4 5zM2.7 7.4 8 10.3l5.3-2.9 1.3.7L8 11.7 1.4 8.1zM2.7 10.5 8 13.4l5.3-2.9 1.3.7L8 14.8 1.4 11.2z" },
  internaldrive: { s: DRIVE_TOP, os: "M8.6 11.1v1.2M9.9 11.1v1.2M11.2 11.1v1.2M12.5 11.1v1.2", w: "regular" },
  "internaldrive.fill": { f: DRIVE_TOP, c: "M1.2 9.3h13.6M8.6 11.1v1.2M9.9 11.1v1.2M11.2 11.1v1.2M12.5 11.1v1.2", cw: 0.8 },
  externaldrive: `${DRIVE_TOP}M10.4 11.4h2`,
  "externaldrive.connected.to.line.below": { s: `${rr(2.2, 1.2, 11.6, 6.6, 1.8)}M2.2 4.6h11.6M8 7.8v3.2M1.4 12.6h4.8M9.8 12.6h4.8${circle(8, 12.6, 1.5)}` },
  icloud: CLOUD,
  "icloud.slash": `${CLOUD}M2.4 2.4l11.2 11.2`,
  accessibility: { s: `${circle(8, 8, 6.7)}M4.4 6.4c1.2.4 2.4.6 3.6.6s2.4-.2 3.6-.6M8 7v2.8M8 9.8l-1.7 2.6M8 9.8l1.7 2.6`, f: circle(8, 4.6, 1) },
  applescript: "M5.4 1.6h7.2a1.6 1.6 0 0 1 0 3.2h-1.4v7.6a2 2 0 0 1-2 2H3.4a1.6 1.6 0 0 1 0-3.2h1.4V3.6c0-1.1.9-2 2-2zM12.6 1.6c-.9 0-1.6.7-1.6 1.6M3.4 14.4c.9 0 1.6-.7 1.6-1.6",
  "face.smiling": { s: `${circle(8, 8, 6.7)}M5.3 9.7a3.1 3.1 0 0 0 5.4 0`, f: `${circle(5.9, 6.4, 0.9)}${circle(10.1, 6.4, 0.9)}` },
  /** A cookie (no SF Symbol: Chrome's own row). */
  cookie: { s: "M14.2 8.4A6.3 6.3 0 1 1 7.6 1.7a2.2 2.2 0 0 0 2.6 2.6 2.2 2.2 0 0 0 4 4.1z", f: `${circle(5.4, 6.4, 0.9)}${circle(5.6, 10.4, 0.9)}${circle(9.4, 10.8, 0.9)}` },
  "server.rack": { s: `${rr(1.2, 1.4, 13.6, 3.9, 1.2)}${rr(1.2, 6.05, 13.6, 3.9, 1.2)}${rr(1.2, 10.7, 13.6, 3.9, 1.2)}`, f: `${circle(11.9, 3.35, 0.7)}${circle(11.9, 8, 0.7)}${circle(11.9, 12.65, 0.7)}` },
  laptopcomputer: `${rr(2.4, 2.6, 11.2, 8, 1.2)}M0.8 13h14.4`,
  iphone: `${rr(4.2, 1.2, 7.6, 13.6, 1.8)}M7 3h2`,
  // Connections window (UI/ConnectionsSettings.swift).
  "plus.circle": `${circle(8, 8, 6.7)}M8 5v6M5 8h6`,
  "gearshape.arrow.triangle.2.circlepath": {
    s: `M2.4 6.6A5.8 5.8 0 0 1 12.8 4.6M13.6 9.4A5.8 5.8 0 0 1 3.2 11.4${circle(8, 8, 1.6)}M8 4.9v1.2M8 9.9v1.2M4.9 8h1.2M9.9 8h1.2`,
    f: "M14.2 2.2v3.6h-3.6zM1.8 13.8v-3.6h3.6z",
  },
  pc: `${rr(1.2, 1.8, 13.6, 9.2, 1.4)}M8 11v2.6M5 13.8h6`,
  ipad: `${rr(2.4, 1.2, 11.2, 13.6, 1.8)}M7.2 12.6h1.6`,
  nosign: `${circle(8, 8, 6.7)}M3.3 3.3l9.4 9.4`,
  "circle.dashed": { d: circle(8, 8, 6.6) },
  "bolt.fill": { f: "M9.6 1 3 9.2h4.4L6.4 15l6.6-8.4H8.6z" },
  "doc.on.doc": `${rr(5, 4.2, 8.8, 10.6, 1.6)}M3.2 11.6c-.7-.2-1.2-.8-1.2-1.6V2.8c0-.9.7-1.6 1.6-1.6h5.6c.8 0 1.4.5 1.6 1.2`,
  "exclamationmark.shield.fill": {
    f: "M8 1 13.6 3.1v4.3c0 3.6-2.3 6.2-5.6 7.6-3.3-1.4-5.6-4-5.6-7.6V3.1z",
    c: "M8 4.4v4.2",
    cf: circle(8, 11, 0.9),
  },
  "xmark.circle.fill": { f: circle(8, 8, 7.2), c: "M5.6 5.6l4.8 4.8M10.4 5.6l-4.8 4.8", cw: 1.1 },
  // Remote setup and connection status (RemoteHostSetup.swift, SidebarView.swift ConnectionTipCard)
  "questionmark.circle.fill": { f: circle(8, 8, 7.2), c: "M6.2 6.1a1.9 1.9 0 1 1 2.6 1.8c-.5.2-.8.6-.8 1.1v.4", cf: circle(8, 11.6, 0.95), cw: 1.2 },
  "exclamationmark.octagon.fill": {
    f: "M5.3 1.1h5.4l3.9 3.9v5.4l-3.9 3.9H5.3l-3.9-3.9V5z",
    c: "M8 4.4v4.4",
    cf: circle(8, 11.2, 0.95),
    cw: 1.25,
  },
  eye: `M.9 8C2.6 4.9 5.1 3.3 8 3.3s5.4 1.6 7.1 4.7C13.4 11.1 10.9 12.7 8 12.7S2.6 11.1.9 8z${circle(8, 8, 2.3)}`,
  "eye.slash": `M2.6 5.6A9 9 0 0 0 .9 8c1.7 3.1 4.2 4.7 7.1 4.7 1 0 2-.2 2.9-.6M5.4 3.8c.8-.3 1.7-.5 2.6-.5 2.9 0 5.4 1.6 7.1 4.7-.5.9-1.1 1.7-1.7 2.3M6.5 6.4a2.3 2.3 0 0 0 3.1 3.2M1.8 1.8l12.4 12.4`,
  "text.cursor": "M5.6 2h1.2c.7 0 1.2.5 1.2 1.2v9.6c0 .7.5 1.2 1.2 1.2h1.2M10.4 2H9.2C8.5 2 8 2.5 8 3.2M5.6 14h1.2c.7 0 1.2-.5 1.2-1.2M6.2 8h3.6",
  cloud: CLOUD,
  wifi: { s: "M1.4 6.1a9.4 9.4 0 0 1 13.2 0M3.6 8.4a6.2 6.2 0 0 1 8.8 0M5.8 10.6a3.1 3.1 0 0 1 4.4 0", f: circle(8, 12.9, 1.1) },
  "arrow.left.arrow.right": "M1.8 5.3h11.6M10.6 2.5l2.8 2.8-2.8 2.8M14.2 10.7H2.6M5.4 7.9l-2.8 2.8 2.8 2.8",
  "point.3.connected.trianglepath.dotted": {
    s: "M8 4.4 4.2 11M8 4.4l3.8 6.6M5.6 12.2h4.8",
    f: `${circle(8, 3, 1.7)}${circle(3.2, 12.2, 1.7)}${circle(12.8, 12.2, 1.7)}`,
  },
  "exclamationmark.circle.fill": { f: circle(8, 8, 7.2), c: "M8 4.2v4.6", cf: circle(8, 11.3, 0.95) },
  // Settings ▸ Account and the recovery key (UI/AccountSettings.swift, UI/VaultViews.swift).
  "arrow.triangle.2.circlepath.icloud.fill": {
    f: "M4.4 13.6a3.6 3.6 0 0 1-.5-7.2 4.6 4.6 0 0 1 8.8-.7 3.9 3.9 0 0 1 .2 7.9z",
    c: "M5.6 9.2a2.5 2.5 0 0 1 4.4-1.4M10.4 9.6A2.5 2.5 0 0 1 6 11",
    cf: "M10.9 6.4v2.1H8.8zM5.1 12.4v-2.1h2.1z",
    cw: 0.8,
  },
  // The first-run guide's account step (UI/Onboarding.swift AccountStep).
  desktopcomputer: `${rr(1, 1.6, 14, 9.6, 1.4)}M1 8.8h14M6.6 11.2l-.6 2.8M9.4 11.2l.6 2.8M4.6 14.2h6.8`,
  macbook: `${rr(2.6, 3, 10.8, 7.6, 1)}M0.8 12.4h14.4a1 1 0 0 1-1 1H1.8a1 1 0 0 1-1-1z`,
  "square.and.arrow.down":"M5.4 6H4.2c-1 0-1.8.8-1.8 1.8v5.4c0 1 .8 1.8 1.8 1.8h7.6c1 0 1.8-.8 1.8-1.8V7.8c0-1-.8-1.8-1.8-1.8h-1.2M8 1.2V10M5.4 7.4 8 10l2.6-2.6",
  "clock.badge.exclamationmark": { s: `${circle(7, 8.6, 5.6)}M7 5.8v2.8h2.3M13.4 1.4v3.4`, f: circle(13.4, 6.9, 0.85) },

  // Menu rows (split menus: UI/SidebarView.swift:998-1072, UI/ContentTopBar.swift:336-344).
  "speaker.wave.2": `${SPEAKER}M10.6 5.6a3.4 3.4 0 0 1 0 4.8M12.4 3.8a6 6 0 0 1 0 8.4`,
  "speaker.slash": `${SPEAKER}M1.6 1.6l12.8 12.8`,
  "rectangle.split.1x2": `${WIDE}M0.9 8h14.2`,
  "rectangle.split.2x1.slash": `${WIDE}M8 2.3v3.2M8 10.5v3.2M2.4 1.4l11.2 13.2`,
  "plus.rectangle.on.rectangle": `${rr(3.6, 4.6, 11.4, 9.4, 2)}M2.4 10.8c-.8-.2-1.4-.9-1.4-1.8V3.8c0-1 .8-1.8 1.8-1.8h7.6c.9 0 1.6.6 1.8 1.4M9.3 6.8v5M6.8 9.3h5`,
  "plus.square.on.square": `${rr(4.6, 4.6, 10.4, 10.4, 2)}M2.6 11.4c-.9-.1-1.6-.9-1.6-1.8V3c0-1.1.9-2 2-2h6.6c.9 0 1.7.7 1.8 1.6M9.8 7.4v4.8M7.4 9.8h4.8`,
  "arrow.right.square": `${rr(1.6, 1.6, 12.8, 12.8, 2.6)}M4.6 8h6.6M8.6 5.2 11.4 8l-2.8 2.8`,
  "arrow.down.to.line": "M8 1.8v9M4.4 7.4 8 11l3.6-3.6M2.6 14.2h10.8",
  "rectangle.badge.minus": `M14.2 7V5c0-1.4-1.1-2.5-2.5-2.5H3.4C2 2.5.9 3.6.9 5v6c0 1.4 1.1 2.5 2.5 2.5h4.4${circle(12, 11.6, 3)}M10.5 11.6h3`,
  "text.badge.plus": "M1.4 3.4h9.4M1.4 6.6h9.4M1.4 9.8h5.6M1.4 13h4.4M12 8.6v6M9 11.6h6",
  "rectangle.lefthalf.inset.filled": { s: WIDE, f: rr(2.4, 3.8, 5.2, 8.4, 1.2) },
  "rectangle.righthalf.inset.filled": { s: WIDE, f: rr(8.4, 3.8, 5.2, 8.4, 1.2) },
  "rectangle.tophalf.inset.filled": { s: WIDE, f: rr(2.4, 3.8, 11.2, 3.8, 1.2) },
  "rectangle.bottomhalf.inset.filled": { s: WIDE, f: rr(2.4, 8.4, 11.2, 3.8, 1.2) },

  // The tools the Mac lists by name only (TabModel.swift:590-593; ContentTopBar.swift:425-440).
  "waveform.path.ecg": { s: "M1 8.4h3.1l1.6-3.9 2.6 7.6 2-5.8 1.3 2.1H15", w: "medium" },
  "wrench.and.screwdriver": {
    s: "M10.9 1.4a3.1 3.1 0 0 0-3 4L2.3 11a1.5 1.5 0 0 0 2.1 2.1L10 7.6a3.1 3.1 0 0 0 4-3l-1.9 1.1-1.6-.4-.4-1.6zM1.4 3l1.6-1.6 2.3 1.5.2 1.2 2.6 2.6M9.2 9.2l3.9 3.9a1.2 1.2 0 0 1-1.7 1.7L7.5 10.9",
  },
  // Melon's file picker (UI/FilePicker.swift).
  "folder.badge.plus": { s: `${FOLDER}M1.2 6.2h7.4`, cf: circle(12.4, 12, 3.9), os: "M12.4 9.7v4.6M10.1 12h4.6" },
  "arrow.up.left.and.arrow.down.right": "M2 6.6V2h4.6M2 2l4.8 4.8M14 9.4V14H9.4M14 14l-4.8-4.8",
  photo: { s: `${rr(1.2, 2.4, 13.6, 11.2, 2.2)}M1.6 11.8l3.7-3.7 3 3 2.1-2.1 4 4`, f: circle(10.8, 5.9, 1.25) },
  curlybraces:
    "M5.4 2.2c-1.4 0-2 .6-2 2v1.6c0 1-.6 1.8-1.8 2.2 1.2.4 1.8 1.2 1.8 2.2v1.6c0 1.4.6 2 2 2M10.6 2.2c1.4 0 2 .6 2 2v1.6c0 1 .6 1.8 1.8 2.2-1.2.4-1.8 1.2-1.8 2.2v1.6c0 1.4-.6 2-2 2",
  "doc.richtext": { s: `${DOC}${DOC_FOLD}M5.4 12.7l1.9-2.1 1.4 1.4 1-1 1.5 1.7`, f: circle(6.6, 8.2, 0.85) },
  "delete.left": "M5.2 3h7.8c1 0 1.8.8 1.8 1.8v6.4c0 1-.8 1.8-1.8 1.8H5.2L1.2 8zM7.4 5.8l4.4 4.4M11.8 5.8l-4.4 4.4",
  "arrow.up.arrow.down": { s: "M4.8 13.6V2.4M2 5.2l2.8-2.8 2.8 2.8M11.2 2.4v11.2M8.4 10.8l2.8 2.8 2.8-2.8", w: "semibold" },
  // Diagnostics: the crash notice, Report a Problem, the cloud notices (Diagnostics/*.swift, CloudMessages.swift).
  "exclamationmark.bubble": {
    s: "M3 2.2h10c1 0 1.8.8 1.8 1.8v6.2c0 1-.8 1.8-1.8 1.8H8.2l-3.6 2.6V12H3c-1 0-1.8-.8-1.8-1.8V4c0-1 .8-1.8 1.8-1.8zM8 4.6v3.3",
    f: circle(8, 9.8, 0.85),
  },
  // Settings ▸ Privacy ▸ Help improve Melon.
  "chart.bar.xaxis": `M1.4 14.2h13.2${rr(2.7, 8.6, 2.7, 3.6, 0.7)}${rr(6.65, 5, 2.7, 7.2, 0.7)}${rr(10.6, 1.8, 2.7, 10.4, 0.7)}`,
  ladybug: {
    s: `${circle(8, 9.8, 4.7)}M5.7 5.9a2.3 2.3 0 0 1 4.6 0M8 5.1v9.4M1.8 8.6h1.6M12.6 8.6h1.6M2.4 13.1l1.6-.8M13.6 13.1l-1.6-.8`,
    f: `${circle(5.9, 8.7, 0.75)}${circle(10.1, 8.7, 0.75)}${circle(6.1, 11.8, 0.7)}${circle(9.9, 11.8, 0.7)}`,
  },
  "ladybug.fill": {
    f: `${circle(8, 9.7, 5.1)}${circle(8, 4.1, 2.2)}`,
    c: "M8 5.2v9.8",
    cw: 0.6,
    cf: `${circle(5.6, 8.8, 0.9)}${circle(10.4, 8.8, 0.9)}${circle(5.9, 11.9, 0.8)}${circle(10.1, 11.9, 0.8)}`,
  },
  "bubble.left.and.bubble.right.fill": {
    f: rr(5.4, 1.2, 9.6, 6.6, 2.6),
    cf: `${rr(1, 5.4, 9.6, 6.6, 2.6)}M2.6 11.2 2 14.6l3.6-2.8z`,
    gap: 1.6,
    of: `${rr(1, 5.4, 9.6, 6.6, 2.6)}M2.6 11.2 2 14.6l3.6-2.8z`,
  },
  "doc.text.magnifyingglass": {
    s: `${DOC}${DOC_FOLD}M5.6 6.6h3.2`,
    cf: circle(10.4, 10.6, 3.9),
    os: `${circle(10, 10.2, 2.3)}M11.7 11.9l2.6 2.6`,
  },
  "megaphone.fill": { f: "M1.6 5.8c0-.6.4-1 1-1h2.6L12 1.8v12.4l-6.8-3H2.6c-.6 0-1-.4-1-1zM5.2 11.4l1 3.2h2l-.9-2.6z", s: "M14.2 6.2v3.6" },
  "gift.fill": {
    f: `${rr(1.4, 5.2, 13.2, 3.2, 1)}${rr(2.3, 8.4, 11.4, 6.2, 1.3)}`,
    c: "M8 5.2v9.4M1.4 8.4h13.2",
    cw: 0.7,
    os: "M8 5.2C6.8 2.8 4.6 1.8 4 3.2c-.5 1.2 1.6 2 4 2zM8 5.2c1.2-2.4 3.4-3.4 4-2 .5 1.2-1.6 2-4 2z",
  },
  "star.fill": { f: "M8 1.2l2.1 4.3 4.7.7-3.4 3.3.8 4.7L8 12l-4.2 2.2.8-4.7-3.4-3.3 4.7-.7z" },
  "heart.fill": { f: "M8 14.2C3.4 11 1.2 8.4 1.2 5.6c0-2.2 1.7-3.8 3.7-3.8 1.3 0 2.4.7 3.1 1.8.7-1.1 1.8-1.8 3.1-1.8 2 0 3.7 1.6 3.7 3.8 0 2.8-2.2 5.4-6.8 8.6z" },

  // The mark on a pinned extension (macOS pin.fill).
  "pin.fill": { f: "M5.2 1.5h5.6v1.4l-1.1.7v3.2l2.4 2.1v1.4H3.9V8.9l2.4-2.1V3.6l-1.1-.7z", s: "M8 10.3v4.4" },

  // Windows caption buttons (no macOS counterpart: the traffic lights).
  // Private window (macOS "eyeglasses"): two round lenses and the bridge.
  eyeglasses: "M1 9.2a2.6 2.6 0 1 0 5.2 0a2.6 2.6 0 1 0 -5.2 0M9.8 9.2a2.6 2.6 0 1 0 5.2 0a2.6 2.6 0 1 0 -5.2 0M6.2 9c.9-.7 2.7-.7 3.6 0",
  "window.minimize": { s: "M3 8h10", fixed: 1 },
  "window.maximize": { s: "M3.5 3.5h9v9h-9z", fixed: 1 },
  "window.restore": { s: "M3.5 5.5h7v7h-7zM5.5 5.5v-2h7v7h-2", fixed: 1 },
  "window.close": { s: "M3.5 3.5l9 9M12.5 3.5l-9 9", fixed: 1 },
} satisfies Record<string, string | Spec>;

export type IconName = keyof typeof GLYPHS;

export const ICON_NAMES = Object.keys(GLYPHS) as IconName[];

// Point along the reading direction, so they turn around in Arabic (rtl.css).
const DIRECTIONAL = /^(chevron\.(backward|forward|right)|arrow\.(right|uturn\.backward)|sidebar\.left)/;

export function Icon({
  name,
  size = 16,
  weight,
  className,
  style,
}: {
  name: IconName;
  size?: number;
  /** SF's weight for this spot on the Mac (defaults to the symbol's usual one, else Regular). */
  weight?: Weight;
  className?: string;
  style?: CSSProperties;
}) {
  const id = useId();
  const raw: string | Spec = GLYPHS[name];
  const g: Spec = typeof raw === "string" ? { s: raw } : raw;
  const sw = g.fixed ?? STROKE[weight ?? g.w ?? "regular"];
  const line = { fill: "none", stroke: "currentColor", strokeWidth: sw, strokeLinecap: "round", strokeLinejoin: "round" } as const;
  const cut = g.c || g.cf;
  const mask = `m${id.replace(/:/g, "")}`;
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" className={DIRECTIONAL.test(name) ? `dir-icon ${className ?? ""}` : className} style={style}>
      {cut && (
        <mask id={mask} maskUnits="userSpaceOnUse" x="-1" y="-1" width="18" height="18">
          <rect x="-1" y="-1" width="18" height="18" fill="#fff" />
          {g.c && <path d={g.c} fill="none" stroke="#000" strokeWidth={sw * (g.cw ?? 1.15)} strokeLinecap="round" strokeLinejoin="round" />}
          {g.cf && <path d={g.cf} fill="#000" stroke="#000" strokeWidth={g.gap ?? 0} strokeLinejoin="round" />}
        </mask>
      )}
      <g mask={cut ? `url(#${mask})` : undefined}>
        {g.f && <path d={g.f} fill="currentColor" fillRule="evenodd" />}
        {g.s && <path d={g.s} {...line} />}
        {g.d && <path d={g.d} {...line} strokeDasharray={`${r2(sw * 2.3)} ${r2(sw * 1.5)}`} strokeLinecap="butt" />}
      </g>
      {g.of && <path d={g.of} fill="currentColor" fillRule="evenodd" />}
      {g.os && <path d={g.os} {...line} />}
    </svg>
  );
}

export function Favicon({ src, size = 16 }: { src?: string; size?: number }) {
  return src ? <img src={src} width={size} height={size} alt="" draggable={false} /> : <Icon name="globe" size={size} />;
}
