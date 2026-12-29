/**
 * Activity pane — the read-only cross-Space status surface. What needs you and what is running sit
 * on top, then a timeline of finished runs by day, fed by activity.snapshot + live agent.updated events. Click a row
 * to jump to that Space's Agents pane. Not an orchestration console — you *see* and jump in.
 */
import { whileVisible } from "./agents/tick.js";
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { useClient, useCoreEvent } from "@melon/client";
import { PANE } from "@melon/layout";
import { Segmented } from "@melon/ui";
import type { ActivitySnapshot, AgentRun } from "@melon/types";
import { nativeMenu } from "../nativeMenu.js";
import { useApp } from "../store.js";
import {
  errorText,
  InlineError,
  LineIcon,
  PaneEmpty,
  PaneError,
  relTime,
  RowSkeleton,
  SMALL_PANE_CSS,
} from "./WebPanes.js";
import { locale, t as tr } from "@melon/i18n";

type Filter = "all" | "needs" | "running" | "done";

const isRunning = (r: AgentRun) => r.state === "running" || r.state === "thinking";
const needsYou = (r: AgentRun) => r.state === "waiting" || r.state === "error";
const lastEvent = (r: AgentRun) => r.endedAt ?? r.startedAt;
const newestFirst = (a: AgentRun, b: AgentRun) => lastEvent(b) - lastEvent(a);

function StateIcon(props: { run: AgentRun }): ReactNode {
  switch (props.run.state) {
    case "running":
    case "thinking":
      return (
        <span className="ac-state ac-state--running" title={props.run.state === "thinking" ? tr("Thinking") : tr("Running")}>
          <LineIcon name="arc" className="ac-spin" />
        </span>
      );
    case "waiting":
      return (
        <span className="ac-state ac-state--waiting" title={tr("Waiting for you")}>
          <LineIcon name="question" />
        </span>
      );
    case "error":
      return (
        <span className="ac-state ac-state--error" title={tr("Failed")}>
          <LineIcon name="xCircle" />
        </span>
      );
    default:
      return (
        <span className="ac-state ac-state--done" title={tr("Done")}>
          <LineIcon name="checkCircle" />
        </span>
      );
  }
}

function dayLabel(ts: number, now: number): string {
  const startOfDay = (t: number) => new Date(t).setHours(0, 0, 0, 0);
  const days = Math.round((startOfDay(now) - startOfDay(ts)) / 86400000);
  if (days === 0) return tr("Today");
  if (days === 1) return tr("Yesterday");
  const d = new Date(ts);
  return d.toLocaleDateString(locale(), {
    weekday: days < 7 ? "long" : undefined,
    month: days < 7 ? undefined : "long",
    day: days < 7 ? undefined : "numeric",
    year: d.getFullYear() === new Date(now).getFullYear() ? undefined : "numeric",
  });
}

function duration(ms: number): string {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "under a minute";
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

const tokens = (n: number | undefined) => (n ?? 0).toLocaleString(locale());

export function ActivityPane(_props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { spaces, activeSpaceId, setActiveSpace, openTab } = useApp();
  const [snap, setSnap] = useState<ActivitySnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [spaceFilter, setSpaceFilter] = useState("all");
  const [now, setNow] = useState(() => Date.now());
  const list = useRef<HTMLDivElement>(null);

  const refresh = useCallback(() => {
    client
      .call("activity.snapshot", {})
      .then((s) => {
        setSnap(s);
        setError(null);
      })
      .catch((e) => setError(errorText(e)));
  }, [client]);
  useEffect(refresh, [refresh]);
  useCoreEvent("activity.updated", (p) => setSnap(p.snapshot));
  useCoreEvent("agent.updated", () => refresh());
  // Keep relative times honest while the pane sits open.
  useEffect(() => {
    return whileVisible(() => setNow(Date.now()), 30000);
  }, []);

  const agents = (snap?.agents ?? []).filter((a) => spaceFilter === "all" || a.spaceId === spaceFilter);
  const needs = agents.filter(needsYou).sort(newestFirst);
  const running = agents.filter(isRunning).sort(newestFirst);
  const finished = agents.filter((a) => a.state === "done").sort(newestFirst);

  const space = (id: string) => spaces.find((s) => s.id === id);
  const spaceName = (id: string) => space(id)?.name ?? id.slice(0, 6);
  const runSpaces = [...new Set((snap?.agents ?? []).map((a) => a.spaceId as string))];

  const jump = (run: AgentRun) => {
    setActiveSpace(run.spaceId);
    openTab({
      id: `tool:${PANE.agents}`,
      component: PANE.agents,
      title: tr("Agents"),
      params: { spaceId: run.spaceId },
    });
  };

  const onListKey = (e: KeyboardEvent) => {
    const rows = [...(list.current?.querySelectorAll<HTMLElement>("[data-run]") ?? [])];
    const i = rows.indexOf(document.activeElement as HTMLElement);
    const go = (n: number) => {
      const el = rows[n];
      if (!el) return;
      e.preventDefault();
      el.focus();
    };
    if (e.key === "ArrowDown") go(i + 1);
    else if (e.key === "ArrowUp") go(i - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(rows.length - 1);
    else if (e.key === "Escape") (document.activeElement as HTMLElement | null)?.blur();
  };

  const onRowMenu = async (e: React.MouseEvent, run: AgentRun) => {
    e.preventDefault();
    const picked = await nativeMenu(
      [
        { id: "open", label: tr("Open in Agents") },
        { id: "copy", label: tr("Copy working directory") },
      ],
      e.clientX,
      e.clientY,
    );
    if (picked === "open") jump(run);
    else if (picked === "copy") void navigator.clipboard.writeText(run.cwd).catch(() => {});
  };

  const timeOf = (r: AgentRun): string => {
    if (isRunning(r)) return `for ${duration(now - r.startedAt)}`;
    // Runs don't record when they started waiting, only when they started.
    if (r.state === "waiting") return tr("Started {value}", { value: relTime(r.startedAt, now) });
    return relTime(lastEvent(r), now);
  };

  const renderRow = (r: AgentRun, first: boolean) => {
    const sp = space(r.spaceId);
    return (
      <button
        key={r.id}
        data-run={r.id}
        tabIndex={first ? 0 : -1}
        className="mln-listrow ac-row"
        title={tr("Open in Agents")}
        onClick={() => jump(r)}
        onContextMenu={(e) => void onRowMenu(e, r)}
      >
        <StateIcon run={r} />
        <span className="ac-main">
          <span className="ac-title">{r.title || r.adapter}</span>
          <span className="ac-meta">
            <span className="ac-dot" style={sp?.accent ? { background: sp.accent } : undefined} />
            <span className="ac-metatext">
              {spaceName(r.spaceId)} · {r.model ?? r.adapter}
            </span>
            {r.usage && (
              <span className="ac-usage" title={tr("Input and output tokens")}>
                <LineIcon name="up" size={12} />
                {tokens(r.usage.inputTokens)}
                <LineIcon name="down" size={12} />
                {tokens(r.usage.outputTokens)}
                {r.usage.costUsd != null && <span> · ${r.usage.costUsd.toFixed(2)}</span>}
              </span>
            )}
          </span>
        </span>
        <span className="ac-time" title={new Date(lastEvent(r)).toLocaleString(locale())}>
          {r.state === "error" ? tr("Failed {value}", { value: relTime(lastEvent(r), now) }) : timeOf(r)}
        </span>
      </button>
    );
  };

  // Group finished runs by day, keeping newest-first order.
  const days: { label: string; runs: AgentRun[] }[] = [];
  for (const r of finished) {
    const label = dayLabel(lastEvent(r), now);
    const last = days[days.length - 1];
    if (last?.label === label) last.runs.push(r);
    else days.push({ label, runs: [r] });
  }

  const showNeeds = filter === "all" || filter === "needs";
  const showRunning = filter === "all" || filter === "running";
  const showDone = filter === "all" || filter === "done";
  const ordered = [...(showNeeds ? needs : []), ...(showRunning ? running : []), ...(showDone ? finished : [])];
  const firstId = ordered[0]?.id;

  const section = (label: string, runs: AgentRun[], tone?: string) =>
    runs.length > 0 && (
      <section key={label}>
        <div className={`sp-section${tone ? ` ${tone}` : ""}`}>
          {label} <span className="sp-section__n">{runs.length}</span>
        </div>
        {runs.map((r) => renderRow(r, r.id === firstId))}
      </section>
    );

  const openAgents = activeSpaceId
    ? () =>
        openTab({
          id: `tool:${PANE.agents}`,
          component: PANE.agents,
          title: tr("Agents"),
          params: { spaceId: activeSpaceId },
        })
    : undefined;

  return (
    <div className="pane">
      <style>{SMALL_PANE_CSS + CSS}</style>
      <div className="mln-bar">
        <Segmented<Filter>
          value={filter}
          onChange={setFilter}
          options={[
            { value: "all", label: tr("All") },
            { value: "needs", label: needs.length ? tr("Needs you {count}", { count: needs.length }) : tr("Needs you") },
            { value: "running", label: running.length ? tr("Running {count}", { count: running.length }) : tr("Running") },
            { value: "done", label: tr("Done") },
          ]}
        />
        <span className="mln-bar__spacer" />
        {runSpaces.length > 1 && (
          <select
            className="mln-select ac-select"
            aria-label={tr("Filter by Space")}
            value={spaceFilter}
            onChange={(e) => setSpaceFilter(e.target.value)}
          >
            <option value="all">{tr("All Spaces")}</option>
            {runSpaces.map((id) => (
              <option key={id} value={id}>
                {spaceName(id)}
              </option>
            ))}
          </select>
        )}
        <button className="mln-icon-btn" title={tr("Refresh")} aria-label={tr("Refresh")} onClick={refresh}>
          <LineIcon name="refresh" />
        </button>
      </div>
      {snap && error && <InlineError message={error} onRetry={refresh} onDismiss={() => setError(null)} />}
      {snap === null ? (
        error ? (
          <PaneError title={tr("Couldn't load activity")} message={error} onRetry={refresh} />
        ) : (
          <RowSkeleton rows={6} twoLine />
        )
      ) : (snap.agents ?? []).length === 0 ? (
        <PaneEmpty
          icon="activity"
          title={tr("No agent activity yet")}
          hint={tr("Agents running in any Space show up here.")}
          action={
            openAgents && (
              <button className="mln-btn" onClick={openAgents}>{tr("Open Agents")}</button>
            )
          }
        />
      ) : ordered.length === 0 ? (
        <PaneEmpty
          icon="activity"
          title={tr("Nothing here right now")}
          hint={tr("No runs match this filter.")}
          action={
            <button
              className="mln-btn"
              onClick={() => {
                setFilter("all");
                setSpaceFilter("all");
              }}
            >{tr("Show everything")}</button>
          }
        />
      ) : (
        <div ref={list} className="pane-body sp-rows" style={{ display: "block" }} onKeyDown={onListKey}>
          {showNeeds && section(tr("Needs you"), needs, "ac-tone-needs")}
          {showRunning && section(tr("Running"), running)}
          {showDone && days.map((d) => section(d.label, d.runs))}
        </div>
      )}
    </div>
  );
}

const CSS = `
.ac-select{width:auto;max-width:160px;height:28px;border-color:var(--border-subtle)}
.ac-select:focus-visible{outline:none;box-shadow:var(--ring)}
.ac-tone-needs{color:var(--warning)}
.ac-row{min-height:44px;gap:10px;padding:5px 8px;cursor:pointer}
.ac-state{display:grid;flex:none;place-items:center;width:18px;height:18px}
.ac-state--running{color:var(--accent-text)}
.ac-state--waiting{color:var(--warning)}
.ac-state--error{color:var(--danger)}
.ac-state--done{color:var(--success)}
.ac-spin{animation:ac-spin .9s linear infinite}
@keyframes ac-spin{to{transform:rotate(360deg)}}
.ac-main{display:flex;flex:1;flex-direction:column;gap:3px;min-width:0}
.ac-title{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.ac-meta{display:flex;align-items:center;gap:6px;min-width:0;color:var(--text-muted);font-size:12px}
.ac-metatext{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.ac-dot{flex:none;width:7px;height:7px;border-radius:50%;background:var(--text-faint)}
.ac-usage{display:inline-flex;flex:none;align-items:center;gap:2px;color:var(--text-faint);font-variant-numeric:tabular-nums}
.ac-usage svg:last-of-type{margin-inline-start:4px}
.ac-time{flex:none;color:var(--text-faint);font-size:12px;font-variant-numeric:tabular-nums}
`;
