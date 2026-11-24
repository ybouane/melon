/**
 * The conversation, virtualized with @legendapp/list (T3 `MessagesTimeline.tsx`): rows mount only near the viewport,
 * the list follows the end while the agent works unless you scroll up, and "Jump to latest" brings you back. A
 * setting (`melon.agent.virtualize` = "0") falls back to a plain list.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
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

export function Timeline(props: {
  rows: TimelineRow[];
  ctx: Omit<TimelineContext, "expanded" | "setExpanded">;
  /** The thread: switching it resets scroll and open rows. */
  threadKey: string;
  empty?: ReactNode;
  /** Bumped when the user sends: the list jumps to the end. */
  followSignal?: number;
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

  // Follow the end in the plain list (Legend does it itself).
  const stick = useRef(true);
  useEffect(() => {
    if (virtualize) return;
    const el = plainRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [props.rows, virtualize]);

  useEffect(() => {
    if (!virtualize) return;
    const st = listRef.current?.getState?.();
    if (!st) return;
    setAtEnd(st.isAtEnd);
    return st.listen("isAtEnd", (v) => setAtEnd(Boolean(v)));
  }, [virtualize, props.threadKey]);

  const jump = (): void => {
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
            maintainVisibleContentPosition
            ListHeaderComponent={<div className="ag-log__pad" />}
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
            }}
          >
            <div className="ag-log__pad" />
            {props.rows.map((r) => (
              <div key={r.key}>{renderItem({ item: r })}</div>
            ))}
            <div className="ag-log__pad ag-log__pad--end" />
          </div>
        )}
        {!atEnd && props.rows.length > 0 && (
          <button className="ag-jump" onClick={jump} aria-label="Jump to latest">
            <LineIcon name="down" size={12} />
            Jump to latest
          </button>
        )}
      </div>
    </TimelineCtx.Provider>
  );
}
