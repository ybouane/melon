/**
 * Status around the composer (docs/AGENT-SESSIONS.md §16.2, §8):
 * - ThreadNow: one line under the header ("Needs you: approve npm install", "2 background tasks running", "Open in
 *   Claude Code (Terminal) · busy 40s"), T3 `ThreadNow.tsx`.
 * - The banner stack above the composer, in priority order: ownership (with the handoff actions: Follow live, Queue for
 *   when it's free, Fork now, Take over), needs you, API retry, usage limit, Core link reconnecting, paused queue
 *   (T3 `ComposerBannerStack.tsx`).
 * - The subagent bar and the queue strip (T3 `ProviderSubagentBar.tsx`, `QueuedRunsControl.tsx`).
 */
import { useState, type ReactNode } from "react";
import { LineIcon } from "../gitIcons.js";
import { CopyButton, Spinner } from "./ui.js";
import { Elapsed } from "./timeline/rows.js";
import { formatElapsed } from "./presentation.js";
import type { AvailabilityState, ThreadItem, ThreadLive, ThreadTurn } from "./threadTypes.js";
import type { PlanWindow } from "../agentModel.js";
import { locale, t as tr } from "@melon/i18n";

export interface Banner {
  key: string;
  tone: "info" | "warn" | "danger" | "accent";
  title: ReactNode;
  detail?: ReactNode;
  actions?: Array<{ label: string; onClick: () => void; primary?: boolean; title?: string; disabled?: boolean }>;
  busy?: boolean;
}

export interface HandoffActions {
  forkNow?: () => void;
  takeBack?: () => void;
  openInTerminal?: (command: string) => void;
  release?: () => void;
}

/** The ownership banner: a session handed off to the terminal, or one that can't be carried on. Another app having the
 *  session open shows nothing: sending still works, as in T3 (Claude resumes from the file; Codex refuses with its own
 *  reason, shown on the turn). */
export interface OwnershipView {
  /** After a release: the command that carries the session on in its CLI. */
  resumeCommand?: { command: string; cwd: string } | null;
}

export function ownershipBanner(
  av: AvailabilityState | undefined,
  a: HandoffActions,
  view: OwnershipView,
): Banner | null {
  if (!av) return null;
  const state = av.availability;
  if (state === "released") {
    const cmd = view.resumeCommand?.command;
    return {
      key: "ownership",
      tone: "info",
      title: tr("Handed off to the terminal"),
      detail: cmd ? (
        <span className="ag-banner__cmd">
          <code>{cmd}</code>
          <CopyButton text={cmd} className="ag-copy ag-copy--inline" />
        </span>
      ) : (tr("Melon closed its session so another app can carry it on.")),
      actions: [
        ...(cmd && a.openInTerminal
          ? [{ label: tr("Open in Terminal"), onClick: () => a.openInTerminal!(cmd), primary: true }]
          : []),
        ...(a.takeBack ? [{ label: tr("Take back"), onClick: a.takeBack }] : []),
      ],
    };
  }
  if (state === "unavailable") {
    return {
      key: "ownership",
      tone: "warn",
      title: tr("This session can't be carried on here"),
      detail: av.reasonText ?? av.reason,
      actions: a.forkNow ? [{ label: tr("Fork into this Space"), onClick: a.forkNow, primary: true }] : [],
    };
  }
  return null;
}

export function retryBanner(live: ThreadLive | null | undefined): Banner | null {
  if (live?.phase !== "retrying" || !live.retry) return null;
  const r = live.retry;
  const of = r.max ? `${r.attempt}/${r.max}` : String(r.attempt);
  return {
    key: "retry",
    tone: "warn",
    busy: true,
    title: `${r.why ?? tr("The provider is busy")} · ${r.delayMs ? tr("retrying {of} in {seconds}s", { of, seconds: Math.max(1, Math.round(r.delayMs / 1000)) }) : tr("retrying {of}", { of })}`,
  };
}

export function usageLimitBanner(plan: PlanWindow[], now = Date.now()): Banner | null {
  const hit = plan.find((w) => w.status === "rejected" || w.used >= 1);
  if (!hit) return null;
  const when = hit.resetsAt ? new Date(hit.resetsAt) : null;
  const at = when
    ? hit.resetsAt! - now < 86_400_000
      ? when.toLocaleTimeString(locale(), { hour: "numeric", minute: "2-digit" })
      : when.toLocaleDateString(locale(), { weekday: "short", hour: "numeric", minute: "2-digit" })
    : null;
  return {
    key: "usage",
    tone: "danger",
    title: tr("Usage limit reached"),
    detail: at ? tr("It resets at {at}. Queued messages wait until then.", { at }) : tr("Queued messages wait until it resets."),
  };
}

/** A picked-up session still reading its history (§9.2): one line and a thin bar over the timeline. */
export function ImportBar(props: { status: { text: string; fraction?: number; error?: string } | null }): ReactNode {
  const st = props.status;
  if (!st) return null;
  if (st.error)
    return (
      <div className="ag-import" role="alert">
        <div className="ag-import__line is-error" title={st.error}>
          {st.text}: {st.error}
        </div>
      </div>
    );
  return (
    <div className="ag-import" role="status" aria-live="polite">
      <div className="ag-import__line">
        <Spinner size={10} />
        {st.text}
      </div>
      <div
        className={`ag-import__bar${st.fraction === undefined ? " is-indeterminate" : ""}`}
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        {...(st.fraction !== undefined ? { "aria-valuenow": Math.round(st.fraction * 100) } : {})}
      >
        <span style={st.fraction !== undefined ? { width: `${Math.max(2, st.fraction * 100)}%` } : undefined} />
      </div>
    </div>
  );
}

export function BannerStack({ banners }: { banners: Banner[] }): ReactNode {
  if (!banners.length) return null;
  return (
    <div className="ag-banners" role="status">
      {banners.map((b) => (
        <div key={b.key} className={`ag-banner is-${b.tone}`}>
          <div className="ag-banner__body">
            <div className="ag-banner__title">
              {b.busy && <Spinner size={11} />}
              {b.title}
            </div>
            {b.detail && <div className="ag-banner__detail">{b.detail}</div>}
          </div>
          {b.actions?.length ? (
            <div className="ag-banner__actions">
              {b.actions.map((a) => (
                <button
                  key={a.label}
                  className={`mln-btn ${a.primary ? "mln-btn--primary" : "mln-btn--ghost"} ag-banner__btn`}
                  title={a.title}
                  disabled={a.disabled}
                  onClick={a.onClick}
                >
                  {a.label}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
}

export function ThreadNow({ line }: { line: { tone: "needs" | "busy" | "external"; text: string } | null }): ReactNode {
  if (!line) return null;
  return (
    <div className={`ag-now is-${line.tone}`} role="status">
      <span className="ag-now__dot" aria-hidden />
      {line.text}
    </div>
  );
}

/** Live subagents above the composer, each with its elapsed time and Stop. */
export function SubagentBar(props: { items: ThreadItem[]; onStop?: (itemId: string) => void }): ReactNode {
  if (!props.items.length) return null;
  return (
    <div className="ag-subbar" aria-label={tr("Subagents")}>
      {props.items.map((it) => {
        const p = it.payload;
        const name = p.subagentType || (it.type === "background_task" ? tr("Background") : tr("Subagent"));
        return (
          <div key={it.itemId} className="ag-subbar__item" title={p.description ?? p.summary}>
            <Spinner size={10} />
            <span className="ag-subbar__name">{name}</span>
            <span className="ag-subbar__what">{p.summary ?? p.description ?? p.lastTool ?? ""}</span>
            {p.toolUses != null && <span className="ag-subbar__dim">{tr("{toolUses} tools", { toolUses: p.toolUses })}</span>}
            {it.startedAt && <Elapsed className="ag-subbar__dim" live since={it.startedAt} />}
            {props.onStop && (
              <button className="ag-link" onClick={() => props.onStop!(it.itemId)}>{tr("Stop")}</button>
            )}
          </div>
        );
      })}
    </div>
  );
}

export interface QueueActions {
  steer?: (turnId: string) => void;
  cancel: (turnId: string) => void;
  edit?: (turnId: string, text: string) => void;
  move?: (turnId: string, dir: -1 | 1) => void;
  sendNow?: (turnId: string) => void;
  /** Edit it in the composer (all of it, multi-line) instead of the one-line field. */
  editInComposer?: (turnId: string) => void;
}

const gateLabel = (t: ThreadTurn, holder?: string): string =>
  t.gate === "external_free" ? tr("When {value} closes", { value: holder ?? "the other app" }) : t.gate === "manual" ? tr("Parked") : tr("Next");

/** Queued messages: edit in place, steer now, cancel; Alt+↑/↓ reorders (T3 QueuedRunsControl). */
export function QueueStrip(props: {
  queue: ThreadTurn[];
  actions: QueueActions;
  holderLabel?: string;
  paused?: string | null;
  onResume?: () => void;
  busy?: boolean;
  /** The queued message being edited in the composer. */
  editingId?: string;
}): ReactNode {
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  if (!props.queue.length) return null;
  const a = props.actions;
  return (
    <ul className="ag-queue" aria-label={tr("Queued messages")}>
      {props.paused && (
        <li className="ag-queue__paused">
          {props.paused}
          {props.onResume && (
            <button className="ag-link" onClick={props.onResume}>{tr("Resume queue")}</button>
          )}
        </li>
      )}
      {props.queue.map((q, i) => (
        <li
          key={q.turnId}
          className={`ag-queue__item ${props.editingId === q.turnId ? "is-editing" : ""}`}
          tabIndex={0}
          onKeyDown={(e) => {
            if (!a.move || !e.altKey) return;
            if (e.key === "ArrowUp" && i > 0) {
              e.preventDefault();
              a.move(q.turnId, -1);
            } else if (e.key === "ArrowDown" && i < props.queue.length - 1) {
              e.preventDefault();
              a.move(q.turnId, 1);
            }
          }}
        >
          <span className="ag-queue__label">{gateLabel(q, props.holderLabel)}</span>
          {editing?.id === q.turnId ? (
            <input
              className="ag-queue__edit"
              autoFocus
              value={editing.text}
              aria-label={tr("Edit queued message")}
              onChange={(e) => setEditing({ id: q.turnId, text: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter" && editing.text.trim()) {
                  a.edit?.(q.turnId, editing.text.trim());
                  setEditing(null);
                } else if (e.key === "Escape") {
                  e.stopPropagation();
                  setEditing(null);
                }
              }}
              onBlur={() => setEditing(null)}
            />
          ) : (
            <span
              className="ag-queue__text"
              onDoubleClick={() =>
                a.editInComposer ? a.editInComposer(q.turnId) : a.edit && setEditing({ id: q.turnId, text: q.text ?? "" })
              }
            >
              {q.text}
            </span>
          )}
          {a.move && props.queue.length > 1 && (
            <span className="ag-queue__move">
              <button
                className="ag-icon"
                aria-label={tr("Move up")}
                title={tr("Move up (⌥↑)")}
                disabled={i === 0}
                onClick={() => a.move!(q.turnId, -1)}
              >
                <LineIcon name="up" size={11} />
              </button>
              <button
                className="ag-icon"
                aria-label={tr("Move down")}
                title={tr("Move down (⌥↓)")}
                disabled={i === props.queue.length - 1}
                onClick={() => a.move!(q.turnId, 1)}
              >
                <LineIcon name="down" size={11} />
              </button>
            </span>
          )}
          {(a.editInComposer || a.edit) && editing?.id !== q.turnId && props.editingId !== q.turnId && (
            <button
              className="ag-link"
              onClick={() =>
                a.editInComposer ? a.editInComposer(q.turnId) : setEditing({ id: q.turnId, text: q.text ?? "" })
              }
            >{tr("Edit")}</button>
          )}
          {props.busy
            ? a.steer &&
              q.gate !== "external_free" && (
                <button
                  className="ag-link"
                  title={tr("Send it into the running turn now")}
                  onClick={() => a.steer!(q.turnId)}
                >{tr("Steer now")}</button>
              )
            : a.sendNow &&
              q.gate !== "external_free" && (
                <button className="ag-link" title={tr("Send it now")} onClick={() => a.sendNow!(q.turnId)}>{tr("Send now")}</button>
              )}
          <button
            className="ag-icon ag-queue__x"
            title={tr("Remove from the queue")}
            aria-label={tr("Remove queued message")}
            onClick={() => a.cancel(q.turnId)}
          >
            <LineIcon name="close" size={10} />
          </button>
        </li>
      ))}
    </ul>
  );
}
