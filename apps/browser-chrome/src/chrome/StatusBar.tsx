/**
 * Status bar (PLAN.md §3.2, §13.2) — always-knowable invariants at a glance: current branch +
 * dirty state, running agents, and Core connection.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useClient, useConnected, useCoreEvent } from "@melon/client";
import type { ActivitySnapshot, GitStatus } from "@melon/types";
import { useApp } from "../store.js";

export function StatusBar(): ReactNode {
  const client = useClient();
  const connected = useConnected();
  const { activeSpace, activeSpaceId } = useApp();
  const [git, setGit] = useState<GitStatus | null>(null);
  const [snap, setSnap] = useState<ActivitySnapshot | null>(null);

  const refreshGit = useCallback(() => {
    setGit(null);
    if (activeSpaceId && activeSpace?.folder) {
      client
        .call("git.status", { spaceId: activeSpaceId })
        .then(setGit)
        .catch(() => {});
    }
  }, [client, activeSpaceId, activeSpace?.folder]);
  useEffect(refreshGit, [refreshGit]);
  useCoreEvent("git.changed", (p) => {
    if (p.spaceId === activeSpaceId) setGit(p.status);
  });

  useEffect(() => {
    client
      .call("activity.snapshot", {})
      .then(setSnap)
      .catch(() => {});
  }, [client]);
  useCoreEvent("activity.updated", (p) => setSnap(p.snapshot));

  const running = snap?.agents.filter((a) => a.state === "running" || a.state === "thinking").length ?? 0;
  const needs = snap?.agents.filter((a) => a.state === "waiting" || a.state === "error").length ?? 0;

  return (
    <div className="statusbar">
      <span title="Core connection">
        <span style={{ color: connected ? "var(--status-done)" : "var(--status-error)" }}>●</span>{" "}
        {connected ? "Core" : "offline"}
      </span>
      {activeSpace && <span className="muted">· {activeSpace.name}</span>}
      {git && (
        <span title="branch · ahead/behind · dirty">
          · ⎇ {git.branch}
          {git.ahead || git.behind ? ` ${git.ahead}↑${git.behind}↓` : ""}
          {git.dirty ? " ✱" : ""}
        </span>
      )}
      <span style={{ marginLeft: "auto" }} />
      {running > 0 && <span title="running agents">⟳ {running}</span>}
      {needs > 0 && (
        <span style={{ color: "var(--status-needs)" }} title="agents need you">
          · 🟠 {needs}
        </span>
      )}
      <span className="muted">· ⌘K</span>
    </div>
  );
}
