/**
 * Codex rollouts (`<CODEX_HOME or ~/.codex>/sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl[.zst]`), parsed
 * incrementally into turn and item events (docs/AGENT-SESSIONS.md §9.2).
 *
 * A turn is `event_msg/task_started` … `task_complete` / `turn_aborted` (older rollouts with no task events: a user
 * message starts one). Two generations of records describe the same work:
 *   - `response_item`s (the model's own items: message, reasoning, function_call(+_output), custom_tool_call(+_output),
 *     local_shell_call, web_search_call, image_generation_call), in every rollout;
 *   - `event_msg/item_completed` (the app-server's ThreadItems: UserMessage, AgentMessage, Reasoning,
 *     CommandExecution, FileChange, McpToolCall, WebSearch, …), in newer ones.
 * Messages and reasoning carry the same id in both and dedupe. Tool calls don't (a code-mode `exec` cell vs. the
 * commands it ran), so a "rich" rollout (one with ThreadItem tools) takes its tools from the ThreadItems only.
 */
import type { AgentQuestion, ItemPayload, ItemStatus, ItemType, TodoStep, TurnUsage } from "@melon/types";
import { cleanUserText } from "../sessions.js";
import { timeOf } from "./claudeLog.js";
import { readLines } from "./tail.js";
import type { NativeEvent, NativeLine, NativeParser } from "./types.js";

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

const RICH_TYPES = ["CommandExecution", "FileChange", "McpToolCall", "WebSearch", "Extension", "ImageView", "DynamicToolCall", "CollabAgentToolCall"];
const RICH_RE = new RegExp(`"item_completed"[^\\n]*"type":"(${RICH_TYPES.join("|")})"`);

/** Does this rollout record its tool calls as ThreadItems? Looks at its first 2 MB. */
export async function sniffCodexRich(path: string): Promise<boolean> {
  for await (const l of readLines(path, { to: 2 * 1024 * 1024 })) if (RICH_RE.test(l.text)) return true;
  return false;
}

export interface CodexState {
  v: 1;
  turn?: string;
  open?: boolean;
  /** Any `task_started` seen (else a user message starts a turn). */
  tasks?: boolean;
  /** ThreadItem tools: response_item tool calls are skipped. */
  rich?: boolean;
  /** Short hashes of this turn's message texts (the same message arrives as a response_item and a ThreadItem). */
  texts: string[];
  usage?: TurnUsage;
  cwd?: string;
  model?: string;
  /** Call ids of this rollout's `request_user_input` calls (their outputs carry the answers). */
  asks?: string[];
}

const fresh = (rich?: boolean): CodexState => ({ v: 1, texts: [], ...(rich !== undefined ? { rich } : {}) });

const textKey = (role: string, text: string): string => {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (Math.imul(h, 31) + text.charCodeAt(i)) | 0;
  return `${role}:${text.length}:${h}`;
};

const parseJson = (s: unknown): Record<string, unknown> => {
  if (typeof s !== "string") return obj(s);
  try {
    return obj(JSON.parse(s));
  } catch {
    return {};
  }
};

/** Output text of a function/custom tool call (a string, a JSON `{output, metadata}` string, or content parts). */
function outputOf(v: unknown): { text: string; exitCode?: number; durationMs?: number } {
  if (Array.isArray(v)) return { text: v.map((p) => str(obj(p).text) ?? "").filter(Boolean).join("\n") };
  if (typeof v !== "string") return { text: v === undefined || v === null ? "" : JSON.stringify(v) };
  const t = v.trim();
  if (t.startsWith("{")) {
    const j = parseJson(t);
    if (typeof j.output === "string") {
      const md = obj(j.metadata);
      return { text: j.output, ...(num(md.exit_code) !== undefined ? { exitCode: num(md.exit_code) } : {}), ...(num(md.duration_seconds) !== undefined ? { durationMs: Math.round(num(md.duration_seconds)! * 1000) } : {}) };
    }
  }
  const m = /(?:Exit code|Process exited with code):?\s*(-?\d+)/.exec(v);
  return { text: v, ...(m ? { exitCode: Number(m[1]) } : {}) };
}

const shellCommand = (cmd: unknown): string | undefined => {
  if (typeof cmd === "string") return cmd;
  if (!Array.isArray(cmd)) return undefined;
  const parts = cmd.map(String);
  // ["/bin/zsh", "-lc", "<script>"] → the script.
  if (parts.length === 3 && /(^|\/)(ba|z|da)?sh$/.test(parts[0]!) && /^-l?c$/.test(parts[1]!)) return parts[2];
  return parts.join(" ");
};

/** Paths a patch touches ("*** Update File: x", "*** Add File: y", "*** Delete File: z"). */
function patchFiles(patch: string): NonNullable<ItemPayload["changes"]> {
  const out: NonNullable<ItemPayload["changes"]> = [];
  for (const m of patch.matchAll(/^\*\*\* (Update|Add|Delete) File: (.+)$/gm))
    out.push({ path: m[2]!.trim(), kind: m[1] === "Add" ? "create" : m[1] === "Delete" ? "delete" : "modify" });
  return out;
}

function functionItem(name: string, args: Record<string, unknown>, raw: unknown): { type: ItemType; payload: ItemPayload; status?: ItemStatus } {
  const n = name.toLowerCase();
  if (n === "exec_command" || n === "shell" || n === "container.exec" || n === "local_shell") {
    const command = shellCommand(args.cmd ?? args.command);
    return { type: "command_execution", payload: { tool: name, input: args, ...(command ? { command } : {}), ...(str(args.workdir) ? { cwd: str(args.workdir) } : {}) } };
  }
  if (n === "apply_patch") {
    const patch = str(args.input) ?? str(args.patch) ?? (typeof raw === "string" ? raw : "");
    const changes = patchFiles(patch);
    return { type: "file_change", payload: { tool: name, input: patch, ...(changes.length ? { changes, path: changes[0]!.path } : {}) } };
  }
  if (n === "update_plan") {
    const plan = Array.isArray(args.plan) ? args.plan : [];
    const steps: TodoStep[] = plan.map((p) => {
      const o = obj(p);
      const s = str(o.status);
      return { text: str(o.step) ?? "", status: s === "completed" || s === "in_progress" ? s : "pending" };
    });
    return { type: "todo_list", payload: { tool: name, steps, ...(str(args.explanation) ? { explanation: str(args.explanation) } : {}) }, status: "completed" };
  }
  // The agent's questions (Plan mode's request_user_input): a question with its answers, not a raw tool call.
  if (n === "request_user_input") {
    const questions: AgentQuestion[] = (Array.isArray(args.questions) ? args.questions : []).map((x, k) => {
      const q = obj(x);
      return {
        id: str(q.id) ?? `q${k}`,
        question: str(q.question) ?? "",
        ...(str(q.header) ? { header: str(q.header) } : {}),
        options: (Array.isArray(q.options) ? q.options : []).map((o) => {
          const op = obj(o);
          return { label: str(op.label) ?? "", ...(str(op.description) ? { description: str(op.description) } : {}) };
        }),
        allowOther: q.isOther !== false,
        ...(q.isSecret ? { secret: true } : {}),
      };
    });
    return { type: "user_input_request", payload: { tool: name, questions } };
  }
  if (n === "view_image") return { type: "image", payload: { tool: name, input: args, ...(str(args.path) ? { path: str(args.path) } : {}) } };
  if (name.includes("__")) {
    const [server, ...rest] = name.replace(/^mcp__/, "").split("__");
    return { type: "mcp_tool", payload: { tool: name, input: args, ...(server ? { server } : {}), title: rest.join("__") || name } };
  }
  return { type: "dynamic_tool", payload: { tool: name, input: Object.keys(args).length ? args : raw } };
}

export class CodexRolloutParser implements NativeParser {
  private s: CodexState;

  constructor(state?: unknown, rich?: boolean) {
    const s = state as CodexState | undefined;
    this.s = s && s.v === 1 ? { ...fresh(), ...structuredClone(s) } : fresh(rich);
    if (rich !== undefined && this.s.rich === undefined) this.s.rich = rich;
  }
  snapshot(): CodexState {
    return structuredClone(this.s);
  }
  openTurn(): string | undefined {
    return this.s.open ? this.s.turn : undefined;
  }
  head(): string | undefined {
    return this.s.turn;
  }
  get rich(): boolean | undefined {
    return this.s.rich;
  }
  isTurnStart(text: string): boolean {
    return text.includes('"task_started"') && /"type":"event_msg"/.test(text);
  }

  private startTurn(id: string, l: NativeLine, at: number | undefined, out: NativeEvent[]): void {
    this.endTurn("completed", at, out);
    this.s.turn = id;
    this.s.open = true;
    this.s.texts = [];
    delete this.s.usage;
    out.push({ t: "turn", turn: id, text: "", ...(at ? { at } : {}), offset: l.offset });
  }
  private endTurn(outcome: "completed" | "interrupted" | "failed", at: number | undefined, out: NativeEvent[], id?: string): void {
    if (!this.s.turn || !this.s.open) return;
    if (id && id !== this.s.turn) return;
    out.push({ t: "end", turn: this.s.turn, outcome, ...(at ? { at } : {}), ...(this.s.usage ? { usage: this.s.usage } : {}) });
    this.s.open = false;
  }
  private turnFor(l: NativeLine, at: number | undefined, out: NativeEvent[]): string {
    if (this.s.turn && (this.s.open || this.s.tasks)) return this.s.turn;
    // An old rollout (no task events), or records before the first task: a turn of their own.
    this.startTurn(`L${l.offset}`, l, at, out);
    return this.s.turn!;
  }
  /** A message already seen in this turn (as the other kind of record)? */
  private dup(role: string, text: string): boolean {
    const k = textKey(role, text);
    if (this.s.texts.includes(k)) return true;
    this.s.texts.push(k);
    if (this.s.texts.length > 64) this.s.texts.shift();
    return false;
  }

  private user(text: string, id: string, l: NativeLine, at: number | undefined, out: NativeEvent[]): void {
    const clean = cleanUserText(text);
    if (clean === null) return;
    if (this.s.texts.includes(textKey("user", clean))) return; // the same message as the other kind of record
    // No task events: every user message is a turn.
    if (!this.s.tasks && (!this.s.open || this.s.texts.length)) this.startTurn(`L${l.offset}`, l, at, out);
    const turn = this.turnFor(l, at, out);
    if (this.dup("user", clean)) return;
    out.push({ t: "item", turn, id, type: "user_message", status: "completed", payload: { text: clean }, ...(at ? { at } : {}), offset: l.offset });
  }
  private assistant(text: string, id: string, l: NativeLine, at: number | undefined, out: NativeEvent[]): void {
    const t = text.trim();
    if (!t) return;
    const turn = this.turnFor(l, at, out);
    if (this.dup("assistant", t)) return;
    out.push({ t: "item", turn, id, type: "assistant_message", status: "completed", payload: { text: t }, ...(at ? { at } : {}), offset: l.offset });
  }
  private item(ev: Omit<Extract<NativeEvent, { t: "item" }>, "t" | "turn" | "offset" | "at">, l: NativeLine, at: number | undefined, out: NativeEvent[]): void {
    const turn = this.turnFor(l, at, out);
    out.push({ t: "item", turn, ...ev, ...(at ? { at } : {}), offset: l.offset });
  }

  line(l: NativeLine, out: NativeEvent[]): void {
    let r: Record<string, unknown>;
    try {
      r = JSON.parse(l.text) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!r || typeof r !== "object") return;
    const type = str(r.type);
    const p = obj(r.payload);
    const at = timeOf(r.timestamp);
    const L = `L${l.offset}`;
    switch (type) {
      case "session_meta": {
        const src = obj(p.source);
        const ev: NativeEvent = {
          t: "meta",
          ...(str(p.id) ?? str(p.session_id) ? { sessionId: str(p.id) ?? str(p.session_id) } : {}),
          ...(str(p.cwd) ? { cwd: str(p.cwd) } : {}),
          ...(timeOf(p.timestamp) ?? at ? { startedAt: timeOf(p.timestamp) ?? at } : {}),
          ...(str(p.originator) ? { source: str(p.originator) } : {}),
          ...(src.subagent || str(p.source)?.includes("subagent") ? { subagent: true } : {}),
          ...(str(p.thread_source) === "automation" ? { automation: true } : {}),
        };
        if (str(p.cwd)) this.s.cwd = str(p.cwd);
        out.push(ev);
        return;
      }
      case "turn_context": {
        if (str(p.model) && str(p.model) !== this.s.model) {
          this.s.model = str(p.model);
          out.push({ t: "meta", model: str(p.model)! });
        }
        return;
      }
      case "compacted": {
        this.item({ id: L, type: "compaction", status: "completed", payload: { text: "Context compacted", ...(str(p.message) ? { summary: str(p.message) } : {}) } }, l, at, out);
        return;
      }
      case "event_msg":
        this.event(p, l, at, out);
        return;
      case "response_item":
        this.response(p, l, at, out);
        return;
    }
  }

  private event(p: Record<string, unknown>, l: NativeLine, at: number | undefined, out: NativeEvent[]): void {
    const L = `L${l.offset}`;
    switch (str(p.type)) {
      case "task_started": {
        this.s.tasks = true;
        this.startTurn(str(p.turn_id) ?? L, l, at, out);
        return;
      }
      case "task_complete":
        this.endTurn("completed", at, out, str(p.turn_id));
        return;
      case "turn_aborted":
        this.endTurn("interrupted", at, out, str(p.turn_id));
        return;
      case "token_count": {
        const u = obj(obj(p.info).last_token_usage);
        if (!Object.keys(u).length || !this.s.open) return;
        const prev = this.s.usage ?? { inputTokens: 0, outputTokens: 0 };
        this.s.usage = {
          inputTokens: prev.inputTokens + (num(u.input_tokens) ?? 0),
          outputTokens: prev.outputTokens + (num(u.output_tokens) ?? 0),
          cachedInputTokens: (prev.cachedInputTokens ?? 0) + (num(u.cached_input_tokens) ?? 0),
          reasoningTokens: (prev.reasoningTokens ?? 0) + (num(u.reasoning_output_tokens) ?? 0),
        };
        return;
      }
      case "user_message":
        if (str(p.message)) this.user(str(p.message)!, L, l, at, out);
        return;
      case "agent_message":
        if (str(p.message)) this.assistant(str(p.message)!, L, l, at, out);
        return;
      case "agent_reasoning":
        return; // the reasoning response_item carries it
      case "exec_command_end": {
        const id = str(p.call_id);
        if (!id) return;
        const code = num(p.exit_code);
        const output = str(p.aggregated_output) ?? [str(p.stdout), str(p.stderr)].filter(Boolean).join("\n");
        out.push({ t: "update", id, status: code && code !== 0 ? "failed" : "completed", payload: { ...(output ? { output } : {}), ...(code !== undefined ? { exitCode: code } : {}) }, ...(at ? { at } : {}) });
        return;
      }
      case "patch_apply_end": {
        const id = str(p.call_id);
        if (id) out.push({ t: "update", id, status: p.success === false ? "failed" : "completed", ...(str(p.stdout) ? { payload: { output: str(p.stdout) } } : {}), ...(at ? { at } : {}) });
        return;
      }
      case "error": {
        const m = str(p.message);
        if (m) this.item({ id: L, type: "error", status: "completed", payload: { text: m } }, l, at, out);
        return;
      }
      case "item_completed":
        this.threadItem(obj(p.item), l, at, out);
        return;
    }
  }

  /** A ThreadItem (app-server view of an item). */
  private threadItem(it: Record<string, unknown>, l: NativeLine, at: number | undefined, out: NativeEvent[]): void {
    const type = str(it.type) ?? "";
    const id = str(it.id) ?? `L${l.offset}`;
    if (RICH_TYPES.includes(type)) this.s.rich = true;
    const texts = (c: unknown) => (Array.isArray(c) ? c.map((x) => str(obj(x).text) ?? "").filter(Boolean).join("\n\n") : str(c) ?? "");
    const status = (s: unknown, fallback: ItemStatus = "completed"): ItemStatus =>
      s === "failed" ? "failed" : s === "declined" ? "declined" : s === "inProgress" || s === "in_progress" ? "running" : fallback;
    switch (type) {
      case "UserMessage":
        this.user(texts(it.content), id, l, at, out);
        return;
      case "AgentMessage":
        this.assistant(texts(it.content) || (str(it.text) ?? ""), id, l, at, out);
        return;
      case "Reasoning": {
        const t = [...(Array.isArray(it.summary_text) ? it.summary_text : []), ...(Array.isArray(it.summary) ? it.summary : [])].map((x) => (typeof x === "string" ? x : str(obj(x).text) ?? "")).filter(Boolean).join("\n\n");
        if (t && !this.dup("reasoning", t)) this.item({ id, type: "reasoning", status: "completed", payload: { text: t } }, l, at, out);
        return;
      }
      case "CommandExecution": {
        const command = shellCommand(it.command);
        const cwd = str(it.cwd)?.replace(/^file:\/\//, "");
        const d = obj(it.duration);
        const durationMs = num(it.durationMs) ?? (num(d.secs) !== undefined ? Math.round(num(d.secs)! * 1000 + (num(d.nanos) ?? 0) / 1e6) : undefined);
        const code = num(it.exit_code) ?? num(it.exitCode);
        this.item(
          {
            id,
            type: "command_execution",
            status: status(it.status, code && code !== 0 ? "failed" : "completed"),
            payload: {
              tool: "exec_command",
              ...(command ? { command } : {}),
              ...(cwd ? { cwd } : {}),
              ...(str(it.aggregated_output) ?? str(it.aggregatedOutput) ? { output: str(it.aggregated_output) ?? str(it.aggregatedOutput) } : {}),
              ...(code !== undefined ? { exitCode: code } : {}),
              ...(durationMs !== undefined ? { durationMs } : {}),
            },
          },
          l,
          at,
          out,
        );
        return;
      }
      case "FileChange": {
        const ch = it.changes;
        const changes: NonNullable<ItemPayload["changes"]> = Array.isArray(ch)
          ? ch.map((c) => {
              const o = obj(c);
              return { path: str(o.path) ?? "", kind: kindOf(str(obj(o.kind).type) ?? str(o.kind)), ...(str(o.diff) ? { diff: str(o.diff) } : {}) };
            })
          : Object.entries(obj(ch)).map(([path, c]) => {
              const o = obj(c);
              return { path, kind: kindOf(str(o.type)), ...(str(o.unified_diff) ?? str(o.content) ? { diff: str(o.unified_diff) ?? str(o.content) } : {}) };
            });
        const output = [str(it.stdout), str(it.stderr)].filter(Boolean).join("\n");
        this.item({ id, type: "file_change", status: status(it.status), payload: { tool: "apply_patch", changes, ...(changes[0] ? { path: changes[0].path } : {}), ...(output ? { output } : {}) } }, l, at, out);
        return;
      }
      case "McpToolCall": {
        const result = it.result ?? it.error;
        const text = typeof result === "string" ? result : result === undefined ? "" : outputOf(obj(result).content ?? result).text;
        this.item(
          {
            id,
            type: "mcp_tool",
            status: status(it.status, it.error ? "failed" : "completed"),
            payload: { tool: str(it.tool) ?? "mcp", ...(str(it.server) ? { server: str(it.server) } : {}), title: str(it.tool) ?? "MCP tool", input: it.arguments, ...(text ? { output: text } : {}) },
          },
          l,
          at,
          out,
        );
        return;
      }
      case "WebSearch":
        this.item({ id, type: "web_search", status: "completed", payload: { tool: "web_search", ...(str(it.query) ? { query: str(it.query) } : {}) } }, l, at, out);
        return;
      case "Extension": {
        const kind = str(it.kind) ?? "extension";
        const action = obj(it.action);
        if (kind.startsWith("web."))
          this.item({ id, type: action.url ? "web_fetch" : "web_search", status: "completed", payload: { tool: kind, ...(str(it.query) ? { query: str(it.query) } : {}), ...(str(action.url) ? { url: str(action.url) } : {}) } }, l, at, out);
        else this.item({ id, type: "dynamic_tool", status: status(it.status), payload: { tool: kind, input: it.arguments ?? it.action } }, l, at, out);
        return;
      }
      case "ImageView":
        this.item({ id, type: "image", status: "completed", payload: { tool: "view_image", ...(str(it.path) ? { path: str(it.path) } : {}) } }, l, at, out);
        return;
      case "ContextCompaction":
        this.item({ id, type: "compaction", status: "completed", payload: { text: "Context compacted" } }, l, at, out);
        return;
      case "Plan":
        if (str(it.text)) this.item({ id, type: "proposed_plan", status: "completed", payload: { text: str(it.text) } }, l, at, out);
        return;
      case "CollabAgentToolCall":
        this.item({ id, type: "subagent", status: status(it.status), payload: { tool: str(it.tool) ?? "spawn_agent", ...(str(it.prompt) ? { description: str(it.prompt) } : {}) } }, l, at, out);
        return;
      case "DynamicToolCall":
        this.item({ id, type: "dynamic_tool", status: status(it.status), payload: { tool: str(it.tool) ?? "tool", input: it.arguments } }, l, at, out);
        return;
    }
  }

  private response(p: Record<string, unknown>, l: NativeLine, at: number | undefined, out: NativeEvent[]): void {
    const pt = str(p.type);
    const L = `L${l.offset}`;
    const id = str(p.id) ?? L;
    if (pt === "message") {
      const role = str(p.role);
      const parts = Array.isArray(p.content) ? p.content.map(obj) : [];
      if (role === "user") {
        const text = parts.filter((x) => x.type === "input_text").map((x) => str(x.text) ?? "").join("\n\n");
        if (text) this.user(text, id, l, at, out);
      } else if (role === "assistant") {
        const text = parts.filter((x) => x.type === "output_text").map((x) => str(x.text) ?? "").join("\n\n");
        this.assistant(text, id, l, at, out);
      }
      return;
    }
    if (pt === "reasoning") {
      const summary = Array.isArray(p.summary) ? p.summary.map((x) => str(obj(x).text) ?? "").filter(Boolean).join("\n\n") : "";
      if (summary && !this.dup("reasoning", summary)) this.item({ id, type: "reasoning", status: "completed", payload: { text: summary } }, l, at, out);
      return;
    }
    const outputs = pt === "function_call_output" || pt === "custom_tool_call_output";
    if (this.s.rich) {
      // A rich rollout: tools are its ThreadItems (the plan tool has none of its own).
      const plan = pt === "function_call" && str(p.name) === "update_plan";
      // Questions have no ThreadItem of their own either: their call and its output (the answers) are read here.
      const ask = (pt === "function_call" && str(p.name) === "request_user_input") ||
        (outputs && (this.s.asks ?? []).includes(str(p.call_id) ?? ""));
      if (!plan && !ask && (outputs || pt?.endsWith("_call"))) return;
    }
    const callId = str(p.call_id) ?? id;
    switch (pt) {
      case "function_call": {
        const name = str(p.name) ?? "tool";
        const args = parseJson(p.arguments);
        const { type, payload, status } = functionItem(name, args, p.arguments);
        if (type === "user_input_request") this.s.asks = [...(this.s.asks ?? []).slice(-20), callId];
        this.item({ id: callId, type, status: status ?? "running", payload }, l, at, out);
        return;
      }
      case "custom_tool_call": {
        const name = str(p.name) ?? "tool";
        const { type, payload, status } = functionItem(name, name === "apply_patch" ? { input: p.input } : {}, p.input);
        this.item({ id: callId, type, status: status ?? "running", payload }, l, at, out);
        return;
      }
      case "local_shell_call": {
        const action = obj(p.action);
        const command = shellCommand(action.command);
        this.item({ id: callId, type: "command_execution", status: p.status === "completed" ? "completed" : "running", payload: { tool: "local_shell", ...(command ? { command } : {}), ...(str(action.working_directory) ? { cwd: str(action.working_directory) } : {}) } }, l, at, out);
        return;
      }
      case "web_search_call": {
        const action = obj(p.action);
        this.item({ id, type: "web_search", status: "completed", payload: { tool: "web_search", ...(str(action.query) ? { query: str(action.query) } : {}), ...(str(action.url) ? { url: str(action.url) } : {}) } }, l, at, out);
        return;
      }
      case "image_generation_call":
        this.item({ id, type: "image", status: p.status === "failed" ? "failed" : "completed", payload: { tool: "image_generation", ...(str(p.revised_prompt) ? { text: str(p.revised_prompt) } : {}) } }, l, at, out);
        return;
      case "function_call_output":
      case "custom_tool_call_output": {
        // A question's output is its answers: {"answers": {"<question id>": {"answers": ["…"]}}}.
        if ((this.s.asks ?? []).includes(callId)) {
          const got = obj(obj(parseJson(typeof p.output === "string" ? p.output : JSON.stringify(p.output ?? {}))).answers);
          const answers = Object.fromEntries(
            Object.entries(got).map(([k, v]) => [k, (Array.isArray(obj(v).answers) ? (obj(v).answers as unknown[]) : []).map(String)]),
          );
          out.push({ t: "update", id: callId, status: "completed", payload: { answers }, ...(at ? { at } : {}) });
          return;
        }
        const o = outputOf(p.output);
        out.push({
          t: "update",
          id: callId,
          status: o.exitCode !== undefined && o.exitCode !== 0 ? "failed" : "completed",
          payload: { output: o.text, ...(o.exitCode !== undefined ? { exitCode: o.exitCode } : {}), ...(o.durationMs !== undefined ? { durationMs: o.durationMs } : {}) },
          ...(at ? { at } : {}),
        });
        return;
      }
    }
  }
}

function kindOf(k: string | undefined): "create" | "modify" | "delete" | "rename" {
  if (k === "add" || k === "create") return "create";
  if (k === "delete") return "delete";
  if (k === "rename" || k === "move") return "rename";
  return "modify";
}
