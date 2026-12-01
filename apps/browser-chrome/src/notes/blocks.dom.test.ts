// @vitest-environment happy-dom
/**
 * The Notion-like blocks on the real note schema (Milkdown commonmark + GFM + blocks.ts): Markdown in and out, the
 * "turn into" commands, the shortcuts, and — the part that matters for sync — that an editor WITHOUT these blocks
 * (an older Mac build or Melon Mobile page) opens a document that has them without losing anything.
 */
import { Editor, editorViewCtx, parserCtx, schemaCtx, serializerCtx } from "@milkdown/kit/core";
import { commonmark } from "@milkdown/kit/preset/commonmark";
import { gfm } from "@milkdown/kit/preset/gfm";
import type { Node as PMNode, Schema } from "@milkdown/kit/prose/model";
import { EditorState, TextSelection, type Transaction } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import { prosemirrorToYXmlFragment, yXmlFragmentToProseMirrorRootNode } from "y-prosemirror";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { currentBlockKind, toggleTodo, turnInto, type BlockKind } from "./blockCommands.js";
import {
  enterInToggle,
  fenceOnEnter,
  keepCaretVisible,
  liftCalloutMarkers,
  noteBlocks,
  todoInputRule,
} from "./blocks.js";
import { filterSlashItems, slashPlugin, slashQuery } from "./slash.js";

interface Kit {
  editor: Editor;
  schema: Schema;
  parse(md: string): PMNode;
  serialize(doc: PMNode): string;
  view: EditorView;
}

const editors: Editor[] = [];
afterEach(async () => {
  for (const e of editors.splice(0)) await e.destroy();
  document.body.innerHTML = "";
});

async function kit(withBlocks = true): Promise<Kit> {
  const root = document.createElement("div");
  document.body.appendChild(root);
  let editor = Editor.make()
    .config((ctx) => ctx.set("root" as never, root as never))
    .use(commonmark)
    .use(gfm);
  if (withBlocks) editor = editor.use(noteBlocks);
  await editor.create();
  editors.push(editor);
  return editor.action((ctx) => ({
    editor,
    schema: ctx.get(schemaCtx),
    parse: (md: string) => ctx.get(parserCtx)(md) as PMNode,
    serialize: (doc: PMNode) => ctx.get(serializerCtx)(doc),
    view: ctx.get(editorViewCtx),
  }));
}

/** A state with `doc` and the caret at the end of the first textblock whose text is `at`. */
function stateAt(doc: PMNode, at: string, plugins: EditorState["plugins"] = []): EditorState {
  let pos = -1;
  doc.descendants((n, p) => {
    if (pos < 0 && n.isTextblock && n.textContent === at) pos = p + 1 + n.content.size;
    return pos < 0;
  });
  if (pos < 0) throw new Error(`no block "${at}"`);
  return EditorState.create({ doc, selection: TextSelection.create(doc, pos), plugins });
}

function run(state: EditorState, cmd: (s: EditorState, d?: (tr: Transaction) => void) => boolean): EditorState {
  let next = state;
  expect(cmd(state, (tr) => (next = state.apply(tr)))).toBe(true);
  return next;
}

const turn = (state: EditorState, kind: BlockKind) => run(state, turnInto(kind));

describe("markdown", () => {
  it("reads GitHub alerts as callouts and writes them back", async () => {
    const k = await kit();
    const doc = k.parse("> [!WARNING]\n> Mind the gap\n\n> just a quote\n");
    const [callout, quote] = [doc.child(0), doc.child(1)];
    expect(callout.type.name).toBe("blockquote");
    expect(callout.attrs.callout).toBe("warning");
    expect(callout.textContent).toBe("Mind the gap");
    expect(quote.attrs.callout).toBeNull();
    const md = k.serialize(doc);
    expect(md).toContain("> [!WARNING]\n> Mind the gap");
    expect(md).toContain("> just a quote");
    // And round-trips.
    expect(k.parse(md).child(0).attrs.callout).toBe("warning");
  });

  it("keeps a callout's later blocks and reads a marker on its own paragraph", async () => {
    const k = await kit();
    const doc = k.parse("> [!TIP]\n>\n> First\n>\n> - [ ] a task\n");
    const callout = doc.child(0);
    expect(callout.attrs.callout).toBe("tip");
    expect(callout.child(0).textContent).toBe("First");
    expect(callout.child(1).type.name).toBe("bullet_list");
    const again = k.parse(k.serialize(doc)).child(0);
    expect(again.attrs.callout).toBe("tip");
    expect(again.childCount).toBe(2);
  });

  it("writes a toggle as a plain bullet with its folded blocks nested", async () => {
    const k = await kit();
    const { schema } = k;
    const p = (t: string) => schema.nodes.paragraph!.create(null, t ? schema.text(t) : null);
    const doc = schema.nodes.doc!.create(null, [
      schema.nodes.bullet_list!.create(null, [
        schema.nodes.list_item!.create({ toggle: "closed", spread: false }, [p("Summary"), p("Inside")]),
      ]),
    ]);
    const md = k.serialize(doc);
    expect(md).toMatch(/^\* Summary\n\n {2}Inside\n$/);
  });

  it("strips only real markers", () => {
    const tree = {
      type: "root",
      children: [
        { type: "blockquote", children: [{ type: "paragraph", children: [{ type: "text", value: "[!nope] hi" }] }] },
        { type: "blockquote", children: [{ type: "paragraph", children: [{ type: "text", value: "[!note] hi" }] }] },
      ],
    };
    liftCalloutMarkers(tree);
    expect(tree.children[0]).not.toHaveProperty("callout");
    expect(tree.children[1]).toMatchObject({ callout: "note" });
    expect(tree.children[1]!.children[0]!.children[0]!.value).toBe("hi");
  });
});

describe("turn into", () => {
  it("makes a to-do from a paragraph, and back to text", async () => {
    const k = await kit();
    let s = stateAt(k.parse("Buy milk\n"), "Buy milk");
    s = turn(s, "todo");
    const item = s.doc.child(0).child(0);
    expect(s.doc.child(0).type.name).toBe("bullet_list");
    expect(item.attrs.checked).toBe(false);
    expect(k.serialize(s.doc).trim()).toBe("* [ ] Buy milk");
    s = turn(s, "text");
    expect(s.doc.child(0).type.name).toBe("paragraph");
    expect(s.doc.textContent).toBe("Buy milk");
  });

  it("turns list items into each other in place", async () => {
    const k = await kit();
    let s = stateAt(k.parse("- one\n- two\n"), "two");
    s = turn(s, "todo");
    expect(s.doc.child(0).child(0).attrs.checked).toBeNull();
    expect(s.doc.child(0).child(1).attrs.checked).toBe(false);
    s = turn(s, "toggle");
    expect(s.doc.child(0).child(1).attrs).toMatchObject({ toggle: "open", checked: null });
    s = turn(s, "numbered");
    expect(s.doc.child(0).type.name).toBe("ordered_list");
    expect(s.doc.child(0).child(1).attrs).toMatchObject({ toggle: null, checked: null, listType: "ordered" });
  });

  it("lifts a list item out for headings, quotes, callouts and code", async () => {
    const k = await kit();
    for (const [kind, name] of [
      ["h2", "heading"],
      ["quote", "blockquote"],
      ["callout", "blockquote"],
      ["code", "code_block"],
    ] as const) {
      let s = stateAt(k.parse("- [ ] one\n- [ ] two\n"), "two");
      s = turn(s, kind);
      expect(s.doc.child(0).childCount).toBe(1);
      expect(s.doc.child(1).type.name).toBe(name);
      expect(s.doc.child(1).textContent).toBe("two");
      if (kind === "callout") expect(s.doc.child(1).attrs.callout).toBe("note");
      if (kind === "h2") expect(s.doc.child(1).attrs.level).toBe(2);
    }
  });

  it("turns a quote into a callout and back", async () => {
    const k = await kit();
    let s = stateAt(k.parse("> said\n"), "said");
    s = turn(s, "callout");
    expect(s.doc.child(0).attrs.callout).toBe("note");
    expect(s.doc.childCount).toBe(1);
    s = turn(s, "quote");
    expect(s.doc.child(0).attrs.callout).toBeNull();
  });

  it("puts a divider in place of an empty line, or after a written one", async () => {
    const k = await kit();
    const empty = k.schema.nodes.doc!.create(null, [k.schema.nodes.paragraph!.create()]);
    let s = EditorState.create({ doc: empty, selection: TextSelection.create(empty, 1) });
    s = turn(s, "divider");
    expect(s.doc.child(0).type.name).toBe("hr");
    expect(s.doc.child(1).type.name).toBe("paragraph");
    expect(s.selection.$head.parent).toBe(s.doc.child(1));
    s = turn(stateAt(k.parse("text\n"), "text"), "divider");
    expect([0, 1, 2].map((i) => s.doc.child(i).type.name)).toEqual(["paragraph", "hr", "paragraph"]);
  });
});

describe("shortcuts and keys", () => {
  it("[] and [ ] and [x] make to-dos", async () => {
    const k = await kit();
    const rule = todoInputRule(k.schema);
    for (const [typed, checked] of [
      ["[]", false],
      ["[ ]", false],
      ["[x]", true],
    ] as const) {
      const doc = k.schema.nodes.doc!.create(null, [k.schema.nodes.paragraph!.create(null, k.schema.text(typed))]);
      const state = EditorState.create({ doc });
      const text = typed + " ";
      const m = new RegExp((rule as unknown as { match: RegExp }).match).exec(text)!;
      const tr = (rule as unknown as { handler: (...a: unknown[]) => Transaction | null }).handler(
        state,
        m,
        1,
        1 + typed.length,
      )!;
      expect(tr).not.toBeNull();
      const out = state.apply(tr).doc;
      expect(out.child(0).type.name).toBe("bullet_list");
      expect(out.child(0).child(0).attrs.checked).toBe(checked);
      expect(out.textContent).toBe("");
    }
  });

  it("``` then Return makes a code block", async () => {
    const k = await kit();
    const s = run(stateAt(k.parse("\\`\\`\\`ts\n"), "```ts"), fenceOnEnter);
    expect(s.doc.child(0).type.name).toBe("code_block");
    expect(s.doc.child(0).attrs.language).toBe("ts");
  });

  it("Return at the end of an open toggle's summary writes inside it", async () => {
    const k = await kit();
    const { schema } = k;
    const p = (t: string) => schema.nodes.paragraph!.create(null, t ? schema.text(t) : null);
    const toggle = (state: string) =>
      schema.nodes.doc!.create(null, [
        schema.nodes.bullet_list!.create(null, [
          schema.nodes.list_item!.create({ toggle: state }, [p("Summary"), p("Body")]),
        ]),
      ]);
    let s = run(stateAt(toggle("open"), "Summary"), enterInToggle);
    const item = s.doc.child(0).child(0);
    expect(item.childCount).toBe(3);
    expect(item.child(1).textContent).toBe("");
    expect(s.selection.$head.parent).toBe(item.child(1));
    // Closed: a new toggle after the whole block, the folded body stays.
    s = run(stateAt(toggle("closed"), "Summary"), enterInToggle);
    expect(s.doc.child(0).childCount).toBe(2);
    expect(s.doc.child(0).child(0).childCount).toBe(2);
    expect(s.doc.child(0).child(1).attrs.toggle).toBe("open");
  });

  it("keeps the caret out of a closed toggle's folded blocks", async () => {
    const k = await kit();
    const doc = k.parse("- Summary\n\n  Body\n\nAfter\n");
    const closed = EditorState.create({ doc }).tr.setNodeMarkup(1, undefined, {
      ...doc.child(0).child(0).attrs,
      toggle: "closed",
    }).doc;
    const old = stateAt(closed, "Summary");
    const into = old.apply(old.tr.setSelection(TextSelection.create(old.doc, posOfText(old.doc, "Body"))));
    const fix = keepCaretVisible(old, into, false)!;
    expect(into.apply(fix).selection.$head.parent.textContent).toBe("After");
    const fromBelow = stateAt(closed, "After");
    const up = fromBelow.apply(fromBelow.tr.setSelection(TextSelection.create(closed, posOfText(closed, "Body"))));
    expect(up.apply(keepCaretVisible(fromBelow, up, false)!).selection.$head.parent.textContent).toBe("Summary");
  });
});

function posOfText(doc: PMNode, text: string): number {
  let pos = -1;
  doc.descendants((n, p) => {
    if (pos < 0 && n.isTextblock && n.textContent === text) pos = p + 1;
    return pos < 0;
  });
  return pos;
}

describe("slash menu", () => {
  it("finds blocks by what people type", () => {
    const first = (q: string) => filterSlashItems(q)[0]?.id;
    expect(first("todo")).toBe("todo");
    expect(first("to-do")).toBe("todo");
    expect(first("check")).toBe("todo");
    expect(first("task")).toBe("todo");
    expect(first("h2")).toBe("h2");
    expect(first("head")).toBe("h1");
    expect(first("toggle")).toBe("toggle");
    expect(first("collapse")).toBe("toggle");
    expect(first("num")).toBe("numbered");
    expect(first("bul")).toBe("bullet");
    expect(first("quote")).toBe("quote");
    expect(first("warn")).toBe("callout");
    expect(first("hr")).toBe("divider");
    expect(first("code")).toBe("code");
    expect(filterSlashItems("zzz")).toEqual([]);
    expect(filterSlashItems("").length).toBe(14);
  });

  it("opens on a typed / at the start of a line or after a space, and follows the query", async () => {
    const k = await kit();
    const plugin = slashPlugin(null);
    const doc = k.schema.nodes.doc!.create(null, [k.schema.nodes.paragraph!.create(null, k.schema.text("ab"))]);
    let s = EditorState.create({ doc, selection: TextSelection.create(doc, 3), plugins: [plugin] });
    s = s.apply(s.tr.insertText("/"));
    expect(slashQuery(s)).toBeNull(); // "ab/" is a URL-ish slash, not a menu
    s = s.apply(s.tr.insertText(" "));
    s = s.apply(s.tr.insertText("/"));
    expect(slashQuery(s)).toBe("");
    s = s.apply(s.tr.insertText("to"));
    expect(slashQuery(s)).toBe("to");
    s = s.apply(s.tr.insertText("zzz "));
    expect(slashQuery(s)).toBeNull(); // no match and a space: plain text
  });
});

describe("sync with editors that don't know the blocks", () => {
  it("an old schema opens the document with every block's content, and the new one reads it back", async () => {
    const modern = await kit(true);
    const old = await kit(false);
    expect(old.schema.nodes.list_item!.spec.attrs).not.toHaveProperty("toggle");
    const { schema } = modern;
    const p = (t: string) => schema.nodes.paragraph!.create(null, schema.text(t));
    const doc = schema.nodes.doc!.create(null, [
      schema.nodes.bullet_list!.create(null, [
        schema.nodes.list_item!.create({ checked: false }, [p("Task")]),
        schema.nodes.list_item!.create({ toggle: "closed" }, [p("Toggle"), p("Folded")]),
      ]),
      schema.nodes.blockquote!.create({ callout: "tip" }, [p("Callout")]),
    ]);

    const ydoc = new Y.Doc();
    const frag = ydoc.getXmlFragment("prosemirror");
    prosemirrorToYXmlFragment(doc, frag);
    const before = Y.encodeStateAsUpdate(ydoc);

    // The old editor builds its document from the Yjs one: nothing is dropped (y-prosemirror DELETES elements it
    // can't build, which is why the blocks are attributes and not node types).
    const deleted: unknown[] = [];
    ydoc.on("update", (u: Uint8Array) => deleted.push(u));
    const oldDoc = yXmlFragmentToProseMirrorRootNode(frag, old.schema);
    expect(deleted).toEqual([]);
    expect(oldDoc.textContent).toBe("TaskToggleFoldedCallout");
    expect(oldDoc.child(0).child(0).attrs.checked).toBe(false); // to-dos are GFM: old editors show them too
    expect(oldDoc.child(1).type.name).toBe("blockquote");
    expect(old.serialize(oldDoc)).toContain("* [ ] Task");

    // The Yjs document still carries the attributes, so the new editor shows the blocks.
    expect(Y.encodeStateAsUpdate(ydoc)).toEqual(before);
    const back = yXmlFragmentToProseMirrorRootNode(frag, modern.schema);
    expect(back.child(0).child(1).attrs.toggle).toBe("closed");
    expect(back.child(1).attrs.callout).toBe("tip");
  });

  it("(why) a node type an editor doesn't know is deleted from the shared document", async () => {
    const old = await kit(false);
    const ydoc = new Y.Doc();
    const frag = ydoc.getXmlFragment("prosemirror");
    const unknown = new Y.XmlElement("callout_block");
    const para = new Y.XmlElement("paragraph");
    para.insert(0, [new Y.XmlText("lost")]);
    unknown.insert(0, [para]);
    frag.insert(0, [unknown]);
    yXmlFragmentToProseMirrorRootNode(frag, old.schema);
    expect(frag.length).toBe(0);
  });

  it("plain nodes carry no new attributes into the shared document", async () => {
    const k = await kit();
    const doc = k.parse("- a\n\n> b\n");
    const ydoc = new Y.Doc();
    prosemirrorToYXmlFragment(doc, ydoc.getXmlFragment("prosemirror"));
    const xml = ydoc.getXmlFragment("prosemirror").toString();
    expect(xml).not.toContain("toggle");
    expect(xml).not.toContain("callout");
  });
});

describe("turn into and to-dos", () => {
  it("⌘↩ checks and unchecks the to-do around the caret, and does nothing elsewhere", async () => {
    const k = await kit();
    let st = stateAt(k.parse("- [ ] Buy milk\n\nplain\n"), "Buy milk");
    st = run(st, toggleTodo());
    expect(k.serialize(st.doc)).toContain("[x] Buy milk");
    st = run(st, toggleTodo());
    expect(k.serialize(st.doc)).toContain("[ ] Buy milk");
    const plain = stateAt(st.doc, "plain");
    expect(toggleTodo()(plain)).toBe(false);
  });

  it("knows what the caret's block is", async () => {
    const k = await kit();
    const doc = k.parse("## Title\n\n- [ ] task\n\n1. first\n\n- point\n\n> said\n\n> [!TIP]\n> hint\n\ntext\n");
    const at = (t: string) => currentBlockKind(stateAt(doc, t));
    expect(at("Title")).toBe("h2");
    expect(at("task")).toBe("todo");
    expect(at("first")).toBe("numbered");
    expect(at("point")).toBe("bullet");
    expect(at("said")).toBe("quote");
    expect(at("hint")).toBe("callout");
    expect(at("text")).toBe("text");
  });

  it("turns a heading into a to-do and back to text", async () => {
    const k = await kit();
    let st = stateAt(k.parse("## Ship it\n"), "Ship it");
    st = turn(st, "todo");
    expect(currentBlockKind(st)).toBe("todo");
    st = turn(st, "text");
    expect(k.serialize(st.doc).trim()).toBe("Ship it");
  });
});
