/**
 * Right widget rail (PLAN.md §13) — the second fixed chrome element. Thin status tiles
 * (Agents · Git · Tasks · Notifications) that reflect cross-Space activity and expand into the
 * Activity view. Native SwiftUI in production; dev-host stand-in here.
 */
import { useEffect, useState, type ReactNode } from "react";
import { useClient, useCoreEvent } from "@commander/client";
import { PANE } from "@commander/layout";
import type { ActivitySnapshot } from "@commander/types";
import { useApp } from "../store.js";

export function RightRail(): ReactNode {
  const client = useClient();
  const { openTab } = useApp();
  const [snap, setSnap] = useState<ActivitySnapshot | null>(null);

  const refresh = () => client.call("activity.snapshot", {}).then(setSnap).catch(() => {});
  useEffect(() => { void refresh(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useCoreEvent("activity.updated", (p) => setSnap(p.snapshot));

  const running = snap?.agents.filter((a) => a.state === "running" || a.state === "thinking").length ?? 0;
  const needs = snap?.agents.filter((a) => a.state === "waiting" || a.state === "error").length ?? 0;
  const terms = snap?.terminals.length ?? 0;

  return (
    <div className="rail">
      <div className="rail-widget" title="Agents" onClick={() => openTab({ id: `tool:${PANE.agents}`, component: PANE.agents, title: "Agents" })}>
        <div className="count">{running}</div>
        Agents
      </div>
      <div className="rail-widget" title="Needs you">
        <div className="count" style={{ color: needs ? "var(--status-needs)" : undefined }}>{needs}</div>
        Needs
      </div>
      <div className="rail-widget" title="Terminals">
        <div className="count">{terms}</div>
        Term
      </div>
      <div className="rail-widget" title="Git" onClick={() => openTab({ id: `tool:${PANE.git}`, component: PANE.git, title: "Git" })}>
        ⎇<br />Git
      </div>
      <div className="rail-widget" title="Tasks" onClick={() => openTab({ id: `tool:${PANE.tasks}`, component: PANE.tasks, title: "Tasks" })}>
        ☐<br />Tasks
      </div>
    </div>
  );
}
