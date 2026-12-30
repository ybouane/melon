/** Pure logic behind the Editor tool: colour conversion for the Monaco theme, breadcrumbs, labels, error sorting. */
import { crumbsFor, toSpacePath, type Crumb } from "./filesModel.js";
import { t, tn } from "@melon/i18n";

// ── Colours ──────────────────────────────────────────────────────────────────────────────────────────
export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

/** Parse a computed CSS colour. Browsers serialize tokens as `rgb()`/`rgba()`, and `color-mix()` as `color(srgb …)`. */
export function parseCssColor(input: string): Rgba | null {
  const s = input.trim().toLowerCase();
  if (s === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  const hex = /^#([0-9a-f]{3,8})$/.exec(s)?.[1];
  if (hex) {
    const full = hex.length <= 4 ? [...hex].map((c) => c + c).join("") : hex;
    if (full.length !== 6 && full.length !== 8) return null;
    const n = (i: number) => parseInt(full.slice(i, i + 2), 16);
    return { r: n(0), g: n(2), b: n(4), a: full.length === 8 ? n(6) / 255 : 1 };
  }
  const rgb = /^rgba?\(([^)]+)\)$/.exec(s)?.[1];
  if (rgb) {
    const p = rgb
      .split(/[\s,/]+/)
      .filter(Boolean)
      .map(Number);
    if (p.length < 3 || p.some(Number.isNaN)) return null;
    return { r: p[0]!, g: p[1]!, b: p[2]!, a: p[3] ?? 1 };
  }
  const srgb = /^color\(srgb\s+([^)]+)\)$/.exec(s)?.[1];
  if (srgb) {
    const p = srgb
      .split(/[\s/]+/)
      .filter(Boolean)
      .map(Number);
    if (p.length < 3 || p.some(Number.isNaN)) return null;
    return { r: p[0]! * 255, g: p[1]! * 255, b: p[2]! * 255, a: p[3] ?? 1 };
  }
  return null;
}

/** Monaco only accepts `#rrggbb` and `#rrggbbaa`. */
export function toMonacoHex({ r, g, b, a }: Rgba): string {
  const h = (v: number) =>
    Math.round(Math.min(255, Math.max(0, v)))
      .toString(16)
      .padStart(2, "0");
  const base = `#${h(r)}${h(g)}${h(b)}`;
  return a >= 1 ? base : `${base}${h(a * 255)}`;
}

// ── Breadcrumb ───────────────────────────────────────────────────────────────────────────────────────
/** Crumbs for a file: the Space's folder, each parent folder, then the file. A path inside the Space's folder (`root`,
 *  when known) is shown from that folder even when it was opened by its full path; one outside it from the top of the
 *  disk (or home). */
export function editorCrumbs(path: string, rootLabel: string, root?: string | null): Crumb[] {
  return crumbsFor(toSpacePath(path, root), rootLabel);
}

// ── Status footer ────────────────────────────────────────────────────────────────────────────────────
/** "12 selected", "3 lines, 40 selected", "2 cursors, 9 selected"; empty when there's nothing to say. */
export function selectionSummary(selections: { chars: number; lines: number }[]): string {
  if (selections.length === 0) return "";
  const chars = selections.reduce((n, s) => n + s.chars, 0);
  if (selections.length > 1) {
    const cursors = tn(selections.length, "{count} cursor", "{count} cursors");
    return chars > 0 ? `${cursors}, ${t("{chars} selected", { chars })}` : cursors;
  }
  const [only] = selections;
  if (!only || only.chars === 0) return "";
  return only.lines > 1 ? t("{lines} lines, {chars} selected", { lines: only.lines, chars: only.chars }) : t("{chars} selected", { chars: only.chars });
}

export function indentLabel(insertSpaces: boolean, size: number): string {
  return insertSpaces ? t("Spaces: {size}", { size }) : t("Tabs: {size}", { size });
}

const LANGUAGE_LABELS: Record<string, string> = {
  plaintext: t("Plain text"),
  typescript: "TypeScript",
  javascript: "JavaScript",
  json: "JSON",
  html: "HTML",
  css: "CSS",
  scss: "SCSS",
  less: "Less",
  markdown: "Markdown",
  python: "Python",
  rust: "Rust",
  go: "Go",
  c: "C",
  cpp: "C++",
  csharp: "C#",
  java: "Java",
  kotlin: "Kotlin",
  scala: "Scala",
  "objective-c": "Objective-C",
  swift: "Swift",
  ruby: "Ruby",
  php: "PHP",
  perl: "Perl",
  lua: "Lua",
  r: "R",
  dart: "Dart",
  elixir: "Elixir",
  shell: "Shell",
  powershell: "PowerShell",
  bat: "Batch",
  yaml: "YAML",
  ini: "INI",
  xml: "XML",
  sql: "SQL",
  graphql: "GraphQL",
  dockerfile: "Dockerfile",
  makefile: "Makefile",
  hcl: "HCL",
  diff: "Diff",
};
export const languageLabel = (id: string): string =>
  LANGUAGE_LABELS[id] ?? (id ? id[0]!.toUpperCase() + id.slice(1) : t("Plain text"));

/** Picker contents: matches on id or label, the current language always listed even if Monaco's list lacks it. */
export function filterLanguages(all: string[], current: string, query: string): string[] {
  const list = all.includes(current) ? all : [current, ...all];
  const q = query.trim().toLowerCase();
  if (!q) return list;
  return list.filter((id) => id.includes(q) || languageLabel(id).toLowerCase().includes(q));
}

// ── What is on disk ──────────────────────────────────────────────────────────────────────────────────
const BOM = "\uFEFF";
/** A file's text apart from its byte order mark, which the editor drops and a save has to put back. */
export function splitBom(content: string): { text: string; bom: string } {
  return content.startsWith(BOM) ? { text: content.slice(1), bom: BOM } : { text: content, bom: "" };
}

/** Whether saving `mine` would lose a change made on disk: not what was opened, what is being saved, or one the person
 *  chose to write over. */
export function changedBeneath(disk: string, saved: string, mine: string, keeping: string | null): boolean {
  return disk !== saved && disk !== mine && disk !== keeping;
}

// ── Errors ───────────────────────────────────────────────────────────────────────────────────────────
/** "Not found" as Node (ENOENT) and a remote `cat` ("No such file or directory") each put it. */
export const isNotFound = (msg: string): boolean => /ENOENT|no such file/i.test(msg);
export const isPermission = (msg: string): boolean => /EACCES|EPERM|EROFS|permission denied|read-only file/i.test(msg);
