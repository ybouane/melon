/**
 * The conversation, virtualized with @legendapp/list (T3 `MessagesTimeline.tsx`): rows mount only near the viewport,
 * the list follows the end while the agent works unless you scroll up, and a round scroll-to-bottom button (with a dot
 * when something new arrived below) brings you back. Only the newest turns are loaded; scrolling near the top pages
 * older ones in (`onLoadEarlier`) with the visible content held in place. A setting (`melon.agent.virtualize` = "0")
 * falls back to a plain list that does the same by hand.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { LineIcon } from "../../gitIcons.js";
import type { TimelineRow } from "../presentation.js";
import { TimelineCtx, TimelineRowView, type TimelineContext } from "./rows.js";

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

  useEffect(() => {
    if (!virtualize) return;
    const st = listRef.current?.getState?.();
    if (!st) return;
    setAtEnd(st.isAtEnd);
    return st.listen("isAtEnd", (v) => setAtEnd(Boolean(v)));
  }, [virtualize, props.threadKey, props.rows.length > 0]); // eslint-disable-line react-hooks/exhaustive-deps

  const jump = (): void => {
    setUnseen(false);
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

  const renderItem = useCallback(
    ({ item }: { item: TimelineRow }) => (
      <div className={`ag-column ag-row ag-row--${item.kind}`}>
        <TimelineRowView row={item} />
      </div>
    ),
    [],
  );

  // Older turns on their way: skeleton rows where they'll appear.
  const header = (
    <div className="ag-log__pad">
      {history?.loading && (
        <div className="ag-column ag-earlier" aria-label="Loading earlier messages" role="status">
          <span className="mln-skeleton ag-earlier__line" />
          <span className="mln-skeleton ag-earlier__line ag-earlier__line--short" />
        </div>
      )}
    </div>
  );

  return (
    <TimelineCtx.Provider value={ctx}>
      <div className="ag-log-wrap">
        {props.rows.length === 0 ? (
          <div className="ag-log">
            <div className="ag-column">{props.empty}</div>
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
            maintainScrollAtEnd={SCROLL_AT_END}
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
              stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
              setAtEnd(stick.current);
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
            aria-label={unseen ? "Scroll to the latest message (new messages below)" : "Scroll to the latest message"}
            title="Scroll to the latest message"
          >
            <LineIcon name="arrowDown" size={16} />
            {unseen && <span className="ag-jump__dot" aria-hidden="true" />}
          </button>
        )}
      </div>
    </TimelineCtx.Provider>
  );
}
