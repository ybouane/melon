/**
 * The native Codex ProviderRuntime (docs/AGENT-SESSIONS.md §10.5, WP3): one `codex app-server` per runtime, driving
 * one native thread. It implements the Core's `ProviderRuntime` shape (core/src/agents/runtimes.ts) structurally.
 *
 *  - `CodexRuntime.open()` spawns, initializes and starts / resumes / forks the thread before it returns, so the
 *    writer-lock refusal (`-32600 … already has an active writer`) surfaces as a typed `CodexThreadBusyError` from the
 *    factory, never as a half-started runtime. Resume and fork pass `excludeTurns` (Melon has the history).
 *  - Turns: `turn/start` (one at a time; the Core queues), `turn/steer {expectedTurnId}` (a stale id rejects, and the
 *    Core re-queues the text at the head), `turn/interrupt`, `thread/compact/start`.
 *  - Server requests (approvals, questions, elicitations) become `request` events; Codex settling one itself
 *    (`serverRequest/resolved`) becomes `request.resolved`.
 *  - Release: `thread/unsubscribe`, then the process ends (the writer lock goes with it).
 */
import { randomUUID } from "node:crypto";
import type { ContextUsage, PermissionDecision, ProviderEvent, TurnAttachment } from "@melon/types";
import { codexPolicyFor, CODEX_THREAD_IN_USE } from "../codex.js";
import { CodexRpcClient, CodexRpcError, isCodexActiveWriterError, type CodexServerRequestContext } from "../codexRpc.js";
import { findCodexBinary } from "../detect.js";
import { failureMessage } from "../failure.js";
import { AsyncQueue, attachedImagePaths } from "../util.js";
import { CodexMapper, codexLimits, type MappedRequest } from "./map.js";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** The turn the Core hands over (core/src/agents/runtimes.ts `DispatchTurn`). */
export interface CodexDispatchTurn {
  turnId: string;
  text: string;
  attachments?: TurnAttachment[];
  promptUuid: string;
  compact?: boolean;
}

/** Where and how the app-server runs: on this machine, or on a plain-SSH host (`sshCodexLauncher`). */
export interface CodexLauncher {
  /** For failure sentences: "on this Mac", "on build-box". */
  where: string;
  /** The app-server runs on this machine (its pid is Melon's own, excluded from holder detection). */
  local: boolean;
  /** The absolute working directory as the app-server sees it. */
  resolveCwd(cwd: string): Promise<string>;
  spawn(cwd: string, env: Record<string, string> | undefined): Promise<CodexRpcClient>;
  /** A plain reason for the process's exit code (remote launchers), or null. */
  exitReason?(code: number | null): string | null;
}

export function localCodexLauncher(bin?: string): CodexLauncher {
  return {
    where: process.platform === "darwin" ? "on this Mac" : "on this server",
    local: true,
    resolveCwd: async (cwd) => cwd,
    spawn: async (cwd, env) => {
      const b = bin ?? (await findCodexBinary());
      if (!b) throw new Error("Codex isn't installed. Install it with `npm install -g @openai/codex`, or install the ChatGPT app.");
      return new CodexRpcClient(b, { cwd, ...(env ? { env } : {}) });
    },
  };
}

export interface CodexRuntimeOptions {
  /** start: a new thread; resume: `resumeId`; fork: a new thread from `resumeId`. */
  mode: "start" | "resume" | "fork";
  /** Fork: keep the turns up to and including this one (`thread/fork` `lastTurnId`). */
  lastTurnId?: string;
  resumeId?: string;
  cwd: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
  /** Added to the app-server's environment (stored secrets, CODEX_HOME in tests). */
  env?: Record<string, string>;
  launcher?: CodexLauncher;
  /** Resume and fork without the history in the response (Melon has it; T3 does the same). Default true. */
  excludeTurns?: boolean;
  /** stdio MCP servers for this thread (Melon's own `melon` bridge), passed as `mcp_servers.<name>` config overrides on
   *  thread/start|resume|fork. Only the named entries are set, so the user's own MCP servers stay. */
  mcpServers?: Record<string, { command: string; args: string[]; env?: Record<string, string> }>;
  /** Bounds for the handshake and the thread request. */
  bootTimeoutMs?: number;
}

/** The thread is open in another Codex client (the app, the CLI, an IDE, another Melon): Codex refused a second writer. */
export class CodexThreadBusyError extends Error {
  readonly code = "native_session_busy";
  constructor(readonly nativeId: string | undefined) {
    super(CODEX_THREAD_IN_USE);
  }
}

interface Pending {
  m: MappedRequest;
  resolve(v: unknown): void;
}

export class CodexRuntime {
  readonly provider = "codex";
  readonly events = new AsyncQueue<ProviderEvent>();
  private client!: CodexRpcClient;
  private mapper: CodexMapper;
  private threadId: string | undefined;
  private model: string | undefined;
  private effort: string | undefined;
  private permissionMode: string;
  private cwd: string;
  private nonce = randomUUID().slice(0, 6);
  private requests = new Map<string, Pending>();
  /** A turn was handed over and hasn't settled (a process exit then fails it). */
  private turnOpen = false;
  private closing = false;
  private closed = false;
  private resolveExit!: () => void;
  private readonly exitedP = new Promise<void>((r) => (this.resolveExit = r));
  private launcher: CodexLauncher;

  private constructor(private o: CodexRuntimeOptions) {
    this.launcher = o.launcher ?? localCodexLauncher();
    this.mapper = new CodexMapper({ where: this.launcher.where });
    this.model = o.model || undefined;
    this.effort = o.effort || undefined;
    this.permissionMode = o.permissionMode ?? "auto";
    this.cwd = o.cwd;
  }

  /** Spawn and start / resume / fork. Rejects with CodexThreadBusyError when another client holds the thread. */
  static async open(o: CodexRuntimeOptions): Promise<CodexRuntime> {
    const rt = new CodexRuntime(o);
    await rt.boot();
    return rt;
  }

  /** The native thread id (known once `open` resolved). */
  get nativeId(): string | undefined {
    return this.threadId;
  }

  private push(...evs: ProviderEvent[]): void {
    for (const e of evs) this.events.push(e);
  }

  private async boot(): Promise<void> {
    const o = this.o;
    const timeout = o.bootTimeoutMs ?? 30_000;
    this.cwd = await this.launcher.resolveCwd(o.cwd);
    const client = await this.launcher.spawn(this.cwd, o.env);
    this.client = client;
    client.onNotification = (m, p) => this.onNotification(m, p);
    client.onServerRequest = (m, p, ctx) => this.onServerRequest(m, p, ctx);
    client.onClose = (code) => this.onExit(code);
    try {
      await client.initialize();
      const pol = codexPolicyFor(this.permissionMode);
      const mcp = Object.entries(o.mcpServers ?? {});
      const config: Obj = Object.fromEntries(mcp.map(([name, srv]) => [`mcp_servers.${name}`, { command: srv.command, args: srv.args, ...(srv.env ? { env: srv.env } : {}) }]));
      const params: Obj = {
        cwd: this.cwd,
        approvalPolicy: pol.approvalPolicy,
        sandbox: pol.sandbox,
        ...(this.model ? { model: this.model } : {}),
        ...(mcp.length ? { config } : {}),
      };
      let res: Obj;
      if (o.mode === "start") res = await client.request<Obj>("thread/start", params, timeout);
      else {
        if (!o.resumeId) throw new Error("No Codex thread to resume.");
        res = await client.request<Obj>(o.mode === "fork" ? "thread/fork" : "thread/resume", { ...params, threadId: o.resumeId, excludeTurns: o.excludeTurns ?? true, ...(o.mode === "fork" && o.lastTurnId ? { lastTurnId: o.lastTurnId } : {}) }, timeout);
      }
      const thread = obj(res.thread);
      this.threadId = str(thread.id) ?? (o.mode === "resume" ? o.resumeId : undefined);
      if (!this.threadId) throw new Error("Codex did not return a thread id.");
      this.mapper.threadId = this.threadId;
      this.push({ t: "native", nativeId: this.threadId, ...(str(thread.path) ? { path: thread.path as string } : {}) });
    } catch (e) {
      client.kill();
      await Promise.race([client.exited, new Promise((r) => setTimeout(r, 3000).unref?.())]);
      if (isCodexActiveWriterError(e)) throw new CodexThreadBusyError(o.resumeId);
      const msg = (e as Error)?.message ?? String(e);
      const f = failureMessage(this.launcher.exitReason?.(null) ?? msg, "Codex", this.launcher.where);
      throw Object.assign(new Error(f.failure ? f.text : `Codex couldn't start: ${msg}`), f.failure ? { failure: f.failure } : {});
    }
    // The plan's usage windows (5-hour, weekly), as the Codex app shows them; updates follow as notifications.
    void client
      .request<Obj>("account/rateLimits/read", {}, 10_000)
      .then((r) => this.push(...codexLimits(obj(obj(r.rateLimitsByLimitId).codex ?? r.rateLimits), Date.now())))
      .catch(() => {});
  }

  pid(): number | undefined {
    return this.launcher.local ? this.client?.pid : undefined;
  }

  // ── turns ───────────────────────────────────────────────────────────────────────────────────────────────────────

  /** Turn input: images as local files Codex reads itself, then the text (with file and text attachments). */
  private input(text: string, attachments?: TurnAttachment[]): Obj[] {
    const images = new Set<string>();
    const lines: string[] = [];
    for (const a of attachments ?? []) {
      if (a.kind === "image" && a.path) images.add(a.path);
      else if (a.kind === "text" && a.text) lines.push(`\n\n${a.name ? `${a.name}:\n` : ""}${a.text}`);
      else if (a.path) lines.push(`\n[Attached file: ${a.path}]`);
    }
    for (const p of attachedImagePaths(text, this.cwd)) images.add(p);
    const full = lines.length ? text + lines.join("") : text;
    return [...[...images].map((path) => ({ type: "localImage", path })), { type: "text", text: full, text_elements: [] }];
  }

  private turnParams(): Obj {
    const pol = codexPolicyFor(this.permissionMode);
    return {
      approvalPolicy: pol.approvalPolicy,
      approvalsReviewer: pol.approvalsReviewer,
      sandboxPolicy: pol.sandboxPolicy,
      ...(this.model ? { model: this.model } : {}),
      ...(this.effort ? { effort: this.effort } : {}),
    };
  }

  dispatch(turn: CodexDispatchTurn): void {
    if (this.closed || this.closing || !this.threadId) throw new Error("Codex isn't running for this session any more. Send the message again.");
    if (this.turnOpen) throw new Error("Codex is still working on the previous message.");
    this.turnOpen = true;
    this.mapper.pendingPrompt = turn.promptUuid;
    this.mapper.pendingTurn = turn.turnId;
    const threadId = this.threadId;
    const req = turn.compact
      ? this.client.request<Obj>("thread/compact/start", { threadId }, 60_000)
      : this.client.request<Obj>("turn/start", { threadId, clientUserMessageId: turn.promptUuid, input: this.input(turn.text, turn.attachments), ...this.turnParams() }, 60_000);
    req.then(
      (res) => {
        const id = str(obj(res.turn).id);
        if (id) this.push(...this.mapper.turnStarted(id));
      },
      (e: unknown) => {
        if (this.closed) return; // the exit already failed the turn
        this.turnOpen = false;
        const msg = e instanceof CodexRpcError ? e.message : String((e as Error)?.message ?? e);
        this.push(...this.mapper.turnSettled("failed", isCodexActiveWriterError(e) ? CODEX_THREAD_IN_USE : turn.compact ? `Codex couldn't compact the conversation: ${msg}` : msg));
      },
    );
  }

  /** Into the running provider turn. Rejects when Codex's active turn isn't `providerTurnId` (it ended first). */
  async steer(text: string, uuid: string, providerTurnId?: string): Promise<void> {
    // Handed over but not started yet: Codex reports the turn id within moments.
    for (let i = 0; !providerTurnId && !this.mapper.turnId && this.turnOpen && !this.closed && i < 100; i++) await new Promise((r) => setTimeout(r, 50));
    const expected = providerTurnId ?? this.mapper.turnId;
    if (this.closed || !this.threadId || !expected) throw new Error("No turn is running to take the message.");
    this.mapper.noteSteer(uuid);
    await this.client.request("turn/steer", { threadId: this.threadId, expectedTurnId: expected, clientUserMessageId: uuid, input: this.input(text) }, 30_000);
    // Accepted into the running turn (its userMessage echo may confirm it again; the Core keeps the first).
    this.push({ t: "steer.delivered", promptUuid: uuid });
  }

  async interrupt(providerTurnId?: string): Promise<void> {
    const turnId = providerTurnId ?? this.mapper.turnId;
    if (this.closed || !this.threadId || !turnId) return;
    // Nothing may stay waiting on the user once the turn stops.
    for (const [id, p] of [...this.requests]) {
      this.requests.delete(id);
      p.resolve(p.m.cancel());
    }
    await this.client.request("turn/interrupt", { threadId: this.threadId, turnId }, 10_000);
  }

  async respond(providerRequestId: string, decision: PermissionDecision): Promise<void> {
    const p = this.requests.get(providerRequestId);
    if (!p) return; // Codex settled it already (serverRequest/resolved)
    this.requests.delete(providerRequestId);
    p.resolve(p.m.answer(decision));
  }

  /** Codex takes model, effort and policy on every turn/start: the next turn uses them. */
  async configure(o: { model?: string; effort?: string; permissionMode?: string }): Promise<boolean> {
    if (o.model) this.model = o.model;
    if (o.effort) this.effort = o.effort;
    if (o.permissionMode) this.permissionMode = o.permissionMode;
    return true;
  }

  /** Background commands still run (the idle TTL leaves the process alone, D10). */
  hasBackgroundWork(): boolean {
    return this.mapper.backgroundCount > 0;
  }

  async contextUsage(): Promise<ContextUsage | undefined> {
    return this.mapper.context;
  }

  // ── notifications and server requests ───────────────────────────────────────────────────────────────────────────

  private onNotification(method: string, params: Obj): void {
    if (method === "serverRequest/resolved") {
      // codexRpc already aborted the handler; its abort listener reports it.
      return;
    }
    if (this.mapper.closes(method, params)) {
      // Codex unloaded the thread (it doesn't keep idle threads of an unsubscribed client): the runtime is done.
      this.client.kill();
      return;
    }
    const evs = this.mapper.notification(method, params);
    for (const e of evs) {
      if (e.t === "turn.settled") {
        this.turnOpen = false;
        for (const [id, p] of [...this.requests]) {
          // Codex settles a turn's requests itself; nothing stays pending after it.
          this.requests.delete(id);
          p.resolve(p.m.cancel());
          this.push({ t: "request.resolved", requestId: id, by: "provider" });
        }
      }
    }
    this.push(...evs);
  }

  private onServerRequest(method: string, params: Obj, ctx: CodexServerRequestContext): Promise<unknown> {
    const m = this.mapper.request(method, params);
    if (!m) {
      if (method === "currentTime/read") return Promise.resolve({ unixTimeMs: Date.now() });
      return Promise.reject(new CodexRpcError(`Melon doesn't handle ${method}`, -32601));
    }
    const rid = `${this.nonce}.${String(ctx.id)}`;
    return new Promise((resolve) => {
      this.requests.set(rid, { m, resolve });
      ctx.signal.addEventListener(
        "abort",
        () => {
          if (!this.requests.delete(rid)) return;
          resolve(undefined);
          if (!this.closed) this.push({ t: "request.resolved", requestId: rid, by: "provider" });
        },
        { once: true },
      );
      this.push({ t: "request", requestId: rid, kind: m.kind, resumable: false, payload: m.payload }, { t: "live", phase: "waiting_on_you" });
    });
  }

  // ── lifecycle ───────────────────────────────────────────────────────────────────────────────────────────────────

  private onExit(code: number | null): void {
    if (this.closed) return;
    this.closed = true;
    this.requests.clear();
    if (this.turnOpen && !this.closing) {
      const tail = this.client.stderrTail ? ` ${this.client.stderrTail.trim().slice(-300)}` : "";
      const why = this.launcher.exitReason?.(code) ?? `Codex exited unexpectedly (${code ?? "signal"}).${tail}`;
      this.push(...this.mapper.turnSettled("failed", why));
    } else if (this.turnOpen) {
      this.push(...this.mapper.turnSettled("interrupted"));
    }
    this.turnOpen = false;
    this.push({ t: "exit", ...(code !== null ? { code } : {}), ...(this.closing ? { reason: "released" } : {}) });
    this.events.close();
    this.resolveExit();
  }

  /** Unsubscribe from the thread, end the process and wait for it (the writer lock is released with it). */
  async release(): Promise<void> {
    if (this.closed) return this.exitedP;
    this.closing = true;
    if (this.threadId) await this.client.request("thread/unsubscribe", { threadId: this.threadId }, 5_000).catch(() => {});
    this.client.kill();
    await Promise.race([this.exitedP, new Promise((r) => setTimeout(r, 10_000).unref?.())]);
  }

  forceClose(): void {
    if (this.closed) return;
    this.closing = true;
    this.client.kill();
  }

  exited(): Promise<void> {
    return this.exitedP;
  }
}
