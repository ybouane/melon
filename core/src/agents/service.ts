/**
 * The agents subsystem, assembled (docs/AGENT-SESSIONS.md §4): store, orchestrator, effect worker, runtime registry,
 * ingestor, stream hub, command-output hub, native monitor, legacy projection, startup recovery. The `agents` module
 * (core/src/modules/agents.ts) is a thin RPC layer over this.
 */
import { setPriority } from "node:os";
import { join } from "node:path";
import type { AgentEvent, PlanLimit, ThreadLiveFrame } from "@melon/types";
import type { CoreContext } from "../ctx.js";
import { logDebug, logWarn } from "../log.js";
import { CommandOutputHub } from "./commandOutput.js";
import { EffectWorker } from "./effects.js";
import { ProviderEventIngestor } from "./ingest.js";
import { backfillThreads, foldLegacyEvents, LegacyProjection, type LegacyHooks } from "./legacy.js";
import { CORE, type AgentCommand, type Caller, type Observation } from "./model.js";
import { NativeMonitor } from "./monitor/index.js";
import { claudeLogPath, claudeMovedTo } from "./monitor/claude.js";
import { findCodexRollout } from "./monitor/codex.js";
import type { Exec } from "./monitor/proc.js";
import { Orchestrator } from "./orchestrator.js";
import { recoverOnStartup } from "./recovery.js";
import { RuntimeRegistry, type RuntimeFactory } from "./runtimes.js";
import { ThreadStore } from "./store.js";
import { ThreadStreamHub } from "./stream.js";
import { DraftStore } from "./drafts.js";
import { AgentSubscriptions } from "./subscriptions.js";
import { NativeReconciler, type RemoteSource } from "./native/reconcile.js";

export interface AgentServiceOptions {
  factory: RuntimeFactory;
  legacy?: LegacyHooks;
  onLimits?(threadId: string, l: PlanLimit): void;
  /** Detection plumbing (tests: a fake HOME / lsof). */
  monitorExec?: Exec;
  monitorEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** The pid whose direct children are Melon's own (tests: a pid that isn't the test runner). */
  monitorCorePid?: number;
  interruptTimeoutMs?: number;
  /** The thread runs on a plain-SSH host (known from its Space). */
  isRemote?(threadId: string): boolean;
  /** Don't start the background monitor loop (tests drive `monitor.check`). */
  noMonitorLoop?: boolean;
  /** The plain-SSH host a thread's provider runs on (its native files are there; WP4 reads them by byte range). */
  sshHostOf?(threadId: string): string | undefined;
  /** Plain-SSH native files (core/src/modules/nativeRemote.ts). */
  nativeRemote?: RemoteSource;
}

export class AgentService {
  readonly store: ThreadStore;
  readonly orch: Orchestrator;
  readonly registry: RuntimeRegistry;
  readonly ingest: ProviderEventIngestor;
  readonly hub: ThreadStreamHub;
  readonly output: CommandOutputHub;
  readonly monitor: NativeMonitor;
  readonly worker: EffectWorker;
  readonly legacy: LegacyProjection;
  readonly subs: AgentSubscriptions;
  /** Import, reconciliation and Follow live of native session files (§9). */
  readonly native: NativeReconciler;
  /** Shared composer drafts and the new-thread defaults. */
  readonly drafts: DraftStore;
  private disposed = false;
  private foldTimer: ReturnType<typeof setTimeout> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private ctx: CoreContext,
    private o: AgentServiceOptions,
  ) {
    this.store = new ThreadStore(ctx.getDb());
    this.subs = ctx.runtime.agentSubs;
    this.orch = new Orchestrator(this.store);
    this.output = new CommandOutputHub(ctx.bus);
    this.legacy = new LegacyProjection(ctx, this.store, o.legacy ?? {});
    const mediaDir = (threadId: string) => join(ctx.config.home, "agent-media", threadId.replace(/[^\w-]/g, "_"));
    this.ingest = new ProviderEventIngestor(
      this.store,
      this.orch,
      {
        frame: (threadId: string, f: ThreadLiveFrame) => this.hub.live(threadId, f),
        limits: (threadId: string, l: PlanLimit) => o.onLimits?.(threadId, l),
      },
      this.output,
      mediaDir,
    );
    this.drafts = new DraftStore(this.store.db, ctx.bus);
    this.hub = new ThreadStreamHub(ctx.bus, this.store, this.ingest, this.drafts);
    this.registry = new RuntimeRegistry(this.store, o.factory, {
      check: async (threadId) => {
        const o = await this.monitor.check(threadId);
        // §9.3 "always before Melon resumes": what was added outside goes in first, in order.
        if (o.state === "none") await this.native.beforeResume(threadId);
        return o;
      },
      onEvent: (threadId, sessionId, ev) => {
        if (!this.disposed) this.ingest.push(threadId, sessionId, ev);
      },
      onState: (threadId, sessionId, state, info) => {
        if (this.disposed) return;
        if (state === "exited") {
          this.ingest.flush(threadId);
          this.ingest.clearLive(threadId);
        }
        if (info.pid && state !== "exited" && this.isLocal(threadId)) lowerPriority(info.pid);
        this.run({ type: "runtime.state", commandId: "", threadId, sessionId, state, ...(info.pid ? { pid: info.pid } : {}), ...(info.reason ? { reason: info.reason } : {}) });
      },
    });
    this.monitor = new NativeMonitor({
      store: this.store,
      ownPids: () => this.registry.ownPids(),
      liveThreads: () => this.registry.liveThreads(),
      openThreads: () => this.subs.openThreads(),
      isRemote: (threadId) => this.sshThreads.has(threadId) || !!o.isRemote?.(threadId),
      follow: (threadId) => this.followMovedFolder(threadId),
      apply: (threadId, observation) => {
        if (!this.disposed) this.run({ type: "ownership.observe", commandId: "", threadId, observation });
      },
      ...(o.monitorExec ? { exec: o.monitorExec } : {}),
      ...(o.monitorEnv ? { env: o.monitorEnv } : {}),
      ...(o.platform ? { platform: o.platform } : {}),
      ...(o.monitorCorePid ? { corePid: o.monitorCorePid } : {}),
    });
    this.native = new NativeReconciler({
      store: this.store,
      apply: (cmd) => {
        if (!this.disposed) this.run(cmd);
      },
      live: (threadId) => this.registry.has(threadId),
      localPath: (threadId) => (this.isLocal(threadId) ? this.nativePath(threadId) : undefined),
      sshHost: (threadId) => o.sshHostOf?.(threadId),
      ...(o.nativeRemote ? { remote: o.nativeRemote } : {}),
      mediaDir,
      findRollout: (nativeId) => findCodexRollout(nativeId, o.monitorEnv ?? process.env),
      wanted: (threadId) => this.subs.openThreads().has(threadId),
    });
    this.worker = new EffectWorker({
      store: this.store,
      orch: this.orch,
      registry: this.registry,
      isLocal: (threadId) => this.isLocal(threadId),
      nativePath: (threadId) => this.nativePath(threadId),
      interruptTimeoutMs: o.interruptTimeoutMs ?? (Number(process.env.MELON_AGENT_INTERRUPT_TIMEOUT_MS) || 10_000),
    });
    this.orch.beforeThread = (threadId) => this.ensureFolded(threadId);
    this.orch.onCommit((events, effects, cmd) => {
      this.hub.publish(events, quietImport(cmd));
      if (events.length) this.afterCommand(cmd);
      this.legacy.onCommitted(events);
      this.native.onCommitted(events);
      if (effects.length) this.worker.wake();
    });
  }

  /** Drafts and defaults follow what the user did: a sent prompt clears the draft; the model/effort used is remembered. */
  private afterCommand(cmd: AgentCommand): void {
    try {
      switch (cmd.type) {
        case "thread.create": {
          if (cmd.thread.origin !== "melon" && cmd.thread.origin !== "mcp") return;
          if (cmd.thread.model || cmd.thread.effort)
            this.drafts.noteDefaults(cmd.thread.provider, { ...(cmd.thread.model ? { model: cmd.thread.model } : {}), ...(cmd.thread.effort ? { effort: cmd.thread.effort } : {}) });
          return;
        }
        case "thread.configure": {
          const t = this.store.getThread(cmd.threadId);
          if (t && (cmd.model !== undefined || cmd.effort !== undefined))
            this.drafts.noteDefaults(t.provider, { ...(cmd.model ? { model: cmd.model } : {}), ...(cmd.effort ? { effort: cmd.effort } : {}) });
          return;
        }
        case "turn.dispatch": {
          if (cmd.origin && cmd.origin !== "user" && cmd.origin !== "mcp") return;
          this.drafts.clear(cmd.threadId);
          const t = this.store.getThread(cmd.threadId);
          if (t) this.drafts.noteDefaults(t.provider, { ...(t.model ? { model: t.model } : {}), ...(t.effort ? { effort: t.effort } : {}) });
          return;
        }
      }
    } catch (e) {
      logWarn("agents", "could not update the draft or the defaults", e);
    }
  }

  /** Backfill, recover, then start the effect worker and the monitor. */
  init(): void {
    const n = backfillThreads(this.store, this.legacy.agentStore);
    if (n) logDebug("agents", `carried ${n} run(s) over into the thread store`);
    this.worker.paused = true;
    const r = recoverOnStartup(this.store, this.orch);
    if (r.threads || r.failedEffects) logDebug("agents", `recovered ${r.threads} thread(s), ${r.failedEffects} lost effect(s)`);
    for (const t of this.store.listThreads(undefined, true)) this.legacy.refreshRun(t.threadId, false);
    this.worker.paused = false;
    this.worker.wake();
    if (!this.o.noMonitorLoop) this.monitor.start();
    this.scheduleFold();
    this.pruneTimer = setInterval(() => {
      try {
        this.store.prune();
      } catch (e) {
        logWarn("agents", "event log prune failed", e);
      }
    }, 24 * 3600_000);
    this.pruneTimer.unref?.();
  }

  run(cmd: AgentCommand, caller: Caller = CORE) {
    return this.orch.run(cmd, caller);
  }

  /** The legacy events of a carried-over run are folded before anything reads or changes the thread. */
  ensureFolded(threadId: string): void {
    const t = this.store.getThread(threadId);
    if (t?.internal?.legacyBackfill !== "pending") return;
    try {
      foldLegacyEvents(this.store, this.legacy.agentStore, threadId);
    } catch (e) {
      logWarn("agents", `could not fold the history of ${threadId}`, e);
      // Don't retry forever: the thread works, its old history just isn't itemized.
      this.store.transact((tx) => {
        const x = tx.thread(threadId);
        if (!x) return;
        x.internal = { ...x.internal, legacyBackfill: "done" };
        tx.putThread(x);
      }, { quiet: true });
    }
  }

  /** Fold the rest in the background, one thread per tick. */
  private scheduleFold(): void {
    const pending = this.store.listThreads(undefined, true).filter((t) => t.internal?.legacyBackfill === "pending").map((t) => t.threadId);
    const next = (): void => {
      if (this.disposed) return;
      const id = pending.shift();
      if (!id || this.disposed) return;
      this.ensureFolded(id);
      this.foldTimer = setTimeout(next, 5);
      this.foldTimer.unref?.();
    };
    this.foldTimer = setTimeout(next, 250);
    this.foldTimer.unref?.();
  }

  isLocal(threadId: string): boolean {
    const t = this.store.getThread(threadId);
    return !!t && (this.store.getRef(threadId)?.host ?? "") === "" && !t.internal?.host && !this.sshThreads.has(threadId) && !this.o.isRemote?.(threadId);
  }
  /** Threads whose provider runs over plain SSH (set by the agents module). */
  readonly sshThreads = new Set<string>();

  nativePath(threadId: string): string | undefined {
    const t = this.store.getThread(threadId);
    const ref = this.store.getRef(threadId);
    if (!t || !ref?.nativeId) return undefined;
    if (ref.path) return ref.path;
    if (t.provider === "claude") return claudeLogPath(t.cwd, ref.nativeId);
    if (t.provider === "codex") return findCodexRollout(ref.nativeId);
    return undefined;
  }

  /** Claude's `/cd` moved the session: from now on it runs in the new folder. */
  private followMovedFolder(threadId: string): void {
    if (this.disposed) return;
    const t = this.store.getThread(threadId);
    const ref = this.store.getRef(threadId);
    if (!t || t.deletedAt || t.provider !== "claude" || !ref?.nativeId || ref.host || t.internal?.host || !this.isLocal(threadId)) return;
    // Melon's own process still runs in the old folder: it is stopped, but never in the middle of its work.
    const live = this.registry.get(threadId);
    if (live && (t.activeTurnId || live.hasBackgroundWork?.())) return;
    const moved = claudeMovedTo(t.cwd, ref.nativeId, this.o.monitorEnv ?? process.env);
    if (!moved) return;
    this.run({ type: "thread.relocate", commandId: "", threadId, cwd: moved.cwd, path: moved.path });
    if (live) void this.registry.release(threadId).catch((e) => logWarn("agents", "could not stop the process left in the old folder", e));
  }

  /** Check the holder before a command that would take the session (dispatch on an idle thread, Take over). */
  async precheck(threadId: string): Promise<Observation | null> {
    this.followMovedFolder(threadId);
    const t = this.store.getThread(threadId);
    if (!t || this.registry.has(threadId) || !this.isLocal(threadId)) return null;
    return this.monitor.check(threadId);
  }

  rawLegacy(threadId: string, e: AgentEvent): void {
    this.legacy.raw(threadId, e);
  }

  async dispose(): Promise<void> {
    // A shutdown is not a turn end: nothing more is committed, so the next start recovers ("Melon restarted …").
    this.disposed = true;
    this.monitor.stop();
    this.worker.stop();
    this.ingest.stop();
    if (this.foldTimer) clearTimeout(this.foldTimer);
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    // An agent waiting on background work keeps its list (thread.background): the next start says that work stopped and
    // asks the agent to pick it back up (policy.ts lostBackgroundWork).
    this.orch.dispose();
    await this.registry.dispose();
    await Promise.race([this.worker.idle(), new Promise((r) => setTimeout(r, 3000).unref?.())]);
    this.native.dispose();
    this.legacy.dispose();
  }
}

/**
 * An import's older history ("history" placement) is written below the newest page while a client may be looking at
 * it: those batches are committed (a replay or a history page has them) but not pushed live, or a client that opened
 * the thread would receive the whole session. The batch that ends the history pass makes subscribers resubscribe
 * (their snapshot then has the cursor to page it in).
 */
function quietImport(cmd: AgentCommand): "none" | "quiet" | "resync" {
  if (cmd.type !== "native.apply" || cmd.placement !== "history") return "none";
  return cmd.renumber ? "resync" : "quiet";
}

/** Agent processes already lowered (by pid). */
const lowered = new Set<number>();

/**
 * An agent runs below Melon's own priority (nice 10, `MELON_AGENT_NICE` to change, 0 to turn off): its build or test
 * run then uses whatever CPU is free without making Melon's windows, tabs and typing sluggish. The agent's process is
 * lowered as soon as it's known; the commands it starts afterwards inherit it. (T3 Code runs agents at normal priority.)
 */
function lowerPriority(pid: number): void {
  if (lowered.has(pid)) return;
  lowered.add(pid);
  if (lowered.size > 500) lowered.delete(lowered.values().next().value!);
  const nice = Number(process.env.MELON_AGENT_NICE ?? 10);
  if (!Number.isFinite(nice) || nice <= 0) return;
  try {
    setPriority(pid, Math.min(19, Math.round(nice)));
  } catch (e) {
    logDebug("agents", `couldn't lower the priority of agent process ${pid}`, e);
  }
}

