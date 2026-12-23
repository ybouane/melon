/**
 * Codex adapter — GPT models through `codex app-server` (JSON-RPC over stdio), the same protocol the Codex
 * desktop app and T3 Code use. Unlike `codex exec` (what @openai/codex-sdk wraps) it gives us:
 *   - live approvals (`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`)
 *   - streamed items (agent text, reasoning summaries, command output, patches, MCP calls, web search)
 *   - plan + per-turn diff notifications, token usage with the model's context window
 *   - thread resume, turn interrupt, and a follow-up queue (one turn at a time per thread).
 */
import type { AdapterCaps, AdapterId, AgentAdapter, AgentEvent, AgentQuestion, AgentRequest, PermissionDecision } from "@melon/types";
import { CodexRpcClient, CodexRpcError } from "./codexRpc.js";
import { findCodexBinary } from "./detect.js";
import { failureMessage } from "./failure.js";
import { localWhere } from "./claude.js";
import { AsyncQueue, attachedImagePaths, imageMime, splitResultImages } from "./util.js";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** UI permission modes → Codex approval policy + sandbox. "bypassPermissions" is the only unsandboxed one. */
export function codexPolicyFor(mode: string | undefined): {
  approvalPolicy: "untrusted" | "on-request" | "never";
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  sandboxPolicy: Obj;
  approvalsReviewer: "user" | "auto_review";
} {
  // Codex's presets as T3 Code presents them (Supervised, Auto-accept edits, Auto, Full access).
  switch (mode) {
    case "bypassPermissions":
      return { approvalPolicy: "never", sandbox: "danger-full-access", sandboxPolicy: { type: "dangerFullAccess" }, approvalsReviewer: "user" };
    case "plan":
      return { approvalPolicy: "on-request", sandbox: "read-only", sandboxPolicy: { type: "readOnly" }, approvalsReviewer: "user" };
    // Auto: works in the workspace on its own; Codex's reviewer decides what goes past it, risky things still ask.
    case "auto":
      return { approvalPolicy: "on-request", sandbox: "workspace-write", sandboxPolicy: { type: "workspaceWrite" }, approvalsReviewer: "auto_review" };
    case "acceptEdits":
      return { approvalPolicy: "on-request", sandbox: "workspace-write", sandboxPolicy: { type: "workspaceWrite" }, approvalsReviewer: "user" };
    default:
      // Supervised: reads freely; commands and file changes ask first.
      return { approvalPolicy: "untrusted", sandbox: "read-only", sandboxPolicy: { type: "readOnly" }, approvalsReviewer: "user" };
  }
}

/** Added / removed line counts in a unified diff (headers excluded). */
function diffLines(diff: string): { added: string[]; removed: string[] } {
  const added: string[] = [];
  const removed: string[] = [];
  for (const l of diff.split("\n")) {
    if (l.startsWith("+++") || l.startsWith("---")) continue;
    if (l.startsWith("+")) added.push(l.slice(1));
    else if (l.startsWith("-")) removed.push(l.slice(1));
  }
  return { added, removed };
}

/** Codex reports shell commands as `/bin/zsh -lc "<script>"`; show the script itself. */
export function unwrapShell(command: string | undefined): string | undefined {
  if (!command) return command;
  const m = /^(?:\/\S*\/)?(?:ba|z|da)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/.exec(command.trim());
  if (!m) return command;
  return m[1] === '"' ? m[2]!.replace(/\\(["\\$`])/g, "$1") : m[2];
}

/** Item started/completed → tool events in the vocabulary the UI already describes ("Ran", "Edited", …). */
export function mapCodexItem(item: Obj, phase: "started" | "completed"): AgentEvent[] {
  const out: AgentEvent[] = [];
  const id = str(item.id) ?? "";
  switch (item.type) {
    case "agentMessage":
      if (phase === "completed" && str(item.text)) out.push({ t: "message", role: "assistant", text: item.text as string });
      break;
    case "plan":
      if (phase === "completed" && str(item.text)) out.push({ t: "message", role: "assistant", text: item.text as string });
      break;
    case "reasoning": {
      if (phase !== "completed") break;
      const parts = [...((item.summary as string[] | undefined) ?? [])].filter(Boolean);
      if (parts.length) out.push({ t: "thinking", text: parts.join("\n\n") });
      break;
    }
    case "commandExecution":
      if (phase === "started") out.push({ t: "tool_call", tool: "Bash", args: { command: unwrapShell(str(item.command)), cwd: str(item.cwd) }, id });
      else {
        const code = typeof item.exitCode === "number" ? item.exitCode : undefined;
        const failed = item.status === "failed" || item.status === "declined" || (code !== undefined && code !== 0);
        out.push({ t: "tool_result", id, result: str(item.aggregatedOutput) ?? "", isError: failed });
      }
      break;
    case "fileChange": {
      const changes = (item.changes as Obj[] | undefined) ?? [];
      changes.forEach((c, i) => {
        const cid = changes.length === 1 ? id : `${id}#${i}`;
        const kind = str(obj(c.kind).type);
        const path = str(c.path) ?? "(unknown)";
        const { added, removed } = diffLines(str(c.diff) ?? "");
        if (phase === "started") {
          if (kind === "add") out.push({ t: "tool_call", tool: "Write", args: { file_path: path, content: str(c.diff) ?? added.join("\n") }, id: cid });
          else if (kind === "delete") out.push({ t: "tool_call", tool: "Delete", args: { file_path: path }, id: cid });
          else out.push({ t: "tool_call", tool: "Edit", args: { file_path: path, old_string: removed.join("\n"), new_string: added.join("\n") }, id: cid });
        } else {
          const bad = item.status === "failed" || item.status === "declined";
          out.push({ t: "tool_result", id: cid, result: bad ? `Patch ${String(item.status)}` : "", isError: bad });
          if (!bad) out.push({ t: "file_changed", path, kind: kind === "add" ? "create" : kind === "delete" ? "delete" : "modify" });
        }
      });
      break;
    }
    case "mcpToolCall": {
      const tool = `mcp__${str(item.server) ?? "mcp"}__${str(item.tool) ?? "tool"}`;
      if (phase === "started") out.push({ t: "tool_call", tool, args: item.arguments, id });
      else if (item.error) out.push({ t: "tool_result", id, result: obj(item.error).message ?? item.error, isError: true });
      else {
        const { result, images } = splitResultImages(obj(item.result).content ?? item.result);
        out.push({ t: "tool_result", id, result, ...(images.length ? { images } : {}) });
      }
      break;
    }
    case "dynamicToolCall":
      if (phase === "started") out.push({ t: "tool_call", tool: str(item.tool) ?? "tool", args: item.arguments, id });
      else {
        const { result, images } = splitResultImages(item.contentItems);
        out.push({ t: "tool_result", id, result, isError: item.success === false, ...(images.length ? { images } : {}) });
      }
      break;
    case "imageView": {
      // Codex looked at an image file: shown like Claude's Read of one, with the picture.
      const path = str(item.path) ?? "";
      if (phase === "started") out.push({ t: "tool_call", tool: "Read", args: { file_path: path }, id });
      else out.push({ t: "tool_result", id, result: "", images: [{ mime: imageMime(path) ?? "image/png", path }] });
      break;
    }
    case "imageGeneration": {
      const prompt = str(item.revisedPrompt) ?? "image";
      const path = str(item.savedPath);
      if (phase === "started") out.push({ t: "tool_call", tool: "GenerateImage", args: { prompt }, id });
      else if (item.status === "failed" || !path) out.push({ t: "tool_result", id, result: str(obj(item.failure).message) ?? "The image wasn't generated.", isError: true });
      else out.push({ t: "tool_result", id, result: path, images: [{ mime: imageMime(path) ?? "image/png", path }] });
      break;
    }
    case "webSearch":
      if (phase === "started") out.push({ t: "tool_call", tool: "WebSearch", args: { query: str(item.query) ?? "" }, id });
      else out.push({ t: "tool_result", id, result: item.results ?? "" });
      break;
    case "contextCompaction":
      if (phase === "completed") out.push({ t: "message", role: "system", text: "Conversation compacted. Codex keeps a summary of what came before." });
      break;
    case "collabAgentToolCall":
      if (phase === "started") out.push({ t: "tool_call", tool: "Task", args: { description: str(item.prompt) ?? "subagent", prompt: str(item.prompt) }, id });
      else out.push({ t: "tool_result", id, result: "", isError: item.status === "failed" });
      break;
    default:
      break;
  }
  return out;
}

export const CODEX_THREAD_IN_USE =
  "This conversation is open in another Codex client, such as the Codex app, the Codex CLI, or an IDE extension. Codex lets one client write to a conversation at a time. Quit that client, then send your message again.";

/** Codex's plan windows as `rate_limit` events: primary (5-hour) and secondary (weekly), percent used. */
export function codexRateLimits(snap: Obj): AgentEvent[] {
  const id = str(snap.limitId);
  if (id && id !== "codex") return [];
  const out: AgentEvent[] = [];
  for (const key of ["primary", "secondary"] as const) {
    const w = obj(snap[key]);
    if (typeof w.usedPercent !== "number") continue;
    const mins = typeof w.windowDurationMins === "number" ? w.windowDurationMins : undefined;
    const window = mins === undefined ? key : mins <= 6 * 60 ? "five_hour" : mins <= 8 * 24 * 60 ? "seven_day" : "monthly";
    const used = w.usedPercent / 100;
    const reset = typeof w.resetsAt === "number" ? (w.resetsAt < 1e12 ? w.resetsAt * 1000 : w.resetsAt) : undefined;
    out.push({ t: "rate_limit", status: used >= 1 ? "rejected" : used >= 0.8 ? "allowed_warning" : "allowed", window, utilization: used, ...(reset ? { resetsAt: reset } : {}) });
  }
  return out;
}

/**
 * Asks Codex for the plan's current usage right now (a short-lived `codex app-server`: initialize, then
 * account/rateLimits/read), for a manual refresh when no session is running. Empty when Codex is missing, signed
 * out or on an API key (no plan windows).
 */
export async function readCodexLimits(env: NodeJS.ProcessEnv = process.env, timeoutMs = 15_000): Promise<AgentEvent[]> {
  const bin = await findCodexBinary();
  if (!bin) return [];
  const client = new CodexRpcClient(bin, { env });
  const guard = setTimeout(() => client.kill(), timeoutMs);
  try {
    await client.initialize();
    const r = await client.request<Obj>("account/rateLimits/read", {}, 10_000);
    return codexRateLimits(obj(obj(r.rateLimitsByLimitId).codex ?? r.rateLimits));
  } catch {
    return [];
  } finally {
    clearTimeout(guard);
    client.kill();
  }
}

export class CodexAdapter implements AgentAdapter {
  readonly id: AdapterId = "codex";
  private out = new AsyncQueue<AgentEvent>();
  private client: CodexRpcClient | null = null;
  private lastClient: CodexRpcClient | null = null;
  private threadId: string | null = null;
  private model: string | undefined;
  private effort: string | undefined;
  private permissionMode = "auto";
  private cwd = ".";
  private turnActive = false;
  /** The last non-retried `error` notification, so the failed turn doesn't repeat it. */
  private lastError: string | undefined;
  private queued: string[] = [];
  private currentTurnId: string | null = null;
  private perms = new Map<string, (d: "accept" | "acceptForSession" | "decline" | "cancel") => void>();
  private questions = new Map<string, (answers: Record<string, string[]> | null) => void>();
  /** File-change items by id, so an approval request can show what the patch touches. */
  private patches = new Map<string, Obj>();
  private started = false;
  private closed = false;

  capabilities(): AdapterCaps {
    return { mcp: true, subagents: true, streaming: true, permissions: true, resume: true };
  }

  start(req: AgentRequest): AsyncIterable<AgentEvent> {
    if (this.started) return this.out;
    this.started = true;
    this.cwd = req.cwd;
    this.model = req.model || undefined;
    const rawEffort = typeof req.extra?.["effort"] === "string" ? (req.extra["effort"] as string) : undefined;
    this.effort = rawEffort;
    this.permissionMode = typeof req.extra?.["permissionMode"] === "string" ? (req.extra["permissionMode"] as string) : "auto";
    void this.boot(req);
    return this.out;
  }

  /** Start `codex app-server`. RemoteCodexAdapter overrides this to run it on an SSH host. */
  protected async spawnClient(req: AgentRequest): Promise<CodexRpcClient> {
    const bin = await findCodexBinary();
    if (!bin) throw new Error("Codex isn't installed. Install it with `npm install -g @openai/codex`, or install the ChatGPT app.");
    const env = req.extra?.env as NodeJS.ProcessEnv | undefined;
    return new CodexRpcClient(bin, { cwd: req.cwd, env });
  }

  /** The machine Codex runs on, for failure messages. */
  protected where(): string {
    return localWhere();
  }

  /** A plain reason for the app-server's exit code (remote: the ssh launcher's codes), or null. */
  protected exitReason(_code: number | null): string | null {
    return null;
  }

  /** A failure notice: a known cause gets a plain sentence and its fix, anything else Codex's own words. */
  private failed(text: string): AgentEvent {
    return failureMessage(text, "Codex", this.where());
  }

  /** The working directory as the app-server sees it (remote: the host's absolute path). */
  protected async resolveCwd(req: AgentRequest): Promise<string> {
    return req.cwd;
  }

  private async boot(req: AgentRequest): Promise<void> {
    try {
      this.out.push({ t: "status", state: "thinking" });
      req = { ...req, cwd: await this.resolveCwd(req) };
      this.cwd = req.cwd;
      const client = await this.spawnClient(req);
      this.client = client;
      client.onNotification = (m, p) => this.onNotification(m, p);
      client.onServerRequest = (m, p) => this.onServerRequest(m, p);
      client.onClose = (code) => {
        if (this.closed) return;
        this.closed = true;
        if (code !== 0 && code !== null) {
          const tail = client.stderrTail ? ` ${client.stderrTail.trim().slice(-300)}` : "";
          this.out.push(this.failed(this.exitReason(code) ?? `Codex exited unexpectedly (${code}).${tail}`));
          this.out.push({ t: "status", state: "error" });
        }
        this.out.close();
      };
      await client.initialize();
      // The plan's usage windows (5-hour, weekly), as the Codex app shows them; updates follow as notifications.
      void client
        .request<Obj>("account/rateLimits/read", {}, 10_000)
        .then((r) => {
          const snap = obj(obj(r.rateLimitsByLimitId).codex ?? r.rateLimits);
          for (const ev of codexRateLimits(snap)) this.out.push(ev);
        })
        .catch(() => {});
      const pol = codexPolicyFor(this.permissionMode);
      const params: Obj = { cwd: req.cwd, approvalPolicy: pol.approvalPolicy, sandbox: pol.sandbox };
      if (this.model) params.model = this.model;
      const res = req.resumeSessionId
        ? await client.request<Obj>(req.extra?.["fork"] ? "thread/fork" : "thread/resume", { ...params, threadId: req.resumeSessionId, ...(req.extra?.["fork"] && typeof req.extra["lastTurnId"] === "string" ? { lastTurnId: req.extra["lastTurnId"] } : {}) }, 30_000)
        : await client.request<Obj>("thread/start", params, 30_000);
      this.threadId = str(obj(res.thread).id) ?? req.resumeSessionId ?? null;
      if (!this.threadId) throw new Error("Codex did not return a thread id");
      this.out.push({ t: "session", sessionId: this.threadId });
      await this.runTurn(req.prompt);
    } catch (e) {
      this.fail(e);
    }
  }

  private fail(e: unknown): void {
    const msg = e instanceof CodexRpcError ? e.message : String((e as Error)?.message ?? e);
    // Codex lets one client write to a thread at a time, and a thread stays held while it's open anywhere.
    if (/already has an active writer/i.test(msg)) this.out.push({ t: "message", role: "system", text: CODEX_THREAD_IN_USE });
    else {
      const m = this.failed(msg);
      this.out.push("failure" in m && m.failure ? m : { t: "message", role: "system", text: `Codex failed: ${msg}` });
    }
    this.out.push({ t: "status", state: "error" });
    this.finish();
  }

  private finish(): void {
    if (this.closed && !this.client) return;
    this.closed = true;
    this.lastClient = this.client ?? this.lastClient;
    this.client?.kill();
    this.client = null;
    this.out.close();
  }

  /** Turn input: attached images as local files Codex reads itself (on whichever machine it runs), then the text. */
  private input(text: string): Obj[] {
    return [...attachedImagePaths(text, this.cwd).map((path) => ({ type: "localImage", path })), { type: "text", text, text_elements: [] }];
  }

  private async runTurn(text: string): Promise<void> {
    if (!this.client || !this.threadId) return;
    this.turnActive = true;
    this.out.push({ t: "status", state: "thinking" });
    const pol = codexPolicyFor(this.permissionMode);
    const params: Obj = {
      threadId: this.threadId,
      input: this.input(text),
      approvalPolicy: pol.approvalPolicy,
      approvalsReviewer: pol.approvalsReviewer,
      sandboxPolicy: pol.sandboxPolicy,
    };
    if (this.model) params.model = this.model;
    if (this.effort) params.effort = this.effort;
    try {
      const res = await this.client.request<Obj>("turn/start", params, 60_000);
      this.currentTurnId = str(obj(res.turn).id) ?? null;
    } catch (e) {
      this.turnActive = false;
      this.fail(e);
    }
  }

  private async turnEnded(status: string | undefined, error?: string): Promise<void> {
    this.turnActive = false;
    this.currentTurnId = null;
    const last = this.lastError;
    this.lastError = undefined;
    for (const resolve of this.perms.values()) resolve("cancel"); // nothing may stay "waiting" after the turn
    this.perms.clear();
    if (status === "failed") {
      // The same error already arrived as an `error` notification: say it once.
      if (error && error !== last) this.out.push(this.failed(error));
      this.out.push({ t: "status", state: "error" });
    } else {
      this.out.push({ t: "status", state: "done" });
    }
    const next = this.queued.shift();
    if (next !== undefined) await this.runTurn(next);
  }

  private onNotification(method: string, p: Obj): void {
    switch (method) {
      case "turn/started":
        this.out.push({ t: "status", state: "running" });
        break;
      case "item/started": {
        const item = obj(p.item);
        if (item.type === "fileChange") this.patches.set(str(item.id) ?? "", item);
        for (const ev of mapCodexItem(item, "started")) this.out.push(ev);
        break;
      }
      case "item/agentMessage/delta":
        if (str(p.delta)) this.out.push({ t: "delta", text: p.delta as string });
        break;
      case "item/reasoning/summaryTextDelta":
        if (str(p.delta)) this.out.push({ t: "thinking_delta", text: p.delta as string });
        break;
      case "item/completed": {
        const item = obj(p.item);
        for (const ev of mapCodexItem(item, "completed")) this.out.push(ev);
        break;
      }
      case "turn/plan/updated": {
        const steps = ((p.plan as Obj[] | undefined) ?? []).map((s) => ({
          text: str(s.step) ?? "",
          status: s.status === "completed" ? ("completed" as const) : s.status === "inProgress" ? ("in_progress" as const) : ("pending" as const),
        }));
        this.out.push({ t: "plan", steps, explanation: str(p.explanation) });
        break;
      }
      case "turn/diff/updated":
        if (str(p.diff) !== undefined) this.out.push({ t: "diff", diff: p.diff as string });
        break;
      case "thread/tokenUsage/updated": {
        const tu = obj(p.tokenUsage);
        const last = obj(tu.last);
        const total = obj(tu.total);
        this.out.push({
          t: "usage",
          scope: "session", // the thread's running totals
          inputTokens: Number(total.inputTokens ?? 0),
          cachedInputTokens: Number(total.cachedInputTokens ?? 0),
          reasoningTokens: Number(total.reasoningOutputTokens ?? 0),
          outputTokens: Number(total.outputTokens ?? 0),
          contextTokens: Number(last.totalTokens ?? last.inputTokens ?? 0),
          contextWindow: typeof tu.modelContextWindow === "number" ? tu.modelContextWindow : undefined,
        });
        break;
      }
      case "account/rateLimits/updated":
        for (const ev of codexRateLimits(obj(p.rateLimits))) this.out.push(ev);
        break;
      case "turn/completed": {
        const turn = obj(p.turn);
        const err = obj(turn.error);
        void this.turnEnded(str(turn.status), str(err.message));
        break;
      }
      case "error": {
        const e = obj(p.error);
        if (!p.willRetry) {
          this.lastError = str(e.message);
          this.out.push(this.failed(str(e.message) ?? "Codex reported an error."));
        }
        break;
      }
      default:
        break;
    }
  }

  private ask(id: string, tool: string, args: unknown, reason?: string): Promise<"accept" | "acceptForSession" | "decline" | "cancel"> {
    return new Promise((resolve) => {
      this.perms.set(id, resolve);
      this.out.push({ t: "permission_request", id, tool, args, reason });
    });
  }

  private async onServerRequest(method: string, p: Obj): Promise<unknown> {
    const itemId = str(p.itemId) ?? `${Date.now()}`;
    switch (method) {
      case "item/commandExecution/requestApproval": {
        const decision = await this.ask(`${itemId}:${str(p.approvalId) ?? ""}`, "Bash", { command: unwrapShell(str(p.command)), cwd: str(p.cwd) }, str(p.reason));
        return { decision };
      }
      case "item/fileChange/requestApproval": {
        const patch = this.patches.get(itemId);
        const first = ((patch?.changes as Obj[] | undefined) ?? [])[0];
        const args = first
          ? { file_path: str(first.path), old_string: diffLines(str(first.diff) ?? "").removed.join("\n"), new_string: diffLines(str(first.diff) ?? "").added.join("\n") }
          : { file_path: str(p.grantRoot) ?? "(files)" };
        const decision = await this.ask(`${itemId}:patch`, "Edit", args, str(p.reason));
        return { decision };
      }
      case "item/permissions/requestApproval": {
        const decision = await this.ask(`${itemId}:perm`, "Permissions", p.permissions, str(p.reason));
        // Grant exactly what was asked, only for the turn (or the session when remembered).
        return decision === "accept" || decision === "acceptForSession"
          ? { permissions: p.permissions ?? {}, scope: decision === "acceptForSession" ? "session" : "turn" }
          : { permissions: {}, scope: "turn" };
      }
      case "item/tool/requestUserInput": {
        const questions: AgentQuestion[] = ((p.questions as Obj[] | undefined) ?? []).map((q) => ({
          id: str(q.id) ?? "",
          header: str(q.header),
          question: str(q.question) ?? "",
          options: ((q.options as Obj[] | undefined) ?? []).map((o) => ({ label: str(o.label) ?? "", description: str(o.description) })),
          allowOther: q.isOther !== false,
          secret: q.isSecret === true,
        }));
        const given = await new Promise<Record<string, string[]> | null>((resolve) => {
          this.questions.set(`${itemId}:ask`, resolve);
          this.out.push({ t: "question", id: `${itemId}:ask`, questions });
        });
        const answers: Obj = {};
        for (const q of questions) answers[q.id] = { answers: given?.[q.id] ?? [] };
        return { answers };
      }
      default:
        throw new CodexRpcError(`unsupported request ${method}`, -32601);
    }
  }

  send(text: string): void {
    if (this.turnActive) {
      this.queued.push(text);
      return;
    }
    void this.runTurn(text);
  }

  /** Into the running turn (`turn/steer`); with no turn running it simply starts one. */
  steer(text: string): void {
    if (!this.turnActive || !this.client || !this.threadId || !this.currentTurnId) return this.send(text);
    const turnId = this.currentTurnId;
    void this.client
      .request("turn/steer", { threadId: this.threadId, expectedTurnId: turnId, input: this.input(text) }, 30_000)
      .catch(() => this.send(text)); // the turn ended meanwhile (or can't be steered): run it next instead
  }

  /** Codex takes the effort on every turn/start, so the next turn uses it. */
  setEffort(effort: string): void {
    this.effort = effort;
  }

  setModel(model: string): void {
    this.model = model || undefined;
  }

  setPermissionMode(mode: string): void {
    this.permissionMode = mode;
  }

  respondToPermission(id: string, d: PermissionDecision): void {
    const ask = this.questions.get(id);
    if (ask) {
      this.questions.delete(id);
      ask(d.decision === "allow" ? (d.answers ?? {}) : null);
      return;
    }
    const resolve = this.perms.get(id);
    if (!resolve) return;
    this.perms.delete(id);
    resolve(d.decision === "allow" ? (d.remember ? "acceptForSession" : "accept") : "decline");
  }

  /** Codex compacts a thread on request (`thread/compact/start`); the summary replaces the history it keeps. */
  compact(): void {
    if (!this.client || !this.threadId) return;
    this.out.push({ t: "status", state: "running" });
    void this.client
      .request("thread/compact/start", { threadId: this.threadId }, 30_000)
      .catch((e: unknown) => {
        this.out.push({ t: "message", role: "system", text: `Codex couldn't compact the conversation: ${(e as Error)?.message ?? e}` });
        this.out.push({ t: "status", state: "done" });
      });
  }

  /** Ends the thread's app-server, as when the session finishes. */
  close(): void {
    this.finish();
  }

  exited(): Promise<void> {
    return (this.client ?? this.lastClient)?.exited ?? Promise.resolve();
  }

  /** The app-server's pid on this machine (Melon leaves its own process out of writer-lock holder detection). */
  pid(): number | undefined {
    return this.local() ? (this.client ?? this.lastClient)?.pid : undefined;
  }

  /** False when the app-server runs on another host (RemoteCodexAdapter: the local pid is ssh's). */
  protected local(): boolean {
    return true;
  }

  interrupt(): void {
    this.queued = [];
    if (this.client && this.threadId && this.currentTurnId) {
      for (const resolve of this.questions.values()) resolve(null);
      this.questions.clear();
      for (const resolve of this.perms.values()) resolve("cancel");
      this.perms.clear();
      void this.client.request("turn/interrupt", { threadId: this.threadId, turnId: this.currentTurnId }, 10_000).catch(() => {});
    } else if (!this.turnActive) {
      this.finish();
    }
  }
}
