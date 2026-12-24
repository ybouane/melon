/**
 * The terminal's colors. Surface, text, cursor and selection come from the tokens. There are no tokens for the 16
 * ANSI slots, so they live here as HSL, hue-matched to the status tokens and tuned so ordinary output clears 4.5:1 on
 * the tool surface in both themes (terminalTheme.test.ts holds that). Blue is a real blue, never the Space's accent:
 * programs choose these colors by meaning.
 */
import type { ITheme } from "@xterm/xterm";

type Hsl = readonly [h: number, s: number, l: number];
const ANSI_NAMES = [
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "brightBlack",
  "brightRed",
  "brightGreen",
  "brightYellow",
  "brightBlue",
  "brightMagenta",
  "brightCyan",
  "brightWhite",
] as const;
type AnsiName = (typeof ANSI_NAMES)[number];
export type TermMode = "dark" | "light";

const PALETTE: Record<TermMode, Record<AnsiName, Hsl>> = {
  dark: {
    black: [225, 8, 26],
    red: [3, 82, 68],
    green: [145, 48, 60],
    yellow: [38, 70, 62],
    blue: [215, 88, 70],
    magenta: [290, 58, 74],
    cyan: [188, 56, 60],
    white: [225, 10, 78],
    brightBlack: [225, 6, 54],
    brightRed: [3, 92, 75],
    brightGreen: [145, 56, 70],
    brightYellow: [42, 82, 70],
    brightBlue: [215, 94, 78],
    brightMagenta: [290, 70, 82],
    brightCyan: [188, 66, 70],
    brightWhite: [225, 20, 94],
  },
  light: {
    black: [228, 12, 16],
    red: [3, 68, 42],
    green: [148, 66, 25],
    yellow: [36, 88, 27],
    blue: [218, 78, 42],
    magenta: [292, 54, 40],
    cyan: [190, 82, 24],
    white: [225, 6, 40],
    brightBlack: [225, 5, 44],
    brightRed: [3, 74, 36],
    brightGreen: [148, 72, 21],
    brightYellow: [36, 92, 23],
    brightBlue: [218, 84, 36],
    brightMagenta: [292, 60, 34],
    brightCyan: [190, 88, 20],
    brightWhite: [225, 8, 26],
  },
};

const hex2 = (n: number): string =>
  Math.round(Math.max(0, Math.min(255, n)))
    .toString(16)
    .padStart(2, "0");

export function hslToHex([h, s, l]: Hsl): string {
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
  const f = (n: number): string => {
    const k = (n + h / 30) % 12;
    return hex2(255 * (l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

const rgb = (hex: string): [number, number, number] => {
  const n = parseInt(hex.slice(1, 7), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

/** `a` over `b` at weight `t`, as #rrggbb. */
export function mixHex(a: string, b: string, t: number): string {
  const [ar, ag, ab] = rgb(a);
  const [br, bg, bb] = rgb(b);
  return `#${hex2(ar * t + br * (1 - t))}${hex2(ag * t + bg * (1 - t))}${hex2(ab * t + bb * (1 - t))}`;
}

/** WCAG contrast ratio of two #rrggbb colors. */
export function contrast(a: string, b: string): number {
  const lum = (hex: string): number => {
    const [r, g, bl] = rgb(hex).map((v) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

export function ansiPalette(mode: TermMode): Record<AnsiName, string> {
  const out = {} as Record<AnsiName, string>;
  for (const name of ANSI_NAMES) out[name] = hslToHex(PALETTE[mode][name]);
  return out;
}

export interface TermTokens {
  bg: string;
  text: string;
  muted: string;
  accent: string;
  warning: string;
}

export function buildTheme(t: TermTokens, mode: TermMode): ITheme {
  return {
    background: t.bg,
    foreground: t.text,
    cursor: t.accent,
    cursorAccent: t.bg,
    selectionBackground: `${t.accent}59`,
    selectionInactiveBackground: `${t.muted}33`,
    // The same quiet thumb as tokens.css gives the other scrollbars.
    scrollbarSliderBackground: `${t.text}29`,
    scrollbarSliderHoverBackground: `${t.text}4d`,
    scrollbarSliderActiveBackground: `${t.text}4d`,
    overviewRulerBorder: "#00000000",
    ...ansiPalette(mode),
  };
}

/** Find-in-scrollback highlights. The search addon wants solid #rrggbb, so they're mixed into the surface here. */
export function searchDecorations(t: TermTokens) {
  return {
    matchBackground: mixHex(t.warning, t.bg, 0.3),
    matchOverviewRuler: t.warning,
    activeMatchBackground: mixHex(t.accent, t.bg, 0.55),
    activeMatchBorder: t.accent,
    activeMatchColorOverviewRuler: t.accent,
  };
}

/** Resolve any CSS color (hsl(), color-mix(), named) to #rrggbb. xterm and its addons can't read custom properties. */
function cssToHex(value: string, fallback: string): string {
  try {
    const ctx = document.createElement("canvas").getContext("2d");
    if (!ctx || !value) return fallback;
    ctx.canvas.width = ctx.canvas.height = 1;
    ctx.fillStyle = value;
    ctx.fillRect(0, 0, 1, 1);
    const [r = 0, g = 0, b = 0] = ctx.getImageData(0, 0, 1, 1).data;
    return `#${hex2(r)}${hex2(g)}${hex2(b)}`;
  } catch {
    return fallback;
  }
}

/** Read the live tokens: the theme plus the Space's accent, as SinglePane set them. */
export function readTokens(): { tokens: TermTokens; mode: TermMode } {
  const root = document.documentElement;
  const css = getComputedStyle(root);
  const mode: TermMode = root.dataset.theme === "light" ? "light" : "dark";
  // The fallbacks only matter if the stylesheet failed to load; black-on-grey keeps the terminal legible.
  const read = (name: string, fallback: string): string => cssToHex(css.getPropertyValue(name).trim(), fallback);
  const [black, white] = [hslToHex([0, 0, 0]), hslToHex([0, 0, 100])];
  const [paper, ink] = mode === "light" ? [white, black] : [black, white];
  return {
    mode,
    tokens: {
      bg: read("--bg", paper),
      text: read("--text", ink),
      muted: read("--text-muted", ink),
      accent: read("--accent", ink),
      warning: read("--warning", ink),
    },
  };
}

/** The monospace stack from `--font-mono`, resolved: xterm measures on a canvas, where var() doesn't work. */
export function readMonoFont(): string {
  const stack = getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim();
  return stack || "ui-monospace, Menlo, monospace";
}
