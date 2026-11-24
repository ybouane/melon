/**
 * ProviderEventIngestor (docs/AGENT-SESSIONS.md §5, §10.3, D9): a runtime's events, batched per thread for 50 ms into
 * one `provider.batch` command (one transaction for many items). Live-only events become frames: streamed text
 * (`item.append`, coalesced per item, with the character offset it starts at), the live phase, tool progress and
 * command output. Streamed text is persisted at Markdown block boundaries at most every 400 ms, and in full when the
 * item completes. Tool output over 64 KB is stored beside the thread with a head+tail preview on the item.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ItemPayload, PlanLimit, ProviderEvent, ThreadLive, ThreadLiveFrame } from "@melon/types";
import { logWarn } from "../log.js";
import { LARGE_OUTPUT, OUTPUT_PREVIEW, CORE } from "./model.js";
import type { Orchestrator } from "./orchestrator.js";
import type { CommandOutputHub } from "./commandOutput.js";
import { itemIdFor } from "./reduce.js";
import type { ThreadStore } from "./store.js";
import type { LiveSource } from "./stream.js";

export const BATCH_MS = 50;
const PERSIST_MS = 400;

interface Acc {
  text: string;
  persisted: number;
  lastPersistAt: number;
  /** Characters already sent as frames. */
  sent: number;
  kind: "text" | "reasoning";
}

interface Pending {
  sessionId: string;
  events: ProviderEvent[];
  timer: ReturnType<typeof setTimeout> | null;
}

/** Events that commit at once (state the UI and waiters act on), after whatever is buffered. */
const URGENT: ReadonlySet<ProviderEvent["t"]> = new Set(["turn.started", "turn.settled", "request", "request.resolved", "native", "steer.unread"]);

export class ProviderEventIngestor implements LiveSource {
  private pending = new Map<string, Pending>();
  /** threadId → item key → accumulated streamed text. */
  private acc = new Map<string, Map<string, Acc>>();
  private lives = new Map<string, ThreadLive>();
  private frames = new Map<string, ThreadLiveFrame[]>();

  constructor(
    private store: ThreadStore,
    private orch: Orchestrator,
    private out: { frame(threadId: string, f: ThreadLiveFrame): void; limits(threadId: string, l: PlanLimit): void },
    private commandOutput: CommandOutputHub,
    private mediaDir: (threadId: string) => string,
  ) {}

  live(threadId: string): ThreadLive | null {
    return this.lives.get(threadId) ?? null;
  }

  accumulated(threadId: string): Map<string, string> {
    const out = new Map<string, string>();
    const t = this.store.getThread(threadId);
    const a = this.acc.get(threadId);
    if (!a || !t?.activeTurnId) return out;
    for (const [key, v] of a) out.set(itemIdFor(t.activeTurnId, key), v.text);
    return out;
  }

  push(threadId: string, sessionId: string, ev: ProviderEvent): void {
    if (this.stopped) return;
    switch (ev.t) {
      case "live":
        this.setLive(threadId, { ...(ev.phase ? { phase: ev.phase } : {}), ...(ev.hint !== undefined ? { hint: ev.hint } : {}), ...(ev.retry ? { retry: ev.retry } : {}), ...(ev.thinkingTokens !== undefined ? { thinkingTokens: ev.thinkingTokens } : {}) });
        this.schedule(threadId, sessionId);
        return;
      case "tool.progress": {
        const turnId = this.store.getThread(threadId)?.activeTurnId;
        if (turnId) this.queueFrame(threadId, { type: "tool.progress", itemId: itemIdFor(turnId, ev.key), elapsedMs: ev.elapsedMs });
        this.schedule(threadId, sessionId);
        return;
      }
      case "command.output": {
        const turnId = ev.turnId ?? this.store.getThread(threadId)?.activeTurnId;
        if (turnId) this.commandOutput.push(threadId, itemIdFor(turnId, ev.key), ev.chunk);
        return;
      }
      case "limits":
        this.out.limits(threadId, ev.limit);
        return;
      case "item.append": {
        if (ev.kind === "tool_input") {
          const turnId = this.store.getThread(threadId)?.activeTurnId;
          if (turnId) this.queueFrame(threadId, { type: "item.append", itemId: itemIdFor(turnId, ev.key), from: 0, text: ev.text, kind: "tool_input" });
          this.schedule(threadId, sessionId);
          return;
        }
        let m = this.acc.get(threadId);
        if (!m) this.acc.set(threadId, (m = new Map()));
        let a = m.get(ev.key);
        if (!a) m.set(ev.key, (a = { text: "", persisted: 0, lastPersistAt: Date.now(), sent: 0, kind: ev.kind }));
        a.text += ev.text;
        this.setLive(threadId, { phase: ev.kind === "reasoning" ? "thinking" : "streaming" });
        this.schedule(threadId, sessionId);
        return;
      }
      case "exit":
        return;
      default:
        break;
    }
    const p = this.pendingFor(threadId, sessionId);
    if (ev.t === "turn.settled") {
      // Streamed text not persisted yet goes in with the settle (the reducer then closes the items).
      for (const [key, a] of this.acc.get(threadId) ?? []) p.events.push({ t: "item.update", key, streaming: false, payload: { text: a.text } });
    }
    this.notePhase(threadId, ev);
    // A finished streamed item carries its full text (an adapter that only says "completed" gets the accumulated one).
    if (ev.t === "item.update" && (ev.status === "completed" || ev.status === "failed" || ev.status === "interrupted" || ev.streaming === false)) {
      const a = this.acc.get(threadId)?.get(ev.key);
      if (a) {
        this.acc.get(threadId)!.delete(ev.key);
        if (ev.payload?.text === undefined) ev = { ...ev, payload: { ...ev.payload, text: a.text } };
      }
    }
    if (ev.t === "item.update" || ev.t === "item.open") ev = this.capOutput(threadId, ev);
    p.events.push(ev);
    if (URGENT.has(ev.t)) this.flush(threadId);
    else this.schedule(threadId, sessionId);
  }

  private pendingFor(threadId: string, sessionId: string): Pending {
    let p = this.pending.get(threadId);
    if (!p) this.pending.set(threadId, (p = { sessionId, events: [], timer: null }));
    return p;
  }

  private schedule(threadId: string, sessionId: string): void {
    const p = this.pendingFor(threadId, sessionId);
    if (p.timer) return;
    p.timer = setTimeout(() => this.flush(threadId), BATCH_MS);
  }

  private notePhase(threadId: string, ev: ProviderEvent): void {
    if (ev.t === "turn.started") this.setLive(threadId, { phase: "thinking" });
    else if (ev.t === "item.open") {
      const tool = !["assistant_message", "reasoning", "user_message", "system_notice", "error", "divider", "todo_list", "checkpoint"].includes(ev.type);
      if (ev.type === "assistant_message") this.setLive(threadId, { phase: "streaming" });
      else if (ev.type === "reasoning") this.setLive(threadId, { phase: "thinking" });
      else if (tool) this.setLive(threadId, { phase: "tool" });
    } else if (ev.t === "request") this.setLive(threadId, { phase: "waiting_on_you" });
    else if (ev.t === "turn.settled") this.clearLive(threadId);
  }

  private setLive(threadId: string, patch: Partial<ThreadLive>): void {
    const prev = this.lives.get(threadId);
    const phase = patch.phase ?? prev?.phase ?? "thinking";
    const next: ThreadLive = {
      ...(prev && prev.phase === phase ? prev : {}),
      ...patch,
      phase,
      since: prev && prev.phase === phase ? prev.since : Date.now(),
    } as ThreadLive;
    if (prev && JSON.stringify(prev) === JSON.stringify(next)) return;
    this.lives.set(threadId, next);
    this.queueFrame(threadId, { type: "thread.live", live: next }, true);
  }

  clearLive(threadId: string): void {
    this.acc.delete(threadId);
    if (!this.lives.has(threadId)) return;
    this.lives.delete(threadId);
    this.queueFrame(threadId, { type: "thread.live", live: null }, true);
  }

  private queueFrame(threadId: string, f: ThreadLiveFrame, replaceLive = false): void {
    let l = this.frames.get(threadId);
    if (!l) this.frames.set(threadId, (l = []));
    if (replaceLive) {
      const i = l.findIndex((x) => x.type === "thread.live");
      if (i >= 0) l.splice(i, 1);
    }
    l.push(f);
  }

  /** Commit what's buffered for the thread, then send its frames. */
  flush(threadId: string): void {
    if (this.stopped) return;
    const p = this.pending.get(threadId);
    if (p?.timer) clearTimeout(p.timer);
    if (p) p.timer = null;
    const events = p?.events.splice(0) ?? [];
    // Persist streamed text at block boundaries, at most every 400 ms (D9).
    const now = Date.now();
    const accs = this.acc.get(threadId);
    if (accs)
      for (const [key, a] of accs) {
        if (a.text.length <= a.persisted || now - a.lastPersistAt < PERSIST_MS) continue;
        if (!a.text.slice(a.persisted).includes("\n\n")) continue;
        a.persisted = a.text.length;
        a.lastPersistAt = now;
        events.push({ t: "item.update", key, payload: { text: a.text } });
      }
    if (events.length) {
      try {
        this.orch.run({ type: "provider.batch", commandId: "", threadId, sessionId: p?.sessionId ?? "", events }, CORE);
      } catch (e) {
        logWarn("agents", `provider batch for ${threadId} failed`, e);
      }
    }
    // Streamed text as frames: one per item per flush, from the offset the client should already have.
    const turnId = this.store.getThread(threadId)?.activeTurnId;
    if (accs && turnId)
      for (const [key, a] of accs) {
        if (a.text.length <= a.sent) continue;
        this.queueFrame(threadId, { type: "item.append", itemId: itemIdFor(turnId, key), from: a.sent, text: a.text.slice(a.sent), kind: a.kind });
        a.sent = a.text.length;
      }
    const frames = this.frames.get(threadId);
    if (frames?.length) {
      this.frames.delete(threadId);
      for (const f of frames) this.out.frame(threadId, f);
    }
  }

  flushAll(): void {
    for (const id of [...this.pending.keys()]) this.flush(id);
  }

  /** Output over 64 KB: a file beside the thread, a head+tail preview on the item (§5). */
  private capOutput<E extends Extract<ProviderEvent, { t: "item.update" | "item.open" }>>(threadId: string, ev: E): E {
    const payload = ev.payload as ItemPayload | undefined;
    const out = payload?.output;
    if (typeof out !== "string" || out.length <= LARGE_OUTPUT) return ev;
    const name = `out-${ev.key.replace(/[^\w.-]/g, "_")}-${Date.now()}.txt`;
    try {
      const dir = this.mediaDir(threadId);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, name), out);
    } catch (e) {
      logWarn("agents", "could not store a large tool output", e);
      return { ...ev, payload: { ...payload, output: preview(out), outputBytes: Buffer.byteLength(out) } };
    }
    return { ...ev, payload: { ...payload, output: preview(out), outputRef: name, outputBytes: Buffer.byteLength(out) } };
  }

  private stopped = false;

  /** Stop: drop what's buffered (a shutdown isn't a turn end; the next start recovers). */
  stop(): void {
    this.stopped = true;
    for (const p of this.pending.values()) if (p.timer) clearTimeout(p.timer);
    this.pending.clear();
    this.frames.clear();
  }
}

function preview(s: string): string {
  return `${s.slice(0, OUTPUT_PREVIEW)}\n…\n${s.slice(-OUTPUT_PREVIEW)}`;
}
