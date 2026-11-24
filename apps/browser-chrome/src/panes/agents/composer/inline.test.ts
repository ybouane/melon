import { describe, expect, it } from "vitest";
import { inlineSpans, textMentions } from "./inline.js";
import { hljsRanges } from "./plugins.js";

const kinds = (t: string) => inlineSpans(t).map((s) => `${s.kind}:${t.slice(s.from, s.to)}`);

describe("inline markdown spans (live styling)", () => {
  it("finds bold, italic, strike, code and links with their delimiters", () => {
    expect(kinds("a **b** _c_ *d* ~~e~~ `f` [g](h)")).toEqual([
      "bold:**b**",
      "italic:_c_",
      "italic:*d*",
      "strike:~~e~~",
      "code:`f`",
      "link:[g](h)",
    ]);
    const [b] = inlineSpans("x **bold** y");
    expect(b).toEqual({ kind: "bold", from: 2, to: 10, open: [2, 4], close: [8, 10] });
    const [l] = inlineSpans("[label](https://x.y)");
    expect(l!.open).toEqual([0, 1]);
    expect(l!.close).toEqual([6, 20]);
  });
  it("code wins over what's inside it", () => {
    expect(kinds("`**not bold**` and **bold**")).toEqual(["code:`**not bold**`", "bold:**bold**"]);
    expect(kinds("``a ` b``")).toEqual(["code:``a ` b``"]);
  });
  it("doesn't fire on spaced or intraword underscores, or unclosed markers", () => {
    expect(kinds("snake_case_name and 2 * 3 * 4")).toEqual([]);
    expect(kinds("**open only")).toEqual([]);
    expect(kinds("a ** b **")).toEqual([]);
  });
  it("styles @mentions typed as text", () => {
    expect(textMentions("see @src/app.ts and me@mail.com")).toEqual([{ from: 4, to: 15 }]);
  });
});

describe("code highlighting ranges", () => {
  it("turns highlight.js HTML into text ranges", () => {
    const html = '<span class="hljs-keyword">const</span> x = <span class="hljs-string">&quot;a&lt;b&quot;</span>;';
    expect(hljsRanges(html)).toEqual([
      { from: 0, to: 5, cls: "hljs-keyword" },
      { from: 10, to: 15, cls: "hljs-string" },
    ]);
  });
  it("keeps nested spans", () => {
    const html = '<span class="a">x<span class="b">y</span></span>';
    expect(hljsRanges(html)).toEqual([
      { from: 0, to: 2, cls: "a" },
      { from: 1, to: 2, cls: "b" },
    ]);
  });
});
