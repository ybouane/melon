/**
 * The timeline's rows (docs/AGENT-SESSIONS.md §16.1), each mirroring a T3 counterpart in
 * `apps/web/src/components/chat/` (TimelineWorkGroupRows, WorkingTimelineRow, ThinkingTimelineRow,
 * LiveWorkEntryTimelineRow, CommandOutputPanel, ProposedPlanCard, ProviderSubagentBar, TimelineSystemDivider).
 * Timers tick through the DOM (tick.ts), never through React state.
 */
import { highlightShell } from "../shellHighlight.js";
import { Component, createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { baseName, shortPath } from "../../agentModel.js";
import { fileIconName, LineIcon } from "../../gitIcons.js";
import { ansiClass, parseAnsi } from "../ansi.js";
import { AssistantText } from "../markdown.js";
import { Approval, FailureCard, PlanList, PlanReview, QuestionCard } from "../cards.js";
import { CopyButton, Counts, Spinner, StepGlyph, StepImages, THOUGHT_PATH, UserMessage, dirOf, stepImagePath } from "../ui.js";
import type { AgentImage } from "@melon/types";
import { describeItem, formatElapsed, isItemActive, todoSummary, type TimelineRow } from "../presentation.js";
import { tickTextContent } from "../tick.js";
import { DiffView } from "./DiffView.js";
import type { ThreadItem } from "../threadTypes.js";
import { childItems, type ThreadState } from "../threadClient.js";
import { locale, t as tr, tn } from "@melon/i18n";
import { rich } from "../../../rich.js";

export type Respond = (
  id: string,
  allow: boolean,
  remember?: boolean,
  answers?: Record<string, string[]>,
  reason?: string,
) => void;

export interface TimelineContext {
  cwd?: string;
  onOpen: (path: string, line?: number) => void;
  onRespond: Respond;
  onReview: (path: string | null) => void;
  /** One turn's own changes, opened beside the conversation (a file in it, or its list). */
  onReviewTurn?: (turnId: string, path: string | null) => void;
  onRevert: (turnIndex: number, tree?: string) => void;
  /** A new session from the conversation up to this reply; absent where the provider can't fork. */
  onFork?: (itemId: string) => void;
  canRevert: (turnIndex: number) => boolean;
  reverted: (turnIndex: number) => boolean;
  /** Live command output (§11.3); absent on a Core without the side channel. */
  subscribeOutput?: (itemId: string, onChunk: (chunk: string) => void) => () => void;
  /** Stop a subagent or background command (§12.6). */
  stopTask?: (itemId: string) => void;
  /** The thread as it is now, for the rows that read past their own row (a subagent's steps, a tool's live time). */
  store: ThreadStore;
  /** Row open/closed state outlives a row's mount (the list is virtualized). */
  expanded: Map<string, boolean>;
  setExpanded: (key: string, open: boolean) => void;
}

export const TimelineCtx = createContext<TimelineContext | null>(null);
const useTl = (): TimelineContext => useContext(TimelineCtx)!;

/**
 * The latest thread state behind a stable handle. The context holding it doesn't change between live frames (a new
 * context would render every mounted row again); the few rows that read the thread subscribe, and render again only
 * when what they read changes.
 */
export interface ThreadStore {
  get(): ThreadState;
  subscribe(onChange: () => void): () => void;
}
export function createThreadStore(initial: ThreadState): ThreadStore & { set(state: ThreadState): void } {
  let state = initial;
  const subs = new Set<() => void>();
  return {
    get: () => state,
    set(next) {
      if (next === state) return;
      state = next;
      for (const f of [...subs]) f();
    },
    subscribe(f) {
      subs.add(f);
      return () => subs.delete(f);
    },
  };
}
const sameItems = (a: ThreadItem[], b: ThreadItem[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
function useThreadSelect<T>(select: (s: ThreadState) => T, eq: (a: T, b: T) => boolean = Object.is): T {
  const { store } = useTl();
  const last = useRef<{ v: T } | null>(null);
  const read = (): T => {
    const v = select(store.get());
    if (last.current && eq(last.current.v, v)) return last.current.v;
    last.current = { v };
    return v;
  };
  return useSyncExternalStore(store.subscribe, read, read);
}

/** Open state for a row that survives remounts: the user's choice, else `auto`. */
function useOpen(key: string, auto: boolean): [boolean, (v: boolean) => void] {
  const ctx = useTl();
  const [, bump] = useState(0);
  const chosen = ctx.expanded.get(key);
  return [
    chosen ?? auto,
    (v) => {
      ctx.setExpanded(key, v);
      bump((n) => n + 1);
    },
  ];
}

/** "1m 05s" written into the DOM every second while `live`. */
export function Elapsed(props: {
  since?: number | null;
  until?: number | null;
  live: boolean;
  base?: number;
  className?: string;
}): ReactNode {
  const { since, until, live, base = 0 } = props;
  if (since == null && !base) return null;
  return (
    <span
      className={props.className ?? "ag-elapsed"}
      ref={tickTextContent((now) => formatElapsed(base + ((until ?? now) - (since ?? now))), live)}
    />
  );
}

// ── Work items ──────────────────────────────────────────────────────────────────────────────────

const STATUS_LABEL: Partial<Record<ThreadItem["status"], string>> = {
  failed: tr("Failed"),
  declined: tr("Declined"),
  interrupted: tr("Stopped"),
};

function ItemIcon({ it }: { it: ThreadItem }): ReactNode {
  if (isItemActive(it)) return <Spinner size={11} />;
  if (it.type === "reasoning")
    return (
      <svg
        viewBox="0 0 16 16"
        width={13}
        height={13}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.4}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden
      >
        <path d={THOUGHT_PATH} />
      </svg>
    );
  return <StepGlyph icon={describeItem(it).icon} size={13} />;
}

const outputText = (it: ThreadItem): string => {
  const p = it.payload;
  const o = p.output;
  if (o == null) return "";
  if (typeof o === "string") return o;
  try {
    return JSON.stringify(o, null, 2);
  } catch {
    return String(o);
  }
};

/** Live command output in ANSI colour, following the tail (T3 `CommandOutputPanel.tsx`). */
export function CommandOutput(props: { item: ThreadItem }): ReactNode {
  const ctx = useTl();
  const it = props.item;
  const running = isItemActive(it);
  const [live, setLive] = useState("");
  const box = useRef<HTMLPreElement>(null);
  const stick = useRef(true);
  useEffect(() => {
    if (!running || !ctx.subscribeOutput) return;
    let buf = "";
    let raf = 0;
    const off = ctx.subscribeOutput(it.itemId, (chunk) => {
      buf += chunk;
      // Coalesce a burst of chunks into one paint.
      if (!raf)
        raf = requestAnimationFrame(() => {
          raf = 0;
          setLive((s) => (s + buf).slice(-256 * 1024));
          buf = "";
        });
    });
    return () => {
      off();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [running, it.itemId, ctx]);
  const text = running && live ? live : outputText(it) || live;
  const lines = useMemo(() => parseAnsi(text.length > 64_000 ? text.slice(-64_000) : text), [text]);
  useEffect(() => {
    const el = box.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [lines]);
  if (!text) return running ? <div className="ag-cmdout ag-cmdout--wait">{tr("Waiting for output…")}</div> : null;
  return (
    <div className="ag-codewrap">
      <pre
        ref={box}
        className="ag-cmdout"
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        {lines.map((segs, i) => (
          <div key={i} className="ag-cmdout__line">
            {segs.length
              ? segs.map((s, j) =>
                  s.style && ansiClass(s.style) ? (
                    <span key={j} className={ansiClass(s.style)}>
                      {s.text}
                    </span>
                  ) : (
                    s.text
                  ),
                )
              : " "}
          </div>
        ))}
      </pre>
      <CopyButton className="ag-copy ag-copy--code" text={text.replace(/\x1b\[[0-9;?]*[@-~]/g, "")} />
    </div>
  );
}

function CommandDetail({ it }: { it: ThreadItem }): ReactNode {
  const p = it.payload;
  const meta: string[] = [];
  if (typeof p.exitCode === "number") meta.push(tr("Exit {exitCode}", { exitCode: p.exitCode }));
  if (typeof p.durationMs === "number") meta.push(formatElapsed(p.durationMs));
  return (
    <>
      {p.command && (
        <div className="ag-codewrap">
          <pre className="ag-code ag-code--cmd">
            <span className="ag-code__prompt">$ </span>
            <span dangerouslySetInnerHTML={{ __html: highlightShell(p.command) }} />
          </pre>
          <CopyButton className="ag-copy ag-copy--code" text={p.command} />
        </div>
      )}
      <CommandOutput item={it} />
      {meta.length > 0 && <div className="ag-step__meta">{meta.join(" · ")}</div>}
    </>
  );
}

function EditDetail({ it }: { it: ThreadItem }): ReactNode {
  const ctx = useTl();
  const p = it.payload;
  const args = (p.input ?? {}) as {
    old_string?: string;
    new_string?: string;
    content?: string;
    edits?: Array<{ old_string?: string; new_string?: string }>;
  };
  const diffs = (p.changes ?? []).map((c) => c.diff).filter((d): d is string => !!d);
  const pairs =
    args.edits ??
    (args.old_string != null || args.new_string != null || args.content != null
      ? [{ old_string: args.old_string, new_string: args.new_string ?? args.content }]
      : []);
  return (
    <>
      {diffs.length > 0 ? (
        diffs.map((d, i) => <DiffView key={i} diff={d} />)
      ) : pairs.length > 0 ? (
        <pre className="ag-code ag-code--diff">
          {pairs.flatMap((e, k) => [
            ...(e.old_string ?? "")
              .split("\n")
              .filter(Boolean)
              .map((l, i) => (
                <span key={`d${k}.${i}`} className="ag-dl">
                  {"− " + l + "\n"}
                </span>
              )),
            ...(e.new_string ?? "").split("\n").map((l, i) => (
              <span key={`a${k}.${i}`} className="ag-al">
                {"+ " + l + "\n"}
              </span>
            )),
          ])}
        </pre>
      ) : null}
      {(p.changes ?? []).map((c) => (
        <button key={c.path} className="ag-link" onClick={() => ctx.onOpen(shortPath(c.path, ctx.cwd))}>{tr("Open {value}", { value: baseName(c.path) })}</button>
      ))}
    </>
  );
}

function GenericDetail({ it }: { it: ThreadItem }): ReactNode {
  const p = it.payload;
  const argsText = p.input == null ? "" : typeof p.input === "string" ? p.input : JSON.stringify(p.input, null, 2);
  const out = outputText(it);
  return (
    <>
      {argsText && argsText !== "{}" && (
        <div className="ag-codewrap">
          <pre className="ag-code">{argsText}</pre>
          <CopyButton className="ag-copy ag-copy--code" text={argsText} />
        </div>
      )}
      {out && (
        <div className="ag-codewrap">
          <pre className="ag-code ag-code--result">{out.slice(0, 4000)}</pre>
          <CopyButton className="ag-copy ag-copy--code" text={out} />
        </div>
      )}
    </>
  );
}

function SubagentDetail({ it }: { it: ThreadItem }): ReactNode {
  const kids = useThreadSelect((s) => childItems(s, it.itemId), sameItems);
  const p = it.payload;
  return (
    <>
      {p.summary && <div className="ag-step__note">{p.summary}</div>}
      {kids.length > 0 && (
        <div className="ag-sub__kids">
          {kids.map((k) => (
            <WorkItem key={k.itemId} it={k} />
          ))}
        </div>
      )}
      {!kids.length && <GenericDetail it={it} />}
    </>
  );
}

/** One step in a work group: "Ran npm test", "Edited app.ts +3 −1", "Thought for 12s". Click for the detail. */
export const WorkItem = memo(function WorkItem({ it }: { it: ThreadItem }): ReactNode {
  const ctx = useTl();
  const active = isItemActive(it);
  const isCommand = it.type === "command_execution" || it.type === "background_task";
  // Folded until opened: following the run (open while running, shut when done) made rows flicker open on every command.
  const [open, setOpen] = useOpen(`item:${it.itemId}`, false);
  const progress = useThreadSelect((s) => (active ? s.progress[it.itemId] : undefined));
  if (it.type === "reasoning") return <ThoughtItem it={it} />;
  const d = describeItem(it, ctx.cwd);
  const p = it.payload;
  const imagePath = stepImagePath(it);
  const showImages = !active && (!!p.images?.length || !!imagePath);
  const elapsed = active ? (progress ?? p.elapsedMs) : undefined;
  const sub = it.type === "subagent" || it.type === "background_task";
  return (
    <div className={`ag-step ${it.status === "failed" ? "is-error" : ""} ${sub ? "ag-step--sub" : ""}`}>
      <button className="ag-step__row" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="ag-step__ic">
          <ItemIcon it={it} />
        </span>
        <span className="ag-step__verb">{active ? d.present : d.verb}</span>
        {d.target && <span className={`ag-step__target ${d.mono ? "is-mono" : ""}`}>{d.target}</span>}
        {(d.add || d.del) && <Counts add={d.add ?? 0} del={d.del ?? 0} />}
        {sub && (p.toolUses != null || p.tokens != null) && (
          <span className="ag-step__dim">
            {[
              p.toolUses != null ? `${p.toolUses} tools` : "",
              p.tokens != null ? `${Math.round(p.tokens / 100) / 10}k tokens` : "",
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        )}
        {active && (elapsed != null || it.startedAt) && (
          <Elapsed
            className="ag-step__time"
            live
            base={elapsed != null ? elapsed : 0}
            since={elapsed != null ? Date.now() : it.startedAt}
          />
        )}
        {STATUS_LABEL[it.status] && <span className="ag-step__err">{STATUS_LABEL[it.status]}</span>}
        {active && ctx.stopTask && (sub || p.background) && (
          <span
            role="button"
            tabIndex={0}
            className="ag-link ag-step__stop"
            onClick={(e) => {
              e.stopPropagation();
              ctx.stopTask!(it.itemId);
            }}
          >{tr("Stop")}</span>
        )}
      </button>
      {showImages && <StepImages images={p.images} path={imagePath} />}
      {open && (
        <div className="ag-step__body">
          {isCommand ? (
            <CommandDetail it={it} />
          ) : it.type === "file_change" ? (
            <EditDetail it={it} />
          ) : sub ? (
            <SubagentDetail it={it} />
          ) : it.type === "hook" ? (
            <HookDetail it={it} />
          ) : it.type === "system_notice" ? (
            <div className="ag-step__note">{p.text}</div>
          ) : (
            <GenericDetail it={it} />
          )}
        </div>
      )}
    </div>
  );
});

function HookDetail({ it }: { it: ThreadItem }): ReactNode {
  const h = it.payload.hook ?? {};
  return (
    <>
      <div className="ag-step__meta">
        {[h.event, h.outcome, typeof h.exitCode === "number" ? `exit ${h.exitCode}` : ""].filter(Boolean).join(" · ")}
      </div>
      {h.output && <pre className="ag-code ag-code--result">{h.output.slice(0, 4000)}</pre>}
    </>
  );
}

/** "Thought for 12s" with its opening line; the whole thought one click away. Live: "Thinking", the latest line. */
function ThoughtItem({ it }: { it: ThreadItem }): ReactNode {
  const ctx = useTl();
  const [open, setOpen] = useOpen(`item:${it.itemId}`, false);
  const live = isItemActive(it);
  const text = it.payload.text ?? "";
  const took = it.startedAt && it.completedAt ? it.completedAt - it.startedAt : 0;
  const label = live ? tr("Thinking") : took >= 1000 ? tr("Thought for {value}", { value: formatElapsed(took) }) : tr("Thought");
  const preview = (
    live
      ? (text
          .split("\n")
          .filter((l) => l.trim())
          .pop() ?? "")
      : (text.split("\n").find((l) => l.trim()) ?? "")
  )
    .replace(/^#+\s*/, "")
    .replace(/\*\*/g, "")
    .slice(0, 160);
  return (
    <div className="ag-step ag-thoughtstep">
      <button className="ag-step__row" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="ag-step__ic">
          <ItemIcon it={{ ...it, status: "completed", streaming: false }} />
        </span>
        <span className={`ag-step__verb ${live ? "ag-shimmer" : ""}`}>{label}</span>
        {preview && !open && <span className="ag-step__target ag-thoughtstep__preview">{preview}</span>}
      </button>
      {open && (
        <div className="ag-step__body ag-thoughtstep__body">
          <AssistantText text={text} streaming={live} onOpen={ctx.onOpen} copy={false} />
        </div>
      )}
    </div>
  );
}

// ── Rows ────────────────────────────────────────────────────────────────────────────────────────

/** A work group: one line of summary, folded until the user opens it (the live row below shows what runs now). Opening
 *  it while live used to follow every item starting and finishing, so the list flashed open and shut as the agent went
 *  from a command to thinking. */
function WorkGroupRow({ row }: { row: Extract<TimelineRow, { kind: "work" }> }): ReactNode {
  const [open, setOpen] = useOpen(row.key, false);
  // Reasoning alone reads as its own rows (no group header to open).
  if (row.items.every((i) => i.type === "reasoning") && !row.folded)
    return (
      <div className="ag-work ag-work--bare">
        {row.items.map((it) => (
          <WorkItem key={it.itemId} it={it} />
        ))}
      </div>
    );
  return (
    <div className={`ag-work ${open ? "is-open" : ""}`}>
      <button className="ag-work__head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={`ag-work__chev ${open ? "is-open" : ""}`}>
          <LineIcon name="right" size={12} />
        </span>
        <span className="ag-work__summary">
          {row.folded && row.tookMs != null ? (
            <>{tr("Worked for {value}", { value: formatElapsed(row.tookMs) })}<span className="ag-work__verbs">{row.summary}</span>
            </>
          ) : row.live ? (
            <span className="ag-work__live">{row.summary}</span>
          ) : (
            row.summary
          )}
        </span>
        {row.failed > 0 && <span className="ag-work__failed">{tr("{failed} failed", { failed: row.failed })}</span>}
      </button>
      {!open && <GroupImages items={row.items} />}
      {open && (
        <div className="ag-work__list">
          {row.items.map((it) => (
            <WorkItem key={it.itemId} it={it} />
          ))}
        </div>
      )}
    </div>
  );
}

/** What a `/rewind` left behind, folded into one quiet line; open, its messages (dimmed) and its work. */
/** A folded group still shows the images its steps looked at or made (a screenshot read, a chart written), so they
 *  can be seen without opening every step. */
function GroupImages({ items }: { items: ThreadItem[] }): ReactNode {
  const { images, path } = useMemo(() => {
    const imgs: AgentImage[] = [];
    const seen = new Set<string>();
    for (const it of items) {
      if (isItemActive(it)) continue;
      // A step's own images (a Read of a picture returns it) stand for the file it read: the path only when it has none.
      const own = it.payload.images ?? [];
      for (const img of own) {
        const k = img.path ?? img.ref ?? img.data?.slice(0, 64) ?? "";
        if (!seen.has(k)) (seen.add(k), imgs.push(img));
      }
      const p = own.length ? undefined : stepImagePath(it);
      if (p && !seen.has(p)) (seen.add(p), imgs.push({ mime: "", path: p }));
    }
    return { images: imgs.slice(-8), path: undefined };
  }, [items]);
  return images.length ? <StepImages images={images} path={path} className="ag-work__images" /> : null;
}

function EarlierRow({ row }: { row: Extract<TimelineRow, { kind: "earlier" }> }): ReactNode {
  const [open, setOpen] = useOpen(row.key, false);
  return (
    <div className={`ag-work ag-earlier ${open ? "is-open" : ""}`}>
      <button
        className="ag-work__head"
        aria-expanded={open}
        title={tr("Rewound in the CLI: these messages are no longer part of the conversation.")}
        onClick={() => setOpen(!open)}
      >
        <span className={`ag-work__chev ${open ? "is-open" : ""}`}>
          <LineIcon name="right" size={12} />
        </span>
        <span className="ag-work__summary">{row.summary}</span>
      </button>
      {open && (
        <div className="ag-work__list ag-earlier__list">
          {row.items.map((it) =>
            it.type === "user_message" || it.type === "assistant_message" ? (
              <div key={it.itemId} className="ag-earlier__msg">
                <span className="ag-earlier__who">{it.type === "user_message" ? tr("You") : tr("Agent")}</span>
                <span className="ag-earlier__text">{it.payload.text}</span>
              </div>
            ) : it.type === "divider" ? null : (
              <WorkItem key={it.itemId} it={it} />
            ),
          )}
        </div>
      )}
    </div>
  );
}

/** "Tasks 2/5 · Write the tests", expanding to the checklist. */
function TodoRow({ row }: { row: Extract<TimelineRow, { kind: "todo" }> }): ReactNode {
  const todos = row.item.payload.steps ?? [];
  const s = todoSummary(todos);
  const [open, setOpen] = useOpen(row.key, false);
  return (
    <div className={`ag-todo ${open ? "is-open" : ""}`}>
      <button className="ag-work__head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={`ag-work__chev ${open ? "is-open" : ""}`}>
          <LineIcon name="right" size={12} />
        </span>
        <StepGlyph icon="list" size={13} />
        <span className="ag-work__summary">{tr("Tasks {done}/{total}", { done: s.done, total: s.total })}{s.current && <span className="ag-work__verbs">{s.current}</span>}
        </span>
        <span className="ag-todo__bar" aria-hidden>
          <span style={{ width: `${s.total ? (s.done / s.total) * 100 : 0}%` }} />
        </span>
      </button>
      {open && <PlanList steps={todos} explanation={row.item.payload.explanation} />}
    </div>
  );
}

/** What the agent is doing right now, and its latest thought (T3 LiveWorkEntryTimelineRow). */
function LiveRow({ row }: { row: Extract<TimelineRow, { kind: "live" }> }): ReactNode {
  return (
    <div className="ag-live" aria-live="polite">
      {row.action && (
        <div className="ag-live__action">
          <Spinner size={11} />
          <span className="ag-live__label">{row.action.label}</span>
          <Elapsed
            className="ag-live__time"
            live
            base={row.action.elapsedMs ?? 0}
            since={row.action.elapsedMs != null ? Date.now() : (row.action.item.startedAt ?? undefined)}
          />
        </div>
      )}
      {row.thought && row.thought.lines.length > 0 && (
        <div className="ag-live__thought">
          {!row.action && (
            <div className="ag-live__thinking">
              <span className={row.thought.live ? "ag-shimmer" : "ag-live__label"}>
                {row.thought.live ? tr("Thinking") : tr("Thought")}
              </span>
              {row.thought.startedAt && row.thought.live && (
                <Elapsed className="ag-live__time" live since={row.thought.startedAt} />
              )}
            </div>
          )}
          <ThoughtLines lines={row.thought.lines} />
        </div>
      )}
    </div>
  );
}

/** "Waiting on 2 background tasks · for 3m": the agent's turn ended but work it started still runs, and it comes back
 *  when that finishes. Each task by name (a command, a subagent). */
function WaitingRow({ row }: { row: Extract<TimelineRow, { kind: "waiting" }> }): ReactNode {
  const n = row.tasks.length;
  const what = (k: string) => (k === "agent" ? "subagent" : k === "command" ? "command" : k === "monitor" ? "monitor" : "task");
  return (
    <div className="ag-working ag-waiting" aria-live="polite">
      <span className="ag-shimmer">{tn(n, "Waiting on {count} background task", "Waiting on {count} background tasks")}</span>
      <span className="ag-working__time">{rich("for {time}", { time: <Elapsed live since={row.since} /> })}
      </span>
      <span className="ag-waiting__list">
        {row.tasks.slice(0, 4).map((t) => (
          <span key={t.id} className="ag-waiting__task" title={`${what(t.kind)} ${t.id}`}>
            {t.label ?? `${what(t.kind)} ${t.id}`}
          </span>
        ))}
        {n > 4 && <span className="ag-waiting__task">{tr("+{value} more", { value: n - 4 })}</span>}
      </span>
    </div>
  );
}

/** "Working for 1m 05s · Compacting context", with the stop hint (T3 WorkingTimelineRow). */
function WorkingRow({ row }: { row: Extract<TimelineRow, { kind: "working" }> }): ReactNode {
  return (
    <div className="ag-working" aria-live="polite">
      <span className="ag-shimmer">{tr("Working")}</span>
      {row.since && (
        <span className="ag-working__time">{rich("for {time}", { time: <Elapsed live since={row.since} /> })}
        </span>
      )}
      {row.hint && <span className="ag-working__phase">{row.hint}</span>}
      <span className="ag-working__hint">
        <kbd className="mln-kbd">esc</kbd>{" "}{tr("to stop")}</span>
    </div>
  );
}

function FilesRow({ row }: { row: Extract<TimelineRow, { kind: "files" }> }): ReactNode {
  const ctx = useTl();
  const [showDiff, setShowDiff] = useOpen(`${row.key}:diff`, false);
  // Folded until the person opens it: "4 files changed" says enough by default.
  const [listOpen, setListOpen] = useOpen(`${row.key}:files`, false);
  const [confirm, setConfirm] = useState(false);
  const add = row.files.reduce((n, f) => n + (f.add ?? 0), 0);
  const del = row.files.reduce((n, f) => n + (f.del ?? 0), 0);
  return (
    <div className="ag-files">
      <div className="ag-files__head">
        <button className="ag-files__toggle" aria-expanded={listOpen} onClick={() => setListOpen(!listOpen)}>
          <span className={`ag-work__chev ${listOpen ? "is-open" : ""}`}>
            <LineIcon name="right" size={12} />
          </span>
          {tn(row.files.length, "{count} file changed", "{count} files changed")}</button>
        <Counts add={add} del={del} />
        <span className="ag-spacer" />
        {listOpen && row.diff && (
          <button className="ag-link" onClick={() => setShowDiff(!showDiff)}>
            {showDiff ? tr("Hide diff") : tr("Show diff")}
          </button>
        )}
        <button
          className="ag-link"
          title={tr("What this turn changed, file by file")}
          onClick={() => (ctx.onReviewTurn ? ctx.onReviewTurn(row.turn.turnId, null) : ctx.onReview(null))}
        >{tr("Review changes")}</button>
        {row.tree &&
          (ctx.reverted(row.turnIndex) ? (
            <span className="ag-quiet">{tr("Reverted")}</span>
          ) : confirm ? (
            <>
              <button
                className="ag-link ag-link--danger"
                onClick={() => {
                  setConfirm(false);
                  ctx.onRevert(row.turnIndex, row.tree);
                }}
              >{tr("Undo this and later turns?")}</button>
              <button className="ag-link" onClick={() => setConfirm(false)}>{tr("Cancel")}</button>
            </>
          ) : (
            <button
              className="ag-link"
              disabled={!ctx.canRevert(row.turnIndex)}
              title={tr("Put the files back the way they were before this turn")}
              onClick={() => setConfirm(true)}
            >{tr("Revert")}</button>
          ))}
      </div>
      {listOpen && showDiff && row.diff && <DiffView diff={row.diff} />}
      {listOpen && row.files.map((f) => (
        <button
          key={f.path}
          className="mln-listrow ag-files__row"
          onClick={() =>
            ctx.onReviewTurn ? ctx.onReviewTurn(row.turn.turnId, f.path) : ctx.onReview(shortPath(f.path, ctx.cwd))
          }
        >
          <LineIcon name={fileIconName(f.path)} size={14} />
          <span className="ag-files__name">{baseName(f.path)}</span>
          <span className="ag-files__dir">{dirOf(shortPath(f.path, ctx.cwd))}</span>
          {f.kind === "create" && <span className="ag-tag">{tr("New")}</span>}
          {f.kind === "delete" && <span className="ag-tag">{tr("Deleted")}</span>}
          <span className="ag-spacer" />
          <Counts add={f.add ?? 0} del={f.del ?? 0} />
        </button>
      ))}
    </div>
  );
}

/** A message's time, day-aware ("4:42 PM", "Yesterday 4:42 PM", "Nov 3, 4:42 PM"); the full date on hover. */
export function stampLabel(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const time = d.toLocaleTimeString(locale(), { hour: "numeric", minute: "2-digit" });
  const day = (x: Date): number => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(new Date(now)) - day(d)) / 86_400_000);
  if (days === 0) return time;
  if (days === 1) return tr("Yesterday {time}", { time });
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return `${d.toLocaleDateString(locale(), { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) })}, ${time}`;
}

function Stamp({ at, align }: { at?: number; align: "start" | "end" }): ReactNode {
  if (!at) return null;
  const full = new Date(at).toLocaleString(locale(), { weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" });
  return (
    <time className={`ag-stamp is-${align}`} dateTime={new Date(at).toISOString()} title={full}>
      {stampLabel(at)}
    </time>
  );
}

function UserRow({ row }: { row: Extract<TimelineRow, { kind: "user" }> }): ReactNode {
  const ctx = useTl();
  const t = row.turn;
  // External turns sit under their own divider ("3 messages added in Claude Code"), so they need no badge.
  const badge = t.origin === "mcp" ? tr("Sent by an agent") : t.origin === "continuation" ? tr("Continue") : null;
  // Steers that have their own row further down the turn aren't repeated here.
  const chips = (t.steers ?? []).filter((s) => !row.inline?.includes(s.uuid));
  return (
    <div className="ag-userrow">
      {badge && <span className="ag-origin">{badge}</span>}
      <UserMessage
        text={row.text}
        renderMarkdown={(md) => <AssistantText text={md} onOpen={ctx.onOpen} copy={false} />}
        meta={<Stamp at={t.requestedAt} align="end" />}
      />
      {chips.length ? (
        <div className="ag-steers">
          {chips.map((s) => (
            <span key={s.uuid} className={`ag-steer is-${s.status}`} title={s.text}>
              <span className="ag-steer__label">
                {s.status === "delivered" ? tr("Steered") : s.status === "sent" ? tr("Steering") : tr("Became the next message")}
              </span>
              <span className="ag-steer__text">{s.text}</span>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** A message sent into the running turn, at the point the agent read it. */
function SteerRow({ row }: { row: Extract<TimelineRow, { kind: "steer" }> }): ReactNode {
  const ctx = useTl();
  const label = row.status === "sent" ? tr("Steering") : row.status === "unread" ? tr("Became the next message") : tr("Steered");
  return (
    <div className={`ag-userrow ag-steerrow is-${row.status}`}>
      {row.first && <span className="ag-origin">{label}</span>}
      <UserMessage
        text={row.text}
        renderMarkdown={(md) => <AssistantText text={md} onOpen={ctx.onOpen} copy={false} />}
        meta={<Stamp at={row.item.startedAt ?? row.item.updatedAt} align="end" />}
      />
    </div>
  );
}

function PlanRow({ row }: { row: Extract<TimelineRow, { kind: "plan" }> }): ReactNode {
  const ctx = useTl();
  const p = row.item.payload;
  const plan = String(row.request?.payload.plan ?? (p.input as { plan?: unknown } | null)?.plan ?? p.text ?? "");
  const pending = row.request
    ? row.request.status === "pending"
    : row.item.type === "approval_request" && row.item.status === "pending";
  const id = row.request?.requestId ?? p.requestId ?? row.item.itemId;
  if (pending) return <PlanReview id={id} plan={plan} onRespond={ctx.onRespond} onOpen={ctx.onOpen} />;
  // How a reviewed plan was decided: approved (and how edits go from there) or sent back with changes.
  const decision = row.request?.payload.decision as { decision?: string; mode?: string; reason?: string } | undefined;
  const outcome = !decision
    ? null
    : decision.decision === "allow"
      ? tr("Approved")
      : decision.reason
        ? tr("Changes asked: {reason}", { reason: decision.reason })
        : tr("Not approved");
  return (
    <div className="ag-approve ag-planreview ag-plancard">
      <div className="ag-ask__h">{tr("Plan")}{outcome && <span className="ag-plancard__outcome"> · {outcome}</span>}
      </div>
      <div className="ag-planreview__body">
        <AssistantText text={plan} onOpen={ctx.onOpen} />
      </div>
    </div>
  );
}

/** One row that fails to draw says so in its place: it must never take the whole conversation (and tab) down with it. */
class RowBoundary extends Component<{ row: TimelineRow; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  override componentDidCatch(e: unknown): void {
    console.error("[agents] a timeline row failed to render", this.props.row.kind, e);
  }
  override componentDidUpdate(prev: { row: TimelineRow }): void {
    if (this.state.failed && prev.row !== this.props.row) this.setState({ failed: false });
  }
  override render(): ReactNode {
    return this.state.failed ? <div className="ag-quiet ag-rowfail">{tr("This part of the conversation couldn't be shown.")}</div> : this.props.children;
  }
}

export const TimelineRowView = memo(function TimelineRowView({ row }: { row: TimelineRow }): ReactNode {
  return (
    <RowBoundary row={row}>
      <TimelineRowBody row={row} />
    </RowBoundary>
  );
});

function TimelineRowBody({ row }: { row: TimelineRow }): ReactNode {
  const ctx = useTl();
  switch (row.kind) {
    case "user":
      return <UserRow row={row} />;
    case "steer":
      return <SteerRow row={row} />;
    case "assistant":
      return row.at ? (
        <div className="ag-answer">
          <AssistantText text={row.text} streaming={row.streaming} onOpen={ctx.onOpen} imageThumbs />
          <div className="ag-answer__foot">
            {ctx.onFork && (
              <button
                className="ag-answer__fork"
                aria-label={tr("Fork from here")}
                title={tr("Fork from here: a new session with the conversation up to this reply")}
                onClick={() => ctx.onFork?.(row.item.itemId)}
              >
                <LineIcon name="branch" size={14} />
              </button>
            )}
            <Stamp at={row.at} align="start" />
          </div>
        </div>
      ) : (
        <AssistantText text={row.text} streaming={row.streaming} onOpen={ctx.onOpen} imageThumbs />
      );
    case "work":
      return <WorkGroupRow row={row} />;
    case "todo":
      return <TodoRow row={row} />;
    case "plan":
      return <PlanRow row={row} />;
    case "approval": {
      const p = row.item.payload;
      const r = row.request;
      return (
        <Approval
          id={r?.requestId ?? p.requestId ?? row.item.itemId}
          tool={r?.payload.tool ?? p.tool ?? "tool"}
          args={r?.payload.args ?? p.input}
          reason={r?.payload.reason ?? p.text}
          onRespond={ctx.onRespond}
        />
      );
    }
    case "question": {
      const p = row.item.payload;
      const qs = (row.request?.payload.questions ?? (p.questions as never) ?? []) as Parameters<
        typeof QuestionCard
      >[0]["questions"];
      const pending = row.request ? row.request.status === "pending" : row.item.status === "pending";
      const decision = row.request?.payload.decision as { decision?: string; answers?: Record<string, string[]> } | undefined;
      const answers = decision?.answers ?? (p.answers as Record<string, string[]> | undefined);
      const skipped = decision ? decision.decision !== "allow" : ["declined", "failed"].includes(row.item.status);
      return (
        <QuestionCard
          id={row.request?.requestId ?? p.requestId ?? row.item.itemId}
          questions={qs}
          onRespond={ctx.onRespond}
          {...(pending ? {} : { answered: { answers: answers ?? {}, skipped: skipped && !answers } })}
        />
      );
    }
    case "divider":
      return (
        <div className="ag-divider" role="separator">
          <span>{row.text}</span>
        </div>
      );
    case "external":
      return (
        <div className="ag-divider ag-divider--external" role="separator">
          <span>
            {row.text ?? (
              <>
                {tn(row.count, "{count} message added in {app}", "{count} messages added in {app}", { app: row.label })}
                {row.turn.startedAt
                  ? ` · ${new Date(row.turn.startedAt).toLocaleTimeString(locale(), { hour: "numeric", minute: "2-digit" })}`
                  : ""}
              </>
            )}
          </span>
        </div>
      );
    case "earlier":
      return <EarlierRow row={row} />;
    case "notice": {
      const p = row.item.payload;
      return p.failure ? (
        <FailureCard text={p.text ?? tr("The turn failed.")} failure={p.failure} rowKey={row.key} />
      ) : (
        <div className="ag-notice">{p.text}</div>
      );
    }
    case "files":
      return <FilesRow row={row} />;
    case "live":
      return <LiveRow row={row} />;
    case "working":
      return <WorkingRow row={row} />;
    case "waiting":
      return <WaitingRow row={row} />;
    default:
      return null;
  }
}

/** A thought's lines from their start; when they run longer than the block, the end fades out (never the start). */
function ThoughtLines(props: { lines: string[] }): ReactNode {
  const ref = useRef<HTMLDivElement>(null);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el) setClipped(el.scrollHeight > el.clientHeight + 1);
  }, [props.lines]);
  return (
    <div ref={ref} className={`ag-live__lines${clipped ? " is-clipped" : ""}`}>
      {props.lines.map((l, i) => (
        <div key={i}>{l}</div>
      ))}
    </div>
  );
}
