/**
 * Agents pane (PLAN.md §7, §13). Pick an adapter, start a run in the Space folder, watch the
 * normalized event stream live, approve permissions. Melon integrates the tool; it doesn't
 * reimplement it.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { useClient, useCoreEvent } from "@melon/client";
import { Button, Spinner, StatusDot, Toolbar, type AmbientKind } from "@melon/ui";
import type { AgentEvent, AgentRun, AgentRunId, ModelInfo } from "@melon/types";
import { paneParams } from "./util.js";

const AMBIENT: Record<AgentRun["state"], AmbientKind> = {
  thinking: "running",
  running: "running",
  waiting: "needs-you",
  error: "needs-you",
  done: "done-unseen",
};

export function AgentsPane(props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { spaceId } = paneParams(props);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [model, setModel] = useState<string>("mock");
  const [prompt, setPrompt] = useState("");
  const [runs, setRuns] = useState<AgentRun[]>([]);
  const [activeRun, setActiveRun] = useState<AgentRunId | null>(null);
  const [isolate, setIsolate] = useState(false);
  const [log, setLog] = useState<Record<string, AgentEvent[]>>({});
  const logEndRef = useRef<HTMLDivElement>(null);

  const refresh = useCallback(() => {
    if (!spaceId) return;
    client.call("agents.list", { spaceId }).then(setRuns).catch(() => {});
  }, [client, spaceId]);

  useEffect(() => {
    client
      .call("agents.models", {})
      .then((m) => {
        setModels(m);
        const firstAvail = m.find((x) => x.available);
        if (firstAvail) setModel((cur) => (m.some((x) => x.id === cur && x.available) ? cur : firstAvail.id));
      })
      .catch(() => {});
    refresh();
  }, [client, refresh]);

  useCoreEvent("agent.updated", () => refresh());
  useCoreEvent("agent.event", (p) => {
    setLog((m) => ({ ...m, [p.runId]: [...(m[p.runId] ?? []), p.event] }));
  });
  useEffect(() => { logEndRef.current?.scrollIntoView(); }, [log, activeRun]);

  const start = async () => {
    if (!spaceId || !prompt.trim()) return;
    const run = await client.call("agents.start", {
      spaceId,
      model,
      request: { cwd: ".", prompt },
      isolation: isolate ? "worktree" : "inplace",
    });
    setPrompt("");
    setActiveRun(run.id);
    refresh();
  };

  const approve = (runId: AgentRunId, requestId: string, allow: boolean) =>
    client.call("agents.permission", { runId, requestId, decision: allow ? { decision: "allow" } : { decision: "deny" } });

  if (!spaceId) return <div className="pane"><div className="muted" style={{ padding: 12 }}>Agents run in a folder-backed Space.</div></div>;
  const current = activeRun ?? runs[0]?.id ?? null;
  const events = current ? (log[current] ?? []) : [];

  return (
    <div className="pane">
      <Toolbar>
        <select value={model} onChange={(e) => setModel(e.target.value)} title="Model (routed to the right harness behind the scenes)" style={{ background: "var(--bg)", color: "var(--text)", border: "1px solid var(--border)", borderRadius: 4, padding: 4, maxWidth: 220 }}>
          {models.map((m) => (
            <option key={m.id} value={m.id} disabled={!m.available}>
              {m.label}{m.available ? "" : " — not installed"}
            </option>
          ))}
        </select>
        <input value={prompt} onChange={(e) => setPrompt(e.target.value)} onKeyDown={(e) => e.key === "Enter" && start()} placeholder="Describe a task…" style={{ flex: 1, background: "var(--bg)", color: "var(--text)", border: "1px solid var(--border)", borderRadius: 4, padding: "5px 8px", font: "inherit", fontSize: 12 }} />
        <label className="muted" style={{ fontSize: 11, display: "flex", alignItems: "center", gap: 4 }} title="Run in an isolated git worktree (§7.3)">
          <input type="checkbox" checked={isolate} onChange={(e) => setIsolate(e.target.checked)} /> isolate
        </label>
        <Button variant="primary" onClick={start} disabled={!prompt.trim()}>Run</Button>
      </Toolbar>
      <div className="pane-body" style={{ display: "grid", gridTemplateColumns: "200px 1fr" }}>
        <div style={{ borderRight: "1px solid var(--border-subtle)", overflow: "auto" }}>
          {runs.length === 0 && <div className="muted" style={{ padding: 8, fontSize: 11 }}>No runs yet</div>}
          {runs.map((r) => (
            <div key={r.id} className={`list-row ${current === r.id ? "active" : ""}`} onClick={() => setActiveRun(r.id)}>
              <StatusDot status={AMBIENT[r.state]} spin />
              <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis" }}>{r.title || r.adapter}</span>
              {(r.state === "running" || r.state === "thinking") && <Spinner />}
            </div>
          ))}
        </div>
        <div style={{ overflow: "auto", padding: 8 }}>
          {events.map((e, i) => <AgentEventRow key={i} event={e} onApprove={(rid, allow) => current && approve(current, rid, allow)} />)}
          <div ref={logEndRef} />
        </div>
      </div>
    </div>
  );
}

function AgentEventRow(props: { event: AgentEvent; onApprove: (requestId: string, allow: boolean) => void }): ReactNode {
  const e = props.event;
  switch (e.t) {
    case "message":
      return <div style={{ marginBottom: 6, color: e.role === "system" ? "var(--text-faint)" : "var(--text)" }}><b className="muted">{e.role}: </b>{e.text}</div>;
    case "tool_call":
      return <div className="mono" style={{ marginBottom: 4, color: "var(--accent)" }}>→ {e.tool}({JSON.stringify(e.args).slice(0, 120)})</div>;
    case "tool_result":
      return <div className="mono muted" style={{ marginBottom: 4 }}>✓ {String(JSON.stringify(e.result)).slice(0, 120)}</div>;
    case "file_changed":
      return <div className="mono" style={{ marginBottom: 4, color: "var(--status-needs)" }}>✎ {e.kind} {e.path}</div>;
    case "permission_request":
      return (
        <div style={{ margin: "6px 0", padding: 8, border: "1px solid var(--status-needs)", borderRadius: 4 }}>
          <div>Allow <b>{e.tool}</b>?</div>
          <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
            <Button variant="primary" onClick={() => props.onApprove(e.id, true)}>Allow</Button>
            <Button onClick={() => props.onApprove(e.id, false)}>Deny</Button>
          </div>
        </div>
      );
    case "usage":
      return <div className="muted" style={{ marginTop: 6, fontSize: 11 }}>tokens {e.inputTokens}/{e.outputTokens}{e.costUsd != null ? ` · $${e.costUsd.toFixed(4)}` : ""}</div>;
    case "status":
      return <div className="muted" style={{ fontSize: 11 }}>— {e.state} —</div>;
    default:
      return null;
  }
}
