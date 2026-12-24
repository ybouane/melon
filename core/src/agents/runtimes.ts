/**
 * Provider runtimes and THE single-writer guard (docs/AGENT-SESSIONS.md §7.4). `RuntimeRegistry.acquire` is the only
 * way to get a runtime: attach to a live one, wait for one that is retiring, refuse when another process holds the
 * native session (`native_session_busy`) or it can't be resumed, and only then spawn — never a second provider
 * process for a session that is already running.
 *
 * `LegacyAdapterRuntime` wraps today's AgentAdapter (Claude, Codex, Cursor, OpenCode, mock) as a ProviderRuntime until
 * WP2/WP3 replace them: its events go through the LegacyMapper, and its raw events feed the legacy projection.
 */
import { randomUUID } from "node:crypto";
import { RpcError } from "@melon/rpc-protocol";
import type { AgentAdapter, AgentEvent, AgentRequest, ContextUsage, MelonMcpSession, NativeRef, PermissionDecision, ProviderEvent, TurnAttachment } from "@melon/types";
import { AsyncQueue } from "@melon/agent-adapters";
import { logDebug, logWarn } from "../log.js";
import { LegacyMapper } from "./legacy.js";
import type { Observation, ThreadRow } from "./model.js";
import type { ThreadStore } from "./store.js";

export interface DispatchTurn {
  turnId: string;
  text: string;
  attachments?: TurnAttachment[];
  promptUuid: string;
  compact?: boolean;
}

/** A live provider process Melon owns for one native session (WP2/WP3 implement it natively). */
export interface ProviderRuntime {
  readonly provider: string;
  readonly events: AsyncIterable<ProviderEvent>;
  pid(): number | undefined;
  /** Hand a turn to the provider (synchronous hand-off; the provider answers through `events`). */
  dispatch(turn: DispatchTurn): void;
  /** Into the running provider turn; rejects when it can't take it (the turn ended first). */
  steer(text: string, uuid: string, providerTurnId?: string): Promise<void>;
  interrupt(providerTurnId?: string): Promise<void>;
  respond(providerRequestId: string, decision: PermissionDecision): Promise<void>;
  configure(o: { model?: string; effort?: string; permissionMode?: string }): Promise<boolean>;
  contextUsage?(): Promise<ContextUsage | undefined>;
  stopTask?(taskId: string): Promise<void>;
  /** Background tasks still run (D10: the idle TTL never closes the process under them). */
  hasBackgroundWork?(): boolean;
  /** Close and wait for the process to exit. */
  release(): Promise<void>;
  /** Close at once (an interrupt the provider never confirmed). */
  forceClose(): void;
  exited(): Promise<void>;
}

/** What a runtime is started for. */
export interface SpawnSpec {
  thread: ThreadRow;
  ref?: NativeRef;
  /** start: a new native session (Claude: with `chosenId`); resume: `resumeId`; fork: from `resumeId`. */
  mode: "start" | "resume" | "fork";
  resumeId?: string;
  chosenId?: string;
  atNativeId?: string;
  resumeInterrupted?: boolean;
  purpose: string;
  /** Melon's MCP server for this process (§14.1, set by `withMelonMcp`): Claude gets an in-process SDK server, Codex
   *  the stdio bridge with a session token. The factory passes it to the adapter as `extra.melonMcp`. */
  mcp?: MelonMcpSession;
}

export type RuntimeFactory = (spec: SpawnSpec) => ProviderRuntime | Promise<ProviderRuntime>;

// ── today's adapters as a ProviderRuntime ─────────────────────────────────────────────────────────────────────────

export class LegacyAdapterRuntime implements ProviderRuntime {
  readonly events = new AsyncQueue<ProviderEvent>();
  private mapper = new LegacyMapper();
  private started = false;
  private closed = false;
  private done: Promise<void>;
  private resolveDone!: () => void;

  constructor(
    readonly provider: string,
    private adapter: AgentAdapter,
    /** The adapter request for the first turn (prompt filled in at dispatch). */
    private request: Omit<AgentRequest, "prompt">,
    private onRaw: (e: AgentEvent) => AgentEvent | null,
  ) {
    this.done = new Promise((r) => (this.resolveDone = r));
  }

  pid(): number | undefined {
    return this.adapter.pid?.();
  }

  dispatch(turn: DispatchTurn): void {
    this.mapper.beginTurn();
    const text = withAttachments(turn);
    if (!this.started) {
      this.started = true;
      // A compaction as the first thing on a resumed Claude session is Claude Code's own /compact message.
      this.pump(this.adapter.start({ ...this.request, prompt: turn.compact ? "/compact" : text }));
      return;
    }
    if (turn.compact && this.adapter.compact) this.adapter.compact();
    else if (this.adapter.send) this.adapter.send(turn.compact ? "/compact" : text);
    else throw new RpcError("unavailable", "This platform runs one turn per session: start a new session to continue.");
  }

  private pump(stream: AsyncIterable<AgentEvent>): void {
    void (async () => {
      try {
        for await (const raw of stream) {
          const e = this.onRaw(raw);
          if (!e) continue;
          for (const p of this.mapper.map(e)) this.events.push(p);
        }
      } catch (err) {
        logWarn("agents", "adapter stream failed", err);
        const e = this.onRaw({ t: "message", role: "system", text: String((err as Error)?.message ?? err) });
        if (e) for (const p of this.mapper.map(e)) this.events.push(p);
        for (const p of this.mapper.map({ t: "status", state: "error" })) this.events.push(p);
      } finally {
        await Promise.race([this.adapter.exited?.() ?? Promise.resolve(), new Promise((r) => setTimeout(r, 10_000).unref?.())]);
        this.events.push({ t: "exit" });
        this.events.close();
        this.closed = true;
        this.resolveDone();
      }
    })();
  }

  async steer(text: string, _uuid: string): Promise<void> {
    if (!this.mapper.open || !this.started) throw new Error("no running turn");
    if (this.adapter.steer) this.adapter.steer(text);
    else if (this.adapter.send) this.adapter.send(text);
    else throw new Error("steering not supported");
    // Today's adapters don't confirm delivery: they take it into the live stream at once.
    this.events.push({ t: "steer.delivered", promptUuid: _uuid });
  }

  async interrupt(): Promise<void> {
    this.adapter.interrupt();
  }

  async respond(providerRequestId: string, decision: PermissionDecision): Promise<void> {
    this.adapter.respondToPermission(providerRequestId, decision);
  }

  async configure(o: { model?: string; effort?: string; permissionMode?: string }): Promise<boolean> {
    if (o.model) this.adapter.setModel?.(o.model);
    if (o.effort) this.adapter.setEffort?.(o.effort);
    if (o.permissionMode) this.adapter.setPermissionMode?.(o.permissionMode);
    return true;
  }

  async release(): Promise<void> {
    this.forceClose();
    await Promise.race([this.done, new Promise((r) => setTimeout(r, 10_000).unref?.())]);
  }

  forceClose(): void {
    if (!this.started) {
      // Nothing was ever spawned.
      if (!this.closed) {
        this.closed = true;
        this.events.push({ t: "exit" });
        this.events.close();
        this.resolveDone();
      }
      return;
    }
    if (this.adapter.close) this.adapter.close();
    else this.adapter.interrupt();
  }

  exited(): Promise<void> {
    return this.done;
  }
}

/** The same runtime, with each event it emits seen by `tap` first (native runtimes feed the legacy projection). */
export function tapEvents(runtime: ProviderRuntime, tap: (e: ProviderEvent) => void): ProviderRuntime {
  const source = runtime.events;
  const events: AsyncIterable<ProviderEvent> = {
    async *[Symbol.asyncIterator]() {
      for await (const e of source) {
        try {
          tap(e);
        } catch (err) {
          logWarn("agents", "event tap failed", err);
        }
        yield e;
      }
    },
  };
  return new Proxy(runtime, {
    get(target, prop, receiver) {
      if (prop === "events") return events;
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/** Today's adapters take attachments as `[Attached image|file: <path>]` lines (and inline text) in the prompt. */
export function withAttachments(turn: Pick<DispatchTurn, "text" | "attachments">): string {
  const lines: string[] = [];
  for (const a of turn.attachments ?? []) {
    if (a.kind === "text" && a.text) lines.push(`\n\n${a.name ? `${a.name}:\n` : ""}${a.text}`);
    else if (a.path) lines.push(`\n[Attached ${a.kind === "image" ? "image" : "file"}: ${a.path}]`);
  }
  return lines.length ? turn.text + lines.join("") : turn.text;
}

// ── the registry (§7.4) ───────────────────────────────────────────────────────────────────────────────────────────

export interface RegistryHooks {
  /** Synchronous detection right before a spawn (§7.3 "always synchronously inside acquire"). */
  check(threadId: string): Promise<Observation>;
  /** Every event a runtime emits. */
  onEvent(threadId: string, sessionId: string, ev: ProviderEvent): void;
  /** The runtime came up / its process exited. */
  onState(threadId: string, sessionId: string, state: "ready" | "exited", info: { pid?: number; reason?: string }): void;
}

interface Entry {
  runtime: ProviderRuntime;
  pumped?: Promise<void>;
  sessionId: string;
  key: string;
  idle?: ReturnType<typeof setTimeout>;
  releasing?: boolean;
  discarded?: boolean;
}

export const nativeKey = (t: Pick<ThreadRow, "threadId" | "provider">, ref?: NativeRef): string =>
  ref?.nativeId ? `${ref.host}:${t.provider}:${ref.nativeId}` : `thread:${t.threadId}`;

/** D10: idle provider processes close after a while (they otherwise block or race an external CLI). */
export function idleTtlMs(provider: string): number {
  const env = Number(process.env.MELON_AGENT_IDLE_TTL_MS);
  if (Number.isFinite(env) && env > 0) return env;
  return provider === "codex" ? 5 * 60_000 : 15 * 60_000;
}

export class RuntimeRegistry {
  private live = new Map<string, Entry>();
  private retiring = new Map<string, Promise<void>>();
  private inflight = new Map<string, Promise<ProviderRuntime>>();
  /** How many processes were spawned (tests assert "no second spawn"). */
  spawns = 0;

  constructor(
    private store: ThreadStore,
    private factory: RuntimeFactory,
    private hooks: RegistryHooks,
  ) {}

  get(threadId: string): ProviderRuntime | undefined {
    return this.live.get(threadId)?.runtime;
  }
  has(threadId: string): boolean {
    return this.live.has(threadId);
  }
  /** Pids of Melon's own provider processes (never external holders). */
  ownPids(): Set<number> {
    const out = new Set<number>();
    for (const e of this.live.values()) {
      const p = e.runtime.pid();
      if (p) out.add(p);
    }
    return out;
  }
  liveThreads(): string[] {
    return [...this.live.keys()];
  }

  /** Threads whose live agent process still has background work (commands, subagents) running: stopping that process
   *  (an update, a restart) would stop that work too, and with it the agent's reply to it. */
  withBackgroundWork(): string[] {
    return [...this.live.entries()].filter(([, e]) => !e.releasing && e.runtime.hasBackgroundWork?.()).map(([id]) => id);
  }

  /** The only way to a runtime. Single-flight per native key. */
  acquire(threadId: string, purpose: string): Promise<ProviderRuntime> {
    const thread = this.store.getThread(threadId);
    if (!thread) return Promise.reject(new RpcError("not_found", "That session is no longer available."));
    const ref = this.store.getRef(threadId);
    const key = nativeKey(thread, ref);
    const hit = this.live.get(threadId);
    if (hit && !hit.releasing) {
      // 1. A live Melon runtime: attach. Never spawn.
      this.disarmIdle(hit);
      return Promise.resolve(hit.runtime);
    }
    let p = this.inflight.get(key);
    if (!p) {
      p = this.acquireSlow(thread, ref, key, purpose).finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    return p;
  }

  private async acquireSlow(thread: ThreadRow, ref: NativeRef | undefined, key: string, purpose: string): Promise<ProviderRuntime> {
    // 2. A Melon runtime retiring (release, TTL): wait for it to exit, at most 10 s.
    const prev = this.retiring.get(key) ?? this.retiring.get(`thread:${thread.threadId}`);
    if (prev) {
      const gone = await Promise.race([prev.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 10_000).unref?.())]);
      if (!gone) throw new RpcError("busy", "The previous agent process is still closing. Try again in a moment.");
    }
    const again = this.live.get(thread.threadId);
    if (again && !again.releasing) return again.runtime;
    // 3. Check the session. Another app having it open doesn't stop Melon (T3): Claude resumes from its file, and
    //    Codex's own writer lock refuses a second client (native_session_busy from the runtime).
    const obs = await this.hooks.check(thread.threadId);
    // 4. Can't be resumed.
    if (obs.state === "unavailable") throw new RpcError("unavailable", obs.reasonText ?? "This session can't be resumed.", { reason: obs.reason });
    const t = this.store.getThread(thread.threadId) ?? thread;
    const r = this.store.getRef(thread.threadId) ?? ref;
    // 5. Spawn.
    const spec = spawnSpec(t, r, purpose);
    const runtime = await this.factory(spec);
    this.spawns++;
    const sessionId = `ps_${randomUUID()}`;
    const entry: Entry = { runtime, sessionId, key };
    this.live.set(thread.threadId, entry);
    this.store.putProviderSession({ sessionId, threadId: thread.threadId, provider: t.provider, status: "ready", startedAt: Date.now(), payload: { purpose, mode: spec.mode } });
    entry.pumped = this.pump(thread.threadId, entry);
    this.hooks.onState(thread.threadId, sessionId, "ready", {});
    this.armIdle(thread.threadId, entry);
    logDebug("agents", `runtime ${sessionId} for ${thread.threadId} (${spec.mode}, ${purpose})`);
    return runtime;
  }

  private async pump(threadId: string, entry: Entry): Promise<void> {
    let pidRecorded = false;
    try {
      for await (const ev of entry.runtime.events) {
        if (!pidRecorded) {
          const pid = entry.runtime.pid();
          if (pid) {
            pidRecorded = true;
            this.store.putProviderSession({ sessionId: entry.sessionId, threadId, provider: entry.runtime.provider, pid, status: "busy", startedAt: Date.now() });
          }
        }
        if (ev.t === "turn.started") this.disarmIdle(entry);
        if (ev.t === "turn.settled") this.armIdle(threadId, entry);
        if (ev.t === "exit") break;
        if (entry.discarded) continue;
        this.hooks.onEvent(threadId, entry.sessionId, ev);
        // A refused sign-in stays refused in that process: it keeps the login it started with. Closed, the next message
        // starts one that reads the new login.
        if (ev.t === "turn.settled" && (ev.failure?.kind === "auth_expired" || ev.failure?.kind === "signed_out") && !entry.runtime.hasBackgroundWork?.())
          void this.release(threadId);
      }
    } catch (e) {
      logWarn("agents", `runtime ${entry.sessionId} stream failed`, e);
    }
    this.disarmIdle(entry);
    if (this.live.get(threadId) === entry) this.live.delete(threadId);
    this.retiring.delete(entry.key);
    if (this.disposed) return;
    try {
      this.store.putProviderSession({ sessionId: entry.sessionId, threadId, provider: entry.runtime.provider, status: "exited", startedAt: Date.now(), exitedAt: Date.now() });
      this.hooks.onState(threadId, entry.sessionId, "exited", { reason: entry.releasing ? "released" : undefined });
    } catch (e) {
      logWarn("agents", `runtime ${entry.sessionId} exit not recorded`, e);
    }
  }

  /** Close the thread's runtime and wait for it to exit (release, Space removed, second writer, TTL). */
  async release(threadId: string): Promise<void> {
    const e = this.live.get(threadId);
    if (!e) return;
    e.releasing = true;
    this.disarmIdle(e);
    const gone = e.runtime.release();
    this.retiring.set(e.key, gone.then(() => e.runtime.exited()));
    await gone;
  }

  /** `discard`: nothing more it says is heard (its turn is not the thread's, so its end must not end another one). */
  forceClose(threadId: string, o: { discard?: boolean } = {}): void {
    const e = this.live.get(threadId);
    if (!e) return;
    e.releasing = true;
    if (o.discard) e.discarded = true;
    this.retiring.set(e.key, e.runtime.exited());
    e.runtime.forceClose();
  }

  private armIdle(threadId: string, e: Entry): void {
    this.disarmIdle(e);
    e.idle = setTimeout(() => {
      const t = this.store.getThread(threadId);
      if (t?.activeTurnId || this.live.get(threadId) !== e) return;
      if (e.runtime.hasBackgroundWork?.()) return this.armIdle(threadId, e);
      logDebug("agents", `closing idle runtime of ${threadId}`);
      void this.release(threadId);
    }, idleTtlMs(e.runtime.provider));
    e.idle.unref?.();
  }
  private disarmIdle(e: Entry): void {
    if (e.idle) clearTimeout(e.idle);
    e.idle = undefined;
  }

  private disposed = false;

  /** Close every process; nothing more is recorded (a shutdown, not a turn end). */
  async dispose(): Promise<void> {
    this.disposed = true;
    const entries = [...this.live.values()];
    await Promise.all([...this.live.keys()].map((id) => this.release(id).catch(() => {})));
    await Promise.all(entries.map((e) => e.pumped?.catch(() => {})));
  }
}

/** How a runtime starts for this thread now. */
export function spawnSpec(t: ThreadRow, ref: NativeRef | undefined, purpose: string): SpawnSpec {
  const fork = t.internal?.forkFrom;
  const resumeInterrupted = !!t.internal?.resumeInterrupted;
  if (fork && (!ref || ref.strength !== "strong"))
    return { thread: t, mode: "fork", resumeId: fork.nativeId, ...(fork.atNativeId ? { atNativeId: fork.atNativeId } : {}), ...(ref?.nativeId ? { chosenId: ref.nativeId } : {}), purpose };
  if (ref?.nativeId && ref.strength === "strong") return { thread: t, ref, mode: "resume", resumeId: ref.nativeId, resumeInterrupted, purpose };
  return { thread: t, ...(ref ? { ref } : {}), mode: "start", ...(ref?.nativeId ? { chosenId: ref.nativeId } : {}), purpose };
}
