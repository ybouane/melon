/**
 * Code blocks in rendered Markdown (agent replies, the editor's Markdown preview, Files' Quick Look): which language a
 * fence is, its highlighted HTML, and the copy button (an icon that turns into a check once copied).
 */
import type { HLJSApi } from "highlight.js";
import { SHELL_LANGS, highlightShell, looksLikeShell } from "./agents/shellHighlight.js";
import { t as tr } from "@melon/i18n";

/** Fence labels highlight.js doesn't know, mapped to one it does ("shell" = our own shell highlighter). */
const ALIASES: Record<string, string> = {
  jsonc: "json",
  json5: "json",
  geojson: "json",
  webmanifest: "json",
  zsh: "shell",
  fish: "shell",
  console: "shell",
  terminal: "shell",
  "shell-session": "shell",
  shellsession: "shell",
  ps1: "powershell",
  pwsh: "powershell",
  vue: "xml",
  svelte: "xml",
  svg: "xml",
  plist: "xml",
  html: "xml",
  xhtml: "xml",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  dotenv: "ini",
  env: "ini",
  conf: "ini",
  cfg: "ini",
  gitignore: "ini",
  h: "c",
  hpp: "cpp",
  cc: "cpp",
  "c++": "cpp",
  "objective-c": "objectivec",
  objc: "objectivec",
  "objective-c++": "objectivec",
  golang: "go",
  rs: "rust",
  kt: "kotlin",
  kts: "kotlin",
  py3: "python",
  gql: "graphql",
  yml: "yaml",
  patch: "diff",
  text: "plaintext",
  txt: "plaintext",
  plain: "plaintext",
};

/** Languages an unlabeled block is guessed among, when nothing more certain matched. */
const GUESS = [
  "typescript", "javascript", "python", "swift", "go", "rust", "java", "kotlin", "cpp", "c", "csharp", "ruby", "php",
  "css", "scss", "sql", "yaml", "ini", "xml", "markdown", "lua", "perl", "r", "objectivec", "makefile", "dockerfile",
];

/** Whether `text` is a JSON document (an object or array that parses). */
function isJson(text: string): boolean {
  const t = text.trim();
  if (!(t.startsWith("{") && t.endsWith("}")) && !(t.startsWith("[") && t.endsWith("]"))) return false;
  try {
    JSON.parse(t);
    return true;
  } catch {
    return false;
  }
}

/** Whether `text` is a unified diff. */
function isDiff(text: string): boolean {
  const lines = text.split("\n").slice(0, 40);
  if (lines.some((l) => /^(diff --git |@@ -\d+(,\d+)? \+\d+(,\d+)? @@|--- a\/|\+\+\+ b\/)/.test(l))) return true;
  const marked = lines.filter((l) => /^[+-](?![+-])/.test(l)).length;
  return lines.length >= 3 && marked / lines.length > 0.6;
}

/**
 * The language to highlight a fence with: its label (or an alias), else a confident read of its content (JSON, a
 * diff, markup, a shell command), else highlight.js's guess when it's sure. "shell" means our shell highlighter, null
 * plain text. `guess` false leaves highlight.js's guess out: it tries every language.
 */
export function codeLanguage(label: string | undefined, text: string, hljs: HLJSApi | null, guess = true): string | null {
  const raw = (label ?? "").trim().split(/[\s{]/)[0]!.toLowerCase().replace(/^\./, "");
  if (raw) {
    if (SHELL_LANGS.has(raw)) return "shell";
    const l = ALIASES[raw] ?? raw;
    if (l === "shell" || l === "plaintext") return l === "shell" ? "shell" : null;
    if (hljs?.getLanguage(l)) return l;
    // An unknown label (a file name, "output"…) falls through to reading the content.
  }
  if (isJson(text)) return "json";
  if (isDiff(text)) return "diff";
  if (/^\s*<(!doctype|\?xml|[a-z][\w:-]*[\s>/])/i.test(text) && /<\/[a-z][\w:-]*>|\/>/i.test(text)) return "xml";
  if (looksLikeShell(text)) return "shell";
  const sig = signature(text);
  if (sig && (!hljs || hljs.getLanguage(sig))) return sig;
  if (!guess || !hljs || text.length > 20_000) return null;
  const g = hljs.highlightAuto(text, GUESS);
  if (!g.language || g.relevance < 4) return null;
  const second = g.secondBest;
  // TypeScript and JavaScript read alike: either way it's highlighted as TypeScript.
  if (second && JS.has(g.language) && JS.has(second.language ?? "")) return "typescript";
  // Sure enough: clearly ahead of the runner-up.
  return !second || g.relevance - second.relevance >= 1 ? g.language : null;
}

const JS = new Set(["typescript", "javascript"]);

/** Lines no other language writes: a confident language for an unlabeled block, or null. */
function signature(text: string): string | null {
  const t = text.slice(0, 4000);
  if (/^package \w+\s*$/m.test(t) && /\bfunc \w*\(/.test(t)) return "go";
  if (/^\s*(def \w+\(.*\)\s*(->\s*[\w\[\], .]+)?:|class \w+(\(.*\))?:|from [\w.]+ import |import \w+(\.\w+)*\s*$|if __name__ == )/m.test(t)) return "python";
  if (/^\s*(SELECT\s.+\sFROM|INSERT INTO|UPDATE \w+ SET|DELETE FROM|CREATE (TABLE|INDEX|VIEW)|ALTER TABLE)\b/im.test(t)) return "sql";
  if (/\bfn \w+(<.*>)?\(|\blet mut \w|\bimpl\b.*\{|\buse \w+(::\w+)+;/.test(t)) return "rust";
  if (/\bfunc \w+\(.*\)\s*(->\s*[\w?<>[\]]+\s*)?\{|\bguard let\b|\bimport (SwiftUI|Foundation|UIKit|AppKit)\b/.test(t)) return "swift";
  if (/^\s*(interface|type) \w+.*[={]|:\s*(string|number|boolean|void|unknown)\b|\bas const\b/m.test(t)) return "typescript";
  if (/^\s*(import .+ from ["']|export (default |const |function |async )|const \w+ = (\(|async|require\())/m.test(t)) return "javascript";
  return null;
}

const esc = (t: string): string => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The highlighted HTML of a block's text in `lang` (from `codeLanguage`). */
export function highlightCode(text: string, lang: string | null, hljs: HLJSApi | null): string {
  if (lang === "shell") return highlightShell(text);
  if (lang && hljs?.getLanguage(lang)) return hljs.highlight(text, { language: lang, ignoreIllegals: true }).value;
  return esc(text);
}

const ICON = (d: string) =>
  `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const COPY = ICON('<rect x="5.5" y="5.5" width="8" height="8" rx="1.8"/><path d="M10.5 3.6A1.6 1.6 0 0 0 9 2.5H4.1a1.6 1.6 0 0 0-1.6 1.6V9a1.6 1.6 0 0 0 1.1 1.5"/>');
const CHECK = ICON('<path d="M3.5 8.4l2.9 2.9 6.1-6.6"/>');

/** The copy button's HTML (`cls` is the renderer's class for it). */
export const copyButtonHtml = (cls: string): string =>
  `<button type="button" class="${cls}" aria-label="Copy code" title="Copy">${COPY}</button>`;

/** Copy the code next to `btn` (its block's `<pre>`) and show a check for a moment. */
export function copyCodeFrom(btn: HTMLElement): void {
  const code = btn.parentElement?.querySelector("pre")?.textContent ?? "";
  void navigator.clipboard.writeText(code).then(
    () => {
      btn.innerHTML = CHECK;
      btn.classList.add("is-copied");
      btn.setAttribute("title", tr("Copied"));
      setTimeout(() => {
        btn.innerHTML = COPY;
        btn.classList.remove("is-copied");
        btn.setAttribute("title", tr("Copy"));
      }, 1400);
    },
    () => {},
  );
}
