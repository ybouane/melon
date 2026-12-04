// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { renderMarkdown } from "./filePreview.js";
import {
  cleanAnchors,
  findNear,
  fromFocus,
  lineToY,
  mapRange,
  normMarkdown,
  normText,
  scrollFocus,
  yToLine,
} from "./mdSourceMap.js";

// The first line is a plain paragraph: happy-dom's DOMPurify drops a document's first element (a real browser doesn't).
const DOC = [
  "Intro", // -1
  "", // 0
  "# Title", // 1
  "", // 2
  "Some **bold** text and a [link](https://example.com).", // 3
  "", // 4
  "- one", // 5
  "- two", // 6
  "  - nested", // 7
  "", // 8
  "```ts", // 9
  "const a = 1;", // 10
  "```", // 11
  "", // 12
  "| a | b |", // 13
  "|---|---|", // 14
  "| 1 | 2 |", // 15
  "| 3 | 4 |", // 16
].join("\n");
/** Lines below are numbered without the two-line intro. */
const L = (n: number): string => String(n + 2);

function linesOf(html: string): Array<[string, string, string]> {
  const host = document.createElement("div");
  host.innerHTML = html;
  return [...host.querySelectorAll<HTMLElement>("[data-source-line]")].map((el) => [el.tagName.toLowerCase(), el.dataset.sourceLine!, el.dataset.sourceEnd!]);
}

describe("renderMarkdown source lines", () => {
  it("tags blocks, list items and table rows with their source lines", () => {
    const tags = linesOf(renderMarkdown(DOC));
    expect(tags).toContainEqual(["h1", L(1), L(1)]);
    expect(tags).toContainEqual(["p", L(3), L(3)]);
    expect(tags).toContainEqual(["ul", L(5), L(7)]);
    expect(tags).toContainEqual(["li", L(5), L(5)]);
    expect(tags).toContainEqual(["li", L(6), L(7)]);
    expect(tags).toContainEqual(["li", L(7), L(7)]);
    expect(tags).toContainEqual(["div", L(9), L(11)]);
    expect(tags).toContainEqual(["table", L(13), L(16)]);
    expect(tags).toContainEqual(["tr", L(13), L(13)]);
    expect(tags).toContainEqual(["tr", L(15), L(15)]);
    expect(tags).toContainEqual(["tr", L(16), L(16)]);
  });
  it("counts CRLF files the same", () => {
    expect(linesOf(renderMarkdown(DOC.replace(/\n/g, "\r\n")))).toContainEqual(["tr", L(16), L(16)]);
  });
  it("keeps reference links working when blocks render one at a time", () => {
    const html = renderMarkdown("See [the docs][d].\n\n[d]: https://example.com/docs");
    expect(html).toContain('href="https://example.com/docs"');
  });
});

describe("text both sides share", () => {
  it("drops Markdown syntax, link targets and list markers from the source", () => {
    expect(normMarkdown("Some **bold** [link](https://x.y) `code`").text).toBe("Someboldlinkcode");
    expect(normMarkdown("- [x] done\n1. first\n> quoted\n## Head").text).toBe("donefirstquotedHead");
    expect(normMarkdown("```js\nlet a = b;\n```").text).toBe("leta=b;");
    expect(normMarkdown("| a | b |\n|---|:-:|\n| 1 | 2 |").text).toBe("ab12");
  });
  it("maps reduced characters back to source offsets", () => {
    const src = "x **bold**";
    const n = normMarkdown(src, 100);
    expect(n.text).toBe("xbold");
    expect(n.map.map((o) => src[o - 100])).toEqual(["x", "b", "o", "l", "d"]);
  });
  it("finds the occurrence nearest to where it's expected", () => {
    expect(findNear("abcXabcXabc", "abc", 7)).toBe(8);
    expect(findNear("abcXabcXabc", "abc", 3)).toBe(4);
    expect(findNear("abc", "zz", 0)).toBe(-1);
  });
  it("maps a source selection onto rendered text and back", () => {
    const src = "Some **bold** text and a [link](https://example.com).";
    const shown = "Some bold text and a link.";
    const s = normMarkdown(src);
    const d = normText(shown);
    // "bold** text" in the source → "bold text" in the preview.
    const hit = mapRange(s, d, src.indexOf("bold"), src.indexOf(" text") + 5);
    expect(hit && shown.slice(hit.start, hit.end)).toBe("bold text");
    // "a link" in the preview → "a [link" … up to the link text's end in the source.
    const back = mapRange(d, s, shown.indexOf("a link"), shown.indexOf("a link") + 6);
    expect(back && src.slice(back.start, back.end)).toBe("a [link");
  });
  it("matches a long selection by the text at each end", () => {
    const words = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");
    const s = normMarkdown(words);
    const d = normText(words);
    const start = words.indexOf("word3 ");
    const end = words.indexOf("word50") + 6;
    const hit = mapRange(s, d, start, end);
    expect(hit).toEqual({ start, end });
  });
});

describe("scroll anchors", () => {
  const anchors = cleanAnchors([
    { line: 1, y: 0 },
    { line: 10, y: 400 },
    { line: 5, y: 100 },
    { line: 5, y: 150 }, // the same line again: the first offset wins
    { line: 7, y: 90 }, // goes back up: dropped
    { line: 21, y: 1000 },
  ]);
  it("sorts, dedupes and keeps offsets monotonic", () => {
    expect(anchors).toEqual([
      { line: 1, y: 0 },
      { line: 5, y: 100 },
      { line: 10, y: 400 },
      { line: 21, y: 1000 },
    ]);
  });
  it("interpolates both ways and clamps at the ends", () => {
    expect(lineToY(anchors, 3)).toBe(50);
    expect(lineToY(anchors, 7.5)).toBe(250);
    expect(yToLine(anchors, 250)).toBe(7.5);
    expect(yToLine(anchors, -5)).toBe(1);
    expect(lineToY(anchors, 99)).toBe(1000);
    for (const line of [1.5, 4, 9.9, 15]) expect(yToLine(anchors, lineToY(anchors, line))).toBeCloseTo(line);
  });
  it("slides the focus point from the view's top to its bottom, and inverts", () => {
    expect(scrollFocus(0, 500, 2000)).toBe(0);
    expect(scrollFocus(1500, 500, 2000)).toBe(2000);
    for (const top of [0, 300, 750, 1500]) expect(fromFocus(scrollFocus(top, 500, 2000), 500, 2000)).toBeCloseTo(top);
    expect(fromFocus(100, 500, 400)).toBe(0); // nothing to scroll
  });
});
