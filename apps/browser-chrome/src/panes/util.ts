/** Helpers shared by panes: pull our params off the Dockview panel props. */
import type { IDockviewPanelProps } from "dockview";
import type { SpaceId } from "@melon/types";

export interface PaneParams {
  spaceId?: SpaceId;
  path?: string;
  /** Initial directory for the Files pane (e.g. opened from an editor breadcrumb). */
  dir?: string;
  line?: number;
  url?: string;
  /** A command the terminal types, for the person to run (it can come from a link). */
  command?: string;
  /** The ticket of a command the terminal runs: one of Melon's own buttons left it with the Core. */
  run?: string;
  resourceId?: string;
  /** Stable terminal session id — keys the persisted scrollback so history is revived on reopen. */
  sid?: string;
  /** A notes v2 node id (`n_…`) to open. */
  note?: string;
  /** The Git tool: a repository other than the Space folder's (a path in or outside it). */
  repo?: string;
}

const MAX_PARAM_LEN = 8192;

/** A usable string param: a non-empty string of sane length, else undefined. */
const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.length > 0 && v.length <= MAX_PARAM_LEN ? v : undefined;

/**
 * Runtime-validate untrusted pane params (they come from persisted layouts and tab URLs, so any shape is
 * possible). Wrong-typed or oversized fields are dropped so panes fall back to their defaults instead of
 * crashing on e.g. `path.split` of a number.
 */
export function sanitizePaneParams(raw: unknown): PaneParams {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  const own = raw as Record<string, unknown>;
  // Own properties only: never read through the prototype chain.
  const r: Record<string, unknown> = {};
  for (const k of Object.keys(own)) r[k] = own[k];
  const out: PaneParams = {};
  const spaceId = str(r.spaceId);
  if (spaceId) out.spaceId = spaceId as SpaceId;
  for (const k of ["path", "dir", "url", "command", "resourceId", "repo"] as const) {
    const v = str(r[k]);
    if (v !== undefined) out[k] = v;
  }
  // `sid` keys a file name on disk (terminal scrollback): restrict to a safe charset.
  const sid = str(r.sid);
  if (sid && /^[A-Za-z0-9_-]{1,128}$/.test(sid)) out.sid = sid;
  const run = str(r.run);
  if (run && /^[A-Za-z0-9_-]{1,64}$/.test(run)) out.run = run;
  const note = str(r.note);
  if (note && /^[A-Za-z0-9_-]{1,128}$/.test(note)) out.note = note;
  if (typeof r.line === "number" && Number.isInteger(r.line) && r.line >= 1 && r.line <= 10_000_000) out.line = r.line;
  return out;
}

export function paneParams(props: IDockviewPanelProps): PaneParams {
  return sanitizePaneParams(props?.params);
}

// Map a file extension → Monaco language id. Values are real Monaco language ids (so highlighting
// activates); where Monaco has no dedicated language we pick the closest (e.g. vue/svelte → html,
// toml/env → ini). Keep this generous — an unknown extension falls through to filename + content checks.
const LANG_BY_EXT: Record<string, string> = {
  // JS/TS family (incl. the ESM/CJS variants the old map missed)
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  // data / config
  json: "json",
  jsonc: "json",
  json5: "json",
  geojson: "json",
  map: "json",
  yml: "yaml",
  yaml: "yaml",
  toml: "ini",
  ini: "ini",
  cfg: "ini",
  conf: "ini",
  env: "ini",
  properties: "ini",
  xml: "xml",
  svg: "xml",
  plist: "xml",
  xaml: "xml",
  xsd: "xml",
  xsl: "xml",
  csproj: "xml",
  resx: "xml",
  // web
  html: "html",
  htm: "html",
  xhtml: "html",
  vue: "html",
  svelte: "html",
  astro: "html",
  css: "css",
  scss: "scss",
  sass: "scss",
  less: "less",
  styl: "css",
  // markup / docs
  md: "markdown",
  markdown: "markdown",
  mdx: "markdown",
  mdc: "markdown",
  rst: "restructuredtext",
  tex: "latex",
  // systems / compiled
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hh: "cpp",
  hxx: "cpp",
  ino: "cpp",
  rs: "rust",
  go: "go",
  swift: "swift",
  zig: "zig",
  d: "d",
  nim: "nim",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  scala: "scala",
  sc: "scala",
  groovy: "groovy",
  gradle: "groovy",
  cs: "csharp",
  fs: "fsharp",
  fsx: "fsharp",
  vb: "vb",
  m: "objective-c",
  mm: "objective-c",
  // scripting
  py: "python",
  pyw: "python",
  pyi: "python",
  rb: "ruby",
  rake: "ruby",
  gemspec: "ruby",
  php: "php",
  pl: "perl",
  pm: "perl",
  lua: "lua",
  r: "r",
  jl: "julia",
  dart: "dart",
  ex: "elixir",
  exs: "elixir",
  erl: "erlang",
  clj: "clojure",
  cljs: "clojure",
  elm: "elm",
  hs: "haskell",
  ml: "ocaml",
  coffee: "coffeescript",
  // shells
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  fish: "shell",
  ksh: "shell",
  ps1: "powershell",
  psm1: "powershell",
  bat: "bat",
  cmd: "bat",
  // db / query / misc
  sql: "sql",
  graphql: "graphql",
  gql: "graphql",
  proto: "protobuf",
  sol: "sol",
  tf: "hcl",
  hcl: "hcl",
  dockerfile: "dockerfile",
  containerfile: "dockerfile",
  makefile: "makefile",
  cmake: "cmake",
  diff: "diff",
  patch: "diff",
  log: "plaintext",
  txt: "plaintext",
  csv: "plaintext",
  tsv: "plaintext",
};

// Map a full filename (lowercased basename) → language, for files with NO useful extension.
const LANG_BY_FILENAME: Record<string, string> = {
  dockerfile: "dockerfile",
  containerfile: "dockerfile",
  makefile: "makefile",
  gnumakefile: "makefile",
  "cmakelists.txt": "cmake",
  gemfile: "ruby",
  rakefile: "ruby",
  guardfile: "ruby",
  vagrantfile: "ruby",
  brewfile: "ruby",
  podfile: "ruby",
  ".gitignore": "ignore",
  ".dockerignore": "ignore",
  ".npmignore": "ignore",
  ".eslintignore": "ignore",
  ".gitattributes": "ignore",
  ".gitmodules": "ini",
  ".editorconfig": "ini",
  ".npmrc": "ini",
  ".yarnrc": "ini",
  ".env": "ini",
  ".babelrc": "json",
  ".prettierrc": "json",
  ".eslintrc": "json",
  "jsconfig.json": "json",
  ".bashrc": "shell",
  ".bash_profile": "shell",
  ".zshrc": "shell",
  ".zprofile": "shell",
  ".profile": "shell",
  ".bash_aliases": "shell",
  ".inputrc": "shell",
  procfile: "yaml",
};

const basename = (p: string): string => p.split(/[\\/]/).pop() || p;

/** Language id from a path: special filename → extension → "plaintext". */
export function languageForPath(path: string): string {
  const name = basename(path).toLowerCase();
  const byName = LANG_BY_FILENAME[name];
  if (byName) return byName;
  // `.env.local`, `.eslintrc.js` etc. — match a known prefix before the first extra dot.
  for (const [key, lang] of Object.entries(LANG_BY_FILENAME)) {
    if (key.startsWith(".") && name.startsWith(key + ".")) return lang;
  }
  const ext = name.includes(".") ? (name.split(".").pop() ?? "") : "";
  return LANG_BY_EXT[ext] ?? "plaintext";
}

/**
 * Best-effort language from FILE CONTENT — used when the filename gives no answer (extension-less or
 * unknown). Conservative: only strong signals (shebang, well-known opening markers). Returns null if
 * nothing matches so the caller can keep "plaintext".
 */
export function languageForContent(content: string): string | null {
  const head = content.slice(0, 4096);
  const firstLine = head.split("\n", 1)[0]?.trim() ?? "";

  // Shebang (`#!/usr/bin/env python3`, `#!/bin/bash`, …) — the strongest signal for script files.
  if (firstLine.startsWith("#!")) {
    const sb = firstLine.toLowerCase();
    if (/\b(bash|sh|zsh|ksh|dash)\b/.test(sb)) return "shell";
    if (/\bpython[0-9.]*\b/.test(sb)) return "python";
    if (/\bnode\b/.test(sb)) return "javascript";
    if (/\b(deno|bun)\b/.test(sb)) return "typescript";
    if (/\bruby\b/.test(sb)) return "ruby";
    if (/\bperl\b/.test(sb)) return "perl";
    if (/\bphp\b/.test(sb)) return "php";
    if (/\b(pwsh|powershell)\b/.test(sb)) return "powershell";
    if (/\b(lua|luajit)\b/.test(sb)) return "lua";
    if (/\bRscript\b/i.test(firstLine)) return "r";
    return "shell"; // unknown interpreter, but it IS a script
  }

  const t = head.trimStart();
  if (/^<\?php/i.test(t)) return "php";
  if (/^<\?xml/i.test(t)) return "xml";
  if (/^<!doctype html|^<html[\s>]/i.test(t)) return "html";
  if (/^---\r?\n/.test(t) && /:\s/.test(head)) return "yaml"; // front-matter / YAML doc
  if (/^%(YAML|TAG)/.test(t)) return "yaml";
  // JSON: starts with { or [ and parses.
  if (/^[[{]/.test(t)) {
    try {
      JSON.parse(content);
      return "json";
    } catch {
      /* not json */
    }
  }
  if (/^\s*(def |class |import |from \w+ import)/m.test(head) && /:\s*(\n|$)/.test(head)) return "python";
  return null;
}
