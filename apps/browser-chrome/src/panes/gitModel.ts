/** Pure logic behind the Git tool: grouping, diff layout, word highlights and small formatters. */
import type { GitBranch, GitDiffHunk, GitFileDiff, GitFileStatus } from "@melon/types";
import { locale, t as tr } from "@melon/i18n";

export type GitGroup = "conflict" | "staged" | "unstaged";
export type StatusTone = "modified" | "added" | "deleted" | "renamed" | "conflict";

export interface GitRow {
  key: string;
  group: GitGroup;
  path: string;
  state: GitFileStatus["index"];
}

export const rowKey = (group: GitGroup, path: string): string => `${group}:${path}`;

/** Split `git status` into the three lists. A file with both staged and unstaged edits appears in both. */
export function groupFiles(files: GitFileStatus[]): Record<GitGroup, GitRow[]> {
  const out: Record<GitGroup, GitRow[]> = { conflict: [], staged: [], unstaged: [] };
  const row = (group: GitGroup, f: GitFileStatus, state: GitFileStatus["index"]): GitRow => ({
    key: rowKey(group, f.path),
    group,
    path: f.path,
    state,
  });
  for (const f of files) {
    const bothSides = f.index === f.worktree && (f.index === "added" || f.index === "deleted");
    if (f.index === "conflicted" || f.worktree === "conflicted" || bothSides) {
      out.conflict.push(row("conflict", f, "conflicted"));
      continue;
    }
    if (f.index !== "clean" && f.index !== "untracked" && f.index !== "ignored")
      out.staged.push(row("staged", f, f.index));
    if (f.worktree !== "clean" && f.worktree !== "ignored") out.unstaged.push(row("unstaged", f, f.worktree));
  }
  return out;
}

export function statusMeta(state: string): { letter: string; tone: StatusTone; label: string } {
  switch (state) {
    case "added":
      return { letter: "A", tone: "added", label: tr("Added") };
    case "untracked":
      return { letter: "U", tone: "added", label: tr("Untracked") };
    case "deleted":
      return { letter: "D", tone: "deleted", label: tr("Deleted") };
    case "renamed":
      return { letter: "R", tone: "renamed", label: tr("Renamed") };
    case "conflicted":
      return { letter: "C", tone: "conflict", label: tr("Conflict") };
    default:
      return { letter: "M", tone: "modified", label: tr("Modified") };
  }
}

/** Filename + dim directory. `dir/` (an untracked folder) names the folder. */
export function splitPath(path: string): { name: string; dir: string; isDir: boolean } {
  const isDir = path.endsWith("/");
  const clean = isDir ? path.slice(0, -1) : path;
  const cut = clean.lastIndexOf("/");
  return cut < 0 ? { name: clean, dir: "", isDir } : { name: clean.slice(cut + 1), dir: clean.slice(0, cut), isDir };
}

/** The row that takes over when `key` leaves the list: the next one, else the previous. */
export function neighborKey(keys: string[], key: string): string | null {
  const i = keys.indexOf(key);
  if (i < 0) return null;
  return keys[i + 1] ?? keys[i - 1] ?? null;
}

// ── Diff layout ─────────────────────────────────────────────────────────────────────────────────────────

export type HighlightRange = [start: number, end: number];

export interface DiffRow {
  kind: "add" | "del" | "context";
  content: string;
  oldNo?: number;
  newNo?: number;
  /** The changed middle of a modified line, when it pairs up with its counterpart. */
  hl?: HighlightRange;
}

const TOKEN = /[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu;

/**
 * Word-level highlight for a modified line: trim the common leading and trailing tokens and mark what's left.
 * Returns nulls when nothing useful remains: the lines are equal or share too little to be the same line edited.
 */
export function wordDiff(a: string, b: string): { a: HighlightRange | null; b: HighlightRange | null } {
  const none = { a: null, b: null };
  if (a === b) return none;
  const ta = a.match(TOKEN) ?? [];
  const tb = b.match(TOKEN) ?? [];
  let pre = 0;
  while (pre < ta.length && pre < tb.length && ta[pre] === tb[pre]) pre++;
  let suf = 0;
  while (suf < ta.length - pre && suf < tb.length - pre && ta[ta.length - 1 - suf] === tb[tb.length - 1 - suf]) suf++;
  const len = (t: string[]): number => t.join("").length;
  const start = len(ta.slice(0, pre));
  const tail = len(ta.slice(ta.length - suf));
  const shared = start + tail;
  if (shared === 0 || shared < Math.max(a.length, b.length) * 0.3) return none;
  const range = (s: string): HighlightRange | null => (s.length - tail > start ? [start, s.length - tail] : null);
  return { a: range(a), b: range(b) };
}

/** Number a hunk's lines and attach word highlights to paired del/add runs. */
export function hunkRows(hunk: GitDiffHunk): DiffRow[] {
  let oldNo = hunk.oldStart;
  let newNo = hunk.newStart;
  const rows: DiffRow[] = hunk.lines.map((l) => {
    if (l.kind === "add") return { kind: "add", content: l.content, newNo: newNo++ };
    if (l.kind === "del") return { kind: "del", content: l.content, oldNo: oldNo++ };
    return { kind: "context", content: l.content, oldNo: oldNo++, newNo: newNo++ };
  });
  for (let i = 0; i < rows.length;) {
    if (rows[i]!.kind !== "del") {
      i++;
      continue;
    }
    let d = i;
    while (rows[d]?.kind === "del") d++;
    let e = d;
    while (rows[e]?.kind === "add") e++;
    for (let k = 0; k < Math.min(d - i, e - d); k++) {
      const del = rows[i + k]!;
      const add = rows[d + k]!;
      const w = wordDiff(del.content, add.content);
      if (w.a) del.hl = w.a;
      if (w.b) add.hl = w.b;
    }
    i = e;
  }
  return rows;
}

/** Aligned old/new rows for the side-by-side view: context pairs up, del/add runs are zipped left and right. */
export function splitRows(rows: DiffRow[]): { l?: DiffRow; r?: DiffRow }[] {
  const out: { l?: DiffRow; r?: DiffRow }[] = [];
  let del: DiffRow[] = [];
  let add: DiffRow[] = [];
  const flush = (): void => {
    const n = Math.max(del.length, add.length);
    for (let i = 0; i < n; i++) out.push({ l: del[i], r: add[i] });
    del = [];
    add = [];
  };
  for (const row of rows) {
    if (row.kind === "del") del.push(row);
    else if (row.kind === "add") add.push(row);
    else {
      flush();
      out.push({ l: row, r: row });
    }
  }
  flush();
  return out;
}

export function diffStats(file: GitFileDiff): { add: number; del: number; lines: number; chars: number } {
  let add = 0;
  let del = 0;
  let lines = 0;
  let chars = 0;
  for (const h of file.hunks) {
    for (const l of h.lines) {
      lines++;
      chars += l.content.length;
      if (l.kind === "add") add++;
      else if (l.kind === "del") del++;
    }
  }
  return { add, del, lines, chars };
}

/** Past this a diff asks before rendering: long files and huge single lines (minified bundles) both stall a tab. */
export function isTooLarge(file: GitFileDiff): boolean {
  const s = diffStats(file);
  return s.lines > 4000 || s.chars > 400_000;
}

/** Git decides binary by NUL bytes; an untracked file can still decode to replacement characters. */
export function looksBinary(file: GitFileDiff): boolean {
  return file.binary || file.hunks.some((h) => h.lines.some((l) => l.content.includes("�")));
}

/** `@@ -1,2 +3,4 @@ function foo()` splits into the range and the enclosing-scope hint. */
export function hunkTitle(header: string): { range: string; section: string } {
  const m = /^(@@ .*? @@)\s?(.*)$/.exec(header);
  return m ? { range: m[1]!, section: m[2] ?? "" } : { range: header, section: "" };
}

/** Line a file should open at: the first changed line on the new side. */
export function firstChangedLine(file: GitFileDiff): number | undefined {
  for (const h of file.hunks) {
    const hit = hunkRows(h).find((r) => r.kind === "add");
    if (hit?.newNo) return hit.newNo;
  }
  return file.hunks[0]?.newStart || undefined;
}

// ── Small formatters ────────────────────────────────────────────────────────────────────────────────────

export function relativeTime(ms: number, now = Date.now()): string {
  if (!Number.isFinite(ms)) return "";
  const s = Math.round((now - ms) / 1000);
  if (s < 60) return tr("just now");
  const m = Math.round(s / 60);
  if (m < 60) return tr("{m} min ago", { m });
  const h = Math.round(m / 60);
  if (h < 24) return tr("{h} hr ago", { h });
  const d = Math.round(h / 24);
  if (d === 1) return tr("yesterday");
  if (d < 30) return tr("{d} days ago", { d });
  const date = new Date(ms);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString(locale(), {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}

/** The subject (first line) length hint: quiet until 50, a warning past 72. */
export function subjectHint(message: string): { length: number; tone: "none" | "ok" | "over" } {
  const length = (message.split("\n")[0] ?? "").trim().length;
  return { length, tone: length > 72 ? "over" : length > 50 ? "ok" : "none" };
}

export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/^Error:\s*/, "");
export const isNotRepo = (msg: string): boolean => /not a git repository/i.test(msg);
export const isNoFolder = (msg: string): boolean => /has no folder/i.test(msg);

/** Branches matching a query, current first. */
export function filterBranches(branches: GitBranch[], query: string): GitBranch[] {
  const q = query.trim().toLowerCase();
  const hits = q ? branches.filter((b) => b.name.toLowerCase().includes(q)) : branches;
  return [...hits].sort((a, b) => Number(b.current) - Number(a.current));
}

/** The branch name a query would create, or null when it's empty or already exists. */
export function newBranchName(branches: GitBranch[], query: string): string | null {
  const name = query.trim().replace(/\s+/g, "-");
  return !name || branches.some((b) => b.name === name) ? null : name;
}

export const COLUMN_DEFAULT = 320;

/** Keep both columns usable: the list between 240px and whatever leaves the diff 320px. */
export function clampColumn(width: number, paneWidth: number): number {
  return Math.round(Math.max(240, Math.min(width, Math.max(240, paneWidth - 320))));
}

/**
 * A unified diff as text (an agent turn's checkpoint diff) parsed into the viewer's files. Hunk line counts decide where
 * a hunk ends, so a removed line that starts with `--` or `++` is never read as a file header.
 */
export function parsePatch(patch: string): GitFileDiff[] {
  const files: GitFileDiff[] = [];
  let cur: GitFileDiff | null = null;
  let hunk: GitFileDiff["hunks"][number] | null = null;
  let oldLeft = 0;
  let newLeft = 0;
  const strip = (p: string): string => p.replace(/^"|"$/g, "").replace(/^[ab]\//, "");
  for (const line of patch.split("\n")) {
    if (hunk && (oldLeft > 0 || newLeft > 0)) {
      if (line.startsWith("+")) {
        hunk.lines.push({ kind: "add", content: line.slice(1) });
        newLeft--;
      } else if (line.startsWith("-")) {
        hunk.lines.push({ kind: "del", content: line.slice(1) });
        oldLeft--;
      } else if (!line.startsWith("\\")) {
        hunk.lines.push({ kind: "context", content: line.slice(1) });
        oldLeft--;
        newLeft--;
      }
      continue;
    }
    const head = /^diff --git (?:"?a\/.*?"?) ("?b\/.*"?)$/.exec(line);
    if (head) {
      cur = { path: strip(head[1]!), hunks: [], binary: false };
      hunk = null;
      files.push(cur);
    } else if (!cur) continue;
    else if (line.startsWith("rename from ")) cur.oldPath = line.slice(12);
    else if (line.startsWith("--- ") && line.slice(4) !== "/dev/null" && strip(line.slice(4)) !== cur.path)
      cur.oldPath ??= strip(line.slice(4));
    else if (line.startsWith("+++ ") && line.slice(4) !== "/dev/null") cur.path = strip(line.slice(4));
    else if (line.startsWith("Binary files") || line.startsWith("GIT binary patch")) cur.binary = true;
    else if (line.startsWith("@@")) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!m) continue;
      hunk = {
        header: line,
        oldStart: Number(m[1]),
        oldLines: m[2] != null ? Number(m[2]) : 1,
        newStart: Number(m[3]),
        newLines: m[4] != null ? Number(m[4]) : 1,
        lines: [],
      };
      oldLeft = hunk.oldLines;
      newLeft = hunk.newLines;
      cur.hunks.push(hunk);
    }
  }
  return files;
}
