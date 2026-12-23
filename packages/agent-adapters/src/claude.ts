/**
 * Claude adapter — the Claude Code harness via the official @anthropic-ai/claude-agent-sdk.
 *
 * A session is ONE long-lived `query()` whose prompt is an AsyncIterable<SDKUserMessage> we feed
 * turn-by-turn (`send`). Control is live: `setModel`, `setPermissionMode`, `interrupt`, and a
 * `canUseTool` callback we surface to the UI as a permission_request and resolve via
 * `respondToPermission`.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { AdapterCaps, AdapterId, AgentAdapter, AgentEvent, AgentQuestion, AgentRequest, PermissionDecision } from "@melon/types";
import { findClaudeBinary } from "./detect.js";
import { failureMessage } from "./failure.js";
import { redactSecrets } from "./redact.js";
import { AsyncQueue, attachedImagePaths, readImages, splitResultImages } from "./util.js";

interface AnthropicBlock {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}
interface SdkMessage {
  type: string;
  subtype?: string;
  state?: "idle" | "running" | "requires_action";
  rate_limit_info?: { status: "allowed" | "allowed_warning" | "rejected"; rateLimitType?: string; resetsAt?: number; utilization?: number };
  session_id?: string;
  result?: string;
  total_cost_usd?: number | null;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  modelUsage?: Record<string, { contextWindow?: number }>;
  is_error?: boolean;
  errors?: string[];
  /** On an assistant message the API call failed (the text is Claude Code's explanation); on api_retry, why. */
  error?: string;
  api_error_status?: number | null;
  attempt?: number;
  max_retries?: number;
  error_status?: number | null;
  message?: { role?: string; content?: AnthropicBlock[] | string; usage?: SdkMessage["usage"] };
  event?: { type?: string; delta?: { type?: string; text?: string; thinking?: string } };
  model?: string;
}

/** A SDKUserMessage envelope the Agent SDK accepts as a turn. Attached images go in as image blocks ahead of the text. */
function userTurn(text: string, priority?: "now", images: Array<{ mime: string; data: string }> = []): unknown {
  const content = images.length
    ? [...images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.mime, data: i.data } })), { type: "text", text }]
    : text;
  return { type: "user", message: { role: "user", content }, parent_tool_use_id: null, ...(priority ? { priority } : {}) };
}

/** Where Claude Code runs, for failure messages ("on this Mac", "on build-box"). */
export function localWhere(): string {
  return process.platform === "darwin" ? "on this Mac" : "on this server";
}

/** Per-session memory the mapper needs: the failure an assistant message already reported, the latest usage limit. */
export interface ClaudeMapState {
  where: string;
  failed?: boolean;
  resetsAt?: number;
}

/** Map one Claude Agent SDK message to normalized AgentEvents. */
export function mapClaudeMessage(raw: unknown, st: ClaudeMapState = { where: localWhere() }): AgentEvent[] {
  const msg = raw as SdkMessage;
  const out: AgentEvent[] = [];

  switch (msg.type) {
    case "rate_limit_event": {
      const i = msg.rate_limit_info;
      const windows = claudeStreamWindows(i);
      if (windows.length) for (const w of windows) out.push({ t: "rate_limit", status: w.status, window: w.window, resetsAt: w.resetsAt, utilization: w.used });
      else if (i) out.push({ t: "rate_limit", status: i.status, window: i.rateLimitType, resetsAt: i.resetsAt ? i.resetsAt * 1000 : undefined, utilization: i.utilization });
      if (i?.status === "rejected" && i.resetsAt) st.resetsAt = i.resetsAt * 1000;
      break;
    }
    case "system":
      if (msg.subtype === "init" && msg.session_id) out.push({ t: "session", sessionId: msg.session_id });
      // Claude Code retries a failing API call up to ~10 times with backoff, minutes in all: say so once it's clearly
      // not a blip, instead of a silent "Thinking".
      if (msg.subtype === "api_retry" && msg.attempt === 3) {
        const why = msg.error === "rate_limit" ? "rate limited" : msg.error === "overloaded" ? "overloaded" : msg.error === "authentication_failed" ? "refusing the sign-in" : "not answering";
        out.push({ t: "message", role: "system", text: `Claude's API is ${why}; retrying (attempt ${msg.attempt} of ${msg.max_retries ?? 10}).` });
      }
      // The authoritative turn-state signal → favicon + composer enable/disable.
      if (msg.subtype === "session_state_changed") {
        if (msg.state === "running") out.push({ t: "status", state: "running" });
        else if (msg.state === "requires_action") out.push({ t: "status", state: "waiting" });
        else if (msg.state === "idle") out.push({ t: "status", state: "done" });
      }
      break;
    case "stream_event":
      // Token streaming: answer text and reasoning.
      if (msg.event?.type === "content_block_delta" && msg.event.delta?.type === "text_delta" && msg.event.delta.text) {
        out.push({ t: "delta", text: msg.event.delta.text });
      } else if (msg.event?.type === "content_block_delta" && msg.event.delta?.type === "thinking_delta" && msg.event.delta.thinking) {
        out.push({ t: "thinking_delta", text: msg.event.delta.thinking });
      }
      break;
    case "assistant": {
      const content = msg.message?.content;
      // A failed API call: Claude Code puts its explanation ("Not logged in · Please run /login") in the message text.
      if (msg.error && msg.error !== "max_output_tokens") {
        const text = typeof content === "string" ? content : (content ?? []).map((b) => b.text ?? "").join(" ").trim();
        out.push(failureMessage(text || msg.error, "Claude Code", st.where, { code: msg.error, status: msg.api_error_status, resetsAt: st.resetsAt }));
        st.failed = true;
        break;
      }
      if (typeof content === "string") {
        if (content) out.push({ t: "message", role: "assistant", text: content });
      } else {
        for (const b of content ?? []) {
          if (b.type === "text" && b.text) out.push({ t: "message", role: "assistant", text: b.text });
          else if (b.type === "thinking" && b.thinking) out.push({ t: "thinking", text: b.thinking });
          else if (b.type === "tool_use") {
            out.push({ t: "tool_call", tool: b.name ?? "tool", args: b.input, id: b.id ?? "" });
            if (b.name === "TodoWrite") {
              const todos = ((b.input as { todos?: Array<{ content?: string; status?: string }> } | undefined)?.todos ?? []).map((t) => ({
                text: t.content ?? "",
                status: t.status === "completed" ? ("completed" as const) : t.status === "in_progress" ? ("in_progress" as const) : ("pending" as const),
              }));
              out.push({ t: "plan", steps: todos });
            }
          }
        }
      }
      break;
    }
    case "user": {
      const content = msg.message?.content;
      if (Array.isArray(content)) {
        for (const b of content) {
          if (b.type === "tool_result") {
            const { result, images } = splitResultImages(b.content);
            out.push({ t: "tool_result", id: b.tool_use_id ?? "", result, isError: b.is_error, ...(images.length ? { images } : {}) });
          }
        }
      }
      break;
    }
    case "result": {
      const failed = Boolean(msg.subtype && msg.subtype !== "success") || msg.is_error === true;
      // An error result carries its reason; show it instead of ending the turn silently.
      if (failed && !st.failed) {
        const why = msg.errors?.join("\n") || (msg.subtype === "error_max_turns" ? "The agent hit its turn limit." : msg.result) || "The turn failed.";
        out.push(failureMessage(why, "Claude Code", st.where, { status: msg.api_error_status, resetsAt: st.resetsAt }));
      }
      st.failed = false;
      // The turn's own counts (input includes what the prompt cache served), added up per session by the UI.
      const cached = (msg.usage?.cache_read_input_tokens ?? 0) + (msg.usage?.cache_creation_input_tokens ?? 0);
      out.push({
        t: "usage",
        scope: "turn",
        inputTokens: (msg.usage?.input_tokens ?? 0) + cached,
        cachedInputTokens: msg.usage?.cache_read_input_tokens ?? 0,
        outputTokens: msg.usage?.output_tokens ?? 0,
        costUsd: msg.total_cost_usd ?? undefined,
        contextWindow: Object.values(msg.modelUsage ?? {})[0]?.contextWindow,
      });
      // `result` is the authoritative END-OF-TURN for the OFFICIAL SDK (the default backend), which does
      // NOT send `session_state_changed/idle`. Without this the run was stuck on "thinking"
      // forever after responding. (a duplicate "done" is harmless.)
      out.push({ t: "status", state: failed ? "error" : "done" });
      break;
    }
    default:
      break;
  }
  return out;
}

/** The plan windows the `/usage` data can carry, in the order the UI lists them. */
const CLAUDE_PLAN_WINDOWS = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"] as const;

/**
 * The subscription's usage windows from the Agent SDK's `/usage` data (the same numbers Claude Code's `/usage` shows),
 * as `rate_limit` events. Utilization arrives as 0–100 and resets as ISO times; windows the plan doesn't report (null,
 * or API-key / Bedrock / Vertex sessions with `rate_limits_available: false`) are left out, never guessed.
 */
export function claudePlanLimits(raw: unknown): AgentEvent[] {
  const r = (raw ?? {}) as { rate_limits_available?: boolean; rate_limits?: Record<string, unknown> | null };
  if (r.rate_limits_available === false || !r.rate_limits || typeof r.rate_limits !== "object") return [];
  const out: AgentEvent[] = [];
  for (const window of CLAUDE_PLAN_WINDOWS) {
    const w = r.rate_limits[window] as { utilization?: unknown; resets_at?: unknown } | null | undefined;
    if (!w || typeof w.utilization !== "number" || !Number.isFinite(w.utilization)) continue;
    const used = Math.max(0, w.utilization) / 100;
    const reset = typeof w.resets_at === "string" ? Date.parse(w.resets_at) : NaN;
    out.push({
      t: "rate_limit",
      status: used >= 1 ? "rejected" : used >= 0.8 ? "allowed_warning" : "allowed",
      window,
      utilization: used,
      ...(Number.isFinite(reset) ? { resetsAt: reset } : {}),
    });
  }
  return out;
}

/** One plan window a `rate_limit_event` reports: `used` is 0–1. */
export interface ClaudeStreamWindow {
  window: string;
  used: number;
  status: "allowed" | "allowed_warning" | "rejected";
  resetsAt?: number;
}

/**
 * The windows in a stream `rate_limit_event`. Claude Code puts the numbers under `unifiedWindows.<window>.utilization`
 * (0–1, with each window's own `status` and `resetsAt` in seconds); the top level only names the window that matters
 * most and, on current builds, has no `utilization` at all. Older builds had it there, so that still counts.
 */
export function claudeStreamWindows(info: unknown): ClaudeStreamWindow[] {
  const i = (info ?? {}) as {
    status?: ClaudeStreamWindow["status"];
    rateLimitType?: string;
    resetsAt?: number;
    utilization?: number;
    unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number; status?: ClaudeStreamWindow["status"] } | null>;
  };
  const out: ClaudeStreamWindow[] = [];
  for (const [window, w] of Object.entries(i.unifiedWindows ?? {})) {
    if (!w || typeof w.utilization !== "number" || !Number.isFinite(w.utilization)) continue;
    const used = Math.max(0, w.utilization);
    out.push({ window, used, status: w.status ?? i.status ?? (used >= 1 ? "rejected" : used >= 0.8 ? "allowed_warning" : "allowed"), ...(w.resetsAt ? { resetsAt: w.resetsAt * 1000 } : {}) });
  }
  if (!out.length && i.rateLimitType && i.status && typeof i.utilization === "number")
    out.push({ window: i.rateLimitType, used: i.utilization, status: i.status, ...(i.resetsAt ? { resetsAt: i.resetsAt * 1000 } : {}) });
  return out;
}

/** How a remote session spawns Claude Code on its host (see remote-claude.ts). */
export interface RemoteSpawn {
  host: string;
  path: string;
  spawn(o: { args: string[]; env: Record<string, string | undefined>; signal?: AbortSignal }, onStderr: (d: string) => void): unknown;
  /** A plain-language reason for the last ssh exit code, or null when it isn't one the launcher defines. */
  explain(code: number | null): string | null;
  exitCode(): number | null;
}

type PlanStep = { text: string; status: "pending" | "in_progress" | "completed" };

/**
 * Newer Claude Code builds track work with TaskCreate/TaskUpdate instead of TodoWrite. Fold those calls into the same
 * `plan` event (ids are sequential, matching Claude Code's own numbering).
 */
export class ClaudePlanTracker {
  private tasks = new Map<string, PlanStep>();
  private next = 1;
  /** Returns the updated plan when `ev` is a task-tool call, else null. */
  observe(ev: AgentEvent): Extract<AgentEvent, { t: "plan" }> | null {
    if (ev.t !== "tool_call") return null;
    const args = (ev.args ?? {}) as Record<string, unknown>;
    if (ev.tool === "TaskCreate" && typeof args.subject === "string") {
      this.tasks.set(String(this.next++), { text: args.subject, status: "pending" });
    } else if (ev.tool === "TaskUpdate" && typeof args.taskId === "string") {
      const t = this.tasks.get(args.taskId);
      if (!t) return null;
      if (args.status === "deleted") this.tasks.delete(args.taskId);
      else {
        if (typeof args.subject === "string") t.text = args.subject;
        if (args.status === "pending" || args.status === "in_progress" || args.status === "completed") t.status = args.status;
      }
    } else return null;
    return { t: "plan", steps: [...this.tasks.values()].map((x) => ({ ...x })) };
  }
}

/** How long Claude Code may stay silent after a prompt before the turn is reported stuck (MELON_AGENT_START_TIMEOUT_MS). */
function startTimeoutMs(): number {
  return Number(process.env["MELON_AGENT_START_TIMEOUT_MS"]) || 90_000;
}

export class ClaudeAdapter implements AgentAdapter {
  readonly id: AdapterId = "claude";
  private childPid: number | undefined;
  private childExited: (() => void) | null = null;
  private childGone: Promise<void> = new Promise((resolve) => (this.childExited = resolve));
  private input = new AsyncQueue<unknown>(); // the AsyncIterable<SDKUserMessage> prompt
  private out = new AsyncQueue<AgentEvent>();
  private abort = new AbortController();
  // Live query handle (interrupt/setModel/setPermissionMode), resolved once the query starts.
  private query: {
    interrupt(): Promise<void>;
    setModel(m?: string): Promise<void>;
    applyFlagSettings?(s: Record<string, unknown>): Promise<void>;
    setPermissionMode(m: string): Promise<void>;
    /** The structured `/usage` data (experimental in the SDK: feature-detected, any failure ignored). */
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?(): Promise<unknown>;
  } | null = null;
  private planAskedAt = 0;
  // Pending permission resolvers keyed by the request id we surfaced to the UI. The closure already
  // knows how to phrase the answer for whichever backend created it (string vs PermissionResult).
  private perms = new Map<string, (allow: boolean, remember: boolean, answers?: Record<string, string[]>, reason?: string) => void>();
  private started = false;
  private plan = new ClaudePlanTracker();
  private cwd = ".";
  // A turn is in flight from the prompt until Claude Code's `result`. A follow-up that gets no answer at all (a hung
  // CLI, a dead host) ends with a notice instead of "Thinking" forever; any message from Claude Code disarms it.
  private inTurn = false;
  private turnWatch: ReturnType<typeof setTimeout> | null = null;
  private onTurnSilent: ((ms: number) => void) | null = null;

  /** A user turn with its attached images inline (local runs; a remote host reads them by path instead). */
  private turn(text: string, priority?: "now"): unknown {
    return userTurn(text, priority, this.remote() ? [] : readImages(attachedImagePaths(text, this.cwd)));
  }

  capabilities(): AdapterCaps {
    return { mcp: true, subagents: true, streaming: true, permissions: true, resume: true };
  }

  /** Overridden by RemoteClaudeAdapter: run the Claude Code process on an SSH host instead of locally. */
  protected remote(): RemoteSpawn | null {
    return null;
  }

  start(req: AgentRequest): AsyncIterable<AgentEvent> {
    if (this.started) return this.out;
    this.started = true;
    this.cwd = req.cwd;
    this.input.push(this.turn(req.prompt)); // first turn
    const permissionMode =
      typeof req.extra?.["permissionMode"] === "string" ? (req.extra["permissionMode"] as string) : "auto";
    let stderrTail = "";
    let where = localWhere();
    void (async () => {
      try {
        this.out.push({ t: "status", state: "thinking" });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const mod: any = await import("@anthropic-ai/claude-agent-sdk");
        const remote = this.remote();
        where = remote ? `on ${remote.host}` : localWhere();
        // A GUI-launched Core has no shell PATH: use what detection found. Remote: the host's own `claude`.
        const binary = remote ? "claude" : await findClaudeBinary();
        const extraEnv = req.extra?.["env"] as Record<string, string> | undefined;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const options: any = {
          model: req.model,
          // Remote: the SDK's cwd is local bookkeeping only; the ssh launcher `cd`s on the host.
          cwd: remote ? (process.env.HOME ?? process.cwd()) : req.cwd,
          includePartialMessages: true,
          abortController: this.abort,
          permissionMode,
          // Behave like the CLI in this folder: the user's/project's CLAUDE.md, skills, hooks and settings apply.
          settingSources: ["user", "project", "local"],
          systemPrompt: { type: "preset", preset: "claude_code" },
          // Declares that this host can ask the user questions (renders them inline), which enables AskUserQuestion.
          toolConfig: { askUserQuestion: { previewFormat: "markdown" } },
          ...(binary ? { pathToClaudeCodeExecutable: binary } : {}),
          ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
          ...(req.resumeSessionId
            ? {
                resume: req.resumeSessionId,
                ...(req.extra?.["fork"] ? { forkSession: true, ...(typeof req.extra["resumeSessionAt"] === "string" ? { resumeSessionAt: req.extra["resumeSessionAt"] } : {}) } : {}),
              }
            : {}),
        };
        // The session id Melon chose for a new (or forked) session, so the thread is linked to its native session before
        // the first byte is written (docs/AGENT-SESSIONS.md §6). Local only: an SSH host may run an older CLI.
        const chosen = req.extra?.["sessionId"];
        if (!remote && typeof chosen === "string" && /^[0-9a-f-]{36}$/i.test(chosen) && (!req.resumeSessionId || req.extra?.["fork"]))
          options.sessionId = chosen;
        if (permissionMode === "bypassPermissions") options.allowDangerouslySkipPermissions = true;
        // The UI's Thinking toggle and Effort level map onto the SDK's own options (T3 Code passes them the same way).
        const thinkingOn = req.extra?.["thinking"] !== false;
        const effort = typeof req.extra?.["effort"] === "string" ? (req.extra["effort"] as string) : "high";
        options.effort = ["low", "medium", "high", "xhigh", "max"].includes(effort) ? effort : "high";
        // Summarized, so the reasoning comes back as text the work log can show (newer models omit it by default).
        options.thinking = thinkingOn ? { type: "adaptive", display: "summarized" } : { type: "disabled" };
        // The CLI's last stderr words explain most start-up failures (bad flags, root refusal); keep a tail for them.
        options.stderr = (d: string) => {
          stderrTail = (stderrTail + d).slice(-2000);
        };
        if (remote) options.spawnClaudeCodeProcess = (o: Parameters<RemoteSpawn["spawn"]>[0]) => remote.spawn(o, options.stderr);
        else
          // Spawned here (as the SDK would) so Melon knows the pid: its own Claude Code process must never count as an
          // external holder of the session (docs/AGENT-SESSIONS.md §7.3).
          options.spawnClaudeCodeProcess = (o: { command: string; args: string[]; cwd?: string; env: Record<string, string | undefined>; signal?: AbortSignal }) => {
            const child = spawn(o.command, o.args, { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, signal: o.signal, stdio: ["pipe", "pipe", "pipe"] });
            this.childPid = child.pid;
            child.stderr?.setEncoding("utf8");
            child.stderr?.on("data", (d: string) => options.stderr(d));
            child.on("error", () => {});
            child.once("exit", () => {
              this.childExited?.();
            });
            return child;
          };
        options.canUseTool = (
          toolName: string,
          toolInput: Record<string, unknown>,
          info: { signal?: AbortSignal; suggestions?: unknown[]; title?: string; decisionReason?: string; toolUseID?: string },
        ) => {
          if (toolName === "AskUserQuestion") {
            const raw = (toolInput["questions"] as Array<Record<string, unknown>> | undefined) ?? [];
            const questions: AgentQuestion[] = raw.map((q, i) => ({
              id: String(q["question"] ?? i),
              header: typeof q["header"] === "string" ? q["header"] : undefined,
              question: String(q["question"] ?? ""),
              options: ((q["options"] as Array<Record<string, unknown>> | undefined) ?? []).map((o) => ({
                label: String(o["label"] ?? ""),
                description: typeof o["description"] === "string" ? o["description"] : undefined,
              })),
              multiSelect: Boolean(q["multiSelect"]),
              allowOther: true,
            }));
            return new Promise((resolve) => {
              const id = info.toolUseID ?? randomUUID();
              const settle = (_allow: boolean, _remember: boolean, answers?: Record<string, string[]>): void => {
                this.perms.delete(id);
                // The SDK wants question text → the chosen label(s), comma-joined for multi-select.
                resolve(
                  answers
                    ? { behavior: "allow", updatedInput: { ...toolInput, answers: Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, v.join(", ")])) } }
                    : { behavior: "deny", message: "The user dismissed the question. Pick the most reasonable option, state your assumption, and continue." },
                );
              };
              this.perms.set(id, settle);
              info.signal?.addEventListener("abort", () => settle(false, false), { once: true });
              this.out.push({ t: "question", id, questions });
            });
          }
          return new Promise((resolve) => {
            const id = info.toolUseID ?? randomUUID();
            const settle = (allow: boolean, remember: boolean, _answers?: Record<string, string[]>, why?: string): void => {
              this.perms.delete(id);
              resolve(
                allow
                  ? {
                      behavior: "allow",
                      updatedInput: toolInput,
                      // "Always allow": apply the SDK's own suggestion (e.g. a Bash prefix rule or acceptEdits for the session).
                      // Approving a plan with "auto-accept edits" leaves plan mode for acceptEdits; plain approval keeps asking.
                      ...(toolName === "ExitPlanMode"
                        ? { updatedPermissions: [{ type: "setMode", mode: remember ? "acceptEdits" : "default", destination: "session" }] }
                        : remember && info.suggestions?.length
                          ? { updatedPermissions: info.suggestions }
                          : {}),
                    }
                  : {
                      behavior: "deny",
                      message:
                        toolName === "ExitPlanMode"
                          ? `The user wants the plan changed before you start.${why ? ` Their feedback: ${why}` : ""} Revise the plan and present it again.`
                          : why ? `Denied by user: ${why}` : "Denied by user",
                    },
              );
            };
            this.perms.set(id, settle);
            // The turn was interrupted while a prompt was open: resolve it so nothing is left dangling.
            info.signal?.addEventListener("abort", () => settle(false, false), { once: true });
            this.out.push({ t: "permission_request", id, tool: toolName, args: toolInput, reason: info.title ?? info.decisionReason });
          });
        };
        const q = mod.query({ prompt: this.input, options });
        this.query = q;
        // Claude Code reports its session within seconds of starting. If it never does (a CLI stuck at a prompt,
        // an outdated or broken install, a host that hangs the process), say so instead of "Thinking" forever.
        let heard = false;
        const startMs = startTimeoutMs();
        this.inTurn = true;
        this.onTurnSilent = (ms) => {
          if (this.abort.signal.aborted) return;
          const tail = stderrTail.trim().split("\n").filter(Boolean).slice(-3).join(" — ");
          const said = failureMessage(tail, "Claude Code", where);
          this.out.push(
            said.failure
              ? said
              : {
                  t: "message",
                  role: "system",
                  text: `Claude Code stopped answering ${where}: nothing came back for ${Math.round(ms / 1000)}s after your message.${tail ? ` It said: ${/[.!?:]$/.test(tail) ? tail : tail + "."}` : ""} Resume the session to try again.`,
                  failure: { kind: "start_timeout", action: "retry", ...(tail ? { detail: tail } : {}) },
                },
          );
          this.out.push({ t: "status", state: "error" });
          this.abort.abort();
          this.out.close();
        };
        const watchdog = setTimeout(() => {
          if (heard || this.abort.signal.aborted) return;
          const tail = stderrTail.trim().split("\n").filter(Boolean).slice(-3).join(" — ");
          // What it printed usually says why (a sign-in prompt, an update notice); otherwise it's a start timeout.
          const said = failureMessage(tail, "Claude Code", where);
          this.out.push(
            said.failure
              ? said
              : {
                  t: "message",
                  role: "system",
                  text: `Claude Code didn't start ${where} within ${Math.round(startMs / 1000)}s${binary ? ` (${binary})` : ""}.${tail ? ` It said: ${/[.!?:]$/.test(tail) ? tail : tail + "."}` : " It printed nothing."} Check that \`claude\` runs and is signed in there, then start the session again.`,
                  failure: { kind: "start_timeout", action: "retry", ...(tail ? { detail: tail } : {}) },
                },
          );
          this.out.push({ t: "status", state: "error" });
          this.abort.abort();
          this.out.close();
        }, startMs);
        watchdog.unref?.();
        const mapState: ClaudeMapState = { where };
        let ctx = 0; // the latest API call's prompt size = what the context window currently holds
        for await (const msg of q) {
          if (!heard) {
            heard = true;
            clearTimeout(watchdog);
          }
          this.disarmTurnWatch();
          if (this.abort.signal.aborted) break;
          const m = msg as SdkMessage;
          if (m.type === "result") this.inTurn = false;
          // The plan's 5-hour / weekly usage: once the session is up, then as each turn ends.
          if (m.type === "result" || (m.type === "system" && m.subtype === "init")) this.readPlanUsage();
          const u = m.type === "assistant" ? m.message?.usage : undefined;
          if (u) ctx = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
          for (const ev of mapClaudeMessage(msg, mapState)) {
            this.out.push(ev.t === "usage" && ctx ? { ...ev, contextTokens: ctx } : ev);
            const plan = this.plan.observe(ev);
            if (plan) this.out.push(plan);
          }
        }
      } catch (err) {
        const remote = this.remote();
        const explained = remote?.explain(remote.exitCode());
        const why = [String(err), stderrTail.trim().split("\n").pop() ?? ""].filter((x, i, a) => x && a.indexOf(x) === i).join(" — ");
        const secrets = Object.values((req.extra?.["env"] as Record<string, string> | undefined) ?? {});
        // Known causes (not installed, signed out, too old for the SDK's flags…) get a plain sentence and a fix.
        const m = failureMessage(redactSecrets(explained ?? why, secrets), "Claude Code", where);
        this.out.push(m.failure ? m : { ...m, text: redactSecrets(explained ?? `Claude (Agent SDK) failed: ${why}`, secrets) });
        this.out.push({ t: "status", state: "error" });
      } finally {
        this.disarmTurnWatch();
        this.out.close();
      }
    })();
    return this.out;
  }

  /** Ask Claude Code for the plan's usage windows (at most every 5s) and report them as `rate_limit` events. */
  private readPlanUsage(): void {
    const read = this.query?.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
    if (typeof read !== "function" || Date.now() - this.planAskedAt < 5_000) return;
    this.planAskedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timeout")), 15_000);
      timer.unref?.();
    });
    Promise.race([read.call(this.query), timeout])
      .then((res) => {
        if (this.abort.signal.aborted) return;
        for (const ev of claudePlanLimits(res)) this.out.push(ev);
      })
      // An older Claude Code without the request, a network hiccup, an API-key session: no numbers, nothing shown.
      .catch(() => {})
      .finally(() => clearTimeout(timer));
  }

  send(text: string): void {
    // A follow-up turn → reflect processing immediately (the official SDK has no per-turn "start" signal,
    // so without this the UI stayed on "done" while the next turn was actually running).
    this.out.push({ t: "status", state: "thinking" });
    this.input.push(this.turn(text));
    this.armTurnWatch();
  }

  /** A new turn on an idle session: Claude Code streams its first event within seconds, so silence means it's stuck. */
  private armTurnWatch(): void {
    if (this.inTurn || !this.onTurnSilent || this.abort.signal.aborted) return;
    this.inTurn = true;
    const ms = startTimeoutMs();
    const fire = this.onTurnSilent;
    this.turnWatch = setTimeout(() => {
      this.turnWatch = null;
      fire(ms);
    }, ms);
    this.turnWatch.unref?.();
  }

  private disarmTurnWatch(): void {
    if (this.turnWatch) clearTimeout(this.turnWatch);
    this.turnWatch = null;
  }

  /** Into the running turn: Claude Code picks a `priority: "now"` message up at its next step. */
  steer(text: string): void {
    this.input.push(this.turn(text, "now"));
  }

  /** Claude Code's own /compact: the CLI summarises the conversation and keeps the summary. */
  compact(): void {
    // Compaction can run a while before Claude Code reports anything, so it isn't watched like a message.
    this.out.push({ t: "status", state: "thinking" });
    this.input.push(this.turn("/compact"));
    this.inTurn = true;
  }

  setModel(model: string): void {
    void this.query?.setModel(model);
  }

  setEffort(effort: string): void {
    // The flag-settings layer is the SDK's mid-session switch (the CLI's own /effort uses the same setting).
    void this.query?.applyFlagSettings?.({ effortLevel: effort })?.catch?.(() => {});
  }

  setPermissionMode(mode: string): void {
    void this.query?.setPermissionMode(mode);
  }

  respondToPermission(id: string, decision: PermissionDecision): void {
    const resolve = this.perms.get(id);
    if (!resolve) return;
    this.perms.delete(id);
    resolve(decision.decision === "allow", decision.decision === "allow" && Boolean(decision.remember), decision.decision === "allow" ? decision.answers : undefined, decision.decision === "deny" ? decision.reason : undefined);
  }

  interrupt(): void {
    if (this.query) void this.query.interrupt();
    else this.abort.abort();
  }

  /** The local Claude Code process (undefined until it starts, and for one on an SSH host). */
  pid(): number | undefined {
    return this.childPid;
  }

  /** Resolves once the local Claude Code process has exited (at once when none was started here). */
  exited(): Promise<void> {
    return this.childPid === undefined ? Promise.resolve() : this.childGone;
  }

  /** No more turns, and the Claude Code process is stopped. */
  close(): void {
    this.disarmTurnWatch();
    this.input.close();
    this.abort.abort();
  }
}
