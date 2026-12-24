/**
 * EffectWorker (docs/AGENT-SESSIONS.md §4 rule 2, T3 EffectWorker): effects are outbox rows written with the command
 * that caused them and run after commit, at most one running per thread ("a running effect blocks later work on its
 * thread"). Results come back as commands. Process-bound effects are never retried (their process may be gone);
 * replay-safe ones (checkpoint capture, the native fence) retry with backoff.
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync } from "node:fs";
import { basename } from "node:path";
import { RpcError } from "@melon/rpc-protocol";
import type { Holder, PermissionDecision } from "@melon/types";
import { logDebug, logWarn } from "../log.js";
import { diffSince, pinTree, snapshotTree } from "../modules/checkpoint.js";
import { CORE, type EffectRow, type Observation } from "./model.js";
import type { Orchestrator } from "./orchestrator.js";
import type { RuntimeRegistry } from "./runtimes.js";
import type { ThreadStore } from "./store.js";
import { fenceCursor } from "./native/reconcile.js";

export interface EffectContext {
  store: ThreadStore;
  orch: Orchestrator;
  registry: RuntimeRegistry;
  /** Is the thread's folder on this machine (checkpoints, fences)? */
  isLocal(threadId: string): boolean;
  /** The native file of a thread, when it can be found. */
  nativePath(threadId: string): string | undefined;
  interruptTimeoutMs: number;
}

const LEASE_MS = 60_000;
const MAX_ATTEMPTS = 3;

export class EffectWorker {
  private owner = `w_${randomUUID().slice(0, 8)}`;
  private running = new Set<Promise<void>>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private scheduled = false;
  private stopped = false;
  /** Interrupt watchdogs (cleared on stop). */
  private watches = new Set<ReturnType<typeof setTimeout>>();
  /** Paused during startup recovery (effects run only once recovery decided their fate). */
  paused = false;

  constructor(private c: EffectContext) {}

  wake(): void {
    if (this.stopped || this.paused || this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      this.pump();
    });
  }

  private pump(): void {
    if (this.stopped || this.paused) return;
    const now = Date.now();
    let claimed: EffectRow[];
    try {
      claimed = this.c.store.claimEffects(this.owner, now, LEASE_MS);
    } catch (e) {
      logWarn("agents", "effect claim failed", e);
      return;
    }
    for (const e of claimed) {
      const p = this.runOne(e).finally(() => {
        this.running.delete(p);
        this.wake();
      });
      this.running.add(p);
    }
    // The next delayed effect.
    const next = this.c.store.db.prepare("SELECT MIN(available_at) AS t FROM ag_effects WHERE status='pending' AND available_at>?").get(now) as { t: number | null };
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (next.t) {
      this.timer = setTimeout(() => this.wake(), Math.max(10, next.t - now));
      this.timer.unref?.();
    }
  }

  private async runOne(e: EffectRow): Promise<void> {
    let error: string | null = null;
    try {
      await this.handle(e);
    } catch (err) {
      error = (err as Error)?.message ?? String(err);
    }
    if (this.stopped) return; // shutting down: the lease runs out and recovery decides
    try {
      if (error === null) this.c.store.finishEffect(e.effectId, "succeeded");
      else if (!e.processBound && e.attempts < MAX_ATTEMPTS) this.c.store.finishEffect(e.effectId, "pending", error, Date.now() + 1000 * 2 ** e.attempts);
      else {
        this.c.store.finishEffect(e.effectId, "failed", error);
        logDebug("agents", `effect ${e.type} for ${e.threadId} failed: ${error}`);
      }
    } catch (err) {
      logWarn("agents", `could not record the end of effect ${e.type}`, err);
    }
  }

  /** Wait for everything in flight (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.running.size || this.scheduled) await Promise.all([...this.running, new Promise((r) => setImmediate(r))]);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    for (const w of this.watches) clearTimeout(w);
    this.watches.clear();
  }

  private run(cmd: Parameters<Orchestrator["run"]>[0]): void {
    if (this.stopped) return;
    try {
      this.c.orch.run(cmd, CORE);
    } catch (e) {
      logWarn("agents", `${cmd.type} after an effect failed`, e);
    }
  }

  private async handle(e: EffectRow): Promise<void> {
    const { store, registry } = this.c;
    const p = e.payload;
    switch (e.type) {
      case "provider-turn.start": {
        const turnId = p.turnId as string;
        let turn = store.getTurn(turnId);
        if (!turn || turn.status !== "starting") return; // interrupted before its provider turn started
        let runtime;
        try {
          runtime = await registry.acquire(e.threadId, turn.compact ? "compact" : "dispatch");
        } catch (err) {
          const re = err instanceof RpcError ? err : null;
          const d = (re?.details ?? {}) as { holder?: Holder; state?: Observation["state"] };
          this.run({
            type: "turn.startFailed",
            commandId: "",
            threadId: e.threadId,
            turnId,
            code: re?.code ?? "internal",
            message: (err as Error)?.message ?? String(err),
            ...(d.holder ? { holder: d.holder } : {}),
            ...(d.state ? { observedState: d.state } : {}),
          });
          return;
        }
        const thread = store.getThread(e.threadId);
        const base = thread && this.c.isLocal(e.threadId) ? await snapshotTree(thread.cwd).catch(() => null) : null;
        turn = store.getTurn(turnId);
        if (!turn || turn.status !== "starting") return;
        const promptUuid = randomUUID();
        const hand = { turnId, text: turn.text, ...(turn.attachments ? { attachments: turn.attachments } : {}), promptUuid, ...(turn.compact ? { compact: true } : {}) };
        try {
          try {
            runtime.dispatch(hand);
          } catch (err) {
            // The runtime is on a turn the thread knows nothing about: it would refuse every message until it exits.
            // The thread is the record, so that process is closed and the message goes to a new one.
            if ((err as RpcError).code !== "busy") throw err;
            logWarn("agents", `runtime of ${e.threadId} was busy with no turn of the thread's: restarting it`, err);
            registry.forceClose(e.threadId, { discard: true });
            runtime = await registry.acquire(e.threadId, "dispatch");
            if (store.getTurn(turnId)?.status !== "starting") return;
            runtime.dispatch(hand);
          }
        } catch (err) {
          this.run({ type: "turn.startFailed", commandId: "", threadId: e.threadId, turnId, code: (err as RpcError).code ?? "internal", message: (err as Error).message });
          return;
        }
        // Same tick as the hand-off: an interrupt from now on goes to the provider.
        this.run({ type: "turn.dispatched", commandId: "", threadId: e.threadId, turnId, promptUuid, baseTree: base });
        return;
      }
      case "provider-turn.steer": {
        const runtime = registry.get(e.threadId);
        const turn = store.getTurn(p.turnId as string);
        const fail = (): void => this.run({ type: "steer.failed", commandId: "", threadId: e.threadId, turnId: p.turnId as string, uuid: p.uuid as string });
        if (!runtime || !turn) return fail();
        await runtime.steer(p.text as string, p.uuid as string, turn.providerTurnIds[turn.providerTurnIds.length - 1]).catch(fail);
        return;
      }
      case "provider-turn.interrupt": {
        const turnId = p.turnId as string;
        const timeout = this.c.interruptTimeoutMs;
        const runtime = registry.get(e.threadId);
        const still = () => store.getTurn(turnId)?.status === "interrupting";
        if (!still()) return;
        if (!runtime) {
          this.run({ type: "turn.interruptTimeout", commandId: "", threadId: e.threadId, turnId });
          return;
        }
        // Gated on the provider turn: Codex can only interrupt a turn it reported (§12.4).
        const until = Date.now() + timeout;
        while (!this.stopped && still() && !store.getTurn(turnId)?.providerTurnIds.length && Date.now() < until) await sleep(50);
        if (this.stopped || !still()) return;
        const turn = store.getTurn(turnId)!;
        await runtime.interrupt(turn.providerTurnIds[turn.providerTurnIds.length - 1]).catch(() => {});
        // Not confirmed within the timeout: close the process, end the turn (the next send resumes).
        const watch = setTimeout(() => {
          this.watches.delete(watch);
          if (this.stopped || !still()) return;
          registry.forceClose(e.threadId);
          this.run({ type: "turn.interruptTimeout", commandId: "", threadId: e.threadId, turnId });
        }, timeout);
        watch.unref?.();
        this.watches.add(watch);
        return;
      }
      case "request.respond": {
        const runtime = registry.get(e.threadId);
        if (!runtime) throw new Error("process lost");
        await runtime.respond(p.providerRequestId as string, p.decision as PermissionDecision);
        return;
      }
      case "runtime.configure": {
        const runtime = registry.get(e.threadId);
        if (!runtime) return; // applied at the next start
        await runtime.configure({ ...(p.model ? { model: p.model as string } : {}), ...(p.effort ? { effort: p.effort as string } : {}), ...(p.permissionMode ? { permissionMode: p.permissionMode as string } : {}) });
        return;
      }
      case "runtime.release":
        await registry.release(e.threadId);
        return;
      case "runtime.acquire":
        try {
          await registry.acquire(e.threadId, String(p.purpose ?? "takeover"));
        } catch (err) {
          const re = err instanceof RpcError ? err : null;
          const d = (re?.details ?? {}) as { holder?: Holder; state?: Observation["state"] };
          if (re?.code === "native_session_busy" && d.holder)
            this.run({ type: "ownership.observe", commandId: "", threadId: e.threadId, observation: { state: d.state === "running_external" ? "running_external" : "open_external", holder: d.holder } });
          else this.run({ type: "runtime.state", commandId: "", threadId: e.threadId, sessionId: "", state: "exited", reason: (err as Error).message });
        }
        return;
      case "runtime.stopTask": {
        const runtime = registry.get(e.threadId);
        if (!runtime?.stopTask) throw new Error("stopping a task isn't supported by this provider yet");
        await runtime.stopTask(p.taskId as string);
        return;
      }
      case "runtime.compact":
        return;
      case "checkpoint.capture": {
        const cwd = p.cwd as string;
        const tree = p.baseTree as string;
        const diff = await diffSince(cwd, tree);
        if (!diff) return;
        await pinTree(cwd, e.threadId, tree);
        const files = (diff.match(/^diff --git /gm) ?? []).length;
        let added = 0;
        let removed = 0;
        for (const line of diff.split("\n")) {
          if (line.startsWith("+") && !line.startsWith("+++")) added++;
          else if (line.startsWith("-") && !line.startsWith("---")) removed++;
        }
        store.putCheckpoint({ turnId: p.turnId as string, threadId: e.threadId, tree, files, added, removed });
        this.run({ type: "checkpoint.captured", commandId: "", threadId: e.threadId, turnId: p.turnId as string, diff, tree, files, added, removed });
        return;
      }
      case "native.rename": {
        // The same line Claude Code's /rename writes: its session list (and anything reading the file) shows the name.
        const path = this.c.nativePath(e.threadId);
        if (!path || !this.c.isLocal(e.threadId) || !existsSync(path)) return;
        const sessionId = basename(path).replace(/\.jsonl$/, "");
        // (Read back, it only renames the thread to what it already is: a custom-title line is metadata, never a turn.)
        appendFileSync(path, JSON.stringify({ type: "custom-title", customTitle: String(p.title ?? ""), sessionId }) + "\n");
        return;
      }
      case "native.fence": {
        // Melon was the only writer up to here (§9.3): anything past this offset was written by someone else.
        const path = this.c.nativePath(e.threadId);
        if (!path || !this.c.isLocal(e.threadId)) return;
        const cursor = fenceCursor(store.getThread(e.threadId)?.provider ?? "", path, store.getCursor(e.threadId));
        if (!cursor) return;
        this.run({ type: "native.fence", commandId: "", threadId: e.threadId, cursor });
        return;
      }
    }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
