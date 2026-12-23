// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { marked } from "marked";
import { AssistantText, blockCacheSize, renderBlockCached } from "./markdown.js";
import { splitMarkdownBlocks } from "../agentModel.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("block-split streaming markdown", () => {
  it("splits at blank lines outside fences", () => {
    expect(splitMarkdownBlocks("# A\n\npara\n\n```\nx\n\ny\n```\n\n- l")).toEqual([
      "# A",
      "para",
      "```\nx\n\ny\n```",
      "- l",
    ]);
  });

  it("a finished block is parsed once, however often it renders", () => {
    const spy = vi.spyOn(marked, "parse");
    const before = blockCacheSize();
    const a = renderBlockCached("A **finished** block, unique-1");
    const b = renderBlockCached("A **finished** block, unique-1");
    expect(a).toBe(b);
    expect(a).toContain("<strong>finished</strong>");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(blockCacheSize()).toBe(before + 1);
    spy.mockRestore();
  });

  it("while a reply streams, only its last block re-parses", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const spy = vi.spyOn(marked, "parse");
    const render = (text: string) =>
      act(() => root.render(createElement(AssistantText, { text, streaming: true, onOpen: () => {} })));
    render("First paragraph, unique-2.\n\nSecond, unique-2, still");
    const afterFirst = spy.mock.calls.length;
    render("First paragraph, unique-2.\n\nSecond, unique-2, still streaming");
    // One parse for the open last block; the finished first block came from the cache / memo.
    expect(spy.mock.calls.length - afterFirst).toBe(1);
    expect(host.textContent).toContain("still streaming");
    spy.mockRestore();
    act(() => root.unmount());
  });
});

describe("nothing remote loads by itself", () => {
  it("makes a remote picture a button and drops other ways of fetching", () => {
    const html = renderBlockCached(
      '![cat](https://evil.test/a.png?d=secret) <img src="//evil.test/b.png"> <div style="background:url(https://evil.test/c)">x</div>\n\n<video src="https://evil.test/v.mp4"></video><button class="ag-loadimg" data-src="https://x.test">ok</button>',
    );
    const box = document.createElement("div");
    box.innerHTML = html;
    expect(box.querySelector("img, video, [style]")?.outerHTML ?? html).not.toMatch(/<img|<video|style=/);
    const buttons = box.querySelectorAll(".ag-loadimg");
    expect(buttons.length).toBe(2);
    expect(buttons[0]!.textContent).toBe("Load image from evil.test");
  });
  it("keeps local and inline pictures", () => {
    expect(renderBlockCached("![a](shot.png)")).toContain('<img src="shot.png"');
    expect(renderBlockCached("![b](data:image/png;base64,AA==)")).toContain("<img");
  });
});
