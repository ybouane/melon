/**
 * The native Claude runtime (docs/AGENT-SESSIONS.md §10.4, WP2): one long-lived `query()` per native session in
 * streaming-input mode, driven by the Core's RuntimeRegistry (it implements the Core's `ProviderRuntime` shape).
 *
 *  - A turn is an offered `SDKUserMessage` whose `uuid` is the turn's prompt uuid. It is also the provider turn id
 *    (Claude has none): `turn.started` comes when Claude Code takes the prompt (its `command_lifecycle` "started", an
 *    echo of the uuid, or its first frame for it), `turn.settled` with its `result`.
 *  - A steer is an offer with `priority: "next"` (steer.ts); delivered vs unread is confirmed, and a steer Claude never
 *    read is withdrawn at the `Stop` hook / the result and becomes the next turn.
 *  - New threads get the `sessionId` Melon chose; resume / fork (`forkSession`, `resumeSessionAt`) as the spec says.
 *  - The Claude Code process is spawned here (`spawnClaudeCodeProcess`), so Melon knows its pid and never counts it
 *    as an external holder of the session.
 *  - Bash output streams live from Claude's task output files (taskOutputTail.ts); subagents and background tasks
 *    report progress (`agentProgressSummaries`); hooks become rows (`includeHookEvents`).
 *  - `MELON_RECORD_AGENT=1` (the `recordPath` option) writes every raw SDK message in and out, for fixtures.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream, mkdirSync, readFileSync, statSync, type WriteStream } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import type { AgentFailure, AgentImage, AgentQuestion, ContextUsage, PermissionDecision, ProviderEvent, TurnAttachment } from "@melon/types";
import { claudePlanLimits, localWhere } from "../claude.js";
import { findClaudeBinary, withClaudeToken } from "../detect.js";
import { failureMessage } from "../failure.js";
import { resolveModel } from "../models.js";
import { redactSecrets } from "../redact.js";
import { AsyncQueue, imageMime } from "../util.js";
import { ClaudeMapper, claudeContextWindow, claudeEchoedUuids, claudePromptLifecycle, claudeResultUsage } from "./map.js";
import { SteerTracker } from "./steer.js";
import { claudeTaskOutputRoot, readTail, tailTaskOutput, type TaskOutputTail } from "./taskOutputTail.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Msg = Record<string, any>;

/** The turn the Core hands over (the Core's `DispatchTurn`). */
export interface ClaudeDispatch {
  turnId: string;
  text: string;
  attachments?: TurnAttachment[];
  promptUuid: string;
  compact?: boolean;
}

/** The SDK surface the runtime uses (tests pass a scripted one). */
export interface ClaudeSdk {
  query(o: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> }): ClaudeQuery;
}
export interface ClaudeQuery extends AsyncIterable<Msg> {
  interrupt(o?: { cancelQueued?: boolean }): Promise<unknown>;
  setModel?(m?: string): Promise<void>;
  setPermissionMode?(m: string): Promise<void>;
  applyFlagSettings?(s: Record<string, unknown>): Promise<void>;
  getContextUsage?(o?: { detail?: "summary" | "full" }): Promise<Msg>;
  stopTask?(taskId: string): Promise<void>;
  cancelAsyncMessage?(uuid: string): Promise<boolean>;
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?(): Promise<unknown>;
  close?(): void;
}

export interface ClaudeRuntimeOptions {
  cwd: string;
  /** The UI model id (resolved to Claude's own model arg). */
  model?: string;
  permissionMode?: string;
  effort?: string;
  /** The Thinking toggle (default on, summarized). */
  thinking?: boolean;
  /** Extra environment (stored secrets etc.) on top of the Core's. */
  env?: Record<string, string>;
  mode: "start" | "resume" | "fork";
  /** resume: the session; fork: the source session. */
  resumeId?: string;
  /** The session id Melon chose (new threads, forks). */
  sessionId?: string;
  /** fork: up to and including this record. */
  resumeSessionAt?: string;
  /** The last turn was cut off: Claude Code re-runs it on resume. */
  resumeInterrupted?: boolean;
  /** Claude Code binary (default: what detection finds, never the SDK's bundled one). */
  binary?: string;
  /** Write raw SDK messages here (jsonl). */
  recordPath?: string;
  /** Move a tool-result image out of the event (a file beside the thread). */
  storeImage?(img: { mime: string; data: string }): AgentImage;
  /** Context given to every subagent at start (the `SubagentStart` hook). */
  subagentContext?: string;
  /** More SDK options (MCP servers, …), merged last. A function is called for each `query()` (an in-process MCP
   *  server can only be connected once, so each query gets a fresh one). */
  extraOptions?: Record<string, unknown> | (() => Record<string, unknown>);
  /** The folder isn't trusted and its own files can run programs: leave the project's settings out. */
  userSettingsOnly?: boolean;
  /** Tests: the SDK module. */
  sdk?: ClaudeSdk | (() => Promise<ClaudeSdk>);
  /** How long Claude Code may stay silent after a prompt (default MELON_AGENT_START_TIMEOUT_MS or 90 s). */
  startTimeoutMs?: number;
  /** How long a turn end waits for a steer Claude took but hasn't answered yet (default 20 s). */
  steerHoldMs?: number;
}

interface ActiveTurn {
  turnId: string;
  promptUuid: string;
  compact: boolean;
  started: boolean;
  /** Claude took this turn's own prompt (its lifecycle "started", or its uuid echoed). Before that, a result is for
   *  something Claude ran first: a background task's notification it had queued while idle. */
  promptTaken?: boolean;
  interrupted: boolean;
  /** Claude Code's own turn (it went on after a background task finished), not one Melon sent. */
  own?: boolean;
  /** A completed result held while Claude still answers a steer or a background agent works. */
  held?: Msg;
  holdTimer?: ReturnType<typeof setTimeout>;
}

const SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function startTimeout(o: ClaudeRuntimeOptions): number {
  return o.startTimeoutMs ?? (Number(process.env.MELON_AGENT_START_TIMEOUT_MS) || 90_000);
}

/** Errors the Core reads `code` from (RpcError-shaped, without depending on the RPC package). */
function codedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

export class ClaudeRuntime {
  readonly provider = "claude";
  readonly events = new AsyncQueue<ProviderEvent>();
  private input = new AsyncQueue<unknown>();
  private abort = new AbortController();
  private query: ClaudeQuery | null = null;
  private mapper: ClaudeMapper;
  private steers = new SteerTracker();
  private turn: ActiveTurn | null = null;
  private started = false;
  private closed = false;
  private releasing = false;
  private childPid: number | undefined;
  private childGone: Promise<void> | null = null;
  private loopDone!: () => void;
  private loopEnded = new Promise<void>((r) => (this.loopDone = r));
  private done: Promise<void>;
  private resolveDone!: () => void;
  private stderrTail = "";
  private where = localWhere();
  private perms = new Map<string, (d: PermissionDecision | null) => void>();
  private tails = new Map<string, TaskOutputTail>();
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  private planAskedAt = 0;
  private record: WriteStream | null = null;
  private sessionId: string | undefined;
  private outputRoot: string | undefined;

  constructor(private o: ClaudeRuntimeOptions) {
    this.done = new Promise((r) => (this.resolveDone = r));
    this.mapper = new ClaudeMapper({
      where: this.where,
      ...(o.storeImage ? { storeImage: o.storeImage } : {}),
      redact: (s) => this.redact(s),
    });
    this.mapper.onBashTask = (t) => this.tailBash(t);
    this.mapper.onTaskEnd = (id, file) => void this.endTail(id, file);
    this.outputRoot = claudeTaskOutputRoot({ ...process.env, ...(o.env ?? {}) }, o.cwd);
    if (o.recordPath) {
      try {
        mkdirSync(dirname(o.recordPath), { recursive: true });
        this.record = createWriteStream(o.recordPath, { flags: "a" });
        this.record.on("error", () => (this.record = null));
      } catch {
        this.record = null;
      }
    }
  }

  pid(): number | undefined {
    return this.childPid;
  }

  /** The last background list sent (so only a change is sent). */
  private backgroundSig = "[]";
  /** Tell the thread what background work still runs, whenever that changes (the "Waiting on …" line, the badges). */
  private emitBackground(): void {
    const tasks = this.mapper.backgroundList();
    const sig = JSON.stringify(tasks);
    if (sig === this.backgroundSig) return;
    this.backgroundSig = sig;
    this.emit({ t: "background", tasks });
  }

  /** Background work still running (the idle TTL waits for it). */
  hasBackgroundWork(): boolean {
    return this.mapper.backgroundTasks().ids.length > 0;
  }

  private redact(s: string): string {
    const values = Object.values(this.o.env ?? {}).filter((v) => typeof v === "string" && v.length >= 8);
    return values.length ? redactSecrets(s, values) : s;
  }

  private emit(e: ProviderEvent): void {
    if (!this.closed) this.events.push(e);
  }
  private emitAll(es: ProviderEvent[]): void {
    for (const e of es) this.emit(e);
  }
  private rec(dir: "in" | "out" | "hook", m: unknown): void {
    if (!this.record) return;
    try {
      this.record.write(JSON.stringify({ dir, at: Date.now(), m }) + "\n");
    } catch {
      /* recording is best-effort */
    }
  }

  // ── turns ─────────────────────────────────────────────────────────────────────────────────────────────────────

  dispatch(turn: ClaudeDispatch): void {
    if (this.closed || this.releasing) throw codedError("unavailable", "This Claude session is closing. Send again in a moment.");
    if (this.turn && !this.turn.own) throw codedError("busy", "A turn is already running in this Claude session.");
    // Claude's own turn (a background task's follow-up) is still going: it ends here for Melon, whose turn takes over;
    // Claude answers this prompt after it.
    if (this.turn?.own) this.settle({ t: "turn.settled", outcome: "completed" });
    this.turn = { turnId: turn.turnId, promptUuid: turn.promptUuid, compact: !!turn.compact, started: false, interrupted: false };
    this.mapper.beginTurn(turn.turnId);
    this.steers.clear();
    const msg = this.userMessage(turn.compact ? "/compact" : turn.text, turn.compact ? undefined : turn.attachments, turn.promptUuid);
    this.offer(msg);
    this.emit({ t: "live", phase: "starting" });
    // Compaction can run a while before Claude Code says anything: it isn't watched like a message.
    if (!turn.compact) this.armWatchdog();
    if (!this.started) {
      this.started = true;
      void this.run();
    }
  }

  private offer(msg: unknown): void {
    this.rec("in", msg);
    this.input.push(msg);
  }

  /** A user message: attached images as image blocks ahead of the text, text attachments inline, files by path. */
  private userMessage(text: string, attachments: TurnAttachment[] | undefined, uuid: string, priority?: "next"): Msg {
    const extra: string[] = [];
    const images: Array<{ mime: string; data: string }> = [];
    for (const a of attachments ?? []) {
      if (a.kind === "text" && a.text) extra.push(`\n\n${a.name ? `${a.name}:\n` : ""}${a.text}`);
      else if (a.path) {
        const path = isAbsolute(a.path) ? a.path : resolve(this.o.cwd, a.path);
        const mime = a.kind === "image" ? (a.mime ?? imageMime(path)) : undefined;
        let data: string | undefined;
        if (mime)
          try {
            if (statSync(path).size <= 10 * 1024 * 1024) data = readFileSync(path).toString("base64");
          } catch {
            /* unreadable: the path line below still points at it */
          }
        if (mime && data) images.push({ mime, data });
        extra.push(`\n[Attached ${a.kind === "image" ? "image" : "file"}: ${a.path}]`);
      }
    }
    const full = extra.length ? text + extra.join("") : text;
    const content = images.length
      ? [...images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.mime, data: i.data } })), { type: "text", text: full }]
      : full;
    return { type: "user", message: { role: "user", content }, parent_tool_use_id: null, uuid, ...(priority ? { priority } : {}) };
  }

  async steer(text: string, uuid: string, _providerTurnId?: string): Promise<void> {
    const t = this.turn;
    if (!t || this.closed || this.releasing || t.held) throw codedError("conflict", "The turn ended before the message could be added.");
    this.steers.add(uuid, text);
    this.offer(this.userMessage(text, undefined, uuid, "next"));
  }

  async interrupt(_providerTurnId?: string): Promise<void> {
    const t = this.turn;
    if (!t) return;
    t.interrupted = true;
    const q = this.query;
    if (!q) {
      // Nothing was spawned yet: there's nothing to stop.
      this.settle({ t: "turn.settled", providerTurnId: t.promptUuid, outcome: "interrupted" });
      return;
    }
    // Claude already answered; the turn only waited (a background agent, a steer): it ends now, before the stops below
    // can wake Claude into another native turn.
    if (t.held) this.settle({ t: "turn.settled", providerTurnId: t.promptUuid, outcome: "interrupted" });
    // Background subagents and commands (perTaskStopAffordance spares them from the interrupt itself).
    for (const id of this.mapper.runningTaskIds()) await q.stopTask?.(id).catch(() => {});
    // cancelQueued: nothing Melon offered (a steer still queued) runs after the Stop.
    await q.interrupt({ cancelQueued: true }).catch(() => {});
  }

  async respond(providerRequestId: string, decision: PermissionDecision): Promise<void> {
    const r = this.perms.get(providerRequestId);
    if (!r) throw new Error("That request is no longer open.");
    r(decision);
  }

  async configure(c: { model?: string; effort?: string; permissionMode?: string }): Promise<boolean> {
    const q = this.query;
    if (!q) {
      // Applied when the process starts.
      if (c.model) this.o.model = c.model;
      if (c.effort) this.o.effort = c.effort;
      if (c.permissionMode) this.o.permissionMode = c.permissionMode;
      return true;
    }
    if (c.model) await q.setModel?.(resolveModel(c.model).modelArg || undefined).catch(() => {});
    if (c.effort) await q.applyFlagSettings?.({ effortLevel: c.effort }).catch(() => {});
    if (c.permissionMode) await q.setPermissionMode?.(c.permissionMode).catch(() => {});
    return true;
  }

  async contextUsage(): Promise<ContextUsage | undefined> {
    const r = await this.query?.getContextUsage?.().catch(() => undefined);
    return r ? toContextUsage(r) : undefined;
  }

  async stopTask(taskId: string): Promise<void> {
    if (!this.query?.stopTask) throw new Error("This Claude session isn't running.");
    await this.query.stopTask(taskId);
  }

  async release(): Promise<void> {
    this.releasing = true;
    this.close();
    await Promise.race([this.done, new Promise((r) => setTimeout(r, 10_000).unref?.())]);
  }

  forceClose(): void {
    this.releasing = true;
    this.close();
  }

  exited(): Promise<void> {
    return this.done;
  }

  private close(): void {
    this.disarmWatchdog();
    this.input.close();
    for (const r of this.perms.values()) r(null);
    this.perms.clear();
    if (!this.started) {
      this.finish();
      return;
    }
    try {
      this.query?.close?.();
    } catch {
      /* already gone */
    }
    this.abort.abort();
  }

  // ── the query ─────────────────────────────────────────────────────────────────────────────────────────────────

  private async sdk(): Promise<ClaudeSdk> {
    const s = this.o.sdk;
    if (typeof s === "function") return s();
    if (s) return s;
    return (await import("@anthropic-ai/claude-agent-sdk")) as unknown as ClaudeSdk;
  }

  private async options(): Promise<Record<string, unknown>> {
    const o = this.o;
    const binary = o.binary ?? (o.sdk ? undefined : await findClaudeBinary());
    const permissionMode = o.permissionMode ?? "auto";
    const modelArg = o.model ? resolveModel(o.model).modelArg : undefined;
    const effort = ["low", "medium", "high", "xhigh", "max"].includes(o.effort ?? "") ? o.effort : "high";
    let env: Record<string, string | undefined> = { ...process.env, ...(o.env ?? {}) };
    if (!o.sdk) env = await withClaudeToken(env);
    if (o.mode === "resume" && o.resumeInterrupted) {
      env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN = "1";
      env.CLAUDE_CODE_RESUME_REASON = "user_resume";
    }
    const options: Record<string, unknown> = {
      ...(modelArg ? { model: modelArg } : {}),
      cwd: o.cwd,
      includePartialMessages: true,
      abortController: this.abort,
      permissionMode,
      ...(permissionMode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
      // Behave like the CLI in this folder: the user's/project's CLAUDE.md, skills, hooks and settings apply.
      settingSources: o.userSettingsOnly ? ["user"] : ["user", "project", "local"],
      systemPrompt: { type: "preset", preset: "claude_code" },
      // This host renders AskUserQuestion inline.
      toolConfig: { askUserQuestion: { previewFormat: "markdown" } },
      effort,
      thinking: o.thinking === false ? { type: "disabled" } : { type: "adaptive", display: "summarized" },
      // Beyond T3 (§10.4): hook rows and subagent progress summaries. Melon renders a Stop per task row.
      includeHookEvents: true,
      agentProgressSummaries: true,
      perTaskStopAffordance: true,
      env,
      hooks: {
        Stop: [{ hooks: [(input: unknown) => this.onStopHook(input)] }],
        SubagentStart: [{ hooks: [(input: unknown) => this.onSubagentStart(input)] }],
      },
      canUseTool: (name: string, input: Record<string, unknown>, info: Msg) => this.canUseTool(name, input, info),
      stderr: (d: string) => {
        this.stderrTail = (this.stderrTail + d).slice(-2000);
      },
      // Spawned here (as the SDK would) so Melon knows the pid (§7.3).
      spawnClaudeCodeProcess: (s: { command: string; args: string[]; cwd?: string; env: Record<string, string | undefined>; signal?: AbortSignal }) => {
        const child = spawn(s.command, s.args, { cwd: s.cwd, env: s.env as NodeJS.ProcessEnv, ...(s.signal ? { signal: s.signal } : {}), stdio: ["pipe", "pipe", "pipe"] });
        this.childPid = child.pid;
        this.childGone = new Promise<void>((r) => child.once("exit", () => r()));
        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (d: string) => {
          this.stderrTail = (this.stderrTail + d).slice(-2000);
        });
        child.on("error", () => {});
        return child;
      },
      ...(binary ? { pathToClaudeCodeExecutable: binary } : {}),
    };
    const chosen = o.sessionId && SESSION_UUID.test(o.sessionId) ? o.sessionId : undefined;
    if (o.mode === "resume" && o.resumeId) options.resume = o.resumeId;
    else if (o.mode === "fork" && o.resumeId) {
      options.resume = o.resumeId;
      options.forkSession = true;
      if (o.resumeSessionAt) options.resumeSessionAt = o.resumeSessionAt;
      if (chosen) options.sessionId = chosen;
    } else if (chosen) options.sessionId = chosen;
    const extra = typeof o.extraOptions === "function" ? o.extraOptions() : o.extraOptions;
    return { ...options, ...(extra ?? {}) };
  }

  private async run(): Promise<void> {
    let failed: { message: string; failure?: AgentFailure } | null = null;
    try {
      const mod = await this.sdk();
      const options = await this.options();
      if (this.closed || this.releasing) return;
      const q = mod.query({ prompt: this.input, options });
      this.query = q;
      for await (const raw of q) {
        this.rec("out", raw);
        this.disarmWatchdog();
        if (this.abort.signal.aborted && this.releasing) break;
        await this.onMessage(raw as Msg);
      }
    } catch (err) {
      if (!this.releasing) {
        const why = [String((err as Error)?.message ?? err), this.stderrTail.trim().split("\n").pop() ?? ""].filter((x, i, a) => x && a.indexOf(x) === i).join(" — ");
        const m = failureMessage(this.redact(why), "Claude Code", this.where);
        failed = { message: m.failure ? m.text : this.redact(`Claude (Agent SDK) failed: ${why}`), ...(m.failure ? { failure: m.failure } : {}) };
      }
    } finally {
      this.disarmWatchdog();
      const t = this.turn;
      if (t && !this.closed) {
        if (t.held && !t.interrupted && !failed) this.settleResult(t, t.held);
        else if (t.interrupted || this.releasing) this.settle({ t: "turn.settled", providerTurnId: t.promptUuid, outcome: "interrupted" });
        else {
          const tail = this.stderrTail.trim().split("\n").filter(Boolean).slice(-3).join(" — ");
          const said = failed ?? (tail ? toFailure(failureMessage(this.redact(tail), "Claude Code", this.where)) : null);
          this.settle({
            t: "turn.settled",
            providerTurnId: t.promptUuid,
            outcome: "failed",
            message: said?.message ?? `Claude Code stopped ${this.where} before the turn finished.`,
            ...(said?.failure ? { failure: said.failure } : {}),
          });
        }
      }
      this.loopDone();
      await Promise.race([this.childGone ?? Promise.resolve(), new Promise((r) => setTimeout(r, 10_000).unref?.())]);
      this.finish();
    }
  }

  private finish(): void {
    if (this.closed) return;
    for (const t of this.tails.values()) void t.stop();
    this.tails.clear();
    this.events.push({ t: "exit" });
    this.closed = true;
    this.events.close();
    this.record?.end();
    this.record = null;
    this.resolveDone();
  }

  /** This Claude Code says when it takes a prompt (command_lifecycle frames). */
  private lifecycleSeen = false;

  private async onMessage(m: Msg): Promise<void> {
    if (typeof m.session_id === "string" && m.session_id) this.sessionId = m.session_id;
    let t = this.turn;
    // Steers: delivered (echoed / started) or dropped by Claude.
    const s = this.steers.observe(m);
    for (const u of s.delivered) this.emit({ t: "steer.delivered", promptUuid: u });
    for (const u of s.unread) this.emit({ t: "steer.unread", promptUuid: u });
    const lc = claudePromptLifecycle(m);
    // Claude Code started something by itself with no turn of Melon's open (a background task's notification): a turn
    // of its own, so its answer shows and its result ends it.
    if (!t && ((lc && lc.state === "started") || m.type === "assistant" || m.type === "stream_event")) t = this.openOwnTurn(lc?.uuid);
    if (lc) {
      this.lifecycleSeen = true;
      if (t && lc.uuid === t.promptUuid && (lc.state === "started" || lc.state === "completed")) t.promptTaken = true;
      if (t && !t.started && lc.uuid === t.promptUuid && lc.state === "started") this.markStarted(t);
      // Claude dropped the last steer a held turn waited for: the turn ends with its held result.
      if (t?.held && !this.steers.size && s.unread.length && !this.waitingOnAgents()) this.settleResult(t, t.held);
      return;
    }
    if (t && !t.started && m.type !== "rate_limit_event" && m.type !== "auth_status") this.markStarted(t);
    // A frame of the next native turn while a held result waited: that turn belongs to this Melon turn.
    if (t?.held && m.type !== "result" && (m.type === "assistant" || m.type === "stream_event" || (m.type === "system" && m.subtype === "init"))) this.unhold(t);
    this.emitAll(this.mapper.map(m));
    this.emitBackground();
    if (m.type === "system" && m.subtype === "init") this.readPlanUsage();
    if (m.type === "result") await this.onResult(m);
    // The background agent a held turn waited for is done: Claude answers it next; if it doesn't, the turn ends.
    if (t && this.turn === t && t.held && !t.holdTimer && !this.waitingOnAgents()) this.hold(t, t.held, "Finishing…");
  }

  /** A turn Claude Code started by itself (see onMessage). Its prompt is Claude's own, so any result is its end. */
  private openOwnTurn(uuid: string | undefined): ActiveTurn {
    const t: ActiveTurn = { turnId: `tu_${randomUUID()}`, promptUuid: uuid ?? randomUUID(), compact: false, started: true, promptTaken: true, interrupted: false, own: true };
    this.turn = t;
    this.mapper.beginTurn(t.turnId);
    this.steers.clear();
    this.emit({ t: "turn.own", turnId: t.turnId, providerTurnId: t.promptUuid });
    this.emit({ t: "live", phase: "thinking" });
    return t;
  }

  private markStarted(t: ActiveTurn): void {
    t.started = true;
    this.emit({ t: "turn.started", providerTurnId: t.promptUuid, promptUuid: t.promptUuid });
  }

  private waitingOnAgents(): boolean {
    return this.mapper.backgroundTasks().agents > 0;
  }

  private async onResult(m: Msg): Promise<void> {
    this.readPlanUsage();
    const t = this.turn;
    if (!t) return; // a turn Claude Code started on its own (a background task's notification) with no Melon turn open
    const echoed = claudeEchoedUuids(m);
    if (echoed.includes(t.promptUuid)) t.promptTaken = true;
    // A result naming no prompt is this turn's only once Claude has taken its prompt (where Claude says so): one that
    // comes first ends what Claude ran before it (an idle session's queued task notification), and the answer follows.
    const unnamedOurs = !this.lifecycleSeen || !!t.promptTaken || !!t.own;
    const ours =
      (!echoed.length && unnamedOurs) || echoed.includes(t.promptUuid) || echoed.some((u) => this.steers.all.has(u)) || !!t.held || this.waitingOnAgents();
    if (!ours) return;
    this.mapper.contextWindow = claudeContextWindow(m) ?? this.mapper.contextWindow;
    if (t.interrupted) {
      this.settleResult(t, m);
      return;
    }
    const failed = (m.subtype && m.subtype !== "success") || m.is_error === true;
    if (!failed) {
      // Steers Claude hasn't read: withdraw them (the Core sends them as the next turn). One it already took runs as
      // Claude's next native turn, which belongs to this one: hold the end until that reports.
      if (this.steers.size) {
        const unread = await this.steers.withdraw(this.query?.cancelAsyncMessage ? (u) => this.query!.cancelAsyncMessage!(u) : undefined);
        for (const u of unread) this.emit({ t: "steer.unread", promptUuid: u });
        if (this.steers.size && this.turn === t) {
          this.hold(t, m, "Reading your message…");
          return;
        }
      }
      // A background subagent is still working: Claude answers when it reports, in this turn.
      const bg = this.mapper.backgroundTasks();
      if (bg.agents > 0) {
        this.hold(t, m, bg.agents === 1 ? "Waiting for a background agent…" : `Waiting for ${bg.agents} background agents…`, false);
        return;
      }
    }
    if (this.turn === t) this.settleResult(t, m);
  }

  /** Keep the turn open past a completed result (a steer Claude took, a background agent). */
  private hold(t: ActiveTurn, m: Msg, hint: string, guard = true): void {
    if (t.held !== m) this.emit({ t: "usage", usage: claudeResultUsage(m), context: this.context() });
    t.held = m;
    this.emit({ t: "live", phase: "tool", hint });
    if (t.holdTimer) clearTimeout(t.holdTimer);
    if (!guard) return;
    t.holdTimer = setTimeout(() => {
      if (this.turn === t && t.held) this.settleResult(t, t.held);
    }, this.o.steerHoldMs ?? 20_000);
    t.holdTimer.unref?.();
  }
  private unhold(t: ActiveTurn): void {
    if (t.holdTimer) clearTimeout(t.holdTimer);
    t.holdTimer = undefined;
    t.held = undefined;
  }

  private context(): ContextUsage | undefined {
    if (!this.mapper.contextTokens) return undefined;
    return { tokens: this.mapper.contextTokens, ...(this.mapper.contextWindow ? { window: this.mapper.contextWindow } : {}) };
  }

  /** End the turn from a result. */
  private settleResult(t: ActiveTurn, m: Msg): void {
    const usage = claudeResultUsage(m);
    const failed = (m.subtype && m.subtype !== "success") || m.is_error === true;
    let outcome: "completed" | "interrupted" | "failed" = t.interrupted ? "interrupted" : failed ? "failed" : "completed";
    let said: { message: string; failure?: AgentFailure } | null = null;
    if (outcome === "failed") {
      said = this.mapper.lastFailure;
      if (!said) {
        const why = (m.errors as string[] | undefined)?.join("\n") || (m.subtype === "error_max_turns" ? "The agent hit its turn limit." : m.result) || "The turn failed.";
        said = toFailure(failureMessage(this.redact(String(why)), "Claude Code", this.where, { status: m.api_error_status, resetsAt: this.mapper.resetsAt }));
      }
      // An interrupt Claude reports as an error is still a Stop.
      if (m.subtype === "error_during_execution" && t.interrupted) outcome = "interrupted";
    }
    if (!t.held) this.emit({ t: "usage", usage, context: this.context() });
    const bg = this.mapper.backgroundTasks();
    this.settle({
      t: "turn.settled",
      providerTurnId: t.promptUuid,
      outcome,
      usage,
      ...(said ? { message: said.message, ...(said.failure ? { failure: said.failure } : {}) } : {}),
      ...(bg.ids.length ? { backgroundWork: true } : {}),
    });
    void this.refreshContext();
  }

  private settle(e: Extract<ProviderEvent, { t: "turn.settled" }>): void {
    const t = this.turn;
    if (!t) return;
    this.disarmWatchdog();
    if (t.holdTimer) clearTimeout(t.holdTimer);
    this.turn = null;
    this.steers.clear();
    // Requests of the turn die with it.
    for (const [id, r] of this.perms) {
      r(null);
      this.perms.delete(id);
    }
    this.emit(e);
  }

  /** The exact context breakdown once a turn ended (Claude's own `/context` numbers). */
  private async refreshContext(): Promise<void> {
    const q = this.query;
    if (!q?.getContextUsage || this.closed) return;
    try {
      const r = await Promise.race([q.getContextUsage(), new Promise<undefined>((res) => setTimeout(() => res(undefined), 10_000).unref?.())]);
      if (!r || this.closed) return;
      const ctx = toContextUsage(r);
      if (ctx) this.emit({ t: "usage", usage: { inputTokens: 0, outputTokens: 0, scope: "turn" }, context: ctx });
    } catch {
      /* an older CLI: the result's numbers stand */
    }
  }

  /** The plan's 5-hour / weekly usage (at most every 5 s), as `limits` events. */
  private readPlanUsage(): void {
    const q = this.query;
    const read = q?.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
    if (typeof read !== "function" || Date.now() - this.planAskedAt < 5_000) return;
    this.planAskedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timeout")), 15_000);
      timer.unref?.();
    });
    Promise.race([read.call(q), timeout])
      .then((res) => {
        for (const ev of claudePlanLimits(res))
          if (ev.t === "rate_limit" && ev.window && typeof ev.utilization === "number")
            this.emit({ t: "limits", limit: { window: ev.window, used: ev.utilization, status: ev.status, at: Date.now(), ...(ev.resetsAt ? { resetsAt: ev.resetsAt } : {}) } });
      })
      .catch(() => {})
      .finally(() => clearTimeout(timer));
  }

  private armWatchdog(): void {
    this.disarmWatchdog();
    const ms = startTimeout(this.o);
    this.watchdog = setTimeout(() => {
      this.watchdog = null;
      const t = this.turn;
      if (!t || t.started || this.closed) return;
      const tail = this.stderrTail.trim().split("\n").filter(Boolean).slice(-3).join(" — ");
      const said = failureMessage(this.redact(tail), "Claude Code", this.where);
      const first = !this.query;
      this.settle({
        t: "turn.settled",
        providerTurnId: t.promptUuid,
        outcome: "failed",
        message: said.failure
          ? said.text
          : first
            ? `Claude Code didn't start ${this.where} within ${Math.round(ms / 1000)}s.${tail ? ` It said: ${/[.!?:]$/.test(tail) ? tail : tail + "."}` : " It printed nothing."} Check that \`claude\` runs and is signed in there, then try again.`
            : `Claude Code stopped answering ${this.where}: nothing came back for ${Math.round(ms / 1000)}s after your message.${tail ? ` It said: ${/[.!?:]$/.test(tail) ? tail : tail + "."}` : ""} Send again to retry.`,
        failure: said.failure ?? { kind: "start_timeout", action: "retry", ...(tail ? { detail: tail } : {}) },
      });
      // A wedged process: close it (the next send starts a fresh one).
      this.releasing = true;
      this.close();
    }, ms);
    this.watchdog.unref?.();
  }
  private disarmWatchdog(): void {
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = null;
  }

  // ── hooks ─────────────────────────────────────────────────────────────────────────────────────────────────────

  /** Claude is about to end its turn: steers it never read are withdrawn now and sent as the next turn (§12.3). */
  private async onStopHook(input: unknown): Promise<Record<string, unknown>> {
    this.rec("hook", { name: "Stop", input });
    const t = this.turn;
    if (!t || t.interrupted || !this.steers.size) return {};
    const unread = await this.steers.withdraw(this.query?.cancelAsyncMessage ? (u) => this.query!.cancelAsyncMessage!(u) : undefined);
    for (const u of unread) this.emit({ t: "steer.unread", promptUuid: u });
    return {};
  }

  private async onSubagentStart(input: unknown): Promise<Record<string, unknown>> {
    this.rec("hook", { name: "SubagentStart", input });
    const type = String((input as Msg)?.agent_type ?? "").trim();
    this.emit({ t: "live", phase: "tool", hint: type ? `Subagent ${type} started` : "Subagent started" });
    return this.o.subagentContext ? { hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: this.o.subagentContext } } : {};
  }

  // ── approvals and questions ───────────────────────────────────────────────────────────────────────────────────

  private canUseTool(toolName: string, toolInput: Record<string, unknown>, info: Msg): Promise<Msg> {
    const id = typeof info?.toolUseID === "string" ? info.toolUseID : randomUUID();
    const signal = info?.signal as AbortSignal | undefined;
    if (toolName === "AskUserQuestion") {
      const raw = (toolInput.questions as Array<Record<string, unknown>> | undefined) ?? [];
      const questions: AgentQuestion[] = raw.map((q, i) => ({
        id: String(q.question ?? i),
        ...(typeof q.header === "string" ? { header: q.header } : {}),
        question: String(q.question ?? ""),
        options: ((q.options as Array<Record<string, unknown>> | undefined) ?? []).map((o) => ({ label: String(o.label ?? ""), ...(typeof o.description === "string" ? { description: o.description } : {}) })),
        multiSelect: Boolean(q.multiSelect),
        allowOther: true,
      }));
      return this.ask(id, signal, { t: "request", requestId: id, kind: "question", resumable: false, payload: { tool: toolName, questions } }, (d) =>
        d?.decision === "allow" && d.answers
          ? { behavior: "allow", updatedInput: { ...toolInput, answers: Object.fromEntries(Object.entries(d.answers).map(([k, v]) => [k, v.join(", ")])) } }
          : { behavior: "deny", message: "The user dismissed the question. Pick the most reasonable option, state your assumption, and continue." },
      );
    }
    const plan = toolName === "ExitPlanMode";
    const reason = typeof info?.title === "string" ? info.title : typeof info?.decisionReason === "string" ? info.decisionReason : undefined;
    const suggestions = Array.isArray(info?.suggestions) ? (info.suggestions as unknown[]) : undefined;
    return this.ask(
      id,
      signal,
      {
        t: "request",
        requestId: id,
        kind: plan ? "plan_review" : "approval",
        resumable: false,
        payload: { tool: toolName, args: toolInput, ...(reason ? { reason } : {}), ...(plan && typeof toolInput.plan === "string" ? { plan: toolInput.plan } : {}) },
      },
      (d) => {
        if (d?.decision === "allow") {
          const remember = !!d.remember;
          return {
            behavior: "allow",
            updatedInput: toolInput,
            // "Always allow": the SDK's own suggestion. Approving a plan with "auto-accept edits" leaves plan mode for acceptEdits.
            ...(plan
              ? { updatedPermissions: [{ type: "setMode", mode: remember ? "acceptEdits" : "default", destination: "session" }] }
              : remember && suggestions?.length
                ? { updatedPermissions: suggestions }
                : {}),
          };
        }
        const why = d?.decision === "deny" ? d.reason : undefined;
        return {
          behavior: "deny",
          message: plan ? `The user wants the plan changed before you start.${why ? ` Their feedback: ${why}` : ""} Revise the plan and present it again.` : why ? `Denied by user: ${why}` : "Denied by user",
        };
      },
    );
  }

  private ask(id: string, signal: AbortSignal | undefined, req: ProviderEvent, answer: (d: PermissionDecision | null) => Msg): Promise<Msg> {
    return new Promise((resolve) => {
      let settled = false;
      const done = (d: PermissionDecision | null): void => {
        if (settled) return;
        settled = true;
        this.perms.delete(id);
        resolve(answer(d));
      };
      this.perms.set(id, done);
      // The turn was interrupted while the prompt was open: resolve it so nothing is left dangling.
      signal?.addEventListener("abort", () => done(null), { once: true });
      this.emit(req);
    });
  }

  // ── live Bash output ──────────────────────────────────────────────────────────────────────────────────────────

  private tailBash(t: { taskId: string; key: string; turnId?: string; sessionId: string; background: boolean; outputFile?: string }): void {
    if (this.tails.has(t.taskId) || (!this.outputRoot && !t.outputFile)) return;
    const tail = tailTaskOutput({
      ...(this.outputRoot ? { root: this.outputRoot } : {}),
      sessionId: t.sessionId,
      taskId: t.taskId,
      ...(t.outputFile ? { file: t.outputFile } : {}),
      onChunk: (chunk) => this.emit({ t: "command.output", key: t.key, chunk: this.redact(chunk), ...(t.turnId ? { turnId: t.turnId } : {}) } as ProviderEvent),
    });
    this.tails.set(t.taskId, tail);
  }

  private async endTail(taskId: string, outputFile?: string): Promise<void> {
    const tail = this.tails.get(taskId);
    this.tails.delete(taskId);
    await tail?.stop();
    // A background command's final output (its tool result only said it started).
    if (!outputFile) return;
    const text = await readTail(outputFile);
    if (text === undefined) return;
    const key = this.mapper.keyOfTask(taskId);
    if (key) this.emit({ t: "item.update", key: key.key, payload: { output: this.redact(text) }, ...(key.turnId ? { turnId: key.turnId } : {}) } as ProviderEvent);
  }
}

function toFailure(m: { text: string; failure?: AgentFailure }): { message: string; failure?: AgentFailure } {
  return { message: m.text, ...(m.failure ? { failure: m.failure } : {}) };
}

/** Claude's `getContextUsage()` as the meter's numbers. */
export function toContextUsage(r: Msg): ContextUsage | undefined {
  const tokens = Number(r.totalTokens ?? r.total_tokens);
  if (!Number.isFinite(tokens)) return undefined;
  const window = Number(r.maxTokens ?? r.rawMaxTokens ?? r.raw_max_tokens);
  const cats = Array.isArray(r.categories) ? (r.categories as Array<{ name?: string; tokens?: number; kind?: string }>) : [];
  return {
    tokens,
    ...(Number.isFinite(window) && window > 0 ? { window } : {}),
    ...(cats.length ? { categories: cats.filter((c) => c.name && typeof c.tokens === "number" && c.kind !== "free").map((c) => ({ name: c.name!, tokens: c.tokens! })) } : {}),
  };
}
