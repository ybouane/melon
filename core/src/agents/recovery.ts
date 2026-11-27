/**
 * Startup recovery (docs/AGENT-SESSIONS.md §13, T3 ProviderRuntimeRecoveryService). Projections are intact (one
 * transaction per command). Turns that were in flight end `interrupted` (cause core_restart) with a divider; nothing
 * re-runs by itself (D8). Process-bound effects fail ("process lost"); replay-safe ones run again. Requests that died
 * with their process expire. Queued turns stay queued but the queue is held ("Paused after a restart").
 */
import { CORE } from "./model.js";
import type { Orchestrator } from "./orchestrator.js";
import type { ThreadStore } from "./store.js";

export interface RecoveryReport {
  threads: number;
  failedEffects: number;
  requeuedEffects: number;
}

export function recoverOnStartup(store: ThreadStore, orch: Orchestrator): RecoveryReport {
  // Provider processes from the previous run are gone with it.
  for (const s of store.liveProviderSessions())
    store.putProviderSession({ sessionId: s.sessionId, threadId: s.threadId, provider: "", status: "exited", startedAt: 0, exitedAt: Date.now(), payload: { reason: "core_restart" } });
  let failedEffects = 0;
  let requeuedEffects = 0;
  for (const e of store.effectsWhere(["pending", "running"])) {
    if (e.processBound) {
      store.finishEffect(e.effectId, "failed", "process lost (Core restart)");
      failedEffects++;
    } else {
      store.finishEffect(e.effectId, "pending");
      requeuedEffects++;
    }
  }
  let threads = 0;
  for (const t of store.listThreads()) {
    const inFlight = store.turnsWhere(t.threadId, ["starting", "running", "waiting", "interrupting"]).length > 0;
    const pending = store.requestsOf(t.threadId, "pending").length > 0;
    const queued = t.counts.queued > 0 && !t.queuePaused;
    if (!inFlight && !pending && !queued && !t.background && t.availability.availability !== "melon" && !t.availability.conflict) continue;
    orch.run({ type: "thread.recover", commandId: "", threadId: t.threadId }, CORE);
    threads++;
  }
  return { threads, failedEffects, requeuedEffects };
}
