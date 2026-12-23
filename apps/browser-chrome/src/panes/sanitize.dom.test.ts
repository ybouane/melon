// @vitest-environment happy-dom
// The link rules only: DOMPurify doesn't work in happy-dom (it leaves even a <form> in place), so the whole sanitizer is
// checked in a real browser by tooling/test-sanitize.mjs.
import { describe, expect, it } from "vitest";
import { guardLink, linkHref } from "./sanitize.js";

const link = (href: string, more: Record<string, string> = {}): Element => {
  const a = document.createElement("a");
  a.setAttribute("href", href);
  for (const [k, v] of Object.entries(more)) a.setAttribute(k, v);
  guardLink(a);
  return a;
};

describe("guardLink", () => {
  it("never leaves an address the browser could follow into a tool", () => {
    for (const href of [
      "//terminal/?command=x",
      "\\\\terminal/?command=x",
      "/\\terminal/?command=x",
      "/\t/terminal/?command=x",
      "\n//terminal/",
      "\u0001//terminal/",
      "melon://terminal/?command=x",
      "MELON://app/",
      "mel\non://app/",
      "javascript:alert(1)",
      "https:terminal",
      "?command=x",
    ])
      expect(["#", null], JSON.stringify(href)).toContain(link(href).getAttribute("href"));
  });
  it("keeps web, mail and in-page links", () => {
    for (const href of ["https://example.com/a", "http://localhost:3000", "mailto:a@b.c", "#setup"]) {
      expect(link(href).getAttribute("href")).toBe(href);
      expect(linkHref(link(href))).toBe(href);
    }
  });
  it("keeps a project file's address for the click handler only", () => {
    for (const href of ["docs/setup.md#L3", "/Users/me/a.ts", "~/a.ts", "../b.md", "file:///a/b.md"]) {
      expect(link(href).getAttribute("href")).toBe("#");
      expect(linkHref(link(href))).toBe(href);
    }
  });
  it("doesn't let the page choose where a link really goes", () => {
    expect(linkHref(link("https://good.example", { "data-href": "https://evil.example" }))).toBe(
      "https://good.example",
    );
    expect(link("https://good.example", { "xlink:href": "//terminal/" }).hasAttribute("xlink:href")).toBe(false);
  });
});
