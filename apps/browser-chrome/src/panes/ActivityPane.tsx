/**
 * Activity pane (PLAN.md §13.1) — the read-only cross-Space status surface. Three columns:
 * Running · Needs you · Recent, fed by activity.snapshot + live agent.updated events. Click a row
 * to jump to that Space's Agents pane. Not an orchestration console — you *see* and jump in.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { useClient, useCoreEvent } from "@melon/client";
import { PANE } from "@melon/layout";
import { Spinner, StatusDot, type AmbientKind } from "@melon/ui";
import type { ActivitySnapshot, AgentRun } from "@melon/types";
import { useApp } from "../store.js";

const AMBIENT: Record<AgentRun["state"], AmbientKind> = {
  thinking: "running",
  running: "running",
  waiting: "needs-you",
  error: "needs-you",
  done: "done-unseen",
};

export function ActivityPane(_props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { spaces, setActiveSpace, openTab } = useApp();
  const [snap, setSnap] = useState<ActivitySnapshot | null>(null);

  const refresh = useCallback(() => {
    client
      .call("activity.snapshot", {})
      .then(setSnap)
      .catch(() => {});
  }, [client]);
  useEffect(refresh, [refresh]);
  useCoreEvent("activity.updated", (p) => setSnap(p.snapshot));
  useCoreEvent("agent.updated", () => refresh());

  const agents = snap?.agents ?? [];
  const running = agents.filter((a) => a.state === "running" || a.state === "thinking");
  const needs = agents.filter((a) => a.state === "waiting" || a.state === "error");
  const recent = agents
    .filter((a) => a.state === "done")
    .slice(-20)
    .reverse();
  const spaceName = (id: string) => spaces.find((s) => s.id === id)?.name ?? id.slice(0, 6);

  const jump = (run: AgentRun) => {
    setActiveSpace(run.spaceId);
    openTab({ id: `tool:${PANE.agents}`, component: PANE.agents, title: "Agents" });
  };

  const Col = ({ title, runs, accent }: { title: string; runs: AgentRun[]; accent?: string }) => (
    <div style={{ flex: 1, minWidth: 0, borderRight: "1px solid var(--border-subtle)", overflow: "auto" }}>
      <div
        className="muted"
        style={{
          fontSize: 10,
          padding: "6px 8px",
          position: "sticky",
          top: 0,
          background: "var(--bg-panel)",
          color: accent,
        }}
      >
        {title} <span style={{ opacity: 0.6 }}>{runs.length}</span>
      </div>
      {runs.length === 0 && (
        <div className="muted" style={{ padding: 8, fontSize: 11 }}>
          —
        </div>
      )}
      {runs.map((r) => (
        <div key={r.id} className="list-row" onClick={() => jump(r)}>
          <StatusDot status={AMBIENT[r.state]} spin />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {r.title || r.adapter}
            </div>
            <div className="muted" style={{ fontSize: 10 }}>
              {spaceName(r.spaceId)} · {r.model ?? r.adapter}
              {r.usage
                ? ` · ↑${(r.usage.inputTokens ?? 0).toLocaleString()} ↓${(r.usage.outputTokens ?? 0).toLocaleString()}`
                : ""}
            </div>
          </div>
          {(r.state === "running" || r.state === "thinking") && <Spinner />}
        </div>
      ))}
    </div>
  );

  return (
    <div className="pane">
      <div className="pane-body" style={{ display: "flex" }}>
        <Col title="RUNNING" runs={running} />
        <Col title="NEEDS YOU" runs={needs} accent="var(--status-needs)" />
        <Col title="RECENT" runs={recent} accent="var(--status-done)" />
      </div>
    </div>
  );
}
