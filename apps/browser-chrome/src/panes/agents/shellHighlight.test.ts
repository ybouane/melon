import { describe, expect, it } from "vitest";
import { highlightShell, looksLikeShell } from "./shellHighlight.js";

const cls = (html: string, c: string): string[] =>
  [...html.matchAll(new RegExp(`<span class="${c}">([^<]*)</span>`, "g"))].map((m) => m[1]!);

describe("highlightShell", () => {
  it("marks commands, flags, strings and variables", () => {
    const h = highlightShell(`git log --oneline -5 | head -n 3 && echo "done $HOME" # note`);
    expect(cls(h, "hljs-title function_")).toEqual(["git", "head", "echo"]);
    expect(cls(h, "hljs-attr")).toEqual(["--oneline", "-5", "-n"]);
    expect(h).toContain('<span class="hljs-variable">$HOME</span>');
    expect(cls(h, "hljs-comment")).toEqual(["# note"]);
  });
  it("keeps sudo/env prefixes and assignments before the command", () => {
    const h = highlightShell(`FOO=1 sudo npm install`);
    expect(cls(h, "hljs-attr")).toEqual(["FOO"]);
    expect(cls(h, "hljs-title function_")).toEqual(["sudo", "npm"]);
  });
  it("treats a continued line as the same command and a new line as a new one", () => {
    const h = highlightShell(`docker run \\\n  --rm image\nls -la`);
    expect(cls(h, "hljs-title function_")).toEqual(["docker", "ls"]);
  });
  it("escapes HTML and keeps the text", () => {
    const src = `echo '<b>' > out.txt`;
    const h = highlightShell(src);
    expect(h).not.toContain("<b>");
    expect(h.replace(/<[^>]+>/g, "").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))).toBe(src);
  });
  it("detects unlabeled shell", () => {
    expect(looksLikeShell("npm run build")).toBe(true);
    expect(looksLikeShell("$ ls -la")).toBe(true);
    expect(looksLikeShell("const x = 1;")).toBe(false);
  });
});
