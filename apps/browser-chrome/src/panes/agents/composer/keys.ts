/**
 * What the composer's keys do to the document (docs/AGENT-SESSIONS.md §16.4): Shift+Enter is a new line, continuing a
 * list or a quote (and ending it from an empty item); Tab / Shift+Tab nest and un-nest list items; a "```lang" line
 * becomes a code block on Enter; Backspace at the start of a heading or code block turns it back into a paragraph.
 * Enter itself sends: the component decides that before any of these run.
 */
import type { Editor } from "@tiptap/core";
import { Selection, TextSelection } from "@tiptap/pm/state";

const LIST_ITEMS = ["listItem", "taskItem"] as const;

/** The list item the caret is in (innermost), if any. */
export function listItemAt(editor: Editor): { name: "listItem" | "taskItem"; depth: number } | null {
  const { $from } = editor.state.selection;
  for (let d = $from.depth; d > 0; d--) {
    const name = $from.node(d).type.name;
    if ((LIST_ITEMS as readonly string[]).includes(name)) return { name: name as "listItem" | "taskItem", depth: d };
  }
  return null;
}

export const inCodeBlock = (editor: Editor): boolean => editor.state.selection.$from.parent.type.name === "codeBlock";

const inBlockquote = (editor: Editor): boolean => {
  const { $from } = editor.state.selection;
  for (let d = $from.depth; d > 0; d--) if ($from.node(d).type.name === "blockquote") return true;
  return false;
};

/** "```ts" alone on a top-level line, then Enter: a code block in that language. */
export function convertFenceOnEnter(editor: Editor): boolean {
  const { $from, empty } = editor.state.selection;
  if (!empty || $from.parent.type.name !== "paragraph" || $from.depth !== 1) return false;
  const text = $from.parent.textContent;
  const m = /^(`{3,}|~{3,})([\w+#.-]*)$/.exec(text);
  if (!m || $from.parentOffset !== text.length) return false;
  const start = $from.before();
  const tr = editor.state.tr.delete($from.start(), $from.end());
  tr.setBlockType(start, start + 1, editor.schema.nodes.codeBlock!, {
    language: m[2] || null,
    fence: text,
    close: m[1],
  });
  editor.view.dispatch(tr.scrollIntoView());
  return true;
}

/** Shift+Enter: a new line in the same kind of block. */
export function newline(editor: Editor): boolean {
  if (inCodeBlock(editor)) return editor.commands.insertContent("\n");
  const li = listItemAt(editor);
  const { $from } = editor.state.selection;
  if (li) {
    // An empty item ends the list (or steps out one level).
    if ($from.parent.content.size === 0) return editor.commands.liftListItem(li.name);
    return editor.commands.splitListItem(li.name);
  }
  if (inBlockquote(editor) && $from.parent.content.size === 0) return editor.commands.lift("blockquote");
  return editor.commands.splitBlock();
}

/** Tab / Shift+Tab in a list: nest under the previous item, or step out. True when it was a list (the key is used). */
export function indent(editor: Editor, out: boolean): boolean {
  const li = listItemAt(editor);
  if (!li) {
    if (inCodeBlock(editor) && !out) return editor.commands.insertContent("  ");
    return false;
  }
  if (out) editor.commands.liftListItem(li.name);
  else editor.commands.sinkListItem(li.name);
  return true;
}

/** Backspace at the very start of a heading or code block: back to a paragraph (its text stays). */
export function unwrapAtStart(editor: Editor): boolean {
  const { $from, empty } = editor.state.selection;
  if (!empty || $from.parentOffset !== 0) return false;
  const name = $from.parent.type.name;
  if (name === "heading") return editor.commands.setNode("paragraph");
  if (name === "codeBlock" && $from.parent.content.size === 0) return editor.commands.setNode("paragraph");
  return false;
}

export const atDocStart = (editor: Editor): boolean => {
  const sel = editor.state.selection;
  return sel.empty && sel.from === Selection.atStart(editor.state.doc).from;
};
export const atDocEnd = (editor: Editor): boolean => {
  const sel = editor.state.selection;
  return sel.empty && sel.from === Selection.atEnd(editor.state.doc).from;
};

/** Put the caret at the start or end of the document. */
export function caretTo(editor: Editor, where: "start" | "end"): void {
  const sel = where === "start" ? Selection.atStart(editor.state.doc) : Selection.atEnd(editor.state.doc);
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, sel.from)));
}
