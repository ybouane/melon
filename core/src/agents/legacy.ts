/**
 * The legacy projection (docs/AGENT-SESSIONS.md §17) and the bridge from today's adapters.
 *
 *  - `LegacyMapper`: today's `AgentEvent` stream → normalized `ProviderEvent`s, so the existing adapters (Claude,
 *    Codex, Cursor, OpenCode, mock) drive the new thread store until WP2/WP3 replace them. The same mapper folds the
 *    stored `agent_events` of old runs into turns and items (the backfill).
 *  - `LegacyProjection`: what old clients (the current pane, Melon Mobile builds, the shell) keep reading for one
 *    release: the `agent_events` log + `agent.event` bus events, `agent_sessions` rows and `AgentRun`-shaped
 *    `agent.updated` events, the per-run transcript file, `ctx.runtime.agentRuns` (activity, Space scoping).
 *  - `providerToLegacy`: the reverse direction for native ProviderRuntimes (WP2/WP3), so old clients still see them.
 */
import { createWriteStream, mkdirSync, writeFileSync, type WriteStream } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentEvent, AgentRun, AgentState, ItemType, ProviderEvent, Thread, ThreadEvent, Turn } from "@melon/types";
import { asAgentRunId } from "@melon/types";
import type { CoreContext } from "../ctx.js";
import { AgentStore } from "../remote/agentStore.js";
import { logDebug, logWarn } from "../log.js";
import { type ThreadRow } from "./model.js";
import { isActive, isTerminal, newTurn, addItem, recount, settle } from "./ops.js";
import { applyProviderEvents } from "./reduce.js";
import type { ThreadStore, Tx } from "./store.js";

// ── AgentEvent → ProviderEvent ────────────────────────────────────────────────────────────────────────────────────

/** Which item a tool call becomes (§10.2), from the tool's name. */
export function toolItemType(tool: string): ItemType {
  const t = tool.toLowerCase();
  if (t === "bash" || t === "shell" || t === "local_shell" || t === "exec_command") return "command_execution";
  if (t === "edit" || t === "write" || t === "multiedit" || t === "notebookedit" || t === "delete" || t === "apply_patch") return "file_change";
  if (t === "read") return "file_read";
  if (t === "glob" || t === "grep" || t === "ls") return "file_search";
  if (t === "websearch" || t === "web_search") return "web_search";
  if (t === "webfetch" || t === "web_fetch") return "web_fetch";
  if (t === "task" || t === "agent") return "subagent";
  if (t.startsWith("mcp__")) return "mcp_tool";
  if (t === "generateimage") return "image";
  return "dynamic_tool";
}

const field = (args: unknown, ...keys: string[]): string | undefined => {
  if (!args || typeof args !== "object") return undefined;
  for (const k of keys) {
    const v = (args as Record<string, unknown>)[k];
    if (typeof v === "string" && v) return v;
  }
  return undefined;
};

export const resultText = (r: unknown): string => {
  if (typeof r === "string") return r;
  if (r === undefined || r === null) return "";
  if (Array.isArray(r))
    return r
      .map((b) => (b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : typeof b === "string" ? b : JSON.stringify(b)))
      .join("\n");
  try {
    return JSON.stringify(r);
  } catch {
    return String(r);
  }
};

/**
 * Stateful per runtime (or per backfilled run): today's events carry no item ids, so the mapper keeps the open
 * assistant/reasoning item and the tool ids. Keys are scoped by turn (`n`), so a new turn starts new items.
 */
export class LegacyMapper {
  private n = 0;
  private seq = 0;
  private text: { key: string; buf: string } | null = null;
  private thought: { key: string; buf: string } | null = null;
  private lastFailure: { message: string; failure?: AgentEvent extends never ? never : Extract<AgentEvent, { t: "message" }>["failure"] } | null = null;
  private awaitingStart = false;
  private turnOpen = false;

  /** A new Melon turn was handed to the adapter. */
  beginTurn(): void {
    this.n++;
    this.text = null;
    this.thought = null;
    this.lastFailure = null;
    this.awaitingStart = true;
    this.turnOpen = true;
  }
  get open(): boolean {
    return this.turnOpen;
  }
  private key(kind: string): string {
    return `${kind}${this.n}.${++this.seq}`;
  }
  private closeText(out: ProviderEvent[]): void {
    if (this.text) out.push({ t: "item.update", key: this.text.key, status: "completed", streaming: false, payload: { text: this.text.buf } });
    this.text = null;
  }
  private closeThought(out: ProviderEvent[]): void {
    if (this.thought) out.push({ t: "item.update", key: this.thought.key, status: "completed", streaming: false, payload: { text: this.thought.buf } });
    this.thought = null;
  }
  private started(out: ProviderEvent[]): void {
    if (!this.awaitingStart) return;
    this.awaitingStart = false;
    out.push({ t: "turn.started", providerTurnId: `legacy-${this.n}` });
  }

  map(e: AgentEvent): ProviderEvent[] {
    const out: ProviderEvent[] = [];
    switch (e.t) {
      case "session":
        out.push({ t: "native", nativeId: e.sessionId });
        break;
      case "status":
        if (e.state === "thinking" || e.state === "running") {
          this.started(out);
          out.push({ t: "live", phase: e.state === "thinking" ? "thinking" : "tool" });
        } else if (e.state === "waiting") out.push({ t: "live", phase: "waiting_on_you" });
        else if (e.state === "done" || e.state === "error") {
          if (!this.turnOpen) break;
          this.started(out);
          this.closeText(out);
          this.closeThought(out);
          this.turnOpen = false;
          out.push(
            e.state === "done"
              ? { t: "turn.settled", outcome: "completed" }
              : { t: "turn.settled", outcome: "failed", message: this.lastFailure?.message ?? "The turn failed.", ...(this.lastFailure?.failure ? { failure: this.lastFailure.failure } : {}) },
          );
        }
        break;
      case "delta":
        this.started(out);
        this.closeThought(out);
        if (!this.text) {
          this.text = { key: this.key("a"), buf: "" };
          out.push({ t: "item.open", key: this.text.key, type: "assistant_message", payload: { text: "" }, streaming: true });
        }
        this.text.buf += e.text;
        out.push({ t: "item.append", key: this.text.key, kind: "text", text: e.text });
        break;
      case "thinking_delta":
        this.started(out);
        if (!this.thought) {
          this.thought = { key: this.key("r"), buf: "" };
          out.push({ t: "item.open", key: this.thought.key, type: "reasoning", payload: { text: "" }, streaming: true });
        }
        this.thought.buf += e.text;
        out.push({ t: "item.append", key: this.thought.key, kind: "reasoning", text: e.text });
        break;
      case "thinking":
        this.started(out);
        if (this.thought) {
          this.thought.buf = e.text;
          this.closeThought(out);
        } else out.push({ t: "item.open", key: this.key("r"), type: "reasoning", payload: { text: e.text }, status: "completed", streaming: false });
        break;
      case "message":
        if (e.role === "assistant") {
          this.started(out);
          this.closeThought(out);
          if (this.text) {
            this.text.buf = e.text;
            this.closeText(out);
          } else out.push({ t: "item.open", key: this.key("a"), type: "assistant_message", payload: { text: e.text }, status: "completed", streaming: false });
        } else if (e.role === "system") {
          if (e.failure) this.lastFailure = { message: e.text, failure: e.failure };
          else this.lastFailure = { message: e.text };
          out.push({
            t: "item.open",
            key: this.key("n"),
            type: e.failure ? "error" : "system_notice",
            payload: { text: e.text, ...(e.failure ? { failure: e.failure } : {}) },
            status: "completed",
            streaming: false,
          });
        }
        // user messages are Melon's own (the turn's user_message item)
        break;
      case "tool_call": {
        this.started(out);
        this.closeText(out);
        this.closeThought(out);
        const type = toolItemType(e.tool);
        const command = field(e.args, "command", "cmd");
        const path = field(e.args, "file_path", "path", "notebook_path");
        const query = field(e.args, "query", "pattern");
        const url = field(e.args, "url");
        out.push({
          t: "item.open",
          key: `t:${e.id}`,
          type,
          payload: {
            tool: e.tool,
            input: e.args,
            ...(command ? { command } : {}),
            ...(path ? { path } : {}),
            ...(query ? { query } : {}),
            ...(url ? { url } : {}),
            ...(type === "subagent" ? { description: field(e.args, "description", "prompt") } : {}),
          },
          status: "running",
          streaming: false,
        });
        out.push({ t: "live", phase: "tool" });
        break;
      }
      case "tool_result":
        out.push({
          t: "item.update",
          key: `t:${e.id}`,
          status: e.isError ? "failed" : "completed",
          payload: { output: resultText(e.result), ...(e.isError ? { isError: true } : {}), ...(e.images?.length ? { images: e.images } : {}) },
        });
        break;
      case "permission_request": {
        const plan = e.tool === "ExitPlanMode" ? field(e.args, "plan") : undefined;
        out.push({
          t: "request",
          requestId: e.id,
          kind: e.tool === "ExitPlanMode" ? "plan_review" : "approval",
          resumable: false,
          payload: { tool: e.tool, args: e.args, ...(e.reason ? { reason: e.reason } : {}), ...(e.scope ? { scope: e.scope } : {}), ...(plan ? { plan } : {}) },
        });
        out.push({ t: "live", phase: "waiting_on_you" });
        break;
      }
      case "question":
        out.push({ t: "request", requestId: e.id, kind: "question", resumable: false, payload: { questions: e.questions } });
        out.push({ t: "live", phase: "waiting_on_you" });
        break;
      case "usage":
        out.push({
          t: "usage",
          usage: {
            inputTokens: e.inputTokens,
            outputTokens: e.outputTokens,
            ...(e.cachedInputTokens !== undefined ? { cachedInputTokens: e.cachedInputTokens } : {}),
            ...(e.reasoningTokens !== undefined ? { reasoningTokens: e.reasoningTokens } : {}),
            ...(e.costUsd !== undefined ? { costUsd: e.costUsd } : {}),
            ...(e.scope ? { scope: e.scope } : {}),
          },
          ...(e.contextTokens ? { context: { tokens: e.contextTokens, ...(e.contextWindow ? { window: e.contextWindow } : {}) } } : {}),
        });
        break;
      case "rate_limit":
        if (e.window && typeof e.utilization === "number")
          out.push({ t: "limits", limit: { window: e.window, used: e.utilization, status: e.status, at: e.at ?? Date.now(), ...(e.resetsAt ? { resetsAt: e.resetsAt } : {}) } });
        break;
      case "plan":
        out.push({
          t: "item.open",
          key: `plan${this.n}`,
          type: "todo_list",
          payload: { steps: e.steps, ...(e.explanation ? { explanation: e.explanation } : {}) },
          status: e.steps.every((s) => s.status === "completed") ? "completed" : "running",
          streaming: false,
        });
        break;
      case "diff":
        // The provider's own live diff (Codex turn/diff/updated); the Core's checkpoint replaces it at turn end.
        out.push({ t: "item.open", key: "diff", type: "checkpoint", payload: { diff: e.diff, live: !e.checkpoint, ...(e.checkpoint ? { checkpoint: e.checkpoint } : {}) }, status: "completed", streaming: false });
        break;
      case "file_changed":
        break; // the tool item already says it
    }
    return out;
  }
}

// ── ProviderEvent → AgentEvent (native runtimes, WP2/WP3) ─────────────────────────────────────────────────────────

/** Old clients' view of a native runtime's events (stateless; the projection keeps item types per key). */
export function providerToLegacy(e: ProviderEvent, types: Map<string, ItemType>): AgentEvent[] {
  switch (e.t) {
    case "native":
      return [{ t: "session", sessionId: e.nativeId }];
    case "turn.started":
      return [{ t: "status", state: "thinking" }];
    case "turn.settled":
      return [
        ...(e.outcome === "failed" && e.message ? [{ t: "message", role: "system", text: e.message, ...(e.failure ? { failure: e.failure } : {}) } as AgentEvent] : []),
        { t: "status", state: e.outcome === "completed" ? "done" : "error" },
      ];
    case "item.open": {
      types.set(e.key, e.type);
      const p = e.payload;
      if (e.type === "assistant_message") return p.text && e.status === "completed" ? [{ t: "message", role: "assistant", text: p.text }] : [];
      if (e.type === "reasoning") return p.text && e.status === "completed" ? [{ t: "thinking", text: p.text }] : [];
      if (e.type === "system_notice" || e.type === "error") return p.text ? [{ t: "message", role: "system", text: p.text, ...(p.failure ? { failure: p.failure } : {}) }] : [];
      if (e.type === "todo_list") return [{ t: "plan", steps: p.steps ?? [], ...(p.explanation ? { explanation: p.explanation } : {}) }];
      if (p.tool) return [{ t: "tool_call", tool: p.tool, args: p.input, id: e.key }];
      return [];
    }
    case "item.append":
      return e.kind === "text" ? [{ t: "delta", text: e.text }] : e.kind === "reasoning" ? [{ t: "thinking_delta", text: e.text }] : [];
    case "item.update": {
      const type = types.get(e.key);
      const done = e.status === "completed" || e.status === "failed" || e.status === "declined";
      if (!done) return [];
      if (type === "assistant_message" && e.payload?.text) return [{ t: "message", role: "assistant", text: e.payload.text }];
      if (type === "reasoning" && e.payload?.text) return [{ t: "thinking", text: e.payload.text }];
      if (type && type !== "assistant_message" && type !== "reasoning")
        return [{ t: "tool_result", id: e.key, result: e.payload?.output ?? "", ...(e.status === "failed" ? { isError: true } : {}), ...(e.payload?.images ? { images: e.payload.images } : {}) }];
      return [];
    }
    case "request":
      return e.kind === "question"
        ? [{ t: "question", id: e.requestId, questions: e.payload.questions ?? [] }]
        : [{ t: "permission_request", id: e.requestId, tool: e.payload.tool ?? "tool", args: e.payload.args, ...(e.payload.reason ? { reason: e.payload.reason } : {}) }];
    case "usage":
      return [
        {
          t: "usage",
          inputTokens: e.usage.inputTokens,
          outputTokens: e.usage.outputTokens,
          ...(e.usage.costUsd !== undefined ? { costUsd: e.usage.costUsd } : {}),
          ...(e.usage.scope ? { scope: e.usage.scope } : {}),
          ...(e.context ? { contextTokens: e.context.tokens, ...(e.context.window ? { contextWindow: e.context.window } : {}) } : {}),
        },
      ];
    case "limits":
      return [{ t: "rate_limit", status: e.limit.status, window: e.limit.window, utilization: e.limit.used, ...(e.limit.resetsAt ? { resetsAt: e.limit.resetsAt } : {}) }];
    default:
      return [];
  }
}

// ── the projection old clients read ───────────────────────────────────────────────────────────────────────────────

const BUSY: ReadonlySet<AgentState> = new Set(["thinking", "running", "waiting"]);

/** A thread as today's `AgentRun` (old clients, activity, `agents.list`). */
export function toAgentRun(t: Thread, queue: Turn[], rawState?: AgentState, activeStatus?: Turn["status"]): AgentRun {
  let state: AgentState;
  if (activeStatus && isActive(activeStatus)) {
    state = activeStatus === "waiting" ? "waiting" : rawState && BUSY.has(rawState) && rawState !== "waiting" ? rawState : activeStatus === "starting" ? "thinking" : "running";
  } else if (t.background?.tasks.length) state = "running"; // waiting on its background work: not finished yet
  else state = t.lastTurnStatus === "failed" || t.lastTurnStatus === "interrupted" ? "error" : "done";
  return {
    id: t.threadId,
    spaceId: t.spaceId,
    adapter: t.provider,
    ...(t.model ? { model: t.model } : {}),
    permissionMode: t.permissionMode,
    ...(t.effort ? { effort: t.effort } : {}),
    cwd: t.cwd,
    state,
    title: t.title,
    startedAt: t.createdAt,
    ...(t.turnStartedAt ? { turnStartedAt: t.turnStartedAt } : {}),
    ...(state === "done" || state === "error" ? { endedAt: t.updatedAt } : {}),
    ...(queue.length ? { queued: queue.map((q) => ({ id: q.turnId, text: q.text, at: q.requestedAt })) } : {}),
    ...(t.usage ? { usage: { inputTokens: t.usage.inputTokens, outputTokens: t.usage.outputTokens, ...(t.usage.costUsd !== undefined ? { costUsd: t.usage.costUsd } : {}) } } : {}),
    transcriptPath: t.transcriptPath ?? "",
    ...(t.imported ? { imported: t.imported } : {}),
  };
}

export interface LegacyHooks {
  /** Each raw event (after image storage), before it is persisted: plan limits etc. */
  onRaw?(threadId: string, e: AgentEvent): void;
  /** Redact a system message (stored secrets). */
  redact?(text: string): string;
}

export class LegacyProjection {
  readonly agentStore: AgentStore | null;
  private rawState = new Map<string, AgentState>();
  private turnStatus = new Map<string, Turn["status"]>();
  private seenItems = new Set<string>();
  private transcripts = new Map<string, { w: WriteStream; timer: ReturnType<typeof setTimeout> }>();
  private deltaBuf = new Map<string, { t: "delta" | "thinking_delta"; text: string; at: number; timer: ReturnType<typeof setTimeout> }>();
  private busyRecorded = -1;
  /** Item types per native-runtime key, for providerToLegacy. */
  readonly keyTypes = new Map<string, Map<string, ItemType>>();

  constructor(
    private ctx: CoreContext,
    private store: ThreadStore,
    private hooks: LegacyHooks = {},
  ) {
    const db = ctx.getDb();
    this.agentStore = db ? new AgentStore(db) : null;
  }

  /** A raw event from a legacy adapter (or one converted from a native runtime). Deltas are coalesced for 40 ms. */
  private disposed = false;

  raw(threadId: string, event: AgentEvent): void {
    if (this.disposed) return;
    if (event.t === "message" && event.role === "system" && this.hooks.redact) event = { ...event, text: this.hooks.redact(event.text) };
    if (event.t === "delta" || event.t === "thinking_delta") {
      const b = this.deltaBuf.get(threadId);
      if (b && b.t === event.t) b.text += event.text;
      else {
        this.flushDelta(threadId);
        this.deltaBuf.set(threadId, { t: event.t, text: event.text, at: Date.now(), timer: setTimeout(() => this.flushDelta(threadId), 40) });
      }
      return;
    }
    this.flushDelta(threadId);
    this.emit(threadId, event);
  }

  flushDelta(threadId: string): void {
    const b = this.deltaBuf.get(threadId);
    if (!b) return;
    clearTimeout(b.timer);
    this.deltaBuf.delete(threadId);
    this.emit(threadId, { t: b.t, text: b.text, at: b.at });
  }

  /** Persist + broadcast one legacy event (agent_events, transcript, `agent.event`). */
  emit(threadId: string, event: AgentEvent): void {
    event = { ...event, at: event.at ?? Date.now() };
    this.hooks.onRaw?.(threadId, event);
    if (event.t === "status") this.rawState.set(threadId, event.state);
    if (event.t === "permission_request" || event.t === "question") this.rawState.set(threadId, "waiting");
    this.transcript(threadId, event);
    let seq = 0;
    try {
      seq = this.agentStore?.appendEvent(threadId, event) ?? 0;
    } catch (e) {
      logWarn("agents", `durable event log failed for run ${threadId} (live stream unaffected)`, e);
    }
    this.ctx.bus.emit("agent.event", { runId: threadId, event, ...(seq ? { seq } : {}) });
  }

  private transcript(threadId: string, event: AgentEvent): void {
    const t = this.store.getThread(threadId);
    const path = t?.transcriptPath;
    if (!path) return;
    let h = this.transcripts.get(threadId);
    if (!h) {
      try {
        mkdirSync(dirname(path), { recursive: true });
      } catch {
        return;
      }
      const w = createWriteStream(path, { flags: "a" });
      w.on("error", () => {});
      h = { w, timer: setTimeout(() => {}, 0) };
      this.transcripts.set(threadId, h);
    }
    clearTimeout(h.timer);
    h.timer = setTimeout(() => {
      h!.w.end();
      this.transcripts.delete(threadId);
    }, 60_000);
    h.timer.unref?.();
    h.w.write(JSON.stringify({ ts: Date.now(), ...event }) + "\n");
  }

  /** Committed thread events → what old clients expect alongside the adapters' own stream. */
  onCommitted(events: ThreadEvent[]): void {
    const touched = new Set<string>();
    for (const ev of events) {
      touched.add(ev.threadId);
      if (ev.type === "turn.upserted") {
        const turn = ev.turn;
        const prev = this.turnStatus.get(turn.turnId);
        this.turnStatus.set(turn.turnId, turn.status);
        if (turn.status === "starting" && prev !== "starting") {
          if (turn.compact) this.raw(ev.threadId, { t: "message", role: "system", text: "Compacting the conversation…" });
          else this.raw(ev.threadId, { t: "message", role: "user", text: turn.text });
        }
        if (isTerminal(turn.status) && prev && isActive(prev)) {
          const raw = this.rawState.get(ev.threadId);
          if (!raw || BUSY.has(raw)) this.raw(ev.threadId, { t: "status", state: turn.status === "completed" || turn.status === "cancelled" ? "done" : "error" });
        }
        if (isTerminal(turn.status)) this.turnStatus.delete(turn.turnId);
      } else if (ev.type === "item.upserted") {
        const it = ev.item;
        if (this.seenItems.has(it.itemId) && it.type !== "checkpoint") continue;
        if (it.itemId.includes(":sys-") && it.payload.text) {
          this.seenItems.add(it.itemId);
          this.raw(ev.threadId, { t: "message", role: "system", text: it.payload.text, ...(it.payload.failure ? { failure: it.payload.failure } : {}) });
        } else if (it.itemId.includes(":steer-") && it.payload.text) {
          this.seenItems.add(it.itemId);
          this.raw(ev.threadId, { t: "message", role: "user", text: it.payload.text });
        } else if (it.type === "checkpoint" && it.itemId.endsWith(":diff") && !it.payload.live && it.payload.checkpoint && it.payload.diff !== undefined) {
          const k = `${it.itemId}@${it.payload.checkpoint}`;
          if (this.seenItems.has(k)) continue;
          this.seenItems.add(k);
          this.raw(ev.threadId, { t: "diff", diff: it.payload.diff, checkpoint: it.payload.checkpoint });
        }
      }
    }
    for (const id of touched) this.refreshRun(id);
  }

  /** Rebuild the AgentRun of a thread (agents.list, activity, agent_sessions, `agent.updated`). */
  refreshRun(threadId: string, emitUpdate = true, persist = emitUpdate): AgentRun | undefined {
    const t = this.store.getThread(threadId);
    if (!t) return undefined;
    const queue = this.store.turnsWhere(threadId, ["queued"]).sort((a, b) => (a.queuePos ?? 0) - (b.queuePos ?? 0));
    const active = t.activeTurnId ? this.store.getTurn(t.activeTurnId) : undefined;
    const run = toAgentRun(t, queue, this.rawState.get(threadId), active?.status);
    const prev = this.ctx.runtime.agentRuns.get(threadId);
    this.ctx.runtime.agentRuns.set(threadId, run);
    if (prev && JSON.stringify(prev) === JSON.stringify(run)) return run;
    if (!persist) return run;
    try {
      this.agentStore?.upsertRun(run, t.nativeRef?.strength === "strong" ? t.nativeRef.nativeId : undefined);
    } catch (e) {
      logWarn("agents", `could not persist run ${threadId}`, e);
    }
    if (emitUpdate) {
      this.ctx.bus.emit("agent.updated", { run });
      this.onRunsChanged?.();
    }
    this.recordBusy();
    return run;
  }

  onRunsChanged: (() => void) | null = null;

  /** How many turns are in flight, on disk for `melon-service status` (an update waits for zero). */
  recordBusy(): void {
    // Agents waiting on background work count too: restarting would stop that work (the SSH update reads this).
    const n = [...this.ctx.runtime.agentRuns.values()].filter((r) => BUSY.has(r.state)).length + (this.ctx.runtime.backgroundAgents?.() ?? 0);
    if (n === this.busyRecorded) return;
    this.busyRecorded = n;
    try {
      mkdirSync(join(this.ctx.config.home, "environment"), { recursive: true });
      writeFileSync(join(this.ctx.config.home, "environment", "busy.json"), JSON.stringify({ turns: n, at: Date.now(), pid: process.pid }));
    } catch {
      /* best effort */
    }
  }

  dispose(): void {
    for (const id of [...this.deltaBuf.keys()]) this.flushDelta(id);
    this.disposed = true;
    for (const h of this.transcripts.values()) {
      clearTimeout(h.timer);
      h.w.end();
    }
    this.transcripts.clear();
  }
}

// ── backfill: today's runs → threads (§17.1) ──────────────────────────────────────────────────────────────────────

/**
 * Every `agent_sessions` row without a thread becomes one (same id), with its native ref. Runs once per run, at every
 * start (so runs written by an older Core after a downgrade are picked up too). Their events are folded into turns and
 * items later (`foldLegacyEvents`), lazily per thread and in the background.
 */
export function backfillThreads(store: ThreadStore, agentStore: AgentStore | null): number {
  if (!agentStore || !store.durable) return 0;
  let n = 0;
  for (const { run, providerSession, interrupted } of agentStore.listRuns()) {
    if (store.hasThread(run.id)) continue;
    try {
      store.transact(
        (tx) => {
          const provider = run.adapter;
          const nativeId = providerSession ?? run.imported?.sessionId;
          const ref =
            nativeId && provider !== "mock" && !tx.refByNative("", provider, nativeId)
              ? { nativeId, strength: "strong" as const }
              : undefined;
          const thread: ThreadRow = {
            threadId: asAgentRunId(run.id),
            spaceId: run.spaceId,
            provider,
            title: run.title || "Session",
            cwd: run.cwd,
            ...(run.model ? { model: run.model } : {}),
            ...(run.effort ? { effort: run.effort } : {}),
            permissionMode: run.permissionMode ?? "auto",
            origin: run.imported ? "import" : "melon",
            availability: { availability: "idle", checkedAt: tx.now },
            lastSeq: 0,
            createdAt: run.startedAt,
            updatedAt: run.endedAt ?? run.startedAt,
            counts: { turns: 0, queued: 0, pendingRequests: 0 },
            ...(run.imported ? { imported: run.imported } : {}),
            ...(run.transcriptPath ? { transcriptPath: run.transcriptPath } : {}),
            ...(run.turnStartedAt ? { turnStartedAt: run.turnStartedAt } : {}),
            ...(run.usage ? { usage: { inputTokens: run.usage.inputTokens, outputTokens: run.usage.outputTokens, ...(run.usage.costUsd !== undefined ? { costUsd: run.usage.costUsd } : {}) } } : {}),
            // A run that wasn't done had its turn cut off (by an error, or a Core that died mid-turn).
            lastTurnStatus: run.state === "done" && !interrupted ? "completed" : "interrupted",
            internal: { legacyBackfill: "pending", ...(run.state !== "done" ? { resumeInterrupted: true } : {}) },
          };
          if (ref) {
            tx.putRef({ threadId: thread.threadId, provider, host: "", nativeId: ref.nativeId, strength: "strong", updatedAt: tx.now });
            thread.nativeRef = tx.ref(thread.threadId);
          }
          // Follow-ups that were waiting in the run's JSON queue stay queued (and paused: nothing re-runs by itself).
          // Ordinals far above the history's: the fold renumbers them after the folded turns.
          (run.queued ?? []).forEach((q, i) => {
            const turn = newTurn(tx, thread, { text: q.text, mode: "queue", origin: "user", status: "queued", gate: null });
            turn.ordinal = 1_000_000 + i;
            turn.requestedAt = q.at;
            tx.putTurn(turn);
          });
          if (run.queued?.length) thread.queuePaused = { reason: "core_restart", since: tx.now };
          recount(tx, thread);
          tx.putThread(thread);
        },
        { quiet: true },
      );
      n++;
    } catch (e) {
      logWarn("agents", `could not carry over run ${run.id}`, e);
    }
  }
  return n;
}

/** Fold a backfilled run's `agent_events` into turns and items (one transaction, quiet: no events). */
export function foldLegacyEvents(store: ThreadStore, agentStore: AgentStore | null, threadId: string): boolean {
  const t0 = store.getThread(threadId);
  if (!t0 || t0.internal?.legacyBackfill !== "pending") return false;
  const { events } = agentStore ? agentStore.events(threadId, 0) : { events: [] };
  store.transact(
    (tx: Tx) => {
      const thread = tx.thread(threadId)!;
      const mapper = new LegacyMapper();
      let turn: Turn | undefined;
      const close = (status: "completed" | "interrupted" | "failed"): void => {
        if (!turn) return;
        if (!isTerminal(turn.status)) {
          turn.status = status;
          turn.completedAt ??= turn.requestedAt;
          tx.putTurn(turn);
          for (const it of tx.itemsOfTurn(threadId, turn.turnId)) {
            if (it.status !== "running" && it.status !== "pending" && !it.streaming) continue;
            it.status = status === "completed" ? "completed" : "interrupted";
            it.streaming = false;
            tx.putItem(it);
          }
        }
      };
      let ord = 0;
      const open = (text: string, at: number, origin: Turn["origin"]): Turn => {
        close("completed");
        const tu: Turn = {
          turnId: `tu_${threadId}_${++ord}`,
          threadId: thread.threadId,
          ordinal: ord,
          origin,
          status: "running",
          requestedAt: at,
          startedAt: at,
          text,
          mode: "start",
          providerTurnIds: [],
          steers: [],
        };
        tx.putTurn(tu);
        if (text) addItem(tx, tu, "user_message", { text }, { itemId: `${tu.turnId}:user` });
        mapper.beginTurn();
        return tu;
      };
      for (const { event: e, ts } of events) {
        const at = e.at ?? ts;
        if (e.t === "message" && e.role === "user") {
          turn = open(e.text, at, thread.origin === "import" && !mapper.open ? "import" : "user");
          continue;
        }
        if (!turn) turn = open("", at, thread.origin === "import" ? "import" : "external");
        const mapped = mapper.map(e).filter((p) => p.t !== "turn.settled" && p.t !== "native");
        applyProviderEvents(tx, thread, mapped, { turn });
        if (e.t === "status" && (e.state === "done" || e.state === "error")) {
          close(e.state === "done" ? "completed" : "interrupted");
          turn.completedAt = at;
          tx.putTurn(turn);
        }
      }
      close(thread.lastTurnStatus === "interrupted" ? "interrupted" : "completed");
      // Give the queued turns ordinals after the history.
      let next = ord;
      for (const q of tx.turnsWhere(threadId, ["queued"]).sort((a, b) => a.ordinal - b.ordinal)) {
        q.ordinal = ++next;
        tx.putTurn(q);
      }
      // Pending requests of an old run can't be answered any more.
      for (const r of tx.requestsOf(threadId, "pending")) {
        r.status = "expired";
        r.resolvedAt = tx.now;
        tx.putRequest(r);
      }
      delete thread.activeTurnId;
      thread.internal = { ...thread.internal, legacyBackfill: "done" };
      recount(tx, thread);
      tx.putThread(thread);
    },
    { quiet: true },
  );
  logDebug("agents", `folded ${events.length} legacy events of ${threadId}`);
  return true;
}

export { settle };
