/**
 * ANSI SGR → styled segments, for live command output without a terminal emulator (T3 `CommandOutputPanel.tsx`
 * renders spans, not xterm). Colors map to Melon tokens (`--ansi-*` in packages/ui/src/tokens.css), so output follows
 * the theme. Cursor movement and other escapes are dropped; `\r` rewrites the current line, as a progress bar expects.
 */
export interface AnsiStyle {
  fg?: number;
  bg?: number;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

export interface AnsiSegment {
  text: string;
  style: AnsiStyle;
}

// CSI sequences (ESC [ … final byte), OSC (ESC ] … BEL or ST), and lone two-byte escapes.
// eslint-disable-next-line no-control-regex
const ESCAPE = /\x1b\[([0-9;?]*)([@-~])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

function applySgr(style: AnsiStyle, params: string): AnsiStyle {
  const codes = params === "" ? [0] : params.split(";").map((x) => Number(x) || 0);
  let s = { ...style };
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i]!;
    if (c === 0) s = {};
    else if (c === 1) s.bold = true;
    else if (c === 2) s.dim = true;
    else if (c === 3) s.italic = true;
    else if (c === 4) s.underline = true;
    else if (c === 22) s.bold = s.dim = false;
    else if (c === 23) s.italic = false;
    else if (c === 24) s.underline = false;
    else if (c >= 30 && c <= 37) s.fg = c - 30;
    else if (c >= 90 && c <= 97) s.fg = c - 90 + 8;
    else if (c === 39) delete s.fg;
    else if (c >= 40 && c <= 47) s.bg = c - 40;
    else if (c >= 100 && c <= 107) s.bg = c - 100 + 8;
    else if (c === 49) delete s.bg;
    else if ((c === 38 || c === 48) && codes[i + 1] === 5) {
      // 256-colour: keep the 16 base colours, approximate the rest as the default.
      const n = codes[i + 2] ?? 0;
      if (n < 16) s[c === 38 ? "fg" : "bg"] = n;
      i += 2;
    } else if ((c === 38 || c === 48) && codes[i + 1] === 2) i += 4; // truecolour: dropped (tokens only)
  }
  return s;
}

const same = (a: AnsiStyle, b: AnsiStyle): boolean =>
  a.fg === b.fg &&
  a.bg === b.bg &&
  !!a.bold === !!b.bold &&
  !!a.dim === !!b.dim &&
  !!a.italic === !!b.italic &&
  !!a.underline === !!b.underline;

/** Parse output into lines of segments. `\r` without `\n` overwrites the line (progress bars). */
export function parseAnsi(input: string): AnsiSegment[][] {
  const lines: AnsiSegment[][] = [[]];
  let style: AnsiStyle = {};
  const push = (text: string): void => {
    const parts = text.split("\n");
    parts.forEach((part, i) => {
      if (i > 0) lines.push([]);
      // A carriage return restarts the line: what follows replaces it.
      const cr = part.split("\r");
      if (cr.length > 1) {
        lines[lines.length - 1] = [];
        part = cr.filter((x) => x !== "").pop() ?? "";
      }
      if (!part) return;
      const line = lines[lines.length - 1]!;
      const last = line[line.length - 1];
      if (last && same(last.style, style)) last.text += part;
      else line.push({ text: part, style: { ...style } });
    });
  };
  let at = 0;
  ESCAPE.lastIndex = 0;
  for (let m = ESCAPE.exec(input); m; m = ESCAPE.exec(input)) {
    if (m.index > at) push(input.slice(at, m.index));
    if (m[2] === "m") style = applySgr(style, m[1] ?? "");
    at = m.index + m[0].length;
  }
  if (at < input.length) push(input.slice(at));
  return lines;
}

/** Strip escapes (copying, searching). */
export const stripAnsi = (s: string): string => s.replace(ESCAPE, "");

/** The class names a segment's style renders with (`.ag-ansi-fg3` → `--ansi-3`). */
export function ansiClass(s: AnsiStyle): string {
  const c: string[] = [];
  if (s.fg != null) c.push(`ag-ansi-fg${s.fg}`);
  if (s.bg != null) c.push(`ag-ansi-bg${s.bg}`);
  if (s.bold) c.push("ag-ansi-b");
  if (s.dim) c.push("ag-ansi-d");
  if (s.italic) c.push("ag-ansi-i");
  if (s.underline) c.push("ag-ansi-u");
  return c.join(" ");
}
