/**
 * The conversation, virtualized with @legendapp/list (T3 `MessagesTimeline.tsx`): rows mount only near the viewport,
 * the list follows the end while the agent works unless you scroll up, and a round scroll-to-bottom button (with a dot
 * when something new arrived below) brings you back. Only the newest turns are loaded; scrolling near the top pages
 * older ones in (`onLoadEarlier`) with the visible content held in place. A setting (`melon.agent.virtualize` = "0")
 * falls back to a plain list that does the same by hand.
 */
import { Spinner } from "../ui.js";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { LineIcon } from "../../gitIcons.js";
import { findInRows, type TimelineRow } from "../presentation.js";
import { FindBar, paintMatches } from "./FindBar.js";
import { TimelineCtx, TimelineRowView, type TimelineContext } from "./rows.js";
import { t as tr } from "@melon/i18n";

const virtualizeSetting = (): boolean => {
  try {
    return localStorage.getItem("melon.agent.virtualize") !== "0";
  } catch {
    return true;
  }
};

const SCROLL_AT_END = {
  animated: false,
  on: { dataChange: true, itemLayout: true, layout: true, footerLayout: false },
} as const;

/** Rows added at the top keep what's on screen where it is (T3: data anchoring while history pages in). */
const KEEP_POSITION = { data: true, size: true } as const;

/** Start loading older turns this close to the top (fraction of the viewport, then px for the plain list). */
const START_THRESHOLD = 0.75;
const START_PX = 600;
/** Showing the button waits this long (it would flash while the list settles at the end); hiding is immediate. */
const SHOW_JUMP_MS = 150;

/** Older history (§11.2): whether there's more, whether a page is on its way, and how to ask for one. */
export interface TimelineHistory {
  hasMore: boolean;
  loading: boolean;
  onLoadEarlier: () => void;
}

export function Timeline(props: {
  rows: TimelineRow[];
  ctx: Omit<TimelineContext, "expanded" | "setExpanded">;
  /** The thread: switching it resets scroll and open rows. */
  threadKey: string;
  empty?: ReactNode;
  /** Bumped when the user sends: the list jumps to the end. */
  followSignal?: number;
  history?: TimelineHistory;
}): ReactNode {
  const [virtualize] = useState(virtualizeSetting);
  const expanded = useRef(new Map<string, boolean>());
  useEffect(() => expanded.current.clear(), [props.threadKey]);
  const setExpanded = useCallback((key: string, open: boolean) => expanded.current.set(key, open), []);
  const ctx = useMemo<TimelineContext>(
    () => ({ ...props.ctx, expanded: expanded.current, setExpanded }),
    [props.ctx, setExpanded],
  );
  const listRef = useRef<LegendListRef | null>(null);
  const plainRef = useRef<HTMLDivElement>(null);
  const [atEnd, setAtEnd] = useState(true);
  const history = props.history;
  const historyRef = useRef(history);
  historyRef.current = history;
  const loadEarlier = useCallback(() => {
    const h = historyRef.current;
    if (h?.hasMore && !h.loading) h.onLoadEarlier();
  }, []);

  // ── the scroll-to-bottom button: shown (after a beat) away from the end; a dot when new rows came in below ──
  const [showJump, setShowJump] = useState(false);
  useEffect(() => {
    if (atEnd) {
      setShowJump(false);
      return;
    }
    const t = setTimeout(() => setShowJump(true), SHOW_JUMP_MS);
    return () => clearTimeout(t);
  }, [atEnd]);
  const [unseen, setUnseen] = useState(false);
  const seenShape = useRef({ first: "", last: "", n: 0 });
  useEffect(() => {
    const rows = props.rows;
    const shape = { first: rows[0]?.key ?? "", last: rows[rows.length - 1]?.key ?? "", n: rows.length };
    const prev = seenShape.current;
    seenShape.current = shape;
    // Only what arrives at the end counts: a page of older history (a new first row) doesn't.
    const grewAtEnd = prev.n > 0 && (shape.last !== prev.last || (shape.n > prev.n && shape.first === prev.first));
    if (!atEnd && grewAtEnd) setUnseen(true);
  }, [props.rows, atEnd]);
  useEffect(() => {
    if (atEnd) setUnseen(false);
  }, [atEnd]);
  useEffect(() => {
    setUnseen(false);
    setAtEnd(true);
  }, [props.threadKey]);

  // ── the plain list: follow the end, and keep the view still while older rows are added above ──
  const stick = useRef(true);
  const anchor = useRef<{ fromBottom: number; first: string | undefined } | null>(null);
  const firstKey = props.rows[0]?.key;
  useLayoutEffect(() => {
    if (virtualize) return;
    const el = plainRef.current;
    if (!el) return;
    const a = anchor.current;
    if (a && a.first !== firstKey) {
      el.scrollTop = el.scrollHeight - a.fromBottom;
      anchor.current = null;
    } else if (stick.current) el.scrollTop = el.scrollHeight;
  }, [props.rows, virtualize, firstKey]);
  // A page is on its way: remember where the view is relative to the bottom.
  useLayoutEffect(() => {
    if (virtualize || !history?.loading) return;
    const el = plainRef.current;
    if (el) anchor.current = { fromBottom: el.scrollHeight - el.scrollTop, first: firstKey };
  }, [history?.loading, virtualize]); // eslint-disable-line react-hooks/exhaustive-deps

  // Stuck at the end, the end stays in view whatever changes size: the composer growing a line and shrinking back (the
  // list's own height), a picture or a streamed reply getting taller. Only scrolling decides whether it's stuck — a resize
  // fires no scroll, and the list's own "at end" flips as soon as its view gets shorter — so the reader scrolling up is
  // the one thing that lets go.
  //
  // Letting go is the reader's own scroll up (wheel, trackpad, keys, the scroll bar), however small: "near the end" used
  // to count as the end, so a reader who had moved up a few lines was pulled back down by the next message. Taking hold
  // again is reaching the very end (or the jump button, or sending).
  const stuck = useRef(true);
  const [follow, setFollow] = useState(true);
  const setStuck = useCallback((v: boolean) => {
    stick.current = v;
    if (stuck.current === v) return;
    stuck.current = v;
    setFollow(v);
  }, []);
  useEffect(() => {
    setStuck(true);
  }, [props.threadKey, setStuck]);
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const scroller = (): HTMLElement | null => (virtualize ? (listRef.current?.getScrollableNode?.() ?? null) : plainRef.current);
    // When the reader last did something that scrolls (only their scrolls up let go; the list moving itself doesn't).
    let intentAt = 0;
    let lastTop = scroller()?.scrollTop ?? 0;
    const intent = (): void => {
      intentAt = performance.now();
    };
    const onWheel = (e: WheelEvent): void => {
      intent();
      if (e.deltaY < 0 && (scroller()?.scrollTop ?? 0) > 0) setStuck(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (["PageUp", "ArrowUp", "Home"].includes(e.key) || (e.key === " " && e.shiftKey)) intent();
    };
    const onScroll = (e: Event): void => {
      const el = scroller();
      if (!el || e.target !== el) return;
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (distance <= 2) setStuck(true);
      else if (el.scrollTop < lastTop - 0.5 && performance.now() - intentAt < 800) setStuck(false);
      lastTop = el.scrollTop;
    };
    wrap.addEventListener("scroll", onScroll, true);
    wrap.addEventListener("wheel", onWheel, { passive: true, capture: true });
    wrap.addEventListener("keydown", onKey, true);
    wrap.addEventListener("pointerdown", intent, true);
    wrap.addEventListener("touchmove", intent, { passive: true, capture: true });
    const repin = (): void => {
      if (!stuck.current) return;
      // Straight on the scroller, now and once the list has laid out again (its own scrollToEnd lags a resize).
      const pin = (): void => {
        const el = scroller();
        if (el) el.scrollTop = el.scrollHeight;
      };
      pin();
      requestAnimationFrame(pin);
      // The virtualized list keeps what it shows in place as its view changes size: pin again once that has run.
      for (const ms of [60, 180]) setTimeout(() => stuck.current && pin(), ms);
    };
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(repin);
    ro?.observe(wrap);
    // The plain list's rows too (the virtualized list follows its own item layouts).
    const el = !virtualize ? plainRef.current : null;
    if (el && ro) for (const child of Array.from(el.children)) ro.observe(child);
    return () => {
      wrap.removeEventListener("scroll", onScroll, true);
      wrap.removeEventListener("wheel", onWheel, true);
      wrap.removeEventListener("keydown", onKey, true);
      wrap.removeEventListener("pointerdown", intent, true);
      wrap.removeEventListener("touchmove", intent, true);
      ro?.disconnect();
    };
  }, [virtualize, props.rows.length, props.threadKey, setStuck]);

  useEffect(() => {
    if (!virtualize) return;
    const st = listRef.current?.getState?.();
    if (!st) return;
    setAtEnd(st.isAtEnd);
    return st.listen("isAtEnd", (v) => setAtEnd(Boolean(v)));
  }, [virtualize, props.threadKey, props.rows.length > 0]); // eslint-disable-line react-hooks/exhaustive-deps

  const jump = (): void => {
    setUnseen(false);
    setStuck(true);
    if (virtualize) void listRef.current?.scrollToEnd({ animated: true });
    else {
      const el = plainRef.current;
      if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
      stick.current = true;
      setAtEnd(true);
    }
  };
  useEffect(() => {
    if (props.followSignal) jump();
  }, [props.followSignal]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── find in the conversation (⌘F) ──
  const [findOpen, setFindOpen] = useState(false);
  const [findFocus, setFindFocus] = useState(0);
  const [query, setQuery] = useState("");
  const [hit, setHit] = useState(0);
  const [searchOlder, setSearchOlder] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const matches = useMemo(
    () => (findOpen ? findInRows(props.rows, query, props.ctx.cwd) : []),
    [findOpen, props.rows, query, props.ctx.cwd],
  );
  const current = matches[Math.min(hit, matches.length - 1)];
  const currentKey = current ? props.rows[current.row]?.key : undefined;
  // A new query starts at the newest match (the end of the conversation is where you are).
  useEffect(() => setHit(Math.max(0, matches.length - 1)), [query]); // eslint-disable-line react-hooks/exhaustive-deps
  const closeFind = useCallback(() => {
    setFindOpen(false);
    setSearchOlder(false);
    paintMatches(null, "");
  }, []);
  const step = useCallback(
    (dir: 1 | -1) => setHit((h) => (matches.length ? (Math.min(h, matches.length - 1) + dir + matches.length) % matches.length : 0)),
    [matches.length],
  );
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && !e.altKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setFindOpen(true);
        setFindFocus((n) => n + 1);
      } else if (findOpen && mod && e.key.toLowerCase() === "g") {
        e.preventDefault();
        step(e.shiftKey ? -1 : 1);
      } else if (findOpen && e.key === "Escape") {
        // The find bar is on top: Esc closes it first (and doesn't also stop the agent from the composer).
        e.preventDefault();
        e.stopPropagation();
        closeFind();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [findOpen, step, closeFind]);
  useEffect(() => closeFind, [props.threadKey, closeFind]);
  // Bring the current match into view.
  useEffect(() => {
    if (!findOpen || !current) return;
    if (virtualize) void listRef.current?.scrollToIndex({ index: current.row, animated: true, viewPosition: 0.35 });
    else
      plainRef.current
        ?.querySelector(`[data-row-key="${CSS.escape(currentKey ?? "")}"]`)
        ?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [findOpen, currentKey, current?.nth]); // eslint-disable-line react-hooks/exhaustive-deps
  // Paint the matches in whatever rows are mounted: now, once the scroll settles, and as the list scrolls.
  const paintRaf = useRef(0);
  const paint = useCallback(() => {
    cancelAnimationFrame(paintRaf.current);
    paintRaf.current = requestAnimationFrame(() =>
      paintMatches(wrapRef.current, findOpen ? query : "", currentKey ? { key: currentKey, nth: current!.nth } : undefined),
    );
  }, [findOpen, query, currentKey, current?.nth]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!findOpen) return;
    paint();
    const late = [setTimeout(paint, 150), setTimeout(paint, 450)];
    return () => late.forEach(clearTimeout);
  }, [findOpen, paint, props.rows]);
  // Nothing to show yet but older history exists (the newest turns were empty, as cancelled follow-ups): page it in
  // until something shows, since there's no list to scroll up through.
  const noRowsButMore = props.rows.length === 0 && !!history?.hasMore;
  useEffect(() => {
    if (noRowsButMore && history && !history.loading) history.onLoadEarlier();
  }, [noRowsButMore, history?.loading]); // eslint-disable-line react-hooks/exhaustive-deps
  // "Search older messages": page the whole history in, one page after another.
  useEffect(() => {
    if (!searchOlder || !history) return;
    if (!history.hasMore) setSearchOlder(false);
    else if (!history.loading) history.onLoadEarlier();
  }, [searchOlder, history?.hasMore, history?.loading]); // eslint-disable-line react-hooks/exhaustive-deps

  const renderItem = useCallback(
    ({ item }: { item: TimelineRow }) => (
      <div className={`ag-column ag-row ag-row--${item.kind}`} data-row-key={item.key}>
        <TimelineRowView row={item} />
      </div>
    ),
    [],
  );

  // Older turns on their way: skeleton rows where they'll appear.
  const header = (
    <div className="ag-log__pad">
      {history?.loading && (
        <div className="ag-column ag-earlier" aria-label={tr("Loading earlier messages")} role="status">
          <span className="mln-skeleton ag-earlier__line" />
          <span className="mln-skeleton ag-earlier__line ag-earlier__line--short" />
        </div>
      )}
    </div>
  );

  return (
    <TimelineCtx.Provider value={ctx}>
      <div className="ag-log-wrap" ref={wrapRef} onScrollCapture={findOpen ? paint : undefined}>
        {findOpen && (
          <FindBar
            query={query}
            onQuery={setQuery}
            index={Math.min(hit, Math.max(0, matches.length - 1))}
            count={matches.length}
            onStep={step}
            onClose={closeFind}
            more={!!history?.hasMore}
            loadingMore={searchOlder}
            onMore={() => setSearchOlder(true)}
            focusSignal={findFocus}
          />
        )}
        {props.rows.length === 0 ? (
          <div className="ag-log">
            <div className="ag-column">{noRowsButMore ? (
              <div className="ag-loading" role="status" aria-live="polite">
                <Spinner size={14} />
                <span>{tr("Loading conversation…")}</span>
              </div>
            ) : (
              props.empty
            )}</div>
          </div>
        ) : virtualize ? (
          <LegendList<TimelineRow>
            key={props.threadKey}
            ref={listRef}
            className="ag-log"
            style={{ height: "100%" }}
            data={props.rows}
            keyExtractor={(r) => r.key}
            getItemType={(r) => r.kind}
            renderItem={renderItem}
            estimatedItemSize={64}
            initialScrollAtEnd
            maintainScrollAtEnd={follow ? SCROLL_AT_END : false}
            maintainScrollAtEndThreshold={0.1}
            maintainVisibleContentPosition={KEEP_POSITION}
            onStartReached={loadEarlier}
            onStartReachedThreshold={START_THRESHOLD}
            ListHeaderComponent={header}
            ListFooterComponent={<div className="ag-log__pad ag-log__pad--end" />}
          />
        ) : (
          <div
            className="ag-log"
            ref={plainRef}
            onScroll={(e) => {
              const el = e.currentTarget;
              setAtEnd(el.scrollHeight - el.scrollTop - el.clientHeight < 80);
              if (el.scrollTop < START_PX) loadEarlier();
            }}
          >
            {header}
            {props.rows.map((r) => (
              <div key={r.key}>{renderItem({ item: r })}</div>
            ))}
            <div className="ag-log__pad ag-log__pad--end" />
          </div>
        )}
        {showJump && !atEnd && props.rows.length > 0 && (
          <button
            className="ag-jump"
            onClick={jump}
            onPointerDown={(e) => e.preventDefault()}
            aria-label={unseen ? tr("Scroll to the latest message (new messages below)") : tr("Scroll to the latest message")}
            title={tr("Scroll to the latest message")}
          >
            <LineIcon name="arrowDown" size={16} />
            {unseen && <span className="ag-jump__dot" aria-hidden="true" />}
          </button>
        )}
      </div>
    </TimelineCtx.Provider>
  );
}
