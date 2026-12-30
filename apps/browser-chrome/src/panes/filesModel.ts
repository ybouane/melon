/**
 * Pure logic behind the Files tool: paths, sorting, the flattened tree, breadcrumb fitting, navigation history,
 * type-ahead, naming and display formatting. Nothing here touches the DOM or the Core, so it stays unit-tested.
 */
import type { FsEntry, GitFileState, SpaceId } from "@melon/types";
import type { MelonClient } from "@melon/client";
import { locale, ltr, t as tr } from "@melon/i18n";

// ── Paths ────────────────────────────────────────────────────────────────────────────────────────────
// Space-relative inside the Space's folder ("." is the folder itself); absolute ("/…") or home ("~/…") outside it.
// A Space's folder on a Windows host is `C:\…` (or `\\server\…`); elsewhere `\` is part of a name.
const separators = (p: string): RegExp => (/^([A-Za-z]:|\\\\)/.test(p) ? /[\\/]/ : /\//);
export const baseName = (p: string): string => p.split(separators(p)).filter(Boolean).pop() ?? p;
export const isAbsolutePath = (p: string): boolean =>
  p.startsWith("/") || p === "~" || p.startsWith("~/") || /^[A-Za-z]:\//.test(p);
export const parentOf = (p: string): string => {
  if (p === "/" || p === "~" || /^[A-Za-z]:\/$/.test(p)) return p;
  const i = p.lastIndexOf("/");
  if (i < 0) return ".";
  if (i === 0) return "/";
  if (i === 2 && /^[A-Za-z]:/.test(p)) return p.slice(0, 3); // a drive's top folder keeps its "/"
  return p.slice(0, i);
};
export const joinPath = (dir: string, name: string): string =>
  dir === "." || dir === "" ? name : dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
export const isInside = (p: string, dir: string): boolean =>
  dir === "." ? !isAbsolutePath(p) : dir === "/" ? p.startsWith("/") && p !== "/" : p.startsWith(`${dir}/`);

/** Name a path the way the Files tool does: relative when it's inside the Space's folder (`root`, absolute), as given
 *  otherwise. Without a known root the path stays as it is. */
export function toSpacePath(p: string, root: string | null | undefined): string {
  const r = root && forward(root).replace(/\/+$/, "");
  const abs = forward(p);
  if (!r || !isDiskPath(abs)) return p || ".";
  const clean = abs.length > 1 ? abs.replace(/\/+$/, "") : abs;
  if (clean === r) return ".";
  if (clean.startsWith(`${r}/`)) return clean.slice(r.length + 1);
  return /^[A-Za-z]:$/.test(clean) ? `${clean}/` : clean;
}
// A Windows path (`C:\…`, `\\server\…`) is compared and named with "/".
const forward = (p: string): string => (/^([A-Za-z]:|\\\\)/.test(p) ? p.replace(/\\/g, "/") : p);
const isDiskPath = (p: string): boolean => p.startsWith("/") || /^[A-Za-z]:\//.test(p);

/** The folder above the Space's own (absolute), or null at the top of the disk or without a known absolute root. */
export function aboveRoot(root: string | null | undefined): string | null {
  const r = root && forward(root).replace(/\/+$/, "");
  // A network share (`//server/share`) is its own top.
  if (!r || !isDiskPath(`${r}/`) || r.startsWith("//") || /^[A-Za-z]:$/.test(r)) return null;
  return parentOf(r) === r ? null : parentOf(r);
}

/**
 * What a typed destination asks for, from the folder `dir`: an absolute or `~` path as it is, anything else below (or
 * with "..", above) that folder. Quotes, a `file://` address and a terminal's `\ ` escapes are taken off. Null when
 * nothing was typed. `windows`: "\" separates folders too.
 */
export function resolveTyped(raw: string, dir: string, windows = false): string | null {
  let t = raw.trim().replace(/^(["'])(.*)\1$/, "$2");
  if (t.startsWith("file://")) {
    try {
      t = decodeURIComponent(new URL(t).pathname).replace(/^\/([A-Za-z]:)/, "$1");
    } catch {
      return null;
    }
  } else if (windows || /^[A-Za-z]:/.test(t)) t = t.replace(/\\/g, "/");
  else t = t.replace(/\\([ ()'"&])/g, "$1");
  if (!t) return null;
  if (/^[A-Za-z]:$/.test(t)) t += "/";
  const joined = isAbsolutePath(t) ? t : joinPath(dir, t);
  const head = /^(\/|~\/?|[A-Za-z]:\/)/.exec(joined)?.[0] ?? "";
  const out: string[] = [];
  for (const part of joined.slice(head.length).split("/")) {
    if (!part || part === ".") continue;
    // ".." above where a relative path starts stays, for the Core to follow.
    if (part === ".." && out.length && out[out.length - 1] !== "..") out.pop();
    else if (part !== ".." || head === "" || head.startsWith("~")) out.push(part);
  }
  const rest = out.join("/");
  if (head.startsWith("~")) return rest ? `~/${rest}` : "~";
  return head + rest || ".";
}

/** Tidy a typed destination: no leading "./" or trailing "/", empty means the root. */
export function cleanRelPath(raw: string): string {
  const t = raw
    .trim()
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "");
  return t || ".";
}

/** Rewrite paths under `from` to live under `to` (a folder was renamed or moved). */
export function remapPaths(paths: Iterable<string>, from: string, to: string): Set<string> {
  const out = new Set<string>();
  for (const p of paths) {
    if (p === from) out.add(to);
    else if (p.startsWith(`${from}/`)) out.add(to + p.slice(from.length));
    else out.add(p);
  }
  return out;
}

/** Drop paths whose ancestor is also listed, so a multi-delete or multi-move touches each subtree once. */
export function topLevelPaths(paths: string[]): string[] {
  const set = new Set(paths);
  return paths.filter((p) => {
    // A root ("/", "~", "C:/") is its own parent: stop there, or an absolute path never leaves the loop.
    for (let d = parentOf(p); ; ) {
      if (set.has(d)) return false;
      const up = parentOf(d);
      if (d === "." || up === d) break;
      d = up;
    }
    return true;
  });
}

/** May `path` be moved into `dest`? Not onto itself, not into its own subtree, not where it already is. */
export function canMoveInto(path: string, dest: string): boolean {
  if (path === dest || parentOf(path) === dest) return false;
  return !(dest !== "." && dest.startsWith(`${path}/`));
}

// ── Git ──────────────────────────────────────────────────────────────────────────────────────────────
const GIT_LETTER: Partial<Record<GitFileState, string>> = {
  modified: "M",
  staged: "M",
  added: "A",
  deleted: "D",
  renamed: "R",
  untracked: "U",
  conflicted: "C",
};
const GIT_LABEL: Partial<Record<GitFileState, string>> = {
  modified: tr("Date Modified"),
  staged: tr("Staged"),
  added: tr("Added"),
  deleted: tr("Deleted"),
  renamed: tr("Renamed"),
  untracked: tr("Untracked"),
  conflicted: tr("Conflicted"),
};
// Sort order: what needs attention first.
const GIT_RANK: Partial<Record<GitFileState, number>> = {
  conflicted: 0,
  deleted: 1,
  modified: 2,
  staged: 3,
  renamed: 4,
  added: 5,
  untracked: 6,
};
export const gitLetter = (s?: GitFileState): string => (s ? (GIT_LETTER[s] ?? "") : "");
export const gitLabel = (s?: GitFileState): string => (s ? (GIT_LABEL[s] ?? "") : "");

/** Every folder that has a changed file somewhere beneath it (a folder shows a dot, never a letter). */
export function dirtyFolders(changed: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const p of changed) {
    for (let d = parentOf(p); d !== "."; d = parentOf(d)) {
      if (out.has(d)) break;
      out.add(d);
    }
  }
  return out;
}

// ── Sorting ──────────────────────────────────────────────────────────────────────────────────────────
export type SortKey = "name" | "git" | "modified" | "size";
export interface SortSpec {
  key: SortKey;
  dir: "asc" | "desc";
}
const collator = new Intl.Collator(locale(), { numeric: true, sensitivity: "base" });

/** Folders always come first; entries missing the sorted field sink to the bottom whichever way it runs. */
export function sortEntries(
  entries: FsEntry[],
  sort: SortSpec,
  gitOf: (path: string) => GitFileState | undefined = () => undefined,
): FsEntry[] {
  const sign = sort.dir === "asc" ? 1 : -1;
  const value = (e: FsEntry): number | undefined => {
    if (sort.key === "size") return e.kind === "dir" ? undefined : e.size;
    if (sort.key === "modified") return e.mtime;
    if (sort.key === "git") {
      const st = gitOf(e.path);
      return st ? (GIT_RANK[st] ?? 9) : undefined;
    }
    return undefined;
  };
  return [...entries].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    if (sort.key === "name") return sign * collator.compare(a.name, b.name);
    const va = value(a);
    const vb = value(b);
    if (va === undefined && vb === undefined) return collator.compare(a.name, b.name);
    if (va === undefined) return 1;
    if (vb === undefined) return -1;
    return va === vb ? collator.compare(a.name, b.name) : sign * (va - vb);
  });
}

/** Clicking a column header: the same column flips direction; a new one starts in its natural direction. */
export function nextSort(cur: SortSpec, key: SortKey): SortSpec {
  if (cur.key === key) return { key, dir: cur.dir === "asc" ? "desc" : "asc" };
  return { key, dir: key === "modified" || key === "size" ? "desc" : "asc" };
}

// ── Tree ─────────────────────────────────────────────────────────────────────────────────────────────
export type TreeRow =
  { t: "entry"; key: string; entry: FsEntry; depth: number } | { t: "loading"; key: string; depth: number };

/** Flatten the loaded tree into visible rows, children right after their expanded parent. */
export function flattenTree(
  root: string,
  children: Record<string, FsEntry[] | undefined>,
  expanded: ReadonlySet<string>,
  order: (entries: FsEntry[]) => FsEntry[],
): TreeRow[] {
  const out: TreeRow[] = [];
  const walk = (dir: string, depth: number) => {
    for (const entry of order(children[dir] ?? [])) {
      out.push({ t: "entry", key: entry.path, entry, depth });
      if (entry.kind !== "dir" || !expanded.has(entry.path)) continue;
      if (children[entry.path]) walk(entry.path, depth + 1);
      else out.push({ t: "loading", key: `${entry.path}/\0loading`, depth: depth + 1 });
    }
  };
  walk(root, 0);
  return out;
}

// ── Selection and keyboard ───────────────────────────────────────────────────────────────────────────
/** Inclusive slice between two paths in list order (shift-selection); falls back to just `to`. */
export function rangeBetween(paths: string[], from: string, to: string): string[] {
  const a = paths.indexOf(from);
  const b = paths.indexOf(to);
  if (a < 0 || b < 0) return [to];
  return paths.slice(Math.min(a, b), Math.max(a, b) + 1);
}

/** Finder-style type-ahead: the next name starting with `buffer`, wrapping. A single letter steps past the
 *  current row so repeated presses cycle; a longer buffer keeps the current row if it still matches. */
export function typeAheadMatch(
  rows: { path: string; name: string }[],
  buffer: string,
  current: string | null,
): string | null {
  if (!buffer || rows.length === 0) return null;
  const q = buffer.toLowerCase();
  const cur = current ? rows.findIndex((r) => r.path === current) : -1;
  const start = cur < 0 ? 0 : q.length === 1 ? cur + 1 : cur;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[(start + i) % rows.length]!;
    if (r.name.toLowerCase().startsWith(q)) return r.path;
  }
  return null;
}

/** Number of columns a CSS grid is laying out, from its computed `grid-template-columns`. */
export const gridColumnCount = (template: string): number => Math.max(1, template.trim().split(/\s+/).length);

// ── Breadcrumb ───────────────────────────────────────────────────────────────────────────────────────
export interface Crumb {
  path: string;
  label: string;
}
export function crumbsFor(dir: string, rootLabel: string): Crumb[] {
  // Outside the Space's folder: from the top of the disk (or home), each folder down.
  if (dir.startsWith("/")) {
    const parts = dir.split("/").filter(Boolean);
    return [{ path: "/", label: "/" }, ...parts.map((label, i) => ({ path: "/" + parts.slice(0, i + 1).join("/"), label }))];
  }
  if (dir === "~" || dir.startsWith("~/")) {
    const parts = dir.slice(1).split("/").filter(Boolean);
    return [{ path: "~", label: "~" }, ...parts.map((label, i) => ({ path: "~/" + parts.slice(0, i + 1).join("/"), label }))];
  }
  if (/^[A-Za-z]:\//.test(dir)) {
    const [drive = "", ...parts] = dir.split("/").filter(Boolean);
    return [
      { path: `${drive}/`, label: drive },
      ...parts.map((label, i) => ({ path: `${drive}/${parts.slice(0, i + 1).join("/")}`, label })),
    ];
  }
  const out: Crumb[] = [{ path: ".", label: rootLabel }];
  if (dir === "." || dir === "") return out;
  const parts = dir.split("/").filter(Boolean);
  parts.forEach((label, i) => out.push({ path: parts.slice(0, i + 1).join("/"), label }));
  return out;
}

export interface CrumbFit {
  head: number[];
  hidden: number[];
  tail: number[];
}
/**
 * Which breadcrumb segments fit in `avail` px, truncating the MIDDLE: the root and the current folder always stay,
 * then parents are restored nearest-first while there is room. `moreWidth` is the "…" button's cost.
 */
export function fitCrumbs(widths: number[], avail: number, moreWidth = 28): CrumbFit {
  const n = widths.length;
  const all = (from: number, to: number) => Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i);
  if (n <= 2 || widths.reduce((a, b) => a + b, 0) <= avail) return { head: all(0, n), hidden: [], tail: [] };
  let used = widths[0]! + widths[n - 1]! + moreWidth;
  let first = n - 1;
  while (first > 1 && used + widths[first - 1]! <= avail) {
    used += widths[first - 1]!;
    first--;
  }
  return { head: [0], hidden: all(1, first), tail: all(first, n) };
}

// ── Navigation history ───────────────────────────────────────────────────────────────────────────────
export interface NavHistory {
  stack: string[];
  index: number;
}
export const navInit = (dir: string): NavHistory => ({ stack: [dir], index: 0 });
export const navCurrent = (h: NavHistory): string => h.stack[h.index] ?? ".";
export const canGoBack = (h: NavHistory): boolean => h.index > 0;
export const canGoForward = (h: NavHistory): boolean => h.index < h.stack.length - 1;
/** Going somewhere new drops the forward history; re-entering the current folder is not a new step. */
export function navPush(h: NavHistory, dir: string): NavHistory {
  if (navCurrent(h) === dir) return h;
  return { stack: [...h.stack.slice(0, h.index + 1), dir], index: h.index + 1 };
}
export const navBack = (h: NavHistory): NavHistory => (canGoBack(h) ? { ...h, index: h.index - 1 } : h);
export const navForward = (h: NavHistory): NavHistory => (canGoForward(h) ? { ...h, index: h.index + 1 } : h);

// ── Names ────────────────────────────────────────────────────────────────────────────────────────────
/** End of the stem to preselect when renaming: before the last dot, or everything for dotfiles and no-extension names. */
export function stemEnd(name: string): number {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? dot : name.length;
}

/** First free "name copy.ext", "name copy 2.ext", … among `taken`. */
export function duplicateName(name: string, taken: ReadonlySet<string>): string {
  const end = stemEnd(name);
  const stem = name.slice(0, end);
  const ext = name.slice(end);
  let candidate = `${stem} copy${ext}`;
  for (let i = 2; taken.has(candidate); i++) candidate = `${stem} copy ${i}${ext}`;
  return candidate;
}

/** A human reason a name can't be used, or null. `allowNested` is for "New File", which accepts "a/b.txt". */
export function nameProblem(name: string, allowNested = false): string | null {
  const nm = name.trim();
  if (!nm) return tr("A name is required.");
  if (nm === "." || nm === "..") return tr("“{nm}” can't be used as a name.", { nm });
  if (!allowNested && nm.includes("/")) return "A name can't contain “/”.";
  if (nm.split("/").includes("..")) return "A name can't contain “..”.";
  return null;
}

// ── File families (icon + tint) ──────────────────────────────────────────────────────────────────────
export type Family = "folder" | "code" | "doc" | "data" | "image" | "media" | "archive" | "file";
const FAMILY_EXT: Record<Exclude<Family, "folder" | "file">, string> = {
  code: "ts tsx mts cts js jsx mjs cjs py pyi rs go c cc cpp cxx h hh hpp mm m java kt kts rb php swift cs sh bash zsh fish lua r dart ex exs erl hs ml scala clj vue svelte astro html htm css scss sass less sql graphql gql proto",
  doc: "md markdown mdx txt rtf rst tex pdf doc docx pages log",
  data: "json jsonc json5 yaml yml toml xml plist ini cfg conf env lock csv tsv",
  image: "png jpg jpeg gif webp svg heic bmp ico avif apng tiff",
  media: "mp4 mov webm m4v mkv ogv mp3 wav ogg m4a flac aac opus",
  archive: "zip tar gz tgz bz2 xz 7z rar dmg pkg iso jar",
};
const EXT_FAMILY = new Map<string, Family>();
for (const [family, exts] of Object.entries(FAMILY_EXT)) {
  for (const ext of exts.split(" ")) EXT_FAMILY.set(ext, family as Family);
}
export function extension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}
export function familyOf(e: { name: string; kind: string }): Family {
  if (e.kind === "dir") return "folder";
  return EXT_FAMILY.get(extension(e.name)) ?? "file";
}

const FAMILY_LABEL: Record<Family, string> = {
  folder: tr("Folder"),
  code: tr("Source code"),
  doc: tr("Document"),
  data: tr("Data"),
  image: tr("Image"),
  media: tr("Media"),
  archive: tr("Archive"),
  file: tr("File"),
};
/** "PNG image"-style kind line for metadata panels. */
export function kindLabel(e: { name: string; kind: string }): string {
  const fam = familyOf(e);
  const ext = extension(e.name);
  if (fam === "folder" || !ext) return FAMILY_LABEL[fam];
  return `${ext.toUpperCase()} ${FAMILY_LABEL[fam].toLowerCase()}`;
}

// ── Display ──────────────────────────────────────────────────────────────────────────────────────────
export function formatBytes(n?: number): string {
  return n == null ? "" : ltr(bytes(n));
}
const bytes = (n: number): string => {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
};

export function formatModified(ms: number | undefined, now: number = Date.now()): string {
  if (ms == null || !Number.isFinite(ms)) return "";
  const diff = now - ms;
  if (diff >= 0 && diff < 60_000) return tr("Just now");
  if (diff >= 0 && diff < 3_600_000) return tr("{value} min ago", { value: Math.floor(diff / 60_000) });
  const d = new Date(ms);
  const today = new Date(now);
  const time = d.toLocaleTimeString(locale(), { hour: "numeric", minute: "2-digit" });
  const dayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  if (ms >= dayStart && ms < dayStart + 86_400_000) return tr("Today, {time}", { time });
  if (ms >= dayStart - 86_400_000 && ms < dayStart) return tr("Yesterday, {time}", { time });
  const opts: Intl.DateTimeFormatOptions =
    d.getFullYear() === today.getFullYear()
      ? { month: "short", day: "numeric" }
      : { month: "short", day: "numeric", year: "numeric" };
  return d.toLocaleDateString(locale(), opts);
}

/** Strip the "Error:" noise RPC failures carry, leaving a sentence to show the user. */
export function errorText(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  return raw.replace(/^(\w*Error:\s*)+/, "").trim() || tr("Something went wrong.");
}

export interface TextPart {
  text: string;
  hit: boolean;
}
/** Split `text` around what `query` matched: an exact substring if there is one, else the fuzzy subsequence
 *  (the Core's file search is fuzzy, so "fpn" must still light up "F…P…n"). No match returns the text as is. */
export function highlightParts(text: string, query: string, fuzzy = true): TextPart[] {
  const q = query.trim().toLowerCase();
  const plain = [{ text, hit: false }];
  if (!q || !text) return plain;
  const lower = text.toLowerCase();
  const at = lower.indexOf(q);
  if (at >= 0) {
    const parts = [
      { text: text.slice(0, at), hit: false },
      { text: text.slice(at, at + q.length), hit: true },
      { text: text.slice(at + q.length), hit: false },
    ];
    return parts.filter((p) => p.text);
  }
  if (!fuzzy) return plain;
  const hits = new Set<number>();
  let from = 0;
  for (const ch of q) {
    if (ch === " " || ch === "/") continue;
    const i = lower.indexOf(ch, from);
    if (i < 0) return plain;
    hits.add(i);
    from = i + 1;
  }
  const out: TextPart[] = [];
  for (let i = 0; i < text.length; i++) {
    const hit = hits.has(i);
    const last = out[out.length - 1];
    if (last && last.hit === hit) last.text += text[i];
    else out.push({ text: text[i]!, hit });
  }
  return out;
}

// ── Preferences (localStorage can be unavailable; the defaults always work) ──────────────────────────
export interface FilesPrefs {
  view: "list" | "grid";
  sort: SortSpec;
  quickLook: boolean;
  quickLookWidth: number;
}
export const QUICKLOOK_MIN = 240;
export const QUICKLOOK_MAX = 640;
export const DEFAULT_PREFS: FilesPrefs = {
  view: "list",
  sort: { key: "name", dir: "asc" },
  quickLook: false,
  quickLookWidth: 320,
};
const PREFS_KEY = "melon.files.prefs";
const SORT_KEYS: SortKey[] = ["name", "git", "modified", "size"];

export const clampQuickLook = (w: number): number =>
  Math.round(Math.min(QUICKLOOK_MAX, Math.max(QUICKLOOK_MIN, Number.isFinite(w) ? w : DEFAULT_PREFS.quickLookWidth)));

/** Coerce whatever was stored (older shapes, hand edits) into valid prefs. */
export function sanitizePrefs(raw: unknown): FilesPrefs {
  if (raw === null || typeof raw !== "object") return DEFAULT_PREFS;
  const r = raw as Record<string, unknown>;
  const s = (r.sort ?? {}) as Record<string, unknown>;
  return {
    view: r.view === "grid" ? "grid" : "list",
    sort: {
      key: SORT_KEYS.includes(s.key as SortKey) ? (s.key as SortKey) : "name",
      dir: s.dir === "desc" ? "desc" : "asc",
    },
    quickLook: r.quickLook === true,
    quickLookWidth: clampQuickLook(typeof r.quickLookWidth === "number" ? r.quickLookWidth : NaN),
  };
}
export function loadPrefs(): FilesPrefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    return raw ? sanitizePrefs(JSON.parse(raw)) : DEFAULT_PREFS;
  } catch {
    return DEFAULT_PREFS;
  }
}
export function savePrefs(p: FilesPrefs): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(p));
  } catch {
    /* storage can be unavailable; prefs then last for this session */
  }
}

// ── fs.stat ──────────────────────────────────────────────────────────────────────────────────────────
export interface FsStat {
  exists: boolean;
  kind?: "file" | "dir";
  size?: number;
  mtime?: number;
  writable?: boolean;
}
/** `fs.stat`, resolving null if it failed or the Core predates it, so every caller degrades instead of erroring.
 *  The cast keeps this compiling against a not-yet-rebuilt @melon/rpc-protocol dist. */
export async function fsStat(client: MelonClient, spaceId: string, path: string): Promise<FsStat | null> {
  try {
    const call = client.call as unknown as (m: string, p: unknown) => Promise<FsStat>;
    return await call.call(client, "fs.stat", { spaceId, path });
  } catch {
    return null;
  }
}

/** Bytes per `fs.readRange` call: under the Core's 4 MB cap, and far under what one message may carry. */
export const READ_CHUNK = 4 * 1024 * 1024;

export const fromBase64 = (b64: string): Uint8Array<ArrayBuffer> => {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

/**
 * A whole file, any size, as a Blob: read in `READ_CHUNK` pieces (`fs.readRange`), so a large one never has to fit in
 * one message (a Space on a server caps those). `head` is the first piece's base64, for sniffing the type. `limit`
 * stops after that many bytes (a type check needs only the start). `onProgress` gets the bytes read and the total.
 */
export async function readFileBlob(
  client: MelonClient,
  spaceId: string,
  path: string,
  o: { mime?: string; limit?: number; onProgress?: (done: number, total: number) => void; signal?: { aborted: boolean } } = {},
): Promise<{ blob: Blob; size: number; head: string }> {
  // Each piece becomes a Blob at once: the bytes leave the page's memory as they arrive (big ones go to disk).
  const parts: Blob[] = [];
  let offset = 0;
  let size = Infinity;
  let head = "";
  while (offset < size && offset < (o.limit ?? Infinity)) {
    if (o.signal?.aborted) throw new Error("cancelled");
    const length = Math.min(READ_CHUNK, (o.limit ?? Infinity) - offset);
    const r = await client.call("fs.readRange", { spaceId: spaceId as SpaceId, path, offset, length });
    size = r.size;
    if (!head) head = r.dataBase64;
    const bytes = fromBase64(r.dataBase64);
    if (!bytes.length) break;
    parts.push(new Blob([bytes]));
    offset += bytes.length;
    o.onProgress?.(offset, size);
  }
  return { blob: new Blob(parts, o.mime ? { type: o.mime } : undefined), size: Number.isFinite(size) ? size : offset, head };
}

/** Save a Blob to this machine under `name` (the browser's download). */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** A Files/Editor path ("." = the Space's folder, relative inside it, absolute outside) as a full path on its machine. */
export function absolutePath(p: string, rootPath: string | null): string {
  if (p === "." || p === "") return rootPath ?? ".";
  if (isAbsolutePath(p) || p.startsWith("~")) return p;
  return rootPath ? `${rootPath.replace(/\/+$/, "")}/${p}` : p;
}
/** The same path relative to the Space's folder ("." for the folder itself); a path outside it stays as it is. */
export function relativePath(p: string, rootPath: string | null): string {
  if (p === "" || p === ".") return ".";
  return isDiskPath(forward(p)) && rootPath ? toSpacePath(p, rootPath) : p;
}
/** Copy paths, one per line. */
export function copyPaths(paths: string[]): void {
  void navigator.clipboard.writeText(paths.join("\n")).catch(() => {});
}

/** The Files tab's title for `dir`: the folder's path from the Space's folder (`atlas/src/components`), its last
 *  folders only when that's long (`…/src/components`); outside the Space, its own path the same way. */
export function filesTitle(dir: string, rootLabel: string): string {
  const full = dir === "." || dir === "" ? rootLabel : /^([/~]|[A-Za-z]:|\\\\)/.test(dir) ? dir : `${rootLabel}/${dir}`;
  if (full.length <= 32) return full;
  const parts = full.split(separators(full)).filter(Boolean);
  const tail = parts.slice(-2).join("/");
  return tail.length <= 40 ? `…/${tail}` : `…/${parts[parts.length - 1]}`;
}

/** Files to offer for a missing `path`: same name first (another folder), then the same name with another extension. */
export function sameNameSuggestions(missing: string, found: string[], max = 8): string[] {
  const name = baseName(missing).toLowerCase();
  const stem = name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : name;
  const norm = (p: string) => p.replace(/^\.\//, "");
  const self = norm(missing);
  const exact: string[] = [];
  const near: string[] = [];
  for (const p of found) {
    if (norm(p) === self) continue;
    const b = baseName(p).toLowerCase();
    if (b === name) exact.push(p);
    else if (stem && (b.startsWith(`${stem}.`) || b === stem)) near.push(p);
  }
  return [...exact, ...near].slice(0, max);
}

/** Folders to offer for a missing folder `missing`: any folder of that name among `files`' parents (closest first). */
export function sameNameFolders(missing: string, files: string[], max = 8): string[] {
  const name = baseName(missing).toLowerCase();
  const self = missing.replace(/^\.\//, "").replace(/\/+$/, "");
  const out = new Set<string>();
  for (const f of files) {
    const parts = f.split("/");
    for (let i = 0; i < parts.length - 1; i++) {
      if (parts[i]!.toLowerCase() !== name) continue;
      const dir = parts.slice(0, i + 1).join("/");
      if (dir !== self) out.add(dir);
    }
  }
  return [...out].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b)).slice(0, max);
}
