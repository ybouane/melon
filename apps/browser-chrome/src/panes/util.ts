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
  command?: string;
  resourceId?: string;
  /** Stable terminal session id — keys the persisted scrollback so history is revived on reopen. */
  sid?: string;
}

export function paneParams(props: IDockviewPanelProps): PaneParams {
  return (props.params ?? {}) as PaneParams;
}

// Map a file extension → Monaco language id. Values are real Monaco language ids (so highlighting
// activates); where Monaco has no dedicated language we pick the closest (e.g. vue/svelte → html,
// toml/env → ini). Keep this generous — an unknown extension falls through to filename + content checks.
const LANG_BY_EXT: Record<string, string> = {
  // JS/TS family (incl. the ESM/CJS variants the old map missed)
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  // data / config
  json: "json", jsonc: "json", json5: "json", geojson: "json", map: "json",
  yml: "yaml", yaml: "yaml", toml: "ini", ini: "ini", cfg: "ini", conf: "ini", env: "ini", properties: "ini",
  xml: "xml", svg: "xml", plist: "xml", xaml: "xml", xsd: "xml", xsl: "xml", csproj: "xml", resx: "xml",
  // web
  html: "html", htm: "html", xhtml: "html", vue: "html", svelte: "html", astro: "html",
  css: "css", scss: "scss", sass: "scss", less: "less", styl: "css",
  // markup / docs
  md: "markdown", markdown: "markdown", mdx: "markdown", mdc: "markdown", rst: "restructuredtext", tex: "latex",
  // systems / compiled
  c: "c", h: "c", cpp: "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", hxx: "cpp", ino: "cpp",
  rs: "rust", go: "go", swift: "swift", zig: "zig", d: "d", nim: "nim",
  java: "java", kt: "kotlin", kts: "kotlin", scala: "scala", sc: "scala", groovy: "groovy", gradle: "groovy",
  cs: "csharp", fs: "fsharp", fsx: "fsharp", vb: "vb",
  m: "objective-c", mm: "objective-c",
  // scripting
  py: "python", pyw: "python", pyi: "python", rb: "ruby", rake: "ruby", gemspec: "ruby",
  php: "php", pl: "perl", pm: "perl", lua: "lua", r: "r", jl: "julia", dart: "dart", ex: "elixir", exs: "elixir",
  erl: "erlang", clj: "clojure", cljs: "clojure", elm: "elm", hs: "haskell", ml: "ocaml", coffee: "coffeescript",
  // shells
  sh: "shell", bash: "shell", zsh: "shell", fish: "shell", ksh: "shell", ps1: "powershell", psm1: "powershell",
  bat: "bat", cmd: "bat",
  // db / query / misc
  sql: "sql", graphql: "graphql", gql: "graphql", proto: "protobuf", sol: "sol", tf: "hcl", hcl: "hcl",
  dockerfile: "dockerfile", containerfile: "dockerfile", makefile: "makefile", cmake: "cmake",
  diff: "diff", patch: "diff", log: "plaintext", txt: "plaintext", csv: "plaintext", tsv: "plaintext",
};

// Map a full filename (lowercased basename) → language, for files with NO useful extension.
const LANG_BY_FILENAME: Record<string, string> = {
  dockerfile: "dockerfile", containerfile: "dockerfile",
  makefile: "makefile", "gnumakefile": "makefile", "cmakelists.txt": "cmake",
  gemfile: "ruby", rakefile: "ruby", guardfile: "ruby", vagrantfile: "ruby", brewfile: "ruby", podfile: "ruby",
  ".gitignore": "ignore", ".dockerignore": "ignore", ".npmignore": "ignore", ".eslintignore": "ignore",
  ".gitattributes": "ignore", ".gitmodules": "ini", ".editorconfig": "ini", ".npmrc": "ini", ".yarnrc": "ini",
  ".env": "ini", ".babelrc": "json", ".prettierrc": "json", ".eslintrc": "json", "jsconfig.json": "json",
  ".bashrc": "shell", ".bash_profile": "shell", ".zshrc": "shell", ".zprofile": "shell", ".profile": "shell",
  ".bash_aliases": "shell", ".inputrc": "shell", "procfile": "yaml",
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
  if (/^---\r?\n/.test(t) && /:\s/.test(head)) return "yaml";            // front-matter / YAML doc
  if (/^%(YAML|TAG)/.test(t)) return "yaml";
  // JSON: starts with { or [ and parses.
  if (/^[\[{]/.test(t)) { try { JSON.parse(content); return "json"; } catch { /* not json */ } }
  if (/^\s*(def |class |import |from \w+ import)/m.test(head) && /:\s*(\n|$)/.test(head)) return "python";
  return null;
}
