/**
 * A terminal's scrollback as plain text for an agent to read (T3's terminal context): escape sequences gone, carriage
 * returns and backspaces applied the way the screen showed them (a progress bar keeps only its last state), and only
 * the last lines kept.
 */

// CSI (colors, cursor moves), OSC (titles, links), and the two-byte escapes.
const ESCAPES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\|\x1b[@-Z\\-_]|[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g;

/** One line as shown: `\r` goes back to its start and overwrites, `\b` steps back one character. */
function settleLine(raw: string): string {
  let line: string[] = [];
  let col = 0;
  for (const ch of raw) {
    if (ch === "\r") col = 0;
    else if (ch === "\b") col = Math.max(0, col - 1);
    else {
      line[col++] = ch;
    }
  }
  line = Array.from(line, (c) => c ?? " ");
  return line.join("").replace(/\s+$/, "");
}

export function terminalText(raw: string, maxLines = 400): { text: string; lines: number; cut: boolean } {
  // Backspaces have to be applied before the other control characters are dropped.
  const cleaned = raw.replace(/\r\n/g, "\n").replace(ESCAPES, (m) => (m === "\b" || m === "\r" ? m : ""));
  const all = cleaned.split("\n").map(settleLine);
  while (all.length && !all[all.length - 1]) all.pop();
  while (all.length && !all[0]) all.shift();
  const cut = all.length > maxLines;
  const kept = cut ? all.slice(-maxLines) : all;
  return { text: kept.join("\n"), lines: kept.length, cut };
}
