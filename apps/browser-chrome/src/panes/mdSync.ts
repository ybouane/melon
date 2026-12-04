/**
 * Keeps the editor's Markdown split view in step: the source (Monaco) and the rendered preview scroll together by
 * source line, and a selection on either side shows on the other.
 *
 * Scroll: preview blocks carry `data-source-line` / `data-source-end` (see `renderMarkdown`); their offsets become
 * anchors, interpolated in between. Only the side the person is using drives (the last one that saw a wheel, pointer,
 * key or touch); scrolling the other side programmatically never echoes back.
 *
 * Selection: a selection in the source is highlighted in the preview (the exact text when it can be found in its block,
 * else the block), and the cursor's block is marked softly and kept in view. A selection in the preview selects the
 * matching source range (or its blocks' lines) without taking focus.
 */
import type { editor as MonacoEditor, IDisposable } from "monaco-editor";
import {
  cleanAnchors,
  fromFocus,
  lineToY,
  mapRange,
  normMarkdown,
  normText,
  scrollFocus,
  yToLine,
  type Anchor,
  type Norm,
} from "./mdSourceMap.js";

type Side = "source" | "preview";
type Editor = MonacoEditor.IStandaloneCodeEditor;

const SEL_HIGHLIGHT = "md-sync-sel";
const BLOCK_CLASS = "md-sync-block";
const CURSOR_CLASS = "md-sync-cursor";
const SRC_DECORATION = "ed-sync-src";
/** Monaco's ScrollType.Immediate: a synced scroll lands at once, not animated (it would lag behind the other side). */
const IMMEDIATE = 1;

interface Block {
  el: HTMLElement;
  line: number;
  end: number;
}

/** CSS Custom Highlights, where the engine has them. */
const highlights = (): { set(name: string, h: unknown): void; delete(name: string): void } | null =>
  (globalThis.CSS as unknown as { highlights?: { set(name: string, h: unknown): void; delete(name: string): void } })?.highlights ?? null;
const HighlightCtor = (): (new (...r: Range[]) => unknown) | null =>
  (globalThis as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight ?? null;

/** The rendered text of `el`, reduced for matching, with a map back to text-node positions. */
function domNorm(el: HTMLElement): { norm: Norm; points: Array<{ node: Text; offset: number }> } {
  const points: Array<{ node: Text; offset: number }> = [];
  let joined = "";
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => ((n.parentElement?.closest(".ed-codecopy") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT)),
  });
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    const t = n.data;
    for (let i = 0; i < t.length; i++) points.push({ node: n, offset: i });
    joined += t;
  }
  return { norm: normText(joined), points };
}

/** The offset of a DOM boundary point within `el`'s text (as `domNorm` joins it). */
function textOffset(el: HTMLElement, node: Node, offset: number): number {
  const r = document.createRange();
  r.selectNodeContents(el);
  try {
    r.setEnd(node, offset);
  } catch {
    return 0;
  }
  // Text inside the copy buttons isn't counted by domNorm; they hold none, so the plain length is right.
  return r.toString().length;
}

export class MarkdownSync {
  private disposers: Array<() => void> = [];
  private driver: Side | null = null;
  /** While a selection made in the preview is revealed in the source, neither side follows the other. */
  private hold = false;
  private anchors: Anchor[] | null = null;
  private blocks: Block[] | null = null;
  private frame = 0;
  private pending: Side | null = null;
  /** Set while this applies a selection to Monaco, so its own change isn't mirrored back. */
  private applying = false;
  private decorations: MonacoEditor.IEditorDecorationsCollection;
  private marked: HTMLElement[] = [];
  private cursorEl: HTMLElement | null = null;
  private holdTimer = 0;

  constructor(
    private readonly editor: Editor,
    /** The preview's scrolling box (the `.ed-md` content sits inside it). */
    private readonly scroller: HTMLElement,
  ) {
    this.decorations = editor.createDecorationsCollection();
    this.wire();
    this.schedule("source");
  }

  dispose(): void {
    cancelAnimationFrame(this.frame);
    window.clearTimeout(this.holdTimer);
    for (const d of this.disposers.splice(0)) d();
    this.clearPreviewMarks();
    this.decorations.clear();
  }

  // ── Wiring ──

  private wire(): void {
    const ed = this.editor;
    const on = (d: IDisposable) => this.disposers.push(() => d.dispose());
    const listen = (target: EventTarget, type: string, fn: (e: Event) => void, opts?: AddEventListenerOptions) => {
      target.addEventListener(type, fn, opts);
      this.disposers.push(() => target.removeEventListener(type, fn, opts));
    };
    // Who drives: the side last touched by a wheel, a pointer, a key or a finger.
    const edDom = ed.getDomNode();
    for (const type of ["wheel", "pointerdown", "keydown", "touchstart"]) {
      if (edDom) listen(edDom, type, () => (this.driver = "source"), { capture: true, passive: true });
      listen(this.scroller, type, () => (this.driver = "preview"), { capture: true, passive: true });
    }
    on(ed.onDidScrollChange((e) => {
      if (e.scrollTopChanged && this.driver !== "preview") this.schedule("source");
    }));
    listen(this.scroller, "scroll", () => {
      if (this.driver === "preview") this.schedule("preview");
    }, { passive: true });
    // The preview re-renders as the source changes, and images load: its anchors move.
    const content = () => this.scroller.querySelector<HTMLElement>(".ed-md");
    const mo = new MutationObserver(() => {
      this.invalidate();
      this.observeContent(ro, content());
      if (this.driver !== "preview") this.schedule("source");
      this.showSourceSelection();
    });
    mo.observe(this.scroller, { childList: true, subtree: true });
    const ro = new ResizeObserver(() => {
      this.invalidate();
      if (this.driver !== "preview") this.schedule("source");
    });
    ro.observe(this.scroller);
    this.observeContent(ro, content());
    this.disposers.push(() => {
      mo.disconnect();
      ro.disconnect();
    });
    // Source → preview selection.
    on(ed.onDidChangeCursorSelection(() => {
      if (this.applying) return;
      this.decorations.clear();
      this.showSourceSelection(true);
    }));
    on(ed.onDidFocusEditorText(() => {
      this.decorations.clear();
      this.showSourceSelection();
    }));
    on(ed.onDidBlurEditorText(() => this.setCursorBlock(null)));
    // Preview → source selection: only a selection made inside the preview.
    let selTimer = 0;
    listen(document, "selectionchange", () => {
      window.clearTimeout(selTimer);
      selTimer = window.setTimeout(() => this.mirrorPreviewSelection(), 60);
    });
    this.disposers.push(() => window.clearTimeout(selTimer));
  }

  private observed: Element | null = null;
  private observeContent(ro: ResizeObserver, el: Element | null): void {
    if (!el || el === this.observed) return;
    if (this.observed) ro.unobserve(this.observed);
    ro.observe(el);
    this.observed = el;
  }

  private invalidate(): void {
    this.anchors = null;
    this.blocks = null;
  }

  // ── Scroll ──

  private schedule(from: Side): void {
    if (this.hold) return;
    this.pending = from;
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      const side = this.pending;
      this.pending = null;
      if (side === "source") this.syncPreviewFromSource();
      else if (side === "preview") this.syncSourceFromPreview();
    });
  }

  private getBlocks(): Block[] {
    if (this.blocks) return this.blocks;
    const list: Block[] = [];
    for (const el of Array.from(this.scroller.querySelectorAll<HTMLElement>("[data-source-line]"))) {
      const line = Number(el.dataset.sourceLine);
      const end = Number(el.dataset.sourceEnd ?? line);
      if (line > 0) list.push({ el, line, end: Math.max(line, end) });
    }
    return (this.blocks = list);
  }

  /** Block tops (and top-level block bottoms) against their source lines, plus both ends of the document. */
  private getAnchors(): Anchor[] {
    if (this.anchors) return this.anchors;
    const base = this.scroller.getBoundingClientRect().top - this.scroller.scrollTop;
    const lineCount = this.editor.getModel()?.getLineCount() ?? 1;
    const list: Anchor[] = [
      { line: 1, y: 0 },
      { line: lineCount + 1, y: this.scroller.scrollHeight },
    ];
    for (const b of this.getBlocks()) {
      const r = b.el.getBoundingClientRect();
      if (!r.height && !r.width) continue; // not laid out (hidden)
      list.push({ line: b.line, y: r.top - base });
      // A block's end too (top-level ones), so a long code block or table scrolls through evenly.
      if (b.el.parentElement?.classList.contains("ed-md")) list.push({ line: b.end + 1, y: r.bottom - base });
    }
    return (this.anchors = cleanAnchors(list));
  }

  /** The fractional source line at a pixel offset in the editor's content. */
  private lineAtPixel(px: number): number {
    const ed = this.editor;
    const count = ed.getModel()?.getLineCount() ?? 1;
    let lo = 1;
    let hi = count;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (ed.getTopForLineNumber(mid) <= px) lo = mid;
      else hi = mid - 1;
    }
    const top = ed.getTopForLineNumber(lo);
    const next = lo < count ? ed.getTopForLineNumber(lo + 1) : ed.getScrollHeight();
    return lo + (next > top ? Math.min(1, Math.max(0, (px - top) / (next - top))) : 0);
  }

  private pixelAtLine(line: number): number {
    const ed = this.editor;
    const count = ed.getModel()?.getLineCount() ?? 1;
    const l = Math.min(count, Math.max(1, Math.floor(line)));
    const top = ed.getTopForLineNumber(l);
    if (line >= count + 1) return ed.getScrollHeight();
    const next = l < count ? ed.getTopForLineNumber(l + 1) : ed.getScrollHeight();
    return top + (line - l) * (next - top);
  }

  private syncPreviewFromSource(): void {
    const ed = this.editor;
    const layout = ed.getLayoutInfo();
    const focus = scrollFocus(ed.getScrollTop(), layout.height, ed.getScrollHeight());
    const y = lineToY(this.getAnchors(), this.lineAtPixel(focus));
    const sc = this.scroller;
    const top = Math.round(fromFocus(y, sc.clientHeight, sc.scrollHeight));
    if (Math.abs(sc.scrollTop - top) >= 1) sc.scrollTop = top;
  }

  private syncSourceFromPreview(): void {
    const sc = this.scroller;
    const focus = scrollFocus(sc.scrollTop, sc.clientHeight, sc.scrollHeight);
    const line = yToLine(this.getAnchors(), focus);
    const ed = this.editor;
    const top = fromFocus(this.pixelAtLine(line), ed.getLayoutInfo().height, ed.getScrollHeight());
    if (Math.abs(ed.getScrollTop() - top) >= 1) ed.setScrollTop(top, IMMEDIATE);
  }

  // ── Source → preview selection ──

  /** The deepest block holding a source line (a list item over its list, a row over its table). */
  private blockAt(line: number): Block | null {
    let best: Block | null = null;
    for (const b of this.getBlocks()) {
      if (b.line > line || b.end < line) continue;
      if (!best || b.end - b.line <= best.end - best.line) best = b;
    }
    return best;
  }

  /** Source text of whole lines [line, end], and the model offset it starts at. */
  private sourceLines(line: number, end: number): { text: string; offset: number } | null {
    const m = this.editor.getModel();
    if (!m) return null;
    const last = Math.min(end, m.getLineCount());
    const text = m.getValueInRange({ startLineNumber: line, startColumn: 1, endLineNumber: last, endColumn: m.getLineMaxColumn(last) }, 1 /* LF */);
    return { text, offset: m.getOffsetAt({ lineNumber: line, column: 1 }) };
  }

  private clearPreviewMarks(): void {
    highlights()?.delete(SEL_HIGHLIGHT);
    for (const el of this.marked.splice(0)) el.classList.remove(BLOCK_CLASS);
    this.setCursorBlock(null);
  }

  private setCursorBlock(el: HTMLElement | null): void {
    if (this.cursorEl === el) return;
    this.cursorEl?.classList.remove(CURSOR_CLASS);
    this.cursorEl = el;
    el?.classList.add(CURSOR_CLASS);
  }

  /** Mirror the source selection (or the cursor's block) into the preview; `reveal` scrolls it into view if needed. */
  private showSourceSelection(reveal = false): void {
    const ed = this.editor;
    const m = ed.getModel();
    const sel = ed.getSelection();
    highlights()?.delete(SEL_HIGHLIGHT);
    for (const el of this.marked.splice(0)) el.classList.remove(BLOCK_CLASS);
    if (!m || !sel) return this.setCursorBlock(null);
    if (sel.isEmpty()) {
      const b = this.blockAt(sel.positionLineNumber);
      this.setCursorBlock(ed.hasTextFocus() && b ? b.el : null);
      if (reveal && b) this.revealInPreview(b.el);
      return;
    }
    this.setCursorBlock(null);
    const range = this.previewRangeFor(sel.startLineNumber, m.getOffsetAt(sel.getStartPosition()), sel.endLineNumber, m.getOffsetAt(sel.getEndPosition()));
    const H = HighlightCtor();
    if (range && H && highlights()) {
      highlights()!.set(SEL_HIGHLIGHT, new H(range));
      if (reveal) this.revealInPreview(range);
      return;
    }
    // Not found as text: mark the blocks the selection covers.
    const first = this.blockAt(sel.startLineNumber);
    const covered = this.getBlocks().filter(
      (b) => b.line <= sel.endLineNumber && b.end >= sel.startLineNumber && !this.getBlocks().some((c) => c !== b && b.el.contains(c.el) && c.line <= sel.endLineNumber && c.end >= sel.startLineNumber),
    );
    for (const b of covered) {
      b.el.classList.add(BLOCK_CLASS);
      this.marked.push(b.el);
    }
    if (reveal && first) this.revealInPreview(first.el);
  }

  /** The preview text for a source selection, found block by block at each end. */
  private previewRangeFor(startLine: number, startOff: number, endLine: number, endOff: number): Range | null {
    // A selection ending at the start of a line ends on the line before.
    const m = this.editor.getModel()!;
    if (endLine > startLine && m.getPositionAt(endOff).column === 1) endLine--;
    const a = this.blockAt(startLine);
    const b = this.blockAt(endLine);
    if (!a || !b) return null;
    const point = (blk: Block, from: number, to: number, which: "start" | "end"): { node: Text; offset: number } | null => {
      const src = this.sourceLines(blk.line, blk.end);
      if (!src) return null;
      const s = normMarkdown(src.text, src.offset);
      const d = domNorm(blk.el);
      const hit = mapRange(s, d.norm, Math.max(from, src.offset), Math.min(to, src.offset + src.text.length));
      if (!hit) return null;
      if (which === "start") return d.points[hit.start] ?? null;
      const p = d.points[hit.end - 1];
      return p ? { node: p.node, offset: p.offset + 1 } : null;
    };
    const start = point(a, startOff, a === b ? endOff : Number.MAX_SAFE_INTEGER, "start");
    const end = point(b, a === b ? startOff : 0, endOff, "end");
    if (!start || !end) return null;
    const r = document.createRange();
    try {
      r.setStart(start.node, start.offset);
      r.setEnd(end.node, end.offset);
    } catch {
      return null;
    }
    return r.collapsed ? null : r;
  }

  /** Scroll the preview just enough to show `target` (centred when it's far away). Not a driving scroll. */
  private revealInPreview(target: HTMLElement | Range): void {
    const sc = this.scroller;
    const box = sc.getBoundingClientRect();
    const r = target.getBoundingClientRect();
    const margin = 24;
    if (r.top >= box.top + margin && r.bottom <= box.bottom - margin) return;
    if (r.top >= box.top + margin && r.height > box.height - margin * 2) return;
    const top = sc.scrollTop + (r.top - box.top) - Math.max(margin, (box.height - Math.min(r.height, box.height)) / 3);
    if (this.driver === "preview") this.driver = "source";
    sc.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
  }

  // ── Preview → source selection ──

  private mirrorPreviewSelection(): void {
    const sel = document.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;
    const range = sel.getRangeAt(0);
    if (!this.scroller.contains(range.startContainer) || !this.scroller.contains(range.endContainer)) return;
    const blockOf = (n: Node): HTMLElement | null => (n instanceof HTMLElement ? n : n.parentElement)?.closest<HTMLElement>("[data-source-line]") ?? null;
    const aEl = blockOf(range.startContainer);
    const bEl = blockOf(range.endContainer);
    if (!aEl || !bEl) return;
    // The preview shows its own selection now.
    highlights()?.delete(SEL_HIGHLIGHT);
    for (const el of this.marked.splice(0)) el.classList.remove(BLOCK_CLASS);
    const span = (el: HTMLElement) => ({ line: Number(el.dataset.sourceLine), end: Number(el.dataset.sourceEnd ?? el.dataset.sourceLine) });
    const sourceOffset = (el: HTMLElement, node: Node, offset: number, which: "start" | "end"): number | null => {
      const { line, end } = span(el);
      const src = this.sourceLines(line, end);
      if (!src) return null;
      const d = domNorm(el);
      const at = textOffset(el, node, offset);
      const s = normMarkdown(src.text, src.offset);
      // The selected part of this block: from the boundary to the block's end (start) or its start to the boundary (end).
      const hit = which === "start" ? mapRange(d.norm, s, at, Number.MAX_SAFE_INTEGER) : mapRange(d.norm, s, 0, at);
      return hit ? (which === "start" ? hit.start : hit.end) : null;
    };
    const m = this.editor.getModel();
    if (!m) return;
    let startOff: number | null;
    let endOff: number | null;
    if (aEl === bEl) {
      const { line, end } = span(aEl);
      const src = this.sourceLines(line, end);
      const d = domNorm(aEl);
      const hit = src ? mapRange(d.norm, normMarkdown(src.text, src.offset), textOffset(aEl, range.startContainer, range.startOffset), textOffset(aEl, range.endContainer, range.endOffset)) : null;
      startOff = hit?.start ?? null;
      endOff = hit?.end ?? null;
    } else {
      startOff = sourceOffset(aEl, range.startContainer, range.startOffset, "start");
      endOff = sourceOffset(bEl, range.endContainer, range.endOffset, "end");
    }
    // Not found as text: the blocks' whole lines.
    if (startOff == null) startOff = m.getOffsetAt({ lineNumber: span(aEl).line, column: 1 });
    if (endOff == null) {
      const last = Math.min(span(bEl).end, m.getLineCount());
      endOff = m.getOffsetAt({ lineNumber: last, column: m.getLineMaxColumn(last) });
    }
    if (endOff <= startOff) return;
    const s = m.getPositionAt(startOff);
    const e = m.getPositionAt(endOff);
    const ed = this.editor;
    this.applying = true;
    try {
      ed.setSelection({ startLineNumber: s.lineNumber, startColumn: s.column, endLineNumber: e.lineNumber, endColumn: e.column });
    } finally {
      this.applying = false;
    }
    // A soft mark too: an unfocused editor's own selection is faint.
    this.decorations.set([{ range: { startLineNumber: s.lineNumber, startColumn: s.column, endLineNumber: e.lineNumber, endColumn: e.column }, options: { className: SRC_DECORATION, stickiness: 1 } }]);
    // Show it in the source when it's out of view (not a driving scroll: the preview stays where it is).
    const vis = ed.getVisibleRanges();
    const inView = vis.some((r) => r.startLineNumber <= s.lineNumber && r.endLineNumber >= s.lineNumber);
    if (!inView) {
      this.hold = true;
      ed.revealLineInCenterIfOutsideViewport(s.lineNumber, 0 /* smooth */);
      // Let that scroll finish before either side drives again.
      window.clearTimeout(this.holdTimer);
      this.holdTimer = window.setTimeout(() => (this.hold = false), 400);
    }
  }
}
