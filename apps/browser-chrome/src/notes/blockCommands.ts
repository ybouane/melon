/**
 * "Turn this block into…" for the slash menu (docs/NOTES.md §5.1): plain ProseMirror commands over the note schema
 * (Crepe's nodes plus the optional attributes of `blocks.ts`), so they run the same on the Mac and the phone and can
 * be tested without a view. Each one acts on the textblock holding the caret.
 */
import { liftListItem } from "@milkdown/kit/prose/schema-list";
import type { Node as PMNode } from "@milkdown/kit/prose/model";
import { Selection, TextSelection, type EditorState, type Transaction } from "@milkdown/kit/prose/state";
import { findWrapping } from "@milkdown/kit/prose/transform";
import { itemOfSummary, wrapInList, type CalloutKind } from "./blocks.js";

export type BlockKind =
  "text" | "h1" | "h2" | "h3" | "todo" | "bullet" | "numbered" | "toggle" | "quote" | "callout" | "divider" | "code";

type Dispatch = ((tr: Transaction) => void) | undefined;
type Cmd = (state: EditorState, dispatch?: Dispatch) => boolean;

const LIST_KINDS = new Set<BlockKind>(["todo", "bullet", "numbered", "toggle"]);

/** Run `cmd` on a state that follows `tr` so far, folding its steps into `tr`. */
function step(state: EditorState, tr: Transaction, cmd: Cmd): boolean {
  let ran = false;
  cmd(state.apply(tr), (inner) => {
    ran = true;
    for (const s of inner.steps) tr.step(s);
    // Same base, same steps: `inner`'s selection is in `tr.doc`'s coordinates.
    tr.setSelection(Selection.fromJSON(tr.doc, inner.selection.toJSON()));
  });
  return ran;
}

/** Lift the caret's block out of every list it is the first line of (headings and code can't start a list item). */
function liftOutOfLists(state: EditorState, tr: Transaction): void {
  const item = state.schema.nodes.list_item;
  if (!item) return;
  for (let i = 0; i < 8; i++) {
    const cur = state.apply(tr);
    if (!itemOfSummary(cur, cur.selection.head)) return;
    if (!step(state, tr, liftListItem(item))) return;
  }
}

/** The blockquote directly around the caret's textblock (position + node), or null. */
function quoteAround(state: EditorState): { pos: number; node: PMNode } | null {
  const $h = state.selection.$head;
  const d = $h.depth - 1;
  if (d < 1) return null;
  const node = $h.node(d);
  return node.type.name === "blockquote" ? { pos: $h.before(d), node } : null;
}

function setTextblock(tr: Transaction, state: EditorState, name: string, attrs?: Record<string, unknown>): boolean {
  const type = state.schema.nodes[name];
  if (!type) return false;
  const cur = state.apply(tr);
  const { $head } = cur.selection;
  if (!$head.parent.isTextblock) return false;
  if ($head.parent.type === type && (!attrs || Object.entries(attrs).every(([k, v]) => $head.parent.attrs[k] === v)))
    return true;
  const before = tr.docChanged;
  tr.setBlockType($head.pos, $head.pos, type, attrs);
  return tr.docChanged || before;
}

function toList(state: EditorState, tr: Transaction, kind: BlockKind): boolean {
  const listName = kind === "numbered" ? "ordered_list" : "bullet_list";
  const itemAttrs = {
    checked: kind === "todo" ? false : null,
    toggle: kind === "toggle" ? "open" : null,
  };
  let cur = state.apply(tr);
  if (cur.selection.$head.parent.type.name !== "paragraph") {
    setTextblock(tr, state, "paragraph");
    cur = state.apply(tr);
  }
  const item = itemOfSummary(cur, cur.selection.head);
  if (item) {
    tr.setNodeMarkup(item.pos, undefined, { ...item.node.attrs, ...itemAttrs });
    const $item = tr.doc.resolve(item.pos);
    const list = $item.parent;
    const want = cur.schema.nodes[listName];
    if (want && list.type !== want && $item.depth > 0) {
      // Markdown can't mix bullets and numbers in one list: the whole list changes.
      const listPos = $item.before($item.depth);
      tr.setNodeMarkup(listPos, want, list.attrs);
      list.forEach((_child, offset) => {
        const at = listPos + 1 + offset;
        tr.setNodeMarkup(at, undefined, {
          ...tr.doc.nodeAt(at)!.attrs,
          listType: kind === "numbered" ? "ordered" : "bullet",
          ...(kind === "numbered" ? { checked: null, toggle: null } : {}),
        });
      });
    }
    return true;
  }
  return wrapInList(tr, cur.schema, listName, itemAttrs);
}

function toQuote(state: EditorState, tr: Transaction, callout: CalloutKind | null): boolean {
  if (state.apply(tr).selection.$head.parent.type.name !== "paragraph") setTextblock(tr, state, "paragraph");
  const cur = state.apply(tr);
  const quote = quoteAround(cur);
  if (quote) {
    tr.setNodeMarkup(quote.pos, undefined, { ...quote.node.attrs, callout });
    return true;
  }
  const type = cur.schema.nodes.blockquote;
  const range = cur.selection.$from.blockRange(cur.selection.$to);
  if (!type || !range) return false;
  const wrapping = findWrapping(range, type, { callout });
  if (!wrapping) return false;
  tr.wrap(range, wrapping);
  return true;
}

/** Put `node` where the caret's block is: in place of it when it's empty, after it otherwise; a paragraph follows. */
export function insertBlock(state: EditorState, tr: Transaction, node: PMNode): boolean {
  const cur = state.apply(tr);
  const { $head } = cur.selection;
  const paragraph = cur.schema.nodes.paragraph!;
  const empty = $head.parent.isTextblock && $head.parent.content.size === 0;
  const start = $head.before();
  const end = $head.after();
  const replaceFrom = empty ? start : end;
  tr.replaceWith(replaceFrom, end, [node, paragraph.create()]);
  const after = replaceFrom + node.nodeSize;
  tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(after + 1, tr.doc.content.size))));
  return true;
}

/** Turn the caret's block into `kind`. */
export function turnInto(kind: BlockKind): Cmd {
  return (state, dispatch) => {
    const { $head } = state.selection;
    if (!$head.parent.isTextblock || $head.parent.type.name === "code_block") return false;
    const tr = state.tr;
    if (!LIST_KINDS.has(kind)) liftOutOfLists(state, tr);
    let ok: boolean;
    switch (kind) {
      case "text":
        ok = setTextblock(tr, state, "paragraph");
        break;
      case "h1":
      case "h2":
      case "h3":
        ok = setTextblock(tr, state, "heading", { level: Number(kind[1]) });
        break;
      case "code":
        ok = setTextblock(tr, state, "code_block", { language: "" });
        break;
      case "todo":
      case "bullet":
      case "numbered":
      case "toggle":
        ok = toList(state, tr, kind);
        break;
      case "quote":
        ok = toQuote(state, tr, null);
        break;
      case "callout":
        ok = toQuote(state, tr, "note");
        break;
      case "divider": {
        const hr = state.schema.nodes.hr;
        ok = !!hr && insertBlock(state, tr, hr.create());
        break;
      }
    }
    if (!ok) return false;
    dispatch?.(tr.scrollIntoView());
    return true;
  };
}

/** ⌘↩ on a to-do: check it or uncheck it (the innermost to-do around the caret). False when the caret isn't in one. */
export function toggleTodo(): Cmd {
  return (state, dispatch) => {
    const $h = state.selection.$head;
    for (let d = $h.depth; d > 0; d--) {
      const node = $h.node(d);
      if (node.type.name !== "list_item") continue;
      if (node.attrs.checked == null) return false;
      dispatch?.(state.tr.setNodeMarkup($h.before(d), undefined, { ...node.attrs, checked: !node.attrs.checked }));
      return true;
    }
    return false;
  };
}

/** What the caret's block is now, for the "Turn into" menu's check mark (null when it isn't one of the kinds). */
export function currentBlockKind(state: EditorState): BlockKind | null {
  const $h = state.selection.$head;
  const block = $h.parent;
  if (block.type.name === "heading") return (["h1", "h2", "h3"] as const)[Number(block.attrs.level) - 1] ?? null;
  if (block.type.name === "code_block") return "code";
  const item = itemOfSummary(state, $h.pos);
  if (item) {
    if (item.node.attrs.checked != null) return "todo";
    if (item.node.attrs.toggle) return "toggle";
    const list = state.doc.resolve(item.pos).parent;
    return list.type.name === "ordered_list" ? "numbered" : "bullet";
  }
  const quote = quoteAround(state);
  if (quote) return quote.node.attrs.callout ? "callout" : "quote";
  return block.type.name === "paragraph" ? "text" : null;
}
