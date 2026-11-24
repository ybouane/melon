/**
 * Find in the conversation (⌘F): searches every loaded row's words, not only the rows on screen (the list is
 * virtualized, so the page's own find would miss most of them), steps through the matches with Enter / ⇧Enter or ⌘G /
 * ⇧⌘G, scrolls each into view and paints the matches in the mounted rows with the CSS Custom Highlight API (no DOM
 * changes under React). Older history isn't loaded until asked: "Search older messages" pages it all in.
 */
import { useEffect, useRef, type ReactNode } from "react";
import { LineIcon } from "../../gitIcons.js";

const ALL = "ag-find";
const CURRENT = "ag-find-current";

interface HighlightRegistry {
  set(name: string, h: unknown): void;
  delete(name: string): void;
}
const registry = (): HighlightRegistry | null =>
  typeof CSS !== "undefined" && "highlights" in CSS ? (CSS as unknown as { highlights: HighlightRegistry }).highlights : null;
const makeHighlight = (ranges: Range[]): unknown =>
  new (globalThis as unknown as { Highlight: new (...r: Range[]) => unknown }).Highlight(...ranges);

/** Ranges of `query` (case-insensitive) in an element's text. */
export function rangesIn(el: Element, query: string): Range[] {
  const q = query.toLowerCase();
  const out: Range[] = [];
  if (!q) return out;
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const text = (n.nodeValue ?? "").toLowerCase();
    for (let at = text.indexOf(q); at >= 0; at = text.indexOf(q, at + q.length)) {
      const r = document.createRange();
      r.setStart(n, at);
      r.setEnd(n, at + q.length);
      out.push(r);
    }
  }
  return out;
}

/** Paint the matches in the rows mounted under `root`; the current one (its row key, its nth match) stands out. */
export function paintMatches(root: Element | null, query: string, current?: { key: string; nth: number }): void {
  const reg = registry();
  if (!reg) return;
  if (!root || !query.trim()) {
    reg.delete(ALL);
    reg.delete(CURRENT);
    return;
  }
  const all: Range[] = [];
  let cur: Range | undefined;
  for (const el of root.querySelectorAll<HTMLElement>("[data-row-key]")) {
    const rs = rangesIn(el, query.trim());
    if (current && el.dataset.rowKey === current.key && rs.length) cur = rs[Math.min(current.nth, rs.length - 1)];
    all.push(...rs);
  }
  reg.set(ALL, makeHighlight(all.filter((r) => r !== cur)));
  if (cur) reg.set(CURRENT, makeHighlight([cur]));
  else reg.delete(CURRENT);
}

export function FindBar(props: {
  query: string;
  onQuery: (q: string) => void;
  index: number;
  count: number;
  onStep: (dir: 1 | -1) => void;
  onClose: () => void;
  /** Older history isn't loaded: offer to page it in. */
  more: boolean;
  loadingMore: boolean;
  onMore: () => void;
  /** Bumped to focus the field again (⌘F while open). */
  focusSignal: number;
}): ReactNode {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [props.focusSignal]);
  const label = !props.query.trim() ? "" : props.count ? `${props.index + 1} of ${props.count}` : "No results";
  return (
    <div className="ag-find" role="search" aria-label="Find in conversation">
      <LineIcon name="search" size={13} />
      <input
        ref={input}
        className="ag-find__input"
        placeholder="Find in conversation"
        aria-label="Find in conversation"
        value={props.query}
        spellCheck={false}
        onChange={(e) => props.onQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            props.onStep(e.shiftKey ? -1 : 1);
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            props.onClose();
          }
        }}
      />
      <span className="ag-find__count" aria-live="polite">
        {label}
      </span>
      {props.more && props.query.trim() && (
        <button className="ag-link ag-find__more" disabled={props.loadingMore} onClick={props.onMore}>
          {props.loadingMore ? "Loading older…" : "Search older messages"}
        </button>
      )}
      <button
        className="mln-icon-btn ag-iconbtn"
        aria-label="Previous match"
        title="Previous match (⇧↩)"
        disabled={!props.count}
        onClick={() => props.onStep(-1)}
      >
        <LineIcon name="up" size={13} />
      </button>
      <button
        className="mln-icon-btn ag-iconbtn"
        aria-label="Next match"
        title="Next match (↩)"
        disabled={!props.count}
        onClick={() => props.onStep(1)}
      >
        <LineIcon name="down" size={13} />
      </button>
      <button className="mln-icon-btn ag-iconbtn" aria-label="Close find" title="Close (esc)" onClick={props.onClose}>
        <LineIcon name="close" size={13} />
      </button>
    </div>
  );
}
