import { describe, expect, it } from "vitest";
import hljs from "highlight.js/lib/common";
import { codeLanguage } from "./codeBlock.js";

describe("code block language", () => {
  it("uses the label, through aliases", () => {
    expect(codeLanguage("ts", "let a = 1", hljs)).toBe("ts");
    expect(codeLanguage("jsonc", "{}", hljs)).toBe("json");
    expect(codeLanguage("zsh", "ls", hljs)).toBe("shell");
    expect(codeLanguage("vue", "<template/>", hljs)).toBe("xml");
    expect(codeLanguage("text", "hello", hljs)).toBeNull();
  });
  it("reads unlabeled content when it's sure", () => {
    expect(codeLanguage("", '{"a": [1, 2], "b": true}', hljs)).toBe("json");
    expect(codeLanguage("", "diff --git a/x b/x\n@@ -1,2 +1,2 @@\n-old\n+new\n", hljs)).toBe("diff");
    expect(codeLanguage("", "<div class=\"a\">hi</div>", hljs)).toBe("xml");
    expect(codeLanguage("", "npm install && npm test", hljs)).toBe("shell");
    expect(codeLanguage("", "def add(a, b):\n    return a + b\n\nprint(add(1, 2))\n", hljs)).toBe("python");
    expect(codeLanguage("", "just some words here", hljs)).toBeNull();
  });
  it("reads the content when the label is unknown", () => {
    expect(codeLanguage("output", '{"ok": true}', hljs)).toBe("json");
  });
});

describe("more languages", () => {
  it("knows common languages by their signatures", () => {
    expect(codeLanguage("", "package main\n\nimport \"fmt\"\n\nfunc main() { fmt.Println(1) }\n", hljs)).toBe("go");
    expect(codeLanguage("", "SELECT id, name FROM users WHERE id = 1;", hljs)).toBe("sql");
    expect(codeLanguage("", "func greet(name: String) -> String {\n  return name\n}\n", hljs)).toBe("swift");
    expect(codeLanguage("", "fn main() {\n    let mut x = 1;\n}\n", hljs)).toBe("rust");
    expect(codeLanguage("", "const x: number = 1;\nexport function f() { return x }\n", hljs)).toBe("typescript");
    expect(codeLanguage("", "import React from 'react';\nexport default function A() {}\n", hljs)).toBe("javascript");
  });
});

it("text still arriving isn't guessed at, but what is certain still shows", () => {
  const text = "body { color: red; }\n.a { margin: 0; padding: 2px; }\n";
  expect(codeLanguage("", text, hljs)).not.toBeNull();
  expect(codeLanguage("", text, hljs, false)).toBeNull();
  expect(codeLanguage("css", text, hljs, false)).toBe("css");
  expect(codeLanguage("", '{"ok": true}', hljs, false)).toBe("json");
});
