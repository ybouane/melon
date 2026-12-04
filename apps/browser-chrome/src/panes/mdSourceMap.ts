/**
 * The Markdown preview's map back to its source, for the editor's split view (scroll and selection kept in step).
 * Pure: no DOM, no Monaco, so it's unit-tested on its own.
 *   - `locateTokens`: the source lines each `marked` token came from (blocks, list items), found in order.
 *   - `withSourceLines`: tags a rendered block's first element with `data-source-line` / `data-source-end`.
 *   - `normMarkdown` / `normText`: the source and the rendered text reduced to the characters both share (no
 *     whitespace, no Markdown punctuation, no link targets or list markers), each with a map back to its offsets, so a
 *     selection on one side can be found on the other.
 *   - `lineToY` / `yToLine`: interpolation between anchors (a source line ↔ a preview offset).
 */

/** Source lines, 1-based and inclusive. */
export interface LineSpan {
  line: number;
  end: number;
}

/** The parts of a `marked` token this reads. */
interface Tok {
  type: string;
  raw: string;
  items?: Tok[];
  tokens?: Tok[];
}

/** Offsets where each line starts. */
export function lineStarts(src: string): number[] {
  const out = [0];
  for (let i = 0; i < src.length; i++) if (src.charCodeAt(i) === 10) out.push(i + 1);
  return out;
}

/** The 1-based line holding `offset`. */
export function lineOfOffset(starts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

/**
 * Where each token sits in `src`: blocks, list items and lists nested in them. Tokens are found in order from where the
 * previous one ended; a nested token whose raw text lost its indentation is found by its first line.
 */
export function locateTokens(tokens: readonly Tok[], src: string): Map<object, LineSpan> {
  const spans = new Map<object, LineSpan>();
  const starts = lineStarts(src);
  const walk = (list: readonly Tok[], from: number): void => {
    let at = from;
    for (const tok of list) {
      const raw = (tok.raw ?? "").replace(/\n+$/, "");
      if (!raw.trim()) continue;
      let found = src.indexOf(raw, at);
      let len = raw.length;
      if (found < 0) {
        const first = raw.split("\n").find((l) => l.trim())!.trim();
        found = src.indexOf(first, at);
        len = first.length;
        if (found < 0) continue;
      }
      const line = lineOfOffset(starts, found);
      spans.set(tok, { line, end: line + raw.split("\n").length - 1 });
      if (tok.type === "list" && tok.items) walk(tok.items, found);
      else if (tok.type === "list_item" && tok.tokens) walk(tok.tokens, found);
      at = found + len;
    }
  };
  walk(tokens, 0);
  return spans;
}

const attrs = (s: LineSpan): string => ` data-source-line="${s.line}" data-source-end="${s.end}"`;

/** Tag the first element of a rendered block (or list item) with its source lines. */
export function withSourceLines(html: string, span: LineSpan | undefined): string {
  if (!span) return html;
  return html.replace(/^(\s*<[a-zA-Z][\w-]*)/, `$1${attrs(span)}`);
}

/** A rendered table: each row gets its own line (the header, then the body rows after the `|---|` line). */
export function tableRowLines(html: string, span: LineSpan | undefined): string {
  if (!span) return html;
  let row = 0;
  const tagged = html.replace(/<tr(?=[\s>])/g, () => {
    const line = row === 0 ? span.line : span.line + 1 + row;
    row++;
    return `<tr${attrs({ line, end: line })}`;
  });
  return withSourceLines(tagged, span);
}

// ── Text both sides share ─────────────────────────────────────────────────────────────────────────────────────────

/** Characters a selection is matched on, and where each came from in the original string. */
export interface Norm {
  text: string;
  map: number[];
}

/** Whitespace and the punctuation Markdown uses as syntax: dropped from both sides before matching. */
const SKIP = /[\s*_~`#>|[\]()!\\<]/;

/** Rendered text, reduced for matching. */
export function normText(s: string, base = 0): Norm {
  let text = "";
  const map: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (SKIP.test(c)) continue;
    text += c;
    map.push(base + i);
  }
  return { text, map };
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
const TABLE_SEP = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)+\|?\s*$|^\s*\|\s*:?-{1,}:?\s*\|\s*$/;
const RULE = /^\s{0,3}([-*_=])(\s*\1){2,}\s*$/;
const LINE_PREFIX = /^\s*(?:>\s?)*\s*(?:(?:[-+*]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?)?(?:#{1,6}(?=\s|$))?/;

/**
 * Markdown source, reduced to what the rendering shows: fence lines, table separators and rules dropped; quote, list,
 * task and heading markers dropped; a link keeps its text, not its target; an HTML tag goes (an autolink keeps its URL).
 */
export function normMarkdown(src: string, base = 0): Norm {
  let text = "";
  const map: number[] = [];
  let inFence: string | null = null;
  let ls = 0;
  for (const line of src.split("\n")) {
    const at = ls;
    ls += line.length + 1;
    const fence = FENCE.exec(line);
    if (fence && (!inFence || fence[1]![0] === inFence[0])) {
      inFence = inFence ? null : fence[1]!;
      continue;
    }
    let i = 0;
    if (!inFence) {
      if (TABLE_SEP.test(line) || RULE.test(line)) continue;
      i = LINE_PREFIX.exec(line)?.[0].length ?? 0;
    }
    while (i < line.length) {
      const c = line[i]!;
      if (!inFence) {
        // `](target)` and `](target "title")`: the target isn't shown.
        if (c === "]" && line[i + 1] === "(") {
          const close = line.indexOf(")", i + 2);
          if (close > 0) {
            i = close + 1;
            continue;
          }
        }
        if (c === "<") {
          const auto = /^<((?:https?|mailto):[^>\s]*)>/i.exec(line.slice(i));
          if (auto) {
            const n = normText(auto[1]!, base + at + i + 1);
            text += n.text;
            map.push(...n.map);
            i += auto[0].length;
            continue;
          }
          const tag = /^<\/?[a-zA-Z][^>]*>/.exec(line.slice(i));
          if (tag) {
            i += tag[0].length;
            continue;
          }
        }
      }
      if (!SKIP.test(c)) {
        text += c;
        map.push(base + at + i);
      }
      i++;
    }
  }
  return { text, map };
}

/** The occurrence of `needle` in `hay` closest to `expected`, or -1. */
export function findNear(hay: string, needle: string, expected: number): number {
  if (!needle) return -1;
  let best = -1;
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) {
    if (best < 0 || Math.abs(i - expected) < Math.abs(best - expected)) best = i;
    if (i > expected) break;
  }
  return best;
}

/** The first reduced character at or after `offset` (its index in `norm`); `norm.text.length` when none. */
export function normIndexAt(norm: Norm, offset: number): number {
  let lo = 0;
  let hi = norm.map.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (norm.map[mid]! < offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** How much text around a point is matched to find it on the other side. */
export const CONTEXT = 24;

/**
 * A selection [start, end) in `from` (offsets into its string), found in `to`: the offsets into `to`'s string, or null.
 * The whole selected text is matched when it's short enough; otherwise each end by the text next to it. Ties go to the
 * occurrence at the same relative position.
 */
export function mapRange(from: Norm, to: Norm, start: number, end: number): { start: number; end: number } | null {
  const i = normIndexAt(from, start);
  const j = normIndexAt(from, end);
  if (j <= i) return null;
  const scale = to.text.length / Math.max(1, from.text.length);
  const whole = from.text.slice(i, j);
  if (whole.length <= CONTEXT * 4) {
    const at = findNear(to.text, whole, i * scale);
    if (at >= 0) return { start: to.map[at]!, end: to.map[at + whole.length - 1]! + 1 };
  }
  const head = from.text.slice(i, Math.min(j, i + CONTEXT));
  const tail = from.text.slice(Math.max(i, j - CONTEXT), j);
  const a = findNear(to.text, head, i * scale);
  const b = findNear(to.text, tail, (j - tail.length) * scale);
  if (a < 0 || b < 0 || b + tail.length <= a) return null;
  return { start: to.map[a]!, end: to.map[b + tail.length - 1]! + 1 };
}

// ── Scroll anchors ────────────────────────────────────────────────────────────────────────────────────────────────

/** A source line (fractional) and the preview offset showing it. */
export interface Anchor {
  line: number;
  y: number;
}

/** Sorted by line, each line once (its first offset), offsets never going back: safe to interpolate both ways. */
export function cleanAnchors(list: readonly Anchor[]): Anchor[] {
  const sorted = [...list].filter((a) => Number.isFinite(a.line) && Number.isFinite(a.y)).sort((a, b) => a.line - b.line || a.y - b.y);
  const out: Anchor[] = [];
  for (const a of sorted) {
    const prev = out[out.length - 1];
    if (prev && a.line === prev.line) continue;
    if (prev && a.y < prev.y) continue;
    out.push(a);
  }
  return out;
}

function lerp(anchors: readonly Anchor[], value: number, from: "line" | "y", to: "line" | "y"): number {
  if (!anchors.length) return 0;
  const first = anchors[0]!;
  const last = anchors[anchors.length - 1]!;
  if (value <= first[from]) return first[to];
  if (value >= last[from]) return last[to];
  let lo = 0;
  let hi = anchors.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (anchors[mid]![from] <= value) lo = mid;
    else hi = mid;
  }
  const a = anchors[lo]!;
  const b = anchors[hi]!;
  const span = b[from] - a[from];
  return span <= 0 ? a[to] : a[to] + ((value - a[from]) / span) * (b[to] - a[to]);
}

/** The preview offset for a (fractional) source line. */
export const lineToY = (anchors: readonly Anchor[], line: number): number => lerp(anchors, line, "line", "y");
/** The (fractional) source line at a preview offset. */
export const yToLine = (anchors: readonly Anchor[], y: number): number => lerp(anchors, y, "y", "line");

/**
 * The point a scroll position stands for: the top of the view at the top, sliding to its bottom at the end, so both
 * sides reach their ends together. `fromFocus` is the inverse (the scroll position for a point).
 */
export function scrollFocus(scrollTop: number, viewHeight: number, scrollHeight: number): number {
  const max = scrollHeight - viewHeight;
  if (max <= 0) return scrollTop;
  return scrollTop + viewHeight * Math.min(1, Math.max(0, scrollTop / max));
}
export function fromFocus(focus: number, viewHeight: number, scrollHeight: number): number {
  const max = scrollHeight - viewHeight;
  if (max <= 0) return 0;
  return Math.min(max, Math.max(0, focus / (1 + viewHeight / max)));
}
