/**
 * The composer's live styling, as ProseMirror decorations over literal markdown:
 * - inline spans (bold, italic, strike, code, links) styled, their delimiters dimmed and hidden unless the caret is in
 *   the span (markers show under the cursor, as in T3);
 * - a heading's "## " shown faintly while the caret is in it;
 * - `@path` typed as text styled like a mention chip;
 * - code blocks highlighted with highlight.js (loaded on first use; Melon's hljs theme), instead of T3's diffs
 *   highlighter.
 */
import { Extension } from "@tiptap/core";
import { Plugin, PluginKey, type EditorState } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { Node as PMNode } from "@tiptap/pm/model";
import { inlineSpans, textMentions } from "./inline.js";
import { getHljs, loadHljs } from "../hljs.js";

const OBJ = "￼";

/** A textblock's text with each inline atom as one placeholder char, so offsets match document positions. */
function blockText(node: PMNode): string {
  let s = "";
  node.forEach((c) => {
    s += c.isText ? (c.text ?? "") : OBJ;
  });
  return s;
}

const SPAN_CLASS: Record<string, string> = {
  bold: "cmp-b",
  italic: "cmp-i",
  strike: "cmp-s",
  code: "cmp-code",
  link: "cmp-link",
};

function inlineDecorations(state: EditorState): DecorationSet {
  const decos: Decoration[] = [];
  const { from: selFrom, to: selTo } = state.selection;
  const focusedHere = (a: number, b: number): boolean => selFrom <= b && selTo >= a;
  state.doc.descendants((node, pos) => {
    if (node.type.name === "codeBlock") return false;
    if (!node.isTextblock) return true;
    const start = pos + 1;
    const text = blockText(node);
    for (const sp of inlineSpans(text)) {
      const a = start + sp.from;
      const b = start + sp.to;
      const shown = focusedHere(a, b);
      decos.push(Decoration.inline(start + sp.open[1], start + sp.close[0], { class: SPAN_CLASS[sp.kind]! }));
      const mk = `cmp-mk${shown ? "" : " is-hid"}`;
      decos.push(Decoration.inline(start + sp.open[0], start + sp.open[1], { class: mk }));
      decos.push(
        Decoration.inline(start + sp.close[0], start + sp.close[1], {
          class: sp.kind === "link" ? `${mk} cmp-mk--url` : mk,
        }),
      );
    }
    for (const m of textMentions(text))
      decos.push(Decoration.inline(start + m.from, start + m.to, { class: "cmp-mention" }));
    if (node.type.name === "heading" && focusedHere(pos, pos + node.nodeSize)) {
      const marks =
        "#".repeat(Number(node.attrs.level ?? 1)) + (typeof node.attrs.space === "string" ? node.attrs.space : " ");
      decos.push(
        Decoration.widget(
          start,
          () => {
            const el = document.createElement("span");
            el.className = "cmp-hmark";
            el.textContent = marks;
            el.contentEditable = "false";
            return el;
          },
          { side: -1, key: `h${pos}:${marks}` },
        ),
      );
    }
    return false;
  });
  return DecorationSet.create(state.doc, decos);
}

/** highlight.js HTML → [from, to, class] ranges over the plain text. Pure (tested). */
export function hljsRanges(html: string): Array<{ from: number; to: number; cls: string }> {
  const out: Array<{ from: number; to: number; cls: string }> = [];
  const stack: Array<{ cls: string; from: number }> = [];
  let at = 0;
  const re = /<span class="([^"]+)">|<\/span>|&(amp|lt|gt|quot|#x27|#39);|[^<&]+|[<&]/g;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    if (m[1] != null) stack.push({ cls: m[1], from: at });
    else if (m[0] === "</span>") {
      const top = stack.pop();
      if (top && at > top.from) out.push({ from: top.from, to: at, cls: top.cls });
    } else if (m[2] != null) at += 1;
    else at += m[0].length;
  }
  return out.sort((a, b) => a.from - b.from || b.to - a.to);
}

const hlCache = new Map<string, Array<{ from: number; to: number; cls: string }>>();
function highlightRanges(lang: string, text: string): Array<{ from: number; to: number; cls: string }> | null {
  const hl = getHljs();
  if (!hl) return null;
  const key = `${lang}\u0000${text}`;
  let r = hlCache.get(key);
  if (!r) {
    const known = lang && hl.getLanguage(lang) ? lang : null;
    if (!known) return [];
    r = hljsRanges(hl.highlight(text, { language: known, ignoreIllegals: true }).value);
    hlCache.set(key, r);
    if (hlCache.size > 200) hlCache.delete(hlCache.keys().next().value!);
  }
  return r;
}

function codeDecorations(doc: PMNode, wantLoad: () => void): DecorationSet {
  const decos: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== "codeBlock") return true;
    const lang = String(node.attrs.language ?? "").toLowerCase();
    if (!lang) return false;
    const ranges = highlightRanges(lang, node.textContent);
    if (ranges == null) {
      wantLoad();
      return false;
    }
    for (const r of ranges) decos.push(Decoration.inline(pos + 1 + r.from, pos + 1 + r.to, { class: r.cls }));
    return false;
  });
  return DecorationSet.create(doc, decos);
}

const inlineKey = new PluginKey<DecorationSet>("melonInlineMarkdown");
const codeKey = new PluginKey<DecorationSet>("melonCodeHighlight");

export const LiveMarkdown = Extension.create({
  name: "melonLiveMarkdown",
  addProseMirrorPlugins() {
    let loading = false;
    return [
      new Plugin<DecorationSet>({
        key: inlineKey,
        state: {
          init: (_, state) => inlineDecorations(state),
          apply: (tr, old, _prev, state) => (tr.docChanged || tr.selectionSet ? inlineDecorations(state) : old),
        },
        props: { decorations: (state) => inlineKey.getState(state) },
      }),
      new Plugin<DecorationSet>({
        key: codeKey,
        state: {
          init: (_, state) => codeDecorations(state.doc, () => {}),
          apply: (tr, old, _prev, state) =>
            tr.docChanged || tr.getMeta(codeKey) ? codeDecorations(state.doc, () => {}) : old.map(tr.mapping, tr.doc),
        },
        props: { decorations: (state) => codeKey.getState(state) },
        view: (view) => {
          const refresh = (): void => {
            if (!view.isDestroyed) view.dispatch(view.state.tr.setMeta(codeKey, true));
          };
          const check = (): void => {
            if (getHljs() || loading) return;
            let wants = false;
            view.state.doc.descendants((n) => {
              if (n.type.name === "codeBlock" && n.attrs.language) wants = true;
              return !wants;
            });
            if (!wants) return;
            loading = true;
            void loadHljs().then(refresh);
          };
          check();
          return { update: check };
        },
      }),
    ];
  },
});
