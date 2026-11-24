/**
 * Markdown ⇄ composer document. The serializer is the contract: `docToMarkdown` gives the exact string sent to the
 * provider, and `docToMarkdown(markdownToDoc(md)) === md` for every string (tested), so a restored draft, a recalled
 * prompt or a paste sends back what it was. T3 keeps the same promise with a source map
 * (`composer-rich-text-doc.ts` `serializeEditorDoc`); Melon keeps inline markdown literal, so only blocks need care.
 *
 * Lines map to blocks one to one: a paragraph, heading, quote line, list item or rule is one line; a code block is its
 * fence, its lines and its closing fence. Blocks are joined with "\n".
 */
import type { JSONContent } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";

type J = JSONContent;

const textContent = (s: string): J[] => (s ? [{ type: "text", text: s }] : []);
const para = (s: string): J => ({ type: "paragraph", content: textContent(s) });

const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const HEADING = /^(#{1,6})([ \t]+)(.*)$/;
const QUOTE = /^( {0,3}> ?)(.*)$/;
const TASK = /^([ \t]*)([-*+])([ \t]+)\[([ xX])\]([ \t]+)(.*)$/;
const TASK_EMPTY = /^([ \t]*)([-*+])([ \t]+)\[([ xX])\]()()$/;
const BULLET = /^([ \t]*)([-*+])([ \t]+)(.*)$/;
const ORDERED = /^([ \t]*)(\d{1,9})([.)])([ \t]+)(.*)$/;

interface ListLine {
  kind: "bullet" | "ordered" | "task";
  indent: string;
  marker: string;
  delim?: string;
  num?: number;
  space: string;
  checked?: boolean;
  box?: string;
  markerSpace?: string;
  text: string;
  /** Where the item's content starts: a nested item must reach it. */
  contentCol: number;
}

export function parseListLine(line: string): ListLine | null {
  let m = TASK.exec(line) ?? TASK_EMPTY.exec(line);
  if (m) {
    const [, indent, marker, markerSpace, x, space, text] = m;
    return {
      kind: "task",
      indent: indent!,
      marker: marker!,
      markerSpace: markerSpace!,
      checked: x !== " ",
      box: `[${x}]`,
      space: space!,
      text: text!,
      contentCol: indent!.length + marker!.length + markerSpace!.length + 3 + space!.length,
    };
  }
  m = ORDERED.exec(line);
  if (m) {
    const [, indent, num, delim, space, text] = m;
    return {
      kind: "ordered",
      indent: indent!,
      marker: num!,
      num: Number(num),
      delim: delim!,
      space: space!,
      text: text!,
      contentCol: indent!.length + num!.length + 1 + space!.length,
    };
  }
  m = BULLET.exec(line);
  if (m && !HR.test(line)) {
    const [, indent, marker, space, text] = m;
    return {
      kind: "bullet",
      indent: indent!,
      marker: marker!,
      space: space!,
      text: text!,
      contentCol: indent!.length + 1 + space!.length,
    };
  }
  return null;
}

const listKey = (l: ListLine): string => (l.kind === "ordered" ? `o${l.delim}` : `${l.kind[0]}${l.marker}`);

function itemNode(l: ListLine, depth: number): J {
  const common = { num: l.kind === "ordered" ? l.marker : null, space: l.space, indent: l.indent, depth };
  if (l.kind === "task")
    return {
      type: "taskItem",
      attrs: { ...common, checked: !!l.checked, box: l.box === "[X]" ? "[X]" : null, markerSpace: l.markerSpace },
      content: [para(l.text)],
    };
  return { type: "listItem", attrs: common, content: [para(l.text)] };
}

function listNode(l: ListLine): J {
  if (l.kind === "ordered") return { type: "orderedList", attrs: { start: l.num, delim: l.delim }, content: [] };
  if (l.kind === "task") return { type: "taskList", attrs: { marker: l.marker }, content: [] };
  return { type: "bulletList", attrs: { marker: l.marker }, content: [] };
}

interface Open {
  list: J;
  key: string;
  indentLen: number;
  lastItem: J;
  lastCol: number;
}

/** Markdown → composer document JSON. Anything it can't represent exactly stays a plain line. */
export function markdownToDoc(md: string): J {
  const lines = md.split("\n");
  const blocks: J[] = [];
  let stack: Open[] = [];
  let quote: J | null = null;
  const closeLists = (): void => {
    stack = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // Code fences: everything to the closing fence is code, verbatim.
    const fo = FENCE_OPEN.exec(line);
    if (fo && !(fo[2]![0] === "`" && fo[3]!.includes("`"))) {
      closeLists();
      quote = null;
      const fence = fo[2]!;
      const body: string[] = [];
      let close: string | null = null;
      let j = i + 1;
      for (; j < lines.length; j++) {
        const cl = lines[j]!;
        const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(cl);
        if (m && m[1]![0] === fence[0] && m[1]!.length >= fence.length) {
          close = cl;
          break;
        }
        body.push(cl);
      }
      const lang = fo[3]!.trim().split(/\s+/)[0] || null;
      blocks.push({
        type: "codeBlock",
        attrs: { language: lang, fence: line, close, noBody: body.length === 0 },
        content: textContent(body.join("\n")),
      });
      i = close != null ? j : lines.length;
      continue;
    }
    const li = parseListLine(line);
    if (li) {
      quote = null;
      const L = li.indent.length;
      while (stack.length && L < stack[stack.length - 1]!.indentLen) stack.pop();
      const top = stack[stack.length - 1];
      const key = listKey(li);
      let target: Open | undefined;
      if (top && L >= top.lastCol) {
        // Nested under the previous item.
        const list = listNode(li);
        (top.lastItem.content ??= []).push(list);
        target = { list, key, indentLen: L, lastItem: list, lastCol: 0 };
        stack.push(target);
      } else if (top && top.key === key) {
        target = top;
      } else {
        if (top) stack.pop();
        const parent = stack[stack.length - 1];
        const list = listNode(li);
        if (parent) (parent.lastItem.content ??= []).push(list);
        else blocks.push(list);
        target = { list, key, indentLen: L, lastItem: list, lastCol: 0 };
        stack.push(target);
      }
      const item = itemNode(li, stack.length - 1);
      target.list.content!.push(item);
      target.lastItem = item;
      target.lastCol = li.contentCol;
      continue;
    }
    closeLists();
    const q = QUOTE.exec(line);
    if (q) {
      if (!quote || quote.attrs!.prefix !== q[1]) {
        quote = { type: "blockquote", attrs: { prefix: q[1] }, content: [] };
        blocks.push(quote);
      }
      quote.content!.push(para(q[2]!));
      continue;
    }
    quote = null;
    if (HR.test(line)) {
      blocks.push({ type: "horizontalRule", attrs: { source: line } });
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      blocks.push({ type: "heading", attrs: { level: h[1]!.length, space: h[2] }, content: textContent(h[3]!) });
      continue;
    }
    blocks.push(para(line));
  }
  if (!blocks.length) blocks.push(para(""));
  return { type: "doc", content: blocks };
}

// ── Serializing ─────────────────────────────────────────────────────────────────────────────────

/** A textblock's text, chips as their source. */
export function inlineMarkdown(node: PMNode): string {
  let out = "";
  node.forEach((child) => {
    if (child.isText) out += child.text ?? "";
    else if (child.type.name === "chip") out += String(child.attrs.source ?? "");
    else if (child.type.name === "hardBreak") out += "\n";
    else out += child.textContent;
  });
  return out;
}

function listLines(list: PMNode, depth: number, col: number, out: string[]): void {
  const type = list.type.name;
  let prevNum: number | null = null;
  let index = 0;
  list.forEach((item) => {
    const a = item.attrs as Record<string, unknown>;
    // The written indent holds while the item stays at the depth it was written at.
    const own = a.depth === depth && typeof a.indent === "string";
    const indent = own ? (a.indent as string) : " ".repeat(col);
    let marker: string;
    if (type === "orderedList") {
      // The number as written ("01"), else one past the previous item's.
      const n =
        own && typeof a.num === "string"
          ? (a.num as string)
          : String(prevNum != null ? prevNum + 1 : index === 0 ? Number(list.attrs.start ?? 1) : 1);
      prevNum = Number(n);
      marker = `${n}${String(list.attrs.delim ?? ".")}`;
    } else if (type === "taskList") {
      const box = a.checked ? (a.box === "[X]" ? "[X]" : "[x]") : "[ ]";
      marker = `${String(list.attrs.marker ?? "-")}${typeof a.markerSpace === "string" ? a.markerSpace : " "}${box}`;
    } else marker = String(list.attrs.marker ?? "-");
    const space = typeof a.space === "string" ? a.space : " ";
    const childCol = indent.length + marker.length + space.length;
    let first = true;
    item.forEach((child) => {
      if (child.type.name === "paragraph") {
        out.push(
          first
            ? `${indent}${marker}${space}${inlineMarkdown(child)}`
            : `${" ".repeat(childCol)}${inlineMarkdown(child)}`,
        );
        first = false;
      } else if (/List$/.test(child.type.name)) {
        if (first) {
          out.push(`${indent}${marker}${space === " " ? "" : space}`);
          first = false;
        }
        listLines(child, depth + 1, childCol, out);
      }
    });
    if (first) out.push(`${indent}${marker}`);
    index++;
  });
}

function codeLines(block: PMNode, out: string[]): void {
  const a = block.attrs as Record<string, unknown>;
  const lang = typeof a.language === "string" ? a.language : "";
  const fence = typeof a.fence === "string" && a.fence ? a.fence : "```" + lang;
  out.push(fence);
  const text = block.textContent;
  if (text !== "" || !a.noBody) out.push(...text.split("\n"));
  if (a.close !== null) out.push(typeof a.close === "string" ? a.close : "```");
}

/** The document as the exact markdown string to send. */
export function docToMarkdown(doc: PMNode): string {
  const out: string[] = [];
  doc.forEach((block) => {
    switch (block.type.name) {
      case "paragraph":
        out.push(inlineMarkdown(block));
        break;
      case "heading":
        out.push(
          `${"#".repeat(Number(block.attrs.level ?? 1))}${typeof block.attrs.space === "string" ? block.attrs.space : " "}${inlineMarkdown(block)}`,
        );
        break;
      case "blockquote": {
        const prefix = typeof block.attrs.prefix === "string" ? block.attrs.prefix : "> ";
        block.forEach((p) => out.push(`${prefix}${inlineMarkdown(p)}`));
        break;
      }
      case "bulletList":
      case "orderedList":
      case "taskList":
        listLines(block, 0, 0, out);
        break;
      case "codeBlock":
        codeLines(block, out);
        break;
      case "horizontalRule":
        out.push(typeof block.attrs.source === "string" && block.attrs.source ? block.attrs.source : "---");
        break;
      default:
        out.push(block.textContent);
    }
  });
  return out.join("\n");
}

// ── List continuation (shared by the rich and plain composers) ──────────────────────────────────

/**
 * What Shift+Enter does at the end of a list line: the next item's prefix ("- ", "3. ", "- [ ] ", indent kept), or
 * `lift` when the item is empty (Enter on an empty item ends the list, as in every editor). Null when it isn't a list
 * line.
 */
export function continueListLine(line: string): { prefix: string } | { lift: true } | null {
  const l = parseListLine(line) ?? parseListLine(line + " ");
  if (!l) return null;
  if (!l.text.trim()) return { lift: true };
  if (l.kind === "ordered") {
    const next = String(l.num! + 1).padStart(l.marker.length, "0");
    return { prefix: `${l.indent}${next}${l.delim}${l.space}` };
  }
  if (l.kind === "task") return { prefix: `${l.indent}${l.marker}${l.markerSpace}[ ]${l.space}` };
  return { prefix: `${l.indent}${l.marker}${l.space}` };
}

/** Plain composer: Shift+Enter at `caret` in `text`, with list continuation. Returns the new text and caret. */
export function plainNewline(text: string, caret: number): { text: string; caret: number } {
  const lineStart = text.lastIndexOf("\n", caret - 1) + 1;
  const lineEndRaw = text.indexOf("\n", caret);
  const lineEnd = lineEndRaw < 0 ? text.length : lineEndRaw;
  const line = text.slice(lineStart, lineEnd);
  // Continue only from the end of a list line.
  const c = caret === lineEnd ? continueListLine(line) : null;
  if (c && "lift" in c) {
    const t = text.slice(0, lineStart) + text.slice(lineEnd);
    return { text: t, caret: lineStart };
  }
  const insert = "\n" + (c && "prefix" in c ? c.prefix : "");
  return { text: text.slice(0, caret) + insert + text.slice(caret), caret: caret + insert.length };
}

/** Plain composer: Tab / Shift+Tab on a list line indents or outdents it by two spaces. */
export function plainIndent(text: string, caret: number, out: boolean): { text: string; caret: number } | null {
  const lineStart = text.lastIndexOf("\n", caret - 1) + 1;
  const lineEndRaw = text.indexOf("\n", caret);
  const line = text.slice(lineStart, lineEndRaw < 0 ? text.length : lineEndRaw);
  if (!parseListLine(line) && !parseListLine(line + " ")) return null;
  if (out) {
    const n = /^ {1,2}|^\t/.exec(line)?.[0].length ?? 0;
    if (!n) return { text, caret };
    return {
      text: text.slice(0, lineStart) + line.slice(n) + text.slice(lineStart + line.length),
      caret: Math.max(lineStart, caret - n),
    };
  }
  return { text: text.slice(0, lineStart) + "  " + text.slice(lineStart), caret: caret + 2 };
}
