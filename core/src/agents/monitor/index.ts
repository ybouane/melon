/**
 * NativeMonitor (docs/AGENT-SESSIONS.md §7.3): which native sessions are open or running in another process, on the
 * machine this Core runs on (the local Mac, or the Melon Server host for its Spaces — its own HOME). Observations
 * become `ownership.observe` commands; the policy applies the §7.2 transitions.
 *
 * Cadence: fs.watch on the sessions / lock folders (debounced 250 ms); every 2 s for threads a client has open or that
 * wait on the session (an `external_free` queue gate, an armed Take over, an external holder); every 30 s for other
 * recently used linked threads; and synchronously inside `RuntimeRegistry.acquire`.
 */
import { existsSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import type { Holder } from "@melon/types";
import { logDebug } from "../../log.js";
import type { Observation, ThreadRow } from "../model.js";
import type { ThreadStore } from "../store.js";
import { claudeDir, claudeHeuristic, claudeHolders, claudeLogPath, readClaudeSessions } from "./claude.js";
import { codexDir, codexHolder, codexLockHolders, codexLockPath, codexRolloutBusy, findCodexRollout } from "./codex.js";
import { listProcesses, realExec, type Exec, type ProcTable } from "./proc.js";

export interface MonitorDeps {
  store: ThreadStore;
  /** Melon's own provider pids. */
  ownPids(): Set<number>;
  /** Threads with a live Melon runtime. */
  liveThreads(): string[];
  /** Threads a client has open. */
  openThreads(): Set<string>;
  /** The thread's provider runs on another machine (plain SSH): its files and processes aren't here. */
  isRemote?(threadId: string): boolean;
  /** Before a thread is looked at: take it to the folder its provider moved it to. */
  follow?(threadId: string): void;
  /** Apply an observation that differs from what the thread says. */
  apply(threadId: string, o: Observation): void;
  exec?: Exec;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  corePid?: number;
}

const DETECTED = new Set(["claude", "codex"]);
const RECENT_MS = 14 * 24 * 3600_000;

export class NativeMonitor {
  private watchers: FSWatcher[] = [];
  private hot: ReturnType<typeof setInterval> | null = null;
  private cold: ReturnType<typeof setInterval> | null = null;
  private debounce: ReturnType<typeof setTimeout> | null = null;
  private inflight: Promise<void> | null = null;
  /** First-seen times per thread+pid, so a holder's `since`/`busySince` stay put across checks. */
  private seen = new Map<string, { since: number; busySince?: number }>();
  /** Windows: asking costs a PowerShell start each time, so the 2 s checks reuse an answer for a few seconds. */
  private kept = new Map<string, { at: number; value: unknown }>();

  constructor(private d: MonitorDeps) {}

  private get env(): NodeJS.ProcessEnv {
    return this.d.env ?? process.env;
  }

  /** Check one thread now and apply the result. */
  async check(threadId: string): Promise<Observation> {
    this.d.follow?.(threadId);
    const t = this.d.store.getThread(threadId);
    if (!t) return { state: "none" };
    const [o] = await this.observe([t], true);
    const obs = o ?? { state: "none" as const };
    this.applyIfChanged(t, obs);
    return obs;
  }

  /** Observe several threads with one `ps` (and one `lsof`). */
  async observe(threads: ThreadRow[], fresh = false): Promise<Observation[]> {
    const local = (t: ThreadRow): boolean => !t.internal?.host && !this.d.isRemote?.(t.threadId);
    const targets = threads.map((t) => ({ t, ref: this.d.store.getRef(t.threadId) }));
    const relevant = targets.filter(({ t, ref }) => DETECTED.has(t.provider) && ref?.nativeId && (ref.host ?? "") === "" && local(t));
    if (!relevant.length) return threads.map(() => ({ state: "none" }));
    const exec = this.d.exec ?? realExec;
    const platform = this.d.platform ?? process.platform;
    const own = this.d.ownPids();
    const corePid = this.d.corePid ?? process.pid;
    const claudeFiles = relevant.some(({ t }) => t.provider === "claude") ? readClaudeSessions(this.env) : [];
    // Only the files that name one of these sessions, so the processes are listed only when there is something to check.
    const ids = new Set(relevant.map(({ ref }) => ref!.nativeId));
    const wanted = (claudeFiles ?? []).filter((f) => ids.has(f.sessionId) && !own.has(f.pid));
    const codexThreads = relevant.filter(({ t }) => t.provider === "codex");
    const lockPaths = codexThreads.map(({ ref }) => codexLockPath(ref!.nativeId, this.env));
    const locks = lockPaths.length
      ? await this.recent(`locks:${lockPaths.join("\n")}`, fresh, platform, () =>
          codexLockHolders(lockPaths, { ...(this.d.exec ? { exec: this.d.exec } : {}), platform }).catch(() => new Map<string, number[]>()),
        )
      : new Map<string, number[]>();
    let procs: ProcTable = new Map();
    if (wanted.length || locks.size) {
      const pids = [...wanted.map((f) => f.pid), ...[...locks.values()].flat()].join(",");
      try {
        procs = await this.recent(`procs:${pids}`, fresh, platform, () => listProcesses(exec, platform));
      } catch {
        procs = new Map();
      }
    }
    const claude = claudeFiles ? claudeHolders(wanted, procs, own, corePid) : new Map();
    const live = new Set(this.d.liveThreads());
    return targets.map(({ t, ref }): Observation => {
      if (!ref?.nativeId || !DETECTED.has(t.provider) || (ref.host ?? "") !== "" || !local(t)) return { state: "none" };
      if (t.provider === "claude") {
        let h = claude.get(ref.nativeId);
        if (!h && claudeFiles === null && !live.has(t.threadId)) {
          const fence = this.d.store.getCursor(t.threadId)?.fenceAt;
          h = claudeHeuristic(ref.path ?? claudeLogPath(t.cwd, ref.nativeId, this.env), fence) ?? undefined;
        }
        if (h) return this.held(t, h.holder, h.busy);
        // Claude Code finds a session only from the folder it ran in (§6).
        if (!existsSync(t.cwd)) return { state: "unavailable", reason: "folder_missing", reasonText: `The folder this session ran in (${t.cwd}) no longer exists, and Claude Code can only carry on a session there.` };
        return { state: "none" };
      }
      const pids = locks.get(codexLockPath(ref.nativeId, this.env)) ?? [];
      if (pids.length) {
        const rollout = ref.path ?? findCodexRollout(ref.nativeId, this.env);
        const busy = rollout ? codexRolloutBusy(rollout) : false;
        const holder = codexHolder(pids, procs, own, busy, corePid);
        if (holder) return this.held(t, holder, busy);
      }
      return { state: "none" };
    });
  }

  private async recent<T>(key: string, fresh: boolean, platform: NodeJS.Platform, ask: () => Promise<T>): Promise<T> {
    if (platform !== "win32") return ask();
    const hit = this.kept.get(key);
    if (!fresh && hit && Date.now() - hit.at < 5_000) return hit.value as T;
    const value = await ask();
    for (const [k, v] of this.kept) if (Date.now() - v.at >= 5_000) this.kept.delete(k);
    this.kept.set(key, { at: Date.now(), value });
    return value;
  }

  private held(t: ThreadRow, holder: Holder, busy: boolean): Observation {
    const k = `${t.threadId}:${holder.pid ?? holder.label}`;
    const prev = this.seen.get(k);
    const since = prev?.since ?? holder.since;
    const busySince = busy ? (prev?.busySince ?? holder.busySince ?? Date.now()) : undefined;
    this.seen.set(k, { since, ...(busySince ? { busySince } : {}) });
    const h: Holder = { ...holder, since, ...(busySince ? { busySince } : {}) };
    if (!busySince) delete h.busySince;
    return { state: busy ? "running_external" : "open_external", holder: h };
  }

  /** Apply only what changes the thread (no event storm every tick). */
  private applyIfChanged(t: ThreadRow, o: Observation): void {
    const a = t.availability;
    const ext = a.availability === "open_external" || a.availability === "running_external";
    if (o.state === "none") {
      if (ext || a.availability === "unavailable" || a.conflict) this.d.apply(t.threadId, o);
      return;
    }
    if (o.state === "unavailable") {
      if (a.availability !== "unavailable" && a.availability !== "melon") this.d.apply(t.threadId, o);
      return;
    }
    const h = o.holder!;
    if (a.availability === "melon") {
      if (!a.conflict || a.conflict.pid !== h.pid || !t.activeTurnId) this.d.apply(t.threadId, o);
      return;
    }
    if (a.availability !== o.state || a.holder?.pid !== h.pid || a.holder?.label !== h.label || a.holder?.busySince !== h.busySince) this.d.apply(t.threadId, o);
  }

  /** One pass over `threads` (batched). */
  async tick(threads: ThreadRow[]): Promise<void> {
    if (!threads.length) return;
    if (this.d.follow) {
      for (const t of threads) this.d.follow(t.threadId);
      threads = threads.flatMap((t) => this.d.store.getThread(t.threadId) ?? []);
    }
    const obs = await this.observe(threads);
    threads.forEach((t, i) => {
      const fresh = this.d.store.getThread(t.threadId);
      if (fresh) this.applyIfChanged(fresh, obs[i]!);
    });
  }

  /** Threads worth checking every 2 s. */
  hotThreads(): ThreadRow[] {
    const open = this.d.openThreads();
    return this.linked().filter(
      (t) =>
        open.has(t.threadId) ||
        t.takeOverArmed ||
        t.availability.availability === "open_external" ||
        t.availability.availability === "running_external" ||
        !!t.availability.conflict ||
        (t.counts.queued > 0 && this.d.store.turnsWhere(t.threadId, ["queued"]).some((q) => q.gate === "external_free")) ||
        this.d.liveThreads().includes(t.threadId),
    );
  }

  linked(): ThreadRow[] {
    const now = Date.now();
    return this.d.store.listThreads().filter((t) => DETECTED.has(t.provider) && t.nativeRef?.nativeId && !t.archivedAt && now - t.updatedAt < RECENT_MS);
  }

  private run(threads: () => ThreadRow[]): void {
    if (this.inflight) return;
    this.inflight = this.tick(threads())
      .catch((e) => logDebug("agents", "monitor tick failed", e))
      .finally(() => (this.inflight = null));
  }

  start(): void {
    const hotMs = Number(process.env.MELON_AGENT_MONITOR_HOT_MS) || 2_000;
    const coldMs = Number(process.env.MELON_AGENT_MONITOR_COLD_MS) || 30_000;
    this.hot = setInterval(() => this.run(() => this.hotThreads()), hotMs);
    this.cold = setInterval(() => this.run(() => this.linked()), coldMs);
    this.hot.unref?.();
    this.cold.unref?.();
    for (const dir of [join(claudeDir(this.env), "sessions"), join(codexDir(this.env), "thread-writer-locks")]) {
      try {
        const w = watch(dir, () => {
          if (this.debounce) clearTimeout(this.debounce);
          this.debounce = setTimeout(() => this.run(() => this.hotThreads()), 250);
          this.debounce.unref?.();
        });
        w.on("error", () => {});
        w.unref?.();
        this.watchers.push(w);
      } catch {
        /* folder missing: polling only */
      }
    }
  }

  stop(): void {
    if (this.hot) clearInterval(this.hot);
    if (this.cold) clearInterval(this.cold);
    if (this.debounce) clearTimeout(this.debounce);
    for (const w of this.watchers) w.close();
    this.watchers = [];
  }
}
