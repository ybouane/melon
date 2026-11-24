/**
 * Inline markdown in the composer stays as typed (the doc's text IS the markdown, so what is sent is exactly what was
 * written) and is styled by decorations. This finds the styled spans in one line of text: `code`, **bold** / __bold__,
 * *italic* / _italic_, ~~strike~~ and [links](url). Each span knows its delimiters, so the editor can hide them unless
 * the caret is inside the span, as T3's MarkdownSource mark shows markers only under the cursor.
 *
 * A pragmatic subset of CommonMark's rules: delimiters must hug non-space text, `_` doesn't fire inside words, and code
 * spans win over everything inside them.
 */
export type InlineKind = "code" | "bold" | "italic" | "strike" | "link";

export interface InlineSpan {
  kind: InlineKind;
  /** The whole span, delimiters included: [from, to). */
  from: number;
  to: number;
  /** The delimiter ranges (for a link: "[" and "](url)"). */
  open: [number, number];
  close: [number, number];
}

const isSpace = (c: string | undefined): boolean => c === undefined || /\s/.test(c);
const isWord = (c: string | undefined): boolean => c !== undefined && /[\p{L}\p{N}]/u.test(c);

function findCode(text: string, taken: boolean[]): InlineSpan[] {
  const out: InlineSpan[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] !== "`" || (i > 0 && text[i - 1] === "\\")) {
      i++;
      continue;
    }
    let n = 1;
    while (text[i + n] === "`") n++;
    const fence = "`".repeat(n);
    let j = text.indexOf(fence, i + n);
    // The closing run must be exactly as long.
    while (j >= 0 && text[j + n] === "`") j = text.indexOf(fence, j + n + 1);
    if (j < 0 || j === i + n) {
      i += n;
      continue;
    }
    out.push({ kind: "code", from: i, to: j + n, open: [i, i + n], close: [j, j + n] });
    for (let k = i; k < j + n; k++) taken[k] = true;
    i = j + n;
  }
  return out;
}

function findLinks(text: string, taken: boolean[]): InlineSpan[] {
  const out: InlineSpan[] = [];
  const re = /\[([^\]\n]+)\]\(([^)\s]+)\)/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const from = m.index;
    const to = from + m[0].length;
    if (taken[from] || (from > 0 && text[from - 1] === "!")) continue;
    const textEnd = from + 1 + m[1]!.length;
    out.push({ kind: "link", from, to, open: [from, from + 1], close: [textEnd, to] });
    // The url part is consumed; the label may still hold emphasis.
    for (let k = textEnd; k < to; k++) taken[k] = true;
    taken[from] = true;
  }
  return out;
}

function findDelimited(
  text: string,
  taken: boolean[],
  delim: string,
  kind: InlineKind,
  wordSafe: boolean,
): InlineSpan[] {
  const out: InlineSpan[] = [];
  const n = delim.length;
  let i = 0;
  while (i <= text.length - n) {
    if (text.startsWith(delim, i) && !taken[i] && !(i > 0 && text[i - 1] === "\\")) {
      const after = text[i + n];
      const before = text[i - 1];
      const opens = !isSpace(after) && after !== delim[0] && !(wordSafe && isWord(before));
      if (opens) {
        let j = i + n + 1;
        let found = -1;
        while (j <= text.length - n) {
          if (taken[j]) {
            j++;
            continue;
          }
          if (
            text.startsWith(delim, j) &&
            !isSpace(text[j - 1]) &&
            text[j + n] !== delim[0] &&
            !(wordSafe && isWord(text[j + n]))
          ) {
            found = j;
            break;
          }
          j++;
        }
        if (found > 0) {
          out.push({ kind, from: i, to: found + n, open: [i, i + n], close: [found, found + n] });
          for (let k = 0; k < n; k++) {
            taken[i + k] = true;
            taken[found + k] = true;
          }
          i = found + n;
          continue;
        }
      }
    }
    i++;
  }
  return out;
}

/** The styled spans in a line, sorted by start. */
export function inlineSpans(text: string): InlineSpan[] {
  const taken: boolean[] = new Array(text.length).fill(false);
  const spans = [...findCode(text, taken), ...findLinks(text, taken)];
  spans.push(...findDelimited(text, taken, "**", "bold", false));
  spans.push(...findDelimited(text, taken, "__", "bold", true));
  spans.push(...findDelimited(text, taken, "~~", "strike", false));
  spans.push(...findDelimited(text, taken, "*", "italic", false));
  spans.push(...findDelimited(text, taken, "_", "italic", true));
  return spans.sort((a, b) => a.from - b.from || b.to - a.to);
}

/** `@path` mentions typed as text (outside chips): styled like a chip. */
export function textMentions(text: string): Array<{ from: number; to: number }> {
  const out: Array<{ from: number; to: number }> = [];
  const re = /(^|\s)(@[\w./~-]*[\w/~-])/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const from = m.index + m[1]!.length;
    out.push({ from, to: from + m[2]!.length });
  }
  return out;
}
