/**
 * Claude Agent SDK messages → normalized ProviderEvents (docs/AGENT-SESSIONS.md §10.4, §10.6). Stateful per runtime:
 * it keeps the blocks being streamed, the tool calls, the tasks (subagents, background Bash) and the hooks, so each
 * becomes one item that opens at once and settles when its result arrives.
 *
 * Item keys: a tool call's key is its `tool_use` id, a task without a tool call is `task:<task_id>`, streamed blocks are
 * `a:`/`r:<message id>:<block index>`, hooks `h:<hook id>`. Native ids are the transcript record uuid (`#<block>` for a
 * multi-block record), as the importer writes them (§9.2). Every `item.update` names the Melon turn its item was opened
 * in, so a background task can still settle its row after that turn ended.
 *
 * Turn boundaries, prompt echoes and steers are the runtime's job (runtime.ts); this file maps content only.
 */
import type { AgentFailure, AgentImage, ItemPayload, ItemStatus, ItemType, ProviderEvent, SlashCommand, TodoStep } from "@melon/types";
import { failureMessage } from "../failure.js";
import { splitResultImages } from "../util.js";
import { partialFields, type PartialField } from "./partialJson.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Msg = Record<string, any>;

/** Which item a Claude tool call becomes (§10.2). */
export function claudeToolItemType(tool: string): ItemType {
  const t = tool.toLowerCase();
  if (t === "bash" || t === "powershell") return "command_execution";
  if (t === "edit" || t === "write" || t === "multiedit" || t === "notebookedit") return "file_change";
  if (t === "read") return "file_read";
  if (t === "glob" || t === "grep" || t === "ls") return "file_search";
  if (t === "websearch") return "web_search";
  if (t === "webfetch") return "web_fetch";
  if (t === "task" || t === "agent") return "subagent";
  if (t.startsWith("mcp__")) return "mcp_tool";
  return "dynamic_tool";
}

/** Tools that aren't rows of their own: a request (approval, question, plan) or the todo list shows them. */
const NOT_A_ROW: ReadonlySet<string> = new Set(["AskUserQuestion", "ExitPlanMode", "TodoWrite"]);
/** Task kinds that are an agent working (a subagent), not a command. */
const AGENT_TASKS: ReadonlySet<string> = new Set(["local_agent", "remote_agent", "in_process_teammate", "local_workflow"]);

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const lines = (s: unknown): number => (typeof s === "string" && s ? s.split("\n").length - (s.endsWith("\n") ? 1 : 0) : 0);

/** A tool result's text (Claude returns a string or content blocks). */
export function claudeResultText(r: unknown): string {
  if (typeof r === "string") return r;
  if (r === undefined || r === null) return "";
  if (Array.isArray(r))
    return r
      .map((b) => (b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : typeof b === "string" ? b : JSON.stringify(b)))
      .join("\n");
  try {
    return JSON.stringify(r);
  } catch {
    return String(r);
  }
}

/** What a tool row shows, from the call's input. */
export function claudeToolPayload(name: string, input: unknown): ItemPayload {
  const a = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const type = claudeToolItemType(name);
  const p: ItemPayload = { tool: name, input };
  const path = str(a.file_path) ?? str(a.notebook_path) ?? (type === "file_search" ? undefined : str(a.path));
  if (path) p.path = path;
  if (type === "command_execution") {
    if (str(a.command)) p.command = a.command as string;
    if (str(a.description)) p.description = a.description as string;
    if (a.run_in_background === true) p.background = true;
  } else if (type === "file_search") {
    if (str(a.pattern)) p.query = a.pattern as string;
    if (str(a.path)) p.path = a.path as string;
  } else if (type === "web_search") {
    if (str(a.query)) p.query = a.query as string;
  } else if (type === "web_fetch") {
    if (str(a.url)) p.url = a.url as string;
  } else if (type === "subagent") {
    if (str(a.description)) p.description = a.description as string;
    if (str(a.subagent_type)) p.subagentType = a.subagent_type as string;
    if (a.run_in_background === true) p.background = true;
  } else if (type === "mcp_tool") {
    const [, server, ...rest] = name.split("__");
    if (server) p.server = server;
    if (rest.length) p.title = rest.join("__");
  } else if (type === "file_change") {
    const changes = fileChanges(name, a);
    if (changes.length) p.changes = changes;
  }
  return p;
}

/** Line counts of an edit from its input (refined from the tool's structured patch once it ran). */
function fileChanges(name: string, a: Record<string, unknown>): NonNullable<ItemPayload["changes"]> {
  const path = str(a.file_path) ?? str(a.notebook_path);
  if (!path) return [];
  const n = name.toLowerCase();
  if (n === "write") return [{ path, kind: "modify", add: lines(a.content), del: 0 }];
  if (n === "edit") return [{ path, kind: "modify", add: lines(a.new_string), del: lines(a.old_string) }];
  if (n === "multiedit" && Array.isArray(a.edits)) {
    let add = 0;
    let del = 0;
    for (const e of a.edits as Array<Record<string, unknown>>) {
      add += lines(e?.new_string);
      del += lines(e?.old_string);
    }
    return [{ path, kind: "modify", add, del }];
  }
  if (n === "notebookedit") return [{ path, kind: "modify", add: lines(a.new_source), del: 0 }];
  return [{ path, kind: "modify" }];
}

/** A file change from the tool's structured result (`structuredPatch`, Write's `type: "create"`): exact counts + diff. */
function changesFromResult(tool: { payload: ItemPayload }, r: Record<string, unknown>): ItemPayload["changes"] | undefined {
  const patch = r.structuredPatch;
  const path = str(r.filePath) ?? tool.payload.path;
  if (!path) return undefined;
  const kind = r.type === "create" ? ("create" as const) : ("modify" as const);
  if (!Array.isArray(patch)) return r.type === "create" ? [{ path, kind, add: lines(r.content), del: 0 }] : undefined;
  let add = 0;
  let del = 0;
  const diff: string[] = [`--- a/${path}`, `+++ b/${path}`];
  for (const h of patch as Array<Record<string, unknown>>) {
    diff.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`);
    for (const l of (h.lines as string[] | undefined) ?? []) {
      if (l.startsWith("+")) add++;
      else if (l.startsWith("-")) del++;
      diff.push(l);
    }
  }
  if (kind === "create" && !patch.length) add = lines(r.content);
  return [{ path, kind, add, del, ...(patch.length ? { diff: diff.join("\n") } : {}) }];
}

function todoSteps(input: unknown): TodoStep[] {
  const todos = ((input as { todos?: Array<{ content?: string; status?: string }> } | undefined)?.todos ?? []);
  return todos.map((t) => ({ text: t.content ?? "", status: t.status === "completed" ? "completed" : t.status === "in_progress" ? "in_progress" : "pending" }));
}

interface Block {
  key: string;
  type: "text" | "reasoning" | "tool";
  index: number;
  /** Assistant text/thinking already settled by its `assistant` message. */
  done: boolean;
  opened: boolean;
  buf: string;
  /** tool_use: the streamed input so far and the fields already shown. */
  json?: string;
  shown?: Partial<Record<PartialField, string>>;
  shownAt?: number;
}

interface ToolInfo {
  key: string;
  turnId?: string;
  name: string;
  type: ItemType;
  payload: ItemPayload;
  background: boolean;
  taskId?: string;
  elapsedMs?: number;
  done: boolean;
}

interface TaskInfo {
  key: string;
  turnId?: string;
  kind: "agent" | "bash" | "other";
  toolUseId?: string;
  background: boolean;
  running: boolean;
  /** What it is, in the agent's words (the task's description). */
  label?: string;
}

export interface ClaudeMapOptions {
  /** "on this Mac": failure wording. */
  where: string;
  /** Move an image a tool returned out of the event (to a file beside the thread); default keeps the base64. */
  storeImage?(img: { mime: string; data: string }): AgentImage;
  /** Redact secrets from provider words. */
  redact?(text: string): string;
}

/** A Bash task Claude started (the runtime tails its output file). */
export interface BashTaskStart {
  taskId: string;
  key: string;
  turnId?: string;
  sessionId: string;
  background: boolean;
  /** A background task's output file (foreground ones are found under Claude's temp root). */
  outputFile?: string;
}

export class ClaudeMapper {
  /** The Melon turn new items belong to (set by the runtime at dispatch). */
  turnId: string | undefined;
  /** The failure an assistant message already reported this turn (the result then adds nothing). */
  lastFailure: { message: string; failure?: AgentFailure } | null = null;
  /** The prompt size of the latest root API call = what the context window holds now. */
  contextTokens = 0;
  contextWindow: number | undefined;
  /** The usage-limit reset Claude reported (for a failure's "resets at"). */
  resetsAt: number | undefined;
  /** Called for each Bash task Claude starts. */
  onBashTask: ((t: BashTaskStart) => void) | null = null;
  /** Called when a task ends (stop its output tail). */
  onTaskEnd: ((taskId: string, outputFile?: string) => void) | null = null;

  private blocks = new Map<string, Map<number, Block>>();
  /** The message being streamed, per parent tool call ("" = the main conversation). */
  private streaming = new Map<string, string>();
  private tools = new Map<string, ToolInfo>();
  private tasks = new Map<string, TaskInfo>();
  private hooks = new Map<string, { name: string; event: string; output: string; opened: boolean; turnId?: string }>();
  private initSeen = false;
  private slashKey = "";
  private taskPlan = new Map<string, TodoStep>();
  private taskPlanNext = 1;

  constructor(private o: ClaudeMapOptions) {}

  /** Claude Code's own list of live background tasks (`background_tasks_changed`, id → type), once it sent one: the
   *  authority on what still runs (a missed completion notice can't leave a task "running" forever). Null before. */
  private level: Map<string, string> | null = null;
  /** Each listed task's description (for "Waiting on …"). */
  private levelLabels = new Map<string, string>();

  /** The background work still running, as the conversation shows it ("Waiting on 2 background tasks"). */
  backgroundList(): { id: string; kind: "command" | "agent" | "monitor" | "task"; label?: string }[] {
    const kindOf = (type: string | undefined, k?: TaskInfo["kind"]): "command" | "agent" | "monitor" | "task" =>
      type === "local_agent" || k === "agent" ? "agent" : type === "local_bash" || k === "bash" ? "command" : type === "monitor" ? "monitor" : "task";
    return this.backgroundTasks().ids.map((id) => {
      const t = this.tasks.get(id);
      const label = this.levelLabels.get(id) ?? t?.label;
      return { id, kind: kindOf(this.level?.get(id), t?.kind), ...(label ? { label: label.slice(0, 160) } : {}) };
    });
  }

  /** Tasks still running in the background (subagents or Bash): the idle TTL waits, an agent task holds the turn. */
  backgroundTasks(): { agents: number; commands: number; ids: string[] } {
    let agents = 0;
    let commands = 0;
    const ids: string[] = [];
    if (this.level) {
      for (const [id, type] of this.level) {
        ids.push(id);
        if (type === "local_agent") agents++;
        else commands++;
      }
      return { agents, commands, ids };
    }
    for (const [id, t] of this.tasks) {
      if (!t.running || !t.background) continue;
      ids.push(id);
      if (t.kind === "agent") agents++;
      else commands++;
    }
    return { agents, commands, ids };
  }
  /** The row of a task (a background command's final output goes there). */
  keyOfTask(taskId: string): { key: string; turnId?: string } | undefined {
    const t = this.tasks.get(taskId);
    return t ? { key: t.key, ...(t.turnId ? { turnId: t.turnId } : {}) } : undefined;
  }
  /** Every running task (interrupt stops background ones first). */
  runningTaskIds(): string[] {
    return [...this.tasks].filter(([, t]) => t.running && t.background).map(([id]) => id);
  }

  /** A new Melon turn: forget the previous one's streaming state (tool and task rows stay addressable). */
  beginTurn(turnId: string): void {
    this.turnId = turnId;
    this.blocks.clear();
    this.streaming.clear();
    this.lastFailure = null;
    for (const [id, t] of this.tools) if (t.done && !t.background) this.tools.delete(id);
  }

  private upd(key: string, turnId: string | undefined, e: Omit<Extract<ProviderEvent, { t: "item.update" }>, "t" | "key" | "turnId">): ProviderEvent {
    return { t: "item.update", key, ...e, ...(turnId ?? this.turnId ? { turnId: turnId ?? this.turnId } : {}) } as ProviderEvent;
  }

  private redact(s: string): string {
    return this.o.redact ? this.o.redact(s) : s;
  }

  map(m: Msg): ProviderEvent[] {
    const out: ProviderEvent[] = [];
    switch (m.type) {
      case "stream_event":
        this.streamEvent(m, out);
        break;
      case "assistant":
        this.assistant(m, out);
        break;
      case "user":
        this.user(m, out);
        break;
      case "system":
        this.system(m, out);
        break;
      case "tool_progress": {
        const t = this.tools.get(m.tool_use_id);
        const ms = Math.round(Number(m.elapsed_time_seconds ?? 0) * 1000);
        if (t) t.elapsedMs = ms;
        if (m.tool_use_id) out.push({ t: "tool.progress", key: m.tool_use_id, elapsedMs: ms });
        break;
      }
      case "tool_use_summary": {
        const summary = str(m.summary);
        if (!summary) break;
        for (const id of (m.preceding_tool_use_ids as string[] | undefined) ?? []) {
          const t = this.tools.get(id);
          if (t) out.push(this.upd(t.key, t.turnId, { payload: { groupLabel: summary } }));
        }
        break;
      }
      case "rate_limit_event": {
        const i = m.rate_limit_info as { status?: "allowed" | "allowed_warning" | "rejected"; rateLimitType?: string; resetsAt?: number; utilization?: number } | undefined;
        if (i?.status === "rejected" && i.resetsAt) this.resetsAt = i.resetsAt * 1000;
        if (i?.status && i.rateLimitType && typeof i.utilization === "number")
          out.push({ t: "limits", limit: { window: i.rateLimitType, used: i.utilization, status: i.status, at: Date.now(), ...(i.resetsAt ? { resetsAt: i.resetsAt * 1000 } : {}) } });
        break;
      }
      case "auth_status":
        if (m.error) out.push(this.notice(`auth-${m.uuid ?? Date.now()}`, "error", this.redact(String(m.error))));
        else if (m.isAuthenticating) out.push({ t: "live", hint: "Signing in to Claude…" });
        break;
      default:
        break; // command_lifecycle, prompt_suggestion, conversation_reset, … (the runtime reads what it needs)
    }
    return out;
  }

  private notice(key: string, type: "system_notice" | "error", text: string, extra: ItemPayload = {}): ProviderEvent {
    return { t: "item.open", key, type, payload: { text, ...extra }, status: "completed", streaming: false };
  }

  // ── streaming ─────────────────────────────────────────────────────────────────────────────────────────────────

  private streamEvent(m: Msg, out: ProviderEvent[]): void {
    const ev = m.event as Msg | undefined;
    if (!ev) return;
    const parent = (m.parent_tool_use_id as string | null) ?? "";
    switch (ev.type) {
      case "message_start": {
        const id = String(ev.message?.id ?? m.uuid ?? "");
        this.streaming.set(parent, id);
        if (!this.blocks.has(id)) this.blocks.set(id, new Map());
        const u = ev.message?.usage as Msg | undefined;
        if (!parent && u) this.contextTokens = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
        break;
      }
      case "content_block_start": {
        const id = this.streaming.get(parent);
        if (!id) break;
        const cb = ev.content_block as Msg | undefined;
        const index = Number(ev.index ?? 0);
        const blocks = this.blocks.get(id)!;
        if (cb?.type === "text") {
          const b: Block = { key: `a:${id}:${index}`, type: "text", index, done: false, opened: true, buf: "" };
          blocks.set(index, b);
          out.push({ t: "item.open", key: b.key, type: "assistant_message", payload: { text: "" }, streaming: true, ...(parent ? { parentKey: parent } : {}) });
        } else if (cb?.type === "thinking") {
          // Opened with its first words: a signature-only block (thinking not displayed) is no row.
          blocks.set(index, { key: `r:${id}:${index}`, type: "reasoning", index, done: false, opened: false, buf: "" });
        } else if (cb?.type === "tool_use" && typeof cb.id === "string") {
          const b: Block = { key: cb.id, type: "tool", index, done: false, opened: false, buf: "", json: "" };
          blocks.set(index, b);
          const name = String(cb.name ?? "tool");
          if (!NOT_A_ROW.has(name)) {
            b.opened = true;
            this.openTool(cb.id, name, {}, out, parent || undefined);
          }
        }
        break;
      }
      case "content_block_delta": {
        const id = this.streaming.get(parent);
        const b = id ? this.blocks.get(id)?.get(Number(ev.index ?? 0)) : undefined;
        const d = ev.delta as Msg | undefined;
        if (!b || !d || b.done) break;
        if (d.type === "text_delta" && d.text && b.type === "text") {
          b.buf += d.text;
          out.push({ t: "item.append", key: b.key, kind: "text", text: d.text });
        } else if (d.type === "thinking_delta" && d.thinking && b.type === "reasoning") {
          if (!b.opened) {
            b.opened = true;
            out.push({ t: "item.open", key: b.key, type: "reasoning", payload: { text: "" }, streaming: true, ...(parent ? { parentKey: parent } : {}) });
          }
          b.buf += d.thinking;
          out.push({ t: "item.append", key: b.key, kind: "reasoning", text: d.thinking });
        } else if (d.type === "input_json_delta" && typeof d.partial_json === "string" && b.type === "tool" && b.opened) {
          b.json = (b.json ?? "") + d.partial_json;
          out.push({ t: "item.append", key: b.key, kind: "tool_input", text: d.partial_json });
          this.earlyFields(b, out);
        }
        break;
      }
      default:
        break; // content_block_stop / message_delta / message_stop: the assistant message settles the blocks
    }
  }

  /** "Writing src/app.ts…" before the call is complete: the path and command as soon as the input names them. */
  private earlyFields(b: Block, out: ProviderEvent[]): void {
    const { fields, complete } = partialFields(b.json ?? "");
    const t = this.tools.get(b.key);
    if (!t) return;
    const shown = (b.shown ??= {});
    const payload: ItemPayload = {};
    const now = Date.now();
    for (const k of ["file_path", "notebook_path", "path", "pattern", "query", "url", "description", "subagent_type"] as const) {
      const v = fields[k];
      if (!v || !complete.has(k) || shown[k] === v) continue;
      shown[k] = v;
      if (k === "file_path" || k === "notebook_path" || k === "path") payload.path = v;
      else if (k === "pattern" || k === "query") payload.query = v;
      else if (k === "url") payload.url = v;
      else if (k === "description") payload.description = v;
      else if (k === "subagent_type") payload.subagentType = v;
    }
    // A command grows as it streams: show it at most every 250 ms, and once it is complete.
    const cmd = fields.command;
    if (cmd && shown.command !== cmd && (complete.has("command") || !b.shownAt || now - b.shownAt >= 250)) {
      shown.command = cmd;
      b.shownAt = now;
      payload.command = cmd;
    }
    if (Object.keys(payload).length) {
      t.payload = { ...t.payload, ...payload };
      out.push(this.upd(t.key, t.turnId, { payload }));
    }
  }

  // ── messages ──────────────────────────────────────────────────────────────────────────────────────────────────

  private openTool(id: string, name: string, input: unknown, out: ProviderEvent[], parentKey?: string, nativeId?: string): ToolInfo {
    const type = claudeToolItemType(name);
    const payload = claudeToolPayload(name, input);
    const info: ToolInfo = { key: id, ...(this.turnId ? { turnId: this.turnId } : {}), name, type, payload, background: payload.background === true, done: false };
    this.tools.set(id, info);
    out.push({ t: "item.open", key: id, type, payload, status: "running", streaming: false, ...(parentKey ? { parentKey } : {}), ...(nativeId ? { nativeId } : {}) });
    return info;
  }

  /**
   * Native ids as the importer writes them (native/types.ts): the record uuid (`uuid#<block>` for a multi-block
   * record) or the tool_use id, and `<agentId>/<id>` for a subagent's records (its own transcript).
   */
  private nid(m: Msg, id: string): string {
    const agent = str(m.agent_id) ?? (m.parent_tool_use_id ? this.tools.get(String(m.parent_tool_use_id))?.taskId : undefined);
    return agent ? `${agent}/${id}` : id;
  }

  private assistant(m: Msg, out: ProviderEvent[]): void {
    const parent = (m.parent_tool_use_id as string | null) ?? undefined;
    const content = m.message?.content as Array<Msg> | string | undefined;
    const u = m.message?.usage as Msg | undefined;
    if (!parent && u) this.contextTokens = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    // A failed API call: Claude Code puts its explanation ("Not logged in · Please run /login") in the message text.
    if (m.error && m.error !== "max_output_tokens") {
      const text = typeof content === "string" ? content : (content ?? []).map((b) => b.text ?? "").join(" ").trim();
      const said = failureMessage(this.redact(text || String(m.error)), "Claude Code", this.o.where, { code: m.error, status: m.api_error_status, resetsAt: this.resetsAt });
      this.lastFailure = { message: said.text, ...(said.failure ? { failure: said.failure } : {}) };
      out.push(this.notice(`err:${m.uuid ?? Date.now()}`, "error", said.text, said.failure ? { failure: said.failure } : {}));
      return;
    }
    const msgId = String(m.message?.id ?? "");
    const blocks = msgId ? this.blocks.get(msgId) : undefined;
    const list = typeof content === "string" ? [{ type: "text", text: content }] : (content ?? []);
    list.forEach((b, i) => {
      const nativeId = m.uuid ? this.nid(m, list.length > 1 ? `${m.uuid}#${i}` : String(m.uuid)) : undefined;
      if (b.type === "text" || b.type === "thinking") {
        const kind = b.type === "text" ? "text" : "reasoning";
        const text = String((b.type === "text" ? b.text : b.thinking) ?? "");
        const streamed = blocks ? [...blocks.values()].find((x) => x.type === kind && !x.done) : undefined;
        if (streamed) {
          streamed.done = true;
          const final = text || streamed.buf;
          if (!streamed.opened) {
            if (!final) return;
            out.push({ t: "item.open", key: streamed.key, type: "reasoning", payload: { text: final }, status: "completed", streaming: false, ...(nativeId ? { nativeId } : {}), ...(parent ? { parentKey: parent } : {}) });
            return;
          }
          out.push(this.upd(streamed.key, undefined, { status: "completed", streaming: false, payload: { text: final } }));
          if (nativeId) out.push({ t: "item.open", key: streamed.key, type: kind === "text" ? "assistant_message" : "reasoning", payload: {}, ...(nativeId ? { nativeId } : {}) });
          return;
        }
        if (!text) return;
        const key = `${kind === "text" ? "a" : "r"}:${msgId || m.uuid}:${i}`;
        out.push({ t: "item.open", key, type: kind === "text" ? "assistant_message" : "reasoning", payload: { text }, status: "completed", streaming: false, ...(nativeId ? { nativeId } : {}), ...(parent ? { parentKey: parent } : {}) });
        return;
      }
      if (b.type !== "tool_use" || typeof b.id !== "string") return;
      const name = String(b.name ?? "tool");
      // A tool call's native id is its tool_use id (what the matching tool_result names), as the importer writes it.
      const toolNativeId = this.nid(m, b.id);
      if (name === "TodoWrite") {
        out.push({ t: "item.open", key: "todo", type: "todo_list", payload: { steps: todoSteps(b.input) }, status: "completed", streaming: false });
        return;
      }
      if (name === "TaskCreate" || name === "TaskUpdate") this.trackTaskPlan(name, b.input, out);
      if (NOT_A_ROW.has(name)) return;
      const streamed = blocks ? [...blocks.values()].find((x) => x.key === b.id) : undefined;
      if (streamed) streamed.done = true;
      const known = this.tools.get(b.id);
      if (known) {
        const payload = { ...claudeToolPayload(name, b.input), ...(known.payload.background ? { background: true } : {}), ...(known.taskId ? { taskId: known.taskId } : {}) };
        known.payload = payload;
        known.background = known.background || payload.background === true;
        out.push({ t: "item.open", key: b.id, type: known.type, payload, nativeId: toolNativeId });
      } else this.openTool(b.id, name, b.input, out, parent, toolNativeId);
    });
  }

  /** Newer Claude Code builds track work with TaskCreate/TaskUpdate instead of TodoWrite: the same todo list. */
  private trackTaskPlan(name: string, input: unknown, out: ProviderEvent[]): void {
    const a = (input ?? {}) as Record<string, unknown>;
    if (name === "TaskCreate" && typeof a.subject === "string") this.taskPlan.set(String(this.taskPlanNext++), { text: a.subject, status: "pending" });
    else if (name === "TaskUpdate" && typeof a.taskId === "string") {
      const t = this.taskPlan.get(a.taskId);
      if (!t) return;
      if (a.status === "deleted") this.taskPlan.delete(a.taskId);
      else {
        if (typeof a.subject === "string") t.text = a.subject;
        if (a.status === "pending" || a.status === "in_progress" || a.status === "completed") t.status = a.status;
      }
    } else return;
    out.push({ t: "item.open", key: "todo", type: "todo_list", payload: { steps: [...this.taskPlan.values()].map((x) => ({ ...x })) }, status: "completed", streaming: false });
  }

  private user(m: Msg, out: ProviderEvent[]): void {
    if (m.isReplay) return;
    const content = m.message?.content;
    if (!Array.isArray(content)) return;
    const structured = (m.tool_use_result && typeof m.tool_use_result === "object" ? m.tool_use_result : {}) as Record<string, unknown>;
    for (const b of content as Msg[]) {
      if (b.type !== "tool_result" || typeof b.tool_use_id !== "string") continue;
      const t = this.tools.get(b.tool_use_id);
      if (!t) continue;
      const { result, images } = splitResultImages(b.content);
      const text = claudeResultText(result);
      const payload: ItemPayload = { output: this.o.redact ? this.o.redact(text) : text };
      if (images.length) payload.images = images.map((i) => (this.o.storeImage ? this.o.storeImage(i) : i));
      const isError = b.is_error === true;
      if (isError) payload.isError = true;
      if (t.elapsedMs !== undefined) payload.elapsedMs = t.elapsedMs;
      if (t.type === "command_execution") {
        const code = /exit code (\d+)/i.exec(String(structured.returnCodeInterpretation ?? (isError ? text : "")))?.[1];
        if (code) payload.exitCode = Number(code);
        else if (!isError && structured.interrupted !== true && !t.background) payload.exitCode = 0;
        if (t.elapsedMs !== undefined) payload.durationMs = t.elapsedMs;
        if (typeof structured.backgroundTaskId === "string") {
          payload.taskId = structured.backgroundTaskId;
          payload.background = true;
          t.background = true;
          t.taskId = structured.backgroundTaskId;
        }
      } else if (t.type === "file_change" && !isError) {
        const changes = changesFromResult(t, structured);
        if (changes) payload.changes = changes;
      } else if (t.type === "subagent") {
        if (typeof structured.totalTokens === "number") payload.tokens = structured.totalTokens;
        if (typeof structured.totalToolUseCount === "number") payload.toolUses = structured.totalToolUseCount;
        if (typeof structured.totalDurationMs === "number") payload.elapsedMs = structured.totalDurationMs;
        if (structured.status === "async_launched" || structured.isAsync === true) {
          // "Async agent launched…" is internal metadata (never shown); the task notification brings the real end.
          t.background = true;
          payload.background = true;
          delete payload.output;
        }
      }
      t.payload = { ...t.payload, ...payload };
      // A background command or subagent keeps running past its call: its task notification settles the row.
      const status: ItemStatus = t.background && !isError ? "running" : isError ? (structured.interrupted === true ? "interrupted" : "failed") : "completed";
      if (status !== "running") t.done = true;
      out.push(this.upd(t.key, t.turnId, { payload, ...(status !== "running" ? { status } : {}) }));
    }
  }

  // ── system messages ───────────────────────────────────────────────────────────────────────────────────────────

  private system(m: Msg, out: ProviderEvent[]): void {
    switch (m.subtype) {
      case "init": {
        if (typeof m.session_id === "string") {
          if (!this.initSeen) out.push({ t: "native", nativeId: m.session_id });
          this.initSeen = true;
        }
        const slash = Array.isArray(m.slash_commands) ? (m.slash_commands as string[]) : [];
        const key = slash.join(" ");
        const meta: Extract<ProviderEvent, { t: "meta" }> = { t: "meta" };
        if (key !== this.slashKey) {
          this.slashKey = key;
          meta.slashCommands = slash.map((name) => ({ name }));
        }
        if (typeof m.permissionMode === "string") meta.permissionMode = m.permissionMode;
        if (Object.keys(meta).length > 1) out.push(meta);
        break;
      }
      case "commands_changed": {
        const cmds: SlashCommand[] = ((m.commands as Array<{ name?: string; description?: string }> | undefined) ?? [])
          .filter((c) => c?.name)
          .map((c) => ({ name: c.name!, ...(c.description ? { description: c.description } : {}) }));
        this.slashKey = cmds.map((c) => c.name).join(" ");
        out.push({ t: "meta", slashCommands: cmds });
        break;
      }
      case "status":
        if (m.status === "compacting") out.push({ t: "live", phase: "compacting" });
        else if (m.status === "requesting") out.push({ t: "live", phase: "requesting" });
        if (typeof m.permissionMode === "string") out.push({ t: "meta", permissionMode: m.permissionMode });
        if (m.compact_result === "failed") out.push(this.notice(`compact-${m.uuid ?? Date.now()}`, "system_notice", `Compacting failed${m.compact_error ? `: ${this.redact(String(m.compact_error))}` : "."}`, { notice: "warning" }));
        break;
      case "api_retry": {
        const why =
          m.error === "rate_limit" ? "Rate limited" : m.error === "overloaded" ? "Overloaded" : m.error === "authentication_failed" ? "Sign-in refused" : m.error_status ? `Error ${m.error_status}` : "No answer";
        out.push({ t: "live", phase: "retrying", retry: { attempt: Number(m.attempt ?? 1), ...(m.max_retries ? { max: Number(m.max_retries) } : {}), ...(m.retry_delay_ms ? { delayMs: Number(m.retry_delay_ms) } : {}), why } });
        break;
      }
      case "thinking_tokens":
        if (typeof m.estimated_tokens === "number") out.push({ t: "live", phase: "thinking", thinkingTokens: m.estimated_tokens });
        break;
      case "compact_boundary": {
        const c = (m.compact_metadata ?? {}) as Msg;
        const pre = Number(c.pre_tokens ?? 0);
        const post = c.post_tokens !== undefined ? Number(c.post_tokens) : undefined;
        const k = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
        out.push({
          t: "item.open",
          key: `compact:${m.uuid ?? Date.now()}`,
          type: "compaction",
          payload: {
            text: `Compacted${pre ? ` · ${k(pre)}${post !== undefined ? ` → ${k(post)}` : ""} tokens` : ""}`,
            trigger: c.trigger === "manual" ? "manual" : "auto",
            ...(pre ? { preTokens: pre } : {}),
            ...(post !== undefined ? { postTokens: post } : {}),
            ...(c.duration_ms ? { durationMs: Number(c.duration_ms) } : {}),
          },
          status: "completed",
          streaming: false,
        });
        if (post !== undefined) this.contextTokens = post;
        break;
      }
      case "permission_denied": {
        const t = this.tools.get(m.tool_use_id);
        const what = t?.payload.command ? `${m.tool_name}(${t.payload.command})` : t?.payload.path ? `${m.tool_name}(${t.payload.path})` : String(m.tool_name ?? "tool");
        const why = str(m.decision_reason) ?? str(m.message);
        out.push(this.notice(`deny:${m.tool_use_id ?? m.uuid}`, "system_notice", `Not allowed: ${what}${why ? ` · ${this.redact(why)}` : ""}`, { notice: "denial", tool: String(m.tool_name ?? "") }));
        if (t && !t.done) {
          t.done = true;
          out.push(this.upd(t.key, t.turnId, { status: "declined" }));
        }
        break;
      }
      case "notification":
        if (m.priority === "high" || m.priority === "immediate") out.push(this.notice(`note:${m.key ?? m.uuid}`, "system_notice", String(m.text ?? ""), { notice: "info" }));
        else if (m.text) out.push({ t: "live", hint: String(m.text) });
        break;
      case "local_command_output":
        if (m.content) out.push(this.notice(`cmd:${m.uuid ?? Date.now()}`, "system_notice", String(m.content), { notice: "info" }));
        break;
      case "informational":
        if (m.content) out.push(this.notice(`info:${m.uuid ?? Date.now()}`, "system_notice", String(m.content), { notice: m.level === "warning" ? "warning" : "info" }));
        break;
      case "memory_recall": {
        const mem = (m.memories as Array<{ path?: string }> | undefined) ?? [];
        if (mem.length)
          out.push(this.notice(`mem:${m.uuid ?? Date.now()}`, "system_notice", `Recalled ${mem.length} ${mem.length === 1 ? "memory" : "memories"}: ${mem.map((x) => x.path).filter(Boolean).join(", ")}`, { notice: "info" }));
        break;
      }
      case "model_refusal_fallback":
        out.push(this.notice(`reroute:${m.uuid ?? Date.now()}`, "system_notice", str(m.content) ?? `Switched to ${m.fallback_model} after a refusal.`, { notice: "reroute" }));
        break;
      case "session_writes_lost":
        out.push(this.notice(`writes:${m.uuid ?? Date.now()}`, "system_notice", `Claude Code couldn't save the session (${m.error_code === "EDQUOT" ? "disk quota" : "disk full"}).`, { notice: "warning" }));
        break;
      case "hook_started":
        this.hooks.set(String(m.hook_id), { name: String(m.hook_name ?? ""), event: String(m.hook_event ?? ""), output: "", opened: false, ...(this.turnId ? { turnId: this.turnId } : {}) });
        break;
      case "hook_progress": {
        const h = this.hooks.get(String(m.hook_id)) ?? { name: String(m.hook_name ?? ""), event: String(m.hook_event ?? ""), output: "", opened: false };
        this.hooks.set(String(m.hook_id), h);
        h.output = String(m.output ?? `${m.stdout ?? ""}${m.stderr ?? ""}`);
        const key = `h:${m.hook_id}`;
        if (!h.opened) {
          h.opened = true;
          out.push({ t: "item.open", key, type: "hook", payload: { text: `${h.event} hook ${h.name}`.trim(), hook: { name: h.name, event: h.event, output: h.output } }, status: "running", streaming: false });
        } else out.push(this.upd(key, h.turnId, { payload: { hook: { name: h.name, event: h.event, output: h.output } } }));
        break;
      }
      case "hook_response": {
        const id = String(m.hook_id);
        const h = this.hooks.get(id) ?? { name: String(m.hook_name ?? ""), event: String(m.hook_event ?? ""), output: "", opened: false };
        this.hooks.delete(id);
        const output = String(m.output || `${m.stdout ?? ""}${m.stderr ?? ""}`).trim();
        const outcome = String(m.outcome ?? "success");
        // A hook that passed silently isn't worth a row; one that failed or said something is.
        if (!h.opened && outcome === "success" && !output) break;
        const hook = { name: h.name, event: h.event, outcome, ...(typeof m.exit_code === "number" ? { exitCode: m.exit_code } : {}), ...(output ? { output: this.redact(output) } : {}) };
        const status: ItemStatus = outcome === "success" ? "completed" : outcome === "cancelled" ? "interrupted" : "failed";
        const text = `${h.event} hook ${h.name}${outcome === "success" ? "" : ` · ${outcome === "error" ? "failed" : outcome}`}`.trim();
        if (h.opened) out.push(this.upd(`h:${id}`, h.turnId, { status, payload: { text, hook } }));
        else out.push({ t: "item.open", key: `h:${id}`, type: "hook", payload: { text, hook }, status, streaming: false });
        break;
      }
      case "task_started":
        this.taskStarted(m, out);
        break;
      case "task_progress": {
        const task = this.tasks.get(String(m.task_id));
        if (!task) break;
        const u = (m.usage ?? {}) as Msg;
        out.push(
          this.upd(task.key, task.turnId, {
            payload: {
              ...(typeof u.total_tokens === "number" ? { tokens: u.total_tokens } : {}),
              ...(typeof u.tool_uses === "number" ? { toolUses: u.tool_uses } : {}),
              ...(typeof u.duration_ms === "number" ? { elapsedMs: u.duration_ms } : {}),
              ...(str(m.last_tool_name) ? { lastTool: m.last_tool_name } : {}),
              ...(str(m.summary) ? { summary: m.summary } : {}),
            },
          }),
        );
        break;
      }
      case "task_updated": {
        const task = this.tasks.get(String(m.task_id));
        if (!task) break;
        const p = (m.patch ?? {}) as Msg;
        const payload: ItemPayload = {};
        if (p.is_backgrounded === true) {
          payload.background = true;
          task.background = true;
          const tool = task.toolUseId ? this.tools.get(task.toolUseId) : undefined;
          if (tool) tool.background = true;
        }
        if (str(p.description)) payload.description = p.description;
        if (str(p.error)) payload.summary = this.redact(p.error);
        const st = p.status === "completed" ? "completed" : p.status === "failed" ? "failed" : p.status === "killed" ? "interrupted" : undefined;
        if (st) this.endTask(String(m.task_id), task);
        if (st || Object.keys(payload).length) out.push(this.upd(task.key, task.turnId, { payload, ...(st && task.background ? { status: st as ItemStatus } : {}) }));
        break;
      }
      case "task_notification": {
        const task = this.tasks.get(String(m.task_id));
        if (!task) break;
        const u = (m.usage ?? {}) as Msg;
        const st: ItemStatus = m.status === "completed" ? "completed" : m.status === "failed" ? "failed" : "interrupted";
        const wasBackground = task.background;
        this.endTask(String(m.task_id), task, str(m.output_file));
        const payload: ItemPayload = {
          ...(str(m.summary) ? { summary: m.summary } : {}),
          ...(typeof u.total_tokens === "number" ? { tokens: u.total_tokens } : {}),
          ...(typeof u.tool_uses === "number" ? { toolUses: u.tool_uses } : {}),
          ...(typeof u.duration_ms === "number" ? { elapsedMs: u.duration_ms } : {}),
        };
        // A foreground call settles with its tool result (which follows); a background one settles here.
        const tool = task.toolUseId ? this.tools.get(task.toolUseId) : undefined;
        const settleHere = wasBackground || !tool || tool.done;
        if (tool && settleHere) tool.done = true;
        out.push(this.upd(task.key, task.turnId, { payload, ...(settleHere ? { status: st } : {}) }));
        break;
      }
      case "background_tasks_changed": {
        // REPLACE semantics (the SDK's level signal): what's not listed has ended, whatever bookend we missed. Ambient
        // tasks (watchers) aren't activity.
        const list = Array.isArray(m.tasks) ? (m.tasks as Msg[]) : [];
        const live = list.filter((t) => t.ambient !== true && typeof t.task_id === "string");
        this.level = new Map(live.map((t) => [String(t.task_id), String(t.task_type ?? "")]));
        this.levelLabels = new Map(live.filter((t) => str(t.description)).map((t) => [String(t.task_id), String(t.description)]));
        for (const [id, t] of this.tasks) if (t.running && t.background && !this.level.has(id)) this.endTask(id, t);
        break;
      }
      default:
        break; // files_persisted, plugin_install, mirror_error, session_state_changed, …
    }
  }

  private endTask(id: string, task: TaskInfo, outputFile?: string): void {
    if (!task.running) return;
    task.running = false;
    this.onTaskEnd?.(id, outputFile);
  }

  private taskStarted(m: Msg, out: ProviderEvent[]): void {
    const id = String(m.task_id ?? "");
    if (!id) return;
    const type = str(m.task_type);
    const toolUseId = str(m.tool_use_id);
    const tool = toolUseId ? this.tools.get(toolUseId) : undefined;
    const background = m.is_backgrounded === true || tool?.background === true;
    const kind: TaskInfo["kind"] = type === "local_bash" ? "bash" : (type && AGENT_TASKS.has(type)) || m.subagent_type || tool?.type === "subagent" ? "agent" : "other";
    const key = tool?.key ?? `task:${id}`;
    const turnId = tool?.turnId ?? this.turnId;
    this.tasks.set(id, { key, ...(turnId ? { turnId } : {}), kind, ...(toolUseId ? { toolUseId } : {}), background, running: true, ...(str(m.description) ? { label: String(m.description) } : {}) });
    if (tool) {
      tool.taskId = id;
      tool.background = background;
      out.push(this.upd(tool.key, tool.turnId, { payload: { taskId: id, ...(background ? { background: true } : {}), ...(str(m.subagent_type) && !tool.payload.subagentType ? { subagentType: m.subagent_type } : {}) } }));
    } else {
      out.push({
        t: "item.open",
        key,
        type: kind === "agent" ? "subagent" : "background_task",
        payload: {
          taskId: id,
          ...(str(m.description) ? { description: m.description } : {}),
          ...(str(m.subagent_type) ? { subagentType: m.subagent_type } : {}),
          ...(background ? { background: true } : {}),
          ...(kind === "bash" && str(m.description) ? { command: m.description } : {}),
        },
        status: "running",
        streaming: false,
        ...(str(m.parent_task_id) && this.tasks.get(String(m.parent_task_id)) ? { parentKey: this.tasks.get(String(m.parent_task_id))!.key } : {}),
      });
    }
    if (kind === "bash" && typeof m.session_id === "string") this.onBashTask?.({ taskId: id, key, ...(turnId ? { turnId } : {}), sessionId: m.session_id, background });
  }
}

/** The turn's counts from a `result` (input includes what the prompt cache served). */
export function claudeResultUsage(m: Msg): { inputTokens: number; outputTokens: number; cachedInputTokens: number; costUsd?: number; durationMs?: number; scope: "turn" } {
  const u = (m.usage ?? {}) as Msg;
  const cached = (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
  return {
    inputTokens: (u.input_tokens ?? 0) + cached,
    outputTokens: u.output_tokens ?? 0,
    cachedInputTokens: u.cache_read_input_tokens ?? 0,
    ...(typeof m.total_cost_usd === "number" ? { costUsd: m.total_cost_usd } : {}),
    ...(typeof m.duration_ms === "number" ? { durationMs: m.duration_ms } : {}),
    scope: "turn",
  };
}

/** The context window size the result reports for the model. */
export function claudeContextWindow(m: Msg): number | undefined {
  const w = Object.values((m.modelUsage ?? {}) as Record<string, { contextWindow?: number }>)[0]?.contextWindow;
  return typeof w === "number" && w > 0 ? w : undefined;
}

/** The prompt uuids a frame says it answers (`user_message_uuids`, else `user_message_uuid`). */
export function claudeEchoedUuids(m: Msg): string[] {
  if (Array.isArray(m.user_message_uuids)) return (m.user_message_uuids as unknown[]).filter((x): x is string => typeof x === "string");
  return typeof m.user_message_uuid === "string" ? [m.user_message_uuid] : [];
}

/** Claude Code's undocumented prompt lifecycle frame (T3 `claudePromptLifecycle`): queued → started → completed, or cancelled. */
export function claudePromptLifecycle(m: Msg): { uuid: string; state: string } | null {
  if (m.type !== "command_lifecycle") return null;
  return typeof m.command_uuid === "string" && typeof m.state === "string" ? { uuid: m.command_uuid, state: m.state } : null;
}
