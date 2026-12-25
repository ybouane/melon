// @vitest-environment happy-dom
// The link rule only: DOMPurify doesn't work in happy-dom.
import { describe, expect, it } from "vitest";
import { guardLink, linkHref } from "./safeHtml.js";

const link = (href: string, attr = "href"): Element => {
  const a = document.createElement("a");
  a.setAttribute(attr, href);
  guardLink(a);
  return a;
};

describe("guardLink", () => {
  it("leaves the browser no address that leads into a tool", () => {
    for (const href of [
      "//terminal/?x",
      "\\\\terminal/",
      "/\\terminal/",
      "/\t/terminal/",
      "\n//terminal/",
      "melon://terminal/",
      "mel\non://app/",
      "?command=x",
      "https:terminal",
    ]) {
      expect(link(href).getAttribute("href"), JSON.stringify(href)).toBe("#");
      expect(link(href, "xlink:href").hasAttribute("xlink:href")).toBe(false);
    }
  });
  it("keeps web, mail and in-page links", () => {
    for (const href of ["https://example.com/a", "http://localhost:3000", "mailto:a@b.c", "#setup"])
      expect(link(href).getAttribute("href")).toBe(href);
  });
  it("keeps a project file's address for the click handler", () => {
    for (const href of ["docs/setup.md#L3", "/Users/me/a.ts", "~/a.ts", "../b.md"]) {
      expect(link(href).getAttribute("href")).toBe("#");
      expect(linkHref(link(href))).toBe(href);
    }
  });
  it("doesn't let the content choose where a link really goes", () => {
    const a = document.createElement("a");
    a.setAttribute("href", "https://good.example");
    a.setAttribute("data-href", "https://evil.example");
    guardLink(a);
    expect(linkHref(a)).toBe("https://good.example");
  });
});
