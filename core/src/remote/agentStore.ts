/**
 * Durable agent sessions (SQLite). The Core — not a client WebSocket or an SSH process — owns agent sessions:
 * run metadata, the provider's own session reference (for resumption) and a SEQUENCED event log live here, so a
 * client can detach, reconnect, and replay everything after the last sequence number it saw.
 */
import type { AgentEvent, AgentRun } from "@melon/types";
import type { Db } from "./db.js";

export interface StoredEvent {
  seq: number;
  ts: number;
  event: AgentEvent;
}

const MAX_EVENTS_PER_RUN = 50_000;

export class AgentStore {
  constructor(private db: Db) {}

  upsertRun(run: AgentRun, providerSession?: string): void {
    const t = Date.now();
    this.db
      .prepare(
        `INSERT INTO agent_sessions(run_id,space_id,adapter,model,provider_session,state,run_json,created_at,updated_at)
         VALUES(@id,@space,@adapter,@model,@prov,@state,@json,@t,@t)
         ON CONFLICT(run_id) DO UPDATE SET model=@model, state=@state, run_json=@json, updated_at=@t,
           provider_session=COALESCE(@prov, provider_session)`,
      )
      .run({
        id: run.id,
        space: run.spaceId,
        adapter: run.adapter,
        model: run.model ?? "", // NOT NULL column; an imported run may not know its model
        prov: providerSession ?? null,
        state: run.state,
        json: JSON.stringify(run),
        t,
      });
  }

  appendEvent(runId: string, event: AgentEvent): number {
    const r = this.db
      .prepare("INSERT INTO agent_events(run_id,ts,event_json) VALUES(?,?,?)")
      .run(runId, Date.now(), JSON.stringify(event));
    return Number(r.lastInsertRowid);
  }

  events(runId: string, afterSeq = 0): { events: StoredEvent[]; headSeq: number } {
    const rows = this.db
      .prepare("SELECT seq,ts,event_json FROM agent_events WHERE run_id=? AND seq>? ORDER BY seq")
      .all(runId, afterSeq) as { seq: number; ts: number; event_json: string }[];
    const head =
      (this.db.prepare("SELECT MAX(seq) AS m FROM agent_events WHERE run_id=?").get(runId) as { m: number | null }).m ??
      0;
    return {
      events: rows.map((r) => ({ seq: r.seq, ts: r.ts, event: JSON.parse(r.event_json) as AgentEvent })),
      headSeq: head,
    };
  }

  providerSession(runId: string): string | null {
    return (
      (
        this.db.prepare("SELECT provider_session AS p FROM agent_sessions WHERE run_id=?").get(runId) as
          { p: string | null } | undefined
      )?.p ?? null
    );
  }

  listRuns(): { run: AgentRun; providerSession: string | null; interrupted: boolean }[] {
    return (
      this.db.prepare("SELECT run_json,provider_session,interrupted FROM agent_sessions ORDER BY created_at").all() as {
        run_json: string;
        provider_session: string | null;
        interrupted: number;
      }[]
    ).map((r) => ({
      run: JSON.parse(r.run_json) as AgentRun,
      providerSession: r.provider_session,
      interrupted: !!r.interrupted,
    }));
  }

  /**
   * Called once at Core startup. Any run still marked active belonged to a process that is gone: its agent
   * subprocess died with it. We mark it interrupted (never re-run it: a half-finished tool call may already have
   * had side effects) and leave resumption to an explicit user action via the provider's session reference.
   */
  markInterruptedOnStartup(): AgentRun[] {
    const out: AgentRun[] = [];
    for (const { run } of this.listRuns()) {
      if (run.state === "done" || run.state === "error") continue;
      run.state = "error";
      run.endedAt = Date.now();
      this.upsertRun(run);
      this.db.prepare("UPDATE agent_sessions SET interrupted=1 WHERE run_id=?").run(run.id);
      this.appendEvent(run.id, {
        t: "message",
        role: "system",
        text: "The Melon Core restarted while this session was running, so it was interrupted. Nothing was re-run automatically. Send a message to resume it from the provider's saved session.",
      });
      this.appendEvent(run.id, { t: "status", state: "error" });
      out.push(run);
    }
    return out;
  }

  /** Bound the log so a very long-lived Core can't grow without limit. */
  trim(runId: string): void {
    const head =
      (this.db.prepare("SELECT MAX(seq) AS m FROM agent_events WHERE run_id=?").get(runId) as { m: number | null }).m ??
      0;
    if (head > MAX_EVENTS_PER_RUN)
      this.db.prepare("DELETE FROM agent_events WHERE run_id=? AND seq<=?").run(runId, head - MAX_EVENTS_PER_RUN);
  }
}
