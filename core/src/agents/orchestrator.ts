/**
 * Orchestrator.execute (docs/AGENT-SESSIONS.md §5 write path): one SQLite transaction per command — receipt lookup
 * (a duplicate returns the first result), `policy.decide`, the events, the projections, the effects and the receipt —
 * then, after commit, publish to listeners (the stream hub, the legacy projection, waiters, the effect worker).
 *
 * The core (`run`) is synchronous on purpose: an effect can hand a turn to the provider and record that in the same
 * tick, so nothing (an interrupt) can slip in between.
 */
import { randomUUID } from "node:crypto";
import { RpcError, type RpcErrorCode } from "@melon/rpc-protocol";
import type { CommandResult, ThreadEvent, ThreadRequest, Turn, WaitResult, WaitUntil } from "@melon/types";
import type { AgentCommand, Caller, EffectRow } from "./model.js";
import { decide } from "./policy.js";
import { isActive, isTerminal } from "./ops.js";
import { Tx, type ThreadStore } from "./store.js";

/** Commands clients send (with their own commandId): they get receipts. Internal ones don't (one per 50 ms batch). */
const CLIENT_COMMANDS: ReadonlySet<AgentCommand["type"]> = new Set([
  "thread.create",
  "turn.dispatch",
  "queue",
  "turn.interrupt",
  "request.respond",
  "thread.configure",
  "thread.rename",
  "thread.move",
  "thread.release",
  "thread.takeOver",
  "thread.compact",
  "thread.stopTask",
  "thread.fork",
]);

/** After a commit: what it wrote, and the command that wrote it. */
export type CommitListener = (events: ThreadEvent[], effects: EffectRow[], cmd: AgentCommand) => void;

export const MAX_WAIT_MS = 45_000;

interface Waiter {
  threadId: string;
  check: () => boolean;
  wake: () => void;
}

export class Orchestrator {
  private listeners: CommitListener[] = [];
  private waiters = new Set<Waiter>();
  /** Runs before a command touches a thread (the lazy legacy fold). */
  beforeThread: ((threadId: string) => void) | null = null;

  constructor(readonly store: ThreadStore) {}

  onCommit(l: CommitListener): void {
    this.listeners.push(l);
  }

  /** `execute` for callers that may await (RPC handlers). */
  async execute(cmd: AgentCommand, caller: Caller): Promise<CommandResult> {
    return this.run(cmd, caller);
  }

  run(cmd: AgentCommand, caller: Caller): CommandResult {
    const commandId = cmd.commandId || `core_${randomUUID()}`;
    const client = CLIENT_COMMANDS.has(cmd.type);
    const threadId = "threadId" in cmd ? cmd.threadId : undefined;
    if (client) {
      const r = this.store.getReceipt(commandId);
      if (r) {
        if (r.type !== cmd.type || (r.threadId && threadId && r.threadId !== threadId))
          throw new RpcError("conflict", "That commandId was already used for another command.");
        if (r.status === "rejected") throw new RpcError((r.error?.code ?? "internal") as RpcErrorCode, r.error?.message ?? "rejected", r.error?.details);
        return { ...(r.result as CommandResult), commandId, duplicate: true };
      }
    }
    if (threadId) this.beforeThread?.(threadId);
    let out: { result: CommandResult; events: ThreadEvent[]; effects: EffectRow[] };
    try {
      out = this.store.db.transaction(() => {
        const tx = new Tx(this.store, { commandId });
        const d = decide(tx, { ...cmd, commandId } as AgentCommand, caller);
        const { events, effects } = tx.commit();
        const seq = events.length ? events[events.length - 1]!.seq : d.threadId ? this.store.lastSeq(d.threadId) : 0;
        const result: CommandResult = { commandId, seq, ...d };
        if (client) {
          this.store.writeHook();
          this.store.db
            .prepare(
              "INSERT INTO ag_command_receipts(command_id,thread_id,type,client,accepted_at,result_seq,status,result_json) VALUES(?,?,?,?,?,?,'accepted',?)",
            )
            .run(commandId, d.threadId ?? threadId ?? null, cmd.type, caller.client, Date.now(), seq, JSON.stringify(result));
        }
        return { result, events, effects };
      })();
    } catch (e) {
      if (client && e instanceof RpcError) {
        try {
          this.store.putRejectedReceipt({
            commandId,
            threadId,
            type: cmd.type,
            client: caller.client,
            acceptedAt: Date.now(),
            error: { code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) },
          });
        } catch {
          /* the rejection still reaches the caller */
        }
      }
      throw e;
    }
    for (const l of this.listeners) {
      try {
        l(out.events, out.effects, cmd);
      } catch (e) {
        console.error("[agents] commit listener failed", e);
      }
    }
    if (out.events.length) this.wakeWaiters(new Set(out.events.map((e) => e.threadId)));
    return out.result;
  }

  // ── wait (§12.5) ────────────────────────────────────────────────────────────────────────────────────────────────
  private wakeWaiters(threads: Set<string>): void {
    for (const w of [...this.waiters]) if (threads.has(w.threadId) && w.check()) w.wake();
  }

  /** Resolves when `turnId` (or the active turn, or the next one) meets `until`, or after `timeoutMs` (≤ 45 s). */
  wait(threadId: string, o: { turnId?: string; until?: WaitUntil; timeoutMs?: number } = {}): Promise<WaitResult> {
    const until = o.until ?? "settled";
    const timeoutMs = Math.max(0, Math.min(MAX_WAIT_MS, o.timeoutMs ?? MAX_WAIT_MS));
    const thread0 = this.store.getThread(threadId);
    if (!thread0) return Promise.reject(new RpcError("not_found", "That session is no longer available."));
    // No turn named: the active one, else the newest queued one, else the last one.
    const target = (): Turn | undefined => {
      if (o.turnId) return this.store.getTurn(o.turnId);
      const t = this.store.getThread(threadId);
      return (t?.activeTurnId && this.store.getTurn(t.activeTurnId)) || this.store.lastTurn(threadId);
    };
    const pinned = o.turnId ? undefined : target()?.turnId;
    const turnNow = (): Turn | undefined => (o.turnId ? this.store.getTurn(o.turnId) : pinned ? this.store.getTurn(pinned) : target());
    const pendingOf = (turn?: Turn): ThreadRequest[] => this.store.requestsOf(threadId, "pending").filter((r) => !turn || r.turnId === turn.turnId);
    const holds = (): boolean => {
      const turn = turnNow();
      if (!turn) return true;
      const settled = isTerminal(turn.status);
      const needs = pendingOf(turn).length > 0;
      if (until === "settled") return settled;
      // needs_input and any: whichever comes first (a settled turn will never need input).
      return settled || needs || (!isActive(turn.status) && turn.status !== "queued");
    };
    const result = (timedOut: boolean): WaitResult => {
      const turn = turnNow();
      return {
        status: turn?.status ?? "idle",
        timedOut,
        ...(turn ? { turn } : {}),
        ...(turn ? lastText(this.store, threadId, turn.turnId) : {}),
        pendingRequests: pendingOf(turn),
      };
    };
    if (holds() || timeoutMs === 0) return Promise.resolve(result(!holds()));
    return new Promise((resolve) => {
      const w: Waiter = {
        threadId,
        check: holds,
        wake: () => {
          clearTimeout(timer);
          this.waiters.delete(w);
          resolve(result(false));
        },
      };
      const timer = setTimeout(() => {
        this.waiters.delete(w);
        resolve(result(true));
      }, timeoutMs); // kept referenced: a caller is waiting on it (≤ 45 s)
      this.waiters.add(w);
    });
  }

  dispose(): void {
    for (const w of this.waiters) w.wake();
    this.waiters.clear();
  }
}

/** The last assistant text of a turn, at most 4 KB. */
function lastText(store: ThreadStore, threadId: string, turnId: string): { lastAssistantText?: string } {
  const items = store.itemsOfTurns(threadId, [turnId]).filter((i) => i.type === "assistant_message" && i.payload.text);
  const text = items[items.length - 1]?.payload.text;
  if (!text) return {};
  return { lastAssistantText: text.length > 4096 ? text.slice(text.length - 4096) : text };
}
