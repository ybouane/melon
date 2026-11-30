/**
 * Notion-like blocks on top of Crepe's schema (docs/NOTES.md §5.1).
 *
 * Compatibility rule: notes are Yjs documents that older editors (an old Mac build, the page bundled in an old
 * Melon Mobile) also open. y-prosemirror DELETES an element whose node type the opening schema doesn't know, so no
 * block here adds a node type. Every block is an existing node with an optional attribute (null by default, so plain
 * nodes carry nothing extra); an editor that doesn't know the attribute ignores it and shows the plain node:
 *
 * - to-do: a list item with `checked` (GFM, already in every editor);
 * - toggle: a bullet list item with `toggle: "open" | "closed"`; the first paragraph is the summary, the rest folds.
 *   Older editors show a bullet with its nested blocks. Markdown: a bullet item (as Notion exports it);
 * - callout: a blockquote with `callout: "note" | "tip" | "important" | "warning" | "caution"`. Older editors show a
 *   quote. Markdown: a GitHub alert (`> [!NOTE]`), read back on import.
 */
import { schemaCtx } from "@milkdown/kit/core";
import { extendListItemSchemaForTask } from "@milkdown/kit/preset/gfm";
import { blockquoteSchema } from "@milkdown/kit/preset/commonmark";
import { InputRule } from "@milkdown/kit/prose/inputrules";
import type { Node as PMNode, NodeType, Schema } from "@milkdown/kit/prose/model";
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet, type EditorView } from "@milkdown/kit/prose/view";
import { findWrapping } from "@milkdown/kit/prose/transform";
import { $inputRule, $prose, $remark } from "@milkdown/kit/utils";

export const CALLOUT_KINDS = ["note", "tip", "important", "warning", "caution"] as const;
export type CalloutKind = (typeof CALLOUT_KINDS)[number];
export const isCalloutKind = (v: unknown): v is CalloutKind =>
  typeof v === "string" && (CALLOUT_KINDS as readonly string[]).includes(v);

export type ToggleState = "open" | "closed";
const toggleOf = (v: unknown): ToggleState | null => (v === "open" || v === "closed" ? v : null);

// ── Markdown: GitHub alerts ⇄ callouts ────────────────────────────────────────────────────────────────────────────

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  callout?: CalloutKind;
  [k: string]: unknown;
}

const MARKER = /^\[!(note|tip|important|warning|caution)\][ \t]*(?:\r?\n)?/i;

/** A blockquote whose first line is `[!NOTE]` (any GitHub alert kind) becomes a callout; the marker is dropped. */
export function liftCalloutMarkers(tree: MdNode): void {
  const walk = (node: MdNode): void => {
    if (node.type === "blockquote") markCallout(node);
    node.children?.forEach(walk);
  };
  walk(tree);
}

function markCallout(quote: MdNode): void {
  const para = quote.children?.[0];
  if (!para || para.type !== "paragraph" || !para.children?.length) return;
  const first = para.children[0]!;
  if (first.type !== "text" || typeof first.value !== "string") return;
  const m = MARKER.exec(first.value);
  if (!m) return;
  const rest = first.value.slice(m[0].length);
  if (rest) first.value = rest;
  else {
    para.children.shift();
    // The marker's own line ends in a break (remark's line-break pass turned the newline into one).
    if (para.children[0]?.type === "break") para.children.shift();
  }
  if (!para.children.length) quote.children!.shift();
  quote.callout = m[1]!.toLowerCase() as CalloutKind;
}

export const remarkCallout = $remark("melonRemarkCallout", () => () => (tree: unknown) => {
  liftCalloutMarkers(tree as MdNode);
});

// ── Schema: optional attributes on existing nodes ────────────────────────────────────────────────────────────────

export const calloutSchema = blockquoteSchema.extendSchema((prev) => (ctx) => {
  const base = prev(ctx);
  return {
    ...base,
    attrs: { ...base.attrs, callout: { default: null } },
    parseDOM: [
      {
        tag: "blockquote[data-callout]",
        getAttrs: (dom) => {
          const kind = (dom as HTMLElement).dataset.callout;
          return { callout: isCalloutKind(kind) ? kind : "note" };
        },
      },
      ...(base.parseDOM ?? []),
    ],
    toDOM: (node) => {
      const kind = node.attrs.callout;
      if (!isCalloutKind(kind)) return base.toDOM!(node);
      return ["blockquote", { class: `nte-callout is-${kind}`, "data-callout": kind }, 0];
    },
    parseMarkdown: {
      match: ({ type }) => type === "blockquote",
      runner: (state, node, type) => {
        const kind = (node as MdNode).callout;
        state
          .openNode(type, isCalloutKind(kind) ? { callout: kind } : undefined)
          .next(node.children)
          .closeNode();
      },
    },
    toMarkdown: {
      match: (node) => node.type.name === "blockquote",
      runner: (state, node) => {
        state.openNode("blockquote");
        const kind = node.attrs.callout;
        if (!isCalloutKind(kind)) {
          state.next(node.content).closeNode();
          return;
        }
        // `> [!NOTE]` on the first line (raw, so it isn't escaped), the callout's text from the next line on.
        const marker = `[!${kind.toUpperCase()}]`;
        const first = node.firstChild;
        if (first?.type.name === "paragraph") {
          state.openNode("paragraph").addNode("html", undefined, `${marker}\n`).next(first.content).closeNode();
          node.forEach((child, _o, i) => i > 0 && state.next(child));
        } else {
          state.addNode("html", undefined, marker).next(node.content);
        }
        state.closeNode();
      },
    },
  };
});

export const toggleItemSchema = extendListItemSchemaForTask.extendSchema((prev) => (ctx) => {
  const base = prev(ctx);
  return {
    ...base,
    attrs: { ...base.attrs, toggle: { default: null } },
    parseDOM: (base.parseDOM ?? []).map((rule) => ({
      ...rule,
      getAttrs: (dom: HTMLElement | string) => {
        const attrs = "getAttrs" in rule && rule.getAttrs ? rule.getAttrs(dom as HTMLElement) : {};
        if (attrs === false) return false;
        const toggle = typeof dom === "string" ? null : toggleOf(dom.dataset.toggle);
        return { ...(attrs ?? {}), toggle };
      },
    })),
    toDOM: (node) => {
      const out = base.toDOM!(node);
      const toggle = toggleOf(node.attrs.toggle);
      if (!toggle || !Array.isArray(out) || typeof out[1] !== "object" || out[1] === null || Array.isArray(out[1]))
        return out;
      return [out[0], { ...(out[1] as Record<string, unknown>), "data-toggle": toggle }, ...out.slice(2)] as typeof out;
    },
  };
});

// ── Markdown shortcuts ───────────────────────────────────────────────────────────────────────────────────────────

/**
 * `[] `, `[ ] ` or `[x] ` at the start of a paragraph: a to-do. In a plain paragraph it wraps the paragraph in a
 * list; in a list item that isn't a to-do yet it marks it (GFM's own rule only knows `[ ] ` and `[x] ` there).
 */
export function todoInputRule(schema: Schema): InputRule {
  return new InputRule(/^\[([ xX]?)\] $/, (state, match, start, end) => {
    const $start = state.doc.resolve(start);
    const para = $start.parent;
    if (para.type.name !== "paragraph" || $start.parentOffset !== 0) return null;
    const checked = match[1]!.toLowerCase() === "x";
    const item = $start.depth >= 1 ? $start.node($start.depth - 1) : null;
    const tr = state.tr.delete(start, end);
    if (item?.type.name === "list_item" && $start.index($start.depth - 1) === 0) {
      if (item.attrs.checked != null) return null;
      tr.setNodeMarkup($start.before($start.depth - 1), undefined, { ...item.attrs, checked, toggle: null });
      return tr;
    }
    return wrapInList(tr, schema, "bullet_list", { checked }) ? tr : null;
  });
}

export const todoShortcut = $inputRule((ctx) => todoInputRule(ctx.get(schemaCtx)));

/** Wrap the textblock at the selection in a list of `listName`, its item getting `itemAttrs`. */
export function wrapInList(
  tr: Transaction,
  schema: Schema,
  listName: "bullet_list" | "ordered_list",
  itemAttrs: Record<string, unknown> = {},
): boolean {
  const listType = schema.nodes[listName];
  const itemType = schema.nodes.list_item;
  if (!listType || !itemType) return false;
  const { $from, $to } = tr.selection;
  const range = $from.blockRange($to);
  if (!range) return false;
  const wrapping = findWrapping(range, listType);
  if (!wrapping) return false;
  const attrs = {
    listType: listName === "ordered_list" ? "ordered" : "bullet",
    label: listName === "ordered_list" ? "1." : "•",
    spread: false,
    ...itemAttrs,
  };
  tr.wrap(
    range,
    wrapping.map((w) => (w.type === itemType ? { type: itemType, attrs } : w)),
  );
  return true;
}

// ── Toggles and callouts in the view ─────────────────────────────────────────────────────────────────────────────

export const blockViewKey = new PluginKey<DecorationSet>("melon-note-blocks");

function decorate(doc: PMNode): DecorationSet {
  const decos: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === "list_item") {
      const toggle = toggleOf(node.attrs.toggle);
      if (toggle) {
        const cls = `nte-toggle${toggle === "open" ? " is-open" : ""}${node.childCount < 2 ? " is-empty" : ""}`;
        decos.push(Decoration.node(pos, pos + node.nodeSize, { class: cls }));
      }
    }
    return node.isBlock && !node.isTextblock;
  });
  return DecorationSet.create(doc, decos);
}

/** The list item (position + node) whose own first paragraph holds `pos`, or null. */
export function itemOfSummary(state: EditorState, pos: number): { pos: number; node: PMNode } | null {
  const $pos = state.doc.resolve(pos);
  for (let d = $pos.depth; d > 0; d--) {
    const node = $pos.node(d);
    if (node.type.name === "list_item") {
      return $pos.index(d) === 0 && d === $pos.depth - 1 ? { pos: $pos.before(d), node } : null;
    }
  }
  return null;
}

/** The innermost closed toggle whose folded part (anything after its summary) holds `pos`. */
export function closedToggleHiding(state: EditorState, pos: number): { pos: number; node: PMNode } | null {
  const $pos = state.doc.resolve(pos);
  let found: { pos: number; node: PMNode } | null = null;
  for (let d = 1; d <= $pos.depth; d++) {
    const node = $pos.node(d);
    if (node.type.name === "list_item" && node.attrs.toggle === "closed" && d < $pos.depth && $pos.index(d) > 0) {
      found = { pos: $pos.before(d), node };
      break;
    }
  }
  return found;
}

export function setToggle(tr: Transaction, pos: number, toggle: ToggleState | null): Transaction {
  const node = tr.doc.nodeAt(pos);
  if (!node || node.type.name !== "list_item") return tr;
  return tr.setNodeMarkup(pos, undefined, { ...node.attrs, toggle });
}

function nodeTypeNamed(state: EditorState, name: string): NodeType | undefined {
  return state.schema.nodes[name];
}

/**
 * Enter at the end of an open toggle's summary goes into the toggle (a new first line inside), not to a new sibling
 * that would take the folded blocks with it; on a closed toggle it starts the next toggle after the whole block.
 */
export function enterInToggle(state: EditorState, dispatch?: (tr: Transaction) => void): boolean {
  const sel = state.selection;
  if (!sel.empty) return false;
  const $head = sel.$head;
  if ($head.parentOffset !== $head.parent.content.size) return false;
  const item = itemOfSummary(state, sel.head);
  if (!item || !toggleOf(item.node.attrs.toggle)) return false;
  if (!$head.parent.content.size) return false; // an empty summary: the list's own Enter (lift out) applies
  const paragraph = nodeTypeNamed(state, "paragraph");
  if (!paragraph) return false;
  if (!dispatch) return true;
  const tr = state.tr;
  if (item.node.attrs.toggle === "open") {
    const at = $head.after();
    tr.insert(at, paragraph.create());
    tr.setSelection(TextSelection.create(tr.doc, at + 1));
  } else {
    const at = item.pos + item.node.nodeSize;
    const next = item.node.type.create({ ...item.node.attrs, toggle: "open", checked: null }, paragraph.create());
    tr.insert(at, next);
    tr.setSelection(TextSelection.create(tr.doc, at + 2));
  }
  dispatch(tr.scrollIntoView());
  return true;
}

/**
 * Keeps the caret out of folded content: moving into a closed toggle's hidden blocks lands on its summary (going
 * up) or after the toggle (going down); an edit that puts the caret there (undo, a remote change) opens the toggle.
 */
export function keepCaretVisible(oldState: EditorState, state: EditorState, docChanged: boolean): Transaction | null {
  const sel = state.selection;
  const hidden = closedToggleHiding(state, sel.head);
  if (!hidden) return null;
  const tr = state.tr;
  if (docChanged) return setToggle(tr, hidden.pos, "open");
  if (sel.head < oldState.selection.head) {
    const summaryEnd = hidden.pos + 1 + hidden.node.child(0).nodeSize - 1;
    return tr.setSelection(TextSelection.create(state.doc, summaryEnd));
  }
  const after = hidden.pos + hidden.node.nodeSize;
  const target = TextSelection.findFrom(state.doc.resolve(Math.min(after, state.doc.content.size)), 1, true);
  if (target) return tr.setSelection(target);
  return setToggle(tr, hidden.pos, "open");
}

/** Clicking a callout's icon: the next kind. */
export function cycleCallout(state: EditorState, pos: number): Transaction | null {
  const node = state.doc.nodeAt(pos);
  if (!node || !isCalloutKind(node.attrs.callout)) return null;
  const next = CALLOUT_KINDS[(CALLOUT_KINDS.indexOf(node.attrs.callout) + 1) % CALLOUT_KINDS.length];
  return state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, callout: next });
}

/** The position of the node drawn by `el` (a node view's outer element), or null. */
function posOfNodeDom(view: EditorView, el: Element, name: string): number | null {
  let found: number | null = null;
  view.state.doc.descendants((node, pos) => {
    if (found != null) return false;
    if (node.type.name === name && view.nodeDOM(pos) === el) found = pos;
    return found == null && !node.isTextblock;
  });
  return found;
}

/** ```` ``` ```` (or ```` ```lang ````) then Enter: a code block. */
export function fenceOnEnter(state: EditorState, dispatch?: (tr: Transaction) => void): boolean {
  const sel = state.selection;
  if (!sel.empty || sel.$head.parent.type.name !== "paragraph") return false;
  const m = /^```([\w+#.-]*)$/.exec(sel.$head.parent.textContent);
  const code = state.schema.nodes.code_block;
  if (!m || !code) return false;
  if (dispatch) {
    const start = sel.$head.start();
    const tr = state.tr.delete(start, start + sel.$head.parent.content.size);
    tr.setBlockType(start, start, code, { language: m[1] ?? "" });
    dispatch(tr.scrollIntoView());
  }
  return true;
}

export const blockViewPlugin = $prose(
  () =>
    new Plugin<DecorationSet>({
      key: blockViewKey,
      state: {
        init: (_, state) => decorate(state.doc),
        apply: (tr, old) => (tr.docChanged ? decorate(tr.doc) : old),
      },
      appendTransaction: (trs, oldState, newState) =>
        keepCaretVisible(
          oldState,
          newState,
          trs.some((t) => t.docChanged),
        ),
      props: {
        decorations: (state) => blockViewKey.getState(state),
        handleDOMEvents: {
          // Before the keymaps (a list's Enter would split the toggle and carry its folded blocks away).
          keydown: (view, event) => {
            if (event.key !== "Enter" || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return false;
            if (event.isComposing || view.composing) return false;
            if (enterInToggle(view.state, view.dispatch) || fenceOnEnter(view.state, view.dispatch)) {
              event.preventDefault();
              return true;
            }
            return false;
          },
          pointerdown: (view, event) => {
            const target = event.target as Element | null;
            if (!target || event.button !== 0) return false;
            // A toggle's chevron (Crepe draws the label; for a toggle it's the chevron).
            const label = target.closest(".label-wrapper");
            const block = label?.closest(".milkdown-list-item-block.nte-toggle");
            if (label && block && view.dom.contains(block)) {
              event.preventDefault();
              // Read-only: open and close on this screen only (the folded state is part of the document).
              if (!view.editable) {
                block.classList.toggle("is-open");
                return true;
              }
              const pos = posOfNodeDom(view, block, "list_item");
              const node = pos == null ? null : view.state.doc.nodeAt(pos);
              if (pos == null || !node || node.type.name !== "list_item") return true;
              view.dispatch(setToggle(view.state.tr, pos, node.attrs.toggle === "open" ? "closed" : "open"));
              return true;
            }
            // A callout's icon (its left gutter).
            const quote = target.closest("blockquote.nte-callout");
            if (quote && view.editable && view.dom.contains(quote)) {
              const rect = quote.getBoundingClientRect();
              const gutter = parseFloat(getComputedStyle(quote).paddingLeft) || 40;
              if ((event as PointerEvent).clientX - rect.left > gutter) return false;
              const pos = posOfNodeDom(view, quote, "blockquote");
              const tr = pos == null ? null : cycleCallout(view.state, pos);
              if (!tr) return false;
              event.preventDefault();
              view.dispatch(tr);
              return true;
            }
            return false;
          },
        },
      },
    }),
);

/** Every block plugin, for `editor.use(…)` after Crepe's own (so the schema extensions win). */
export const noteBlocks = [remarkCallout, calloutSchema, toggleItemSchema, todoShortcut, blockViewPlugin].flat();
