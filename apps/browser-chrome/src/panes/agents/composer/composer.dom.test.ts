// @vitest-environment happy-dom
/**
 * The composer in a DOM: the key commands on a real Tiptap editor (list continuation, nesting, fences), and the React
 * component's Enter / Shift+Enter / ⌘Enter / history / menu behaviour.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import { createElement, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import { schemaExtensions } from "./schema.js";
import { docToMarkdown, markdownToDoc } from "./markdownDoc.js";
import { caretTo, convertFenceOnEnter, indent, newline } from "./keys.js";
import { Composer, type ComposerHandle } from "./Composer.js";
import { PromptHistory } from "./drafts.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const editors: Editor[] = [];
function editorWith(md: string): Editor {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const ed = new Editor({ element: el, extensions: schemaExtensions(), content: markdownToDoc(md) });
  editors.push(ed);
  caretTo(ed, "end");
  return ed;
}
const md = (ed: Editor): string => docToMarkdown(ed.state.doc);
afterEach(() => {
  editors.splice(0).forEach((e) => e.destroy());
  document.body.innerHTML = "";
});

describe("composer key commands", () => {
  it("Shift+Enter continues a bullet list, and an empty item ends it", () => {
    const ed = editorWith("- one");
    newline(ed);
    ed.commands.insertContent("two");
    expect(md(ed)).toBe("- one\n- two");
    newline(ed);
    expect(md(ed)).toBe("- one\n- two\n- ");
    newline(ed);
    expect(md(ed)).toBe("- one\n- two\n");
  });
  it("numbers continue from the previous item", () => {
    const ed = editorWith("1. one");
    newline(ed);
    ed.commands.insertContent("two");
    newline(ed);
    ed.commands.insertContent("three");
    expect(md(ed)).toBe("1. one\n2. two\n3. three");
  });
  it("task items continue unchecked", () => {
    const ed = editorWith("- [x] done");
    newline(ed);
    ed.commands.insertContent("next");
    expect(md(ed)).toBe("- [x] done\n- [ ] next");
  });
  it("Tab nests under the previous item, Shift+Tab steps back out", () => {
    const ed = editorWith("- a\n- b");
    expect(indent(ed, false)).toBe(true);
    expect(md(ed)).toBe("- a\n  - b");
    expect(indent(ed, true)).toBe(true);
    expect(md(ed)).toBe("- a\n- b");
    const plain = editorWith("text");
    expect(indent(plain, false)).toBe(false);
  });
  it("a quote continues, an empty quote line leaves it", () => {
    const ed = editorWith("> said");
    newline(ed);
    ed.commands.insertContent("more");
    expect(md(ed)).toBe("> said\n> more");
    newline(ed);
    newline(ed);
    expect(md(ed)).toBe("> said\n> more\n");
  });
  it("```ts then Enter opens a code block; Shift+Enter inside is a newline", () => {
    // Typed into a paragraph (a parsed "```ts" line is already a code block).
    const ed = editorWith("");
    ed.view.dispatch(ed.state.tr.insertText("```ts"));
    expect(convertFenceOnEnter(ed)).toBe(true);
    ed.commands.insertContent("let a = 1;");
    newline(ed);
    ed.commands.insertContent("a++;");
    expect(md(ed)).toBe("```ts\nlet a = 1;\na++;\n```");
  });
  it("typing markdown shortcuts makes blocks (input rules)", () => {
    const ed = editorWith("");
    const type = (text: string) => {
      for (const ch of text) {
        const { from, to } = ed.state.selection;
        const handled = ed.view.someProp("handleTextInput", (f) =>
          f(ed.view, from, to, ch, () => ed.state.tr.insertText(ch, from, to)),
        );
        if (!handled) ed.view.dispatch(ed.state.tr.insertText(ch, from, to));
      }
    };
    type("## Title");
    expect(ed.state.doc.firstChild!.type.name).toBe("heading");
    expect(md(ed)).toBe("## Title");
    const ed2 = editorWith("");
    ed2.commands.focus();
    const type2 = (text: string) => {
      for (const ch of text) {
        const { from, to } = ed2.state.selection;
        const handled = ed2.view.someProp("handleTextInput", (f) =>
          f(ed2.view, from, to, ch, () => ed2.state.tr.insertText(ch, from, to)),
        );
        if (!handled) ed2.view.dispatch(ed2.state.tr.insertText(ch, from, to));
      }
    };
    type2("- item");
    expect(ed2.state.doc.firstChild!.type.name).toBe("bulletList");
    expect(md(ed2)).toBe("- item");
  });
});

describe("the composer component", () => {
  let root: Root | null = null;
  afterEach(() => {
    act(() => root?.unmount());
    root = null;
  });
  function mount(props: Partial<Parameters<typeof Composer>[0]> = {}) {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const ref = createRef<ComposerHandle>();
    const onSubmit = vi.fn();
    const onChange = vi.fn();
    root = createRoot(host);
    act(() => {
      root!.render(
        createElement(Composer, {
          ref,
          mode: "rich",
          placeholder: "Reply",
          onChange,
          onSubmit,
          slashCommands: [{ cmd: "/compact" }],
          ...props,
        }),
      );
    });
    const pm = host.querySelector(".ProseMirror") as HTMLElement;
    const key = (k: string, mods: Partial<KeyboardEventInit> = {}) =>
      act(() => {
        pm.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...mods }));
      });
    return { ref, onSubmit, onChange, key, pm };
  }

  it("Enter sends, ⌘Enter sends the other way, Shift+Enter is a new line", () => {
    const { ref, onSubmit, key } = mount({ initialMarkdown: "- a" });
    act(() => ref.current!.setMarkdown("- a"));
    key("Enter", { shiftKey: true });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(ref.current!.getMarkdown()).toBe("- a\n- ");
    key("Enter");
    expect(onSubmit).toHaveBeenLastCalledWith("primary");
    key("Enter", { metaKey: true });
    expect(onSubmit).toHaveBeenLastCalledWith("alternate");
  });

  it("reports the exact markdown as it changes", () => {
    const { ref, onChange } = mount();
    act(() => ref.current!.setMarkdown("**bold** and `code`\n\n1. x"));
    expect(onChange).toHaveBeenLastCalledWith("**bold** and `code`\n\n1. x");
  });

  it("ArrowUp at the start recalls earlier prompts; ArrowDown comes back", () => {
    const history = new PromptHistory();
    history.set(["second", "first"]);
    const { ref, key } = mount({ history });
    key("ArrowUp");
    expect(ref.current!.getMarkdown()).toBe("second");
    key("ArrowUp");
    expect(ref.current!.getMarkdown()).toBe("first");
    expect(history.browsing).toBe(true);
  });

  it("the arrows scroll the / menu to the highlighted command", () => {
    const seen: string[] = [];
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      seen.push(this.textContent ?? "");
    };
    const { ref, key } = mount({ slashCommands: [{ cmd: "/a" }, { cmd: "/b" }, { cmd: "/c" }] });
    act(() => ref.current!.setMarkdown("/"));
    key("ArrowDown");
    key("ArrowDown");
    expect(seen.at(-1)).toBe("/c");
  });

  it("Esc goes to the parent when no menu is open", () => {
    const onEscape = vi.fn(() => true);
    const { key } = mount({ onEscape });
    key("Escape");
    expect(onEscape).toHaveBeenCalled();
  });

  it("the plain composer keeps the same keys", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const onSubmit = vi.fn();
    const ref = createRef<ComposerHandle>();
    root = createRoot(host);
    act(() =>
      root!.render(
        createElement(Composer, {
          ref,
          mode: "plain",
          placeholder: "x",
          onChange: () => {},
          onSubmit,
          slashCommands: [],
        }),
      ),
    );
    act(() => ref.current!.setMarkdown("1. a"));
    const ta = host.querySelector("textarea")!;
    act(() => {
      ta.setSelectionRange(4, 4);
      ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(ref.current!.getMarkdown()).toBe("1. a\n2. ");
    act(() => {
      ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(onSubmit).toHaveBeenCalledWith("primary");
  });
});

import { sanitizePastedHtml } from "./Composer.js";
describe("pasted HTML", () => {
  it("keeps only the composer's blocks, without attributes, scripts or images", () => {
    const out = sanitizePastedHtml(
      '<div style="color:red"><p class="x" onclick="evil()">Hi <b>there</b> <a href="javascript:alert(1)">link</a></p><script>alert(1)</script><img src=x onerror=alert(1)><ul><li data-a="1">one</li></ul></div>',
    );
    expect(out).toBe("<p>Hi there link</p><ul><li>one</li></ul>");
  });
});

describe("composer whose editor was destroyed under it", () => {
  it("takes text without throwing (Tiptap drops an editor that reaches the screen late)", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const ref = createRef<ComposerHandle>();
    const props = { ref, mode: "rich" as const, placeholder: "", onChange: () => {}, onSubmit: () => {}, slashCommands: [] };
    await act(async () => root.render(createElement(Composer, props)));
    (host.querySelector(".cmp") as unknown as { editor: Editor }).editor.destroy();
    expect(() => {
      ref.current!.setMarkdown("a saved draft");
      ref.current!.focus();
    }).not.toThrow();
    expect(ref.current!.getMarkdown()).toBe("a saved draft");
    act(() => root.unmount());
  });
});
