/**
 * Claude Code session logs (`<CLAUDE_CONFIG_DIR or ~/.claude>/projects/<cwd slug>/<session uuid>.jsonl`), parsed
 * incrementally into turn and item events (docs/AGENT-SESSIONS.md §9.2).
 *
 *  - A turn starts at a `user` record with real text (not tool results, not `isMeta` / `isCompactSummary`).
 *  - `assistant` records carry one content block each in current CLIs (several in older ones): text, thinking and
 *    tool_use blocks become items; a `tool_result` block in a later `user` record completes its call.
 *  - The turn ends at an assistant record with `stop_reason: "end_turn"`, a `system/turn_duration` record, or an
 *    "[Request interrupted by user…]" line.
 *  - `system/compact_boundary` → a compaction item (the summary that follows is folded into it).
 *  - Subagents: inline `isSidechain` records (older CLIs) become children of the open Task/Agent call; newer CLIs write
 *    `<session>/subagents/agent-<id>.jsonl` (+ `.meta.json` naming the tool call), read with `ClaudeSubagentParser`.
 *  - `/rewind`: records form a tree through `parentUuid`. A new turn whose parent is not the current head, with items
 *    after that parent, is a branch: the items after it are an earlier attempt.
 *  - A message sent while a turn runs is an `attachment` record (`queued_command`): a user message inside that turn.
 *  - `summary`, `ai-title`, `custom-title` change metadata only.
 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { AgentQuestion, ItemPayload, ItemType, TodoStep, TurnUsage } from "@melon/types";
import { cleanUserText } from "../sessions.js";
import type { NativeEvent, NativeLine, NativeParser } from "./types.js";

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
export const timeOf = (v: unknown): number | undefined => {
  const t = typeof v === "string" ? Date.parse(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(t) ? t : undefined;
};

/** The text of a tool result (`content` string or blocks); image blocks are counted, never copied. */
export function resultText(content: unknown): { text: string; images: number } {
  if (typeof content === "string") return { text: content, images: 0 };
  if (!Array.isArray(content)) return { text: content === undefined || content === null ? "" : JSON.stringify(content), images: 0 };
  let images = 0;
  const parts: string[] = [];
  for (const b0 of content) {
    const b = obj(b0);
    if (b.type === "image" || b.type === "input_image") images++;
    else if (typeof b.text === "string") parts.push(b.text);
    else if (typeof b0 === "string") parts.push(b0);
  }
  return { text: parts.join("\n"), images };
}

/** The item a Claude tool call becomes (§10.2), with the fields the timeline shows. */
export function claudeToolItem(name: string, input: unknown): { type: ItemType; payload: ItemPayload } {
  const i = obj(input);
  const t = name.toLowerCase();
  const base: ItemPayload = { tool: name, input };
  if (t === "bash" || t === "powershell") return { type: "command_execution", payload: { ...base, ...(str(i.command) ? { command: str(i.command) } : {}), ...(i.run_in_background ? { background: true } : {}) } };
  if (t === "edit" || t === "write" || t === "multiedit" || t === "notebookedit") {
    const path = str(i.file_path) ?? str(i.notebook_path);
    return { type: "file_change", payload: { ...base, ...(path ? { path, changes: [{ path, kind: t === "write" ? "create" : "modify" }] } : {}) } };
  }
  if (t === "read") return { type: "file_read", payload: { ...base, ...(str(i.file_path) ? { path: str(i.file_path) } : {}) } };
  if (t === "glob" || t === "grep" || t === "ls") return { type: "file_search", payload: { ...base, ...(str(i.pattern) ? { query: str(i.pattern) } : {}), ...(str(i.path) ? { path: str(i.path) } : {}) } };
  if (t === "websearch") return { type: "web_search", payload: { ...base, ...(str(i.query) ? { query: str(i.query) } : {}) } };
  if (t === "webfetch") return { type: "web_fetch", payload: { ...base, ...(str(i.url) ? { url: str(i.url) } : {}) } };
  if (t === "task" || t === "agent")
    return {
      type: "subagent",
      payload: { ...base, ...(str(i.subagent_type) ? { subagentType: str(i.subagent_type) } : {}), ...(str(i.description) ? { description: str(i.description) } : {}) },
    };
  if (t === "todowrite") {
    const todos = Array.isArray(i.todos) ? i.todos : [];
    const steps: TodoStep[] = todos.map((x) => {
      const o = obj(x);
      const s = str(o.status);
      return { text: str(o.content) ?? str(o.activeForm) ?? "", status: s === "completed" || s === "in_progress" ? s : "pending" };
    });
    return { type: "todo_list", payload: { ...base, steps } };
  }
  // The agent's questions (AskUserQuestion): shown as a question with its answers (read from the tool result), not as
  // a raw tool call. Ids are the question text, as Claude keys the answers.
  if (t === "askuserquestion") {
    const questions: AgentQuestion[] = (Array.isArray(i.questions) ? i.questions : []).map((x) => {
      const q = obj(x);
      const text = str(q.question) ?? "";
      return {
        id: text,
        question: text,
        ...(str(q.header) ? { header: str(q.header) } : {}),
        options: (Array.isArray(q.options) ? q.options : []).map((o) => {
          const op = obj(o);
          return { label: str(op.label) ?? "", ...(str(op.description) ? { description: str(op.description) } : {}) };
        }),
        ...(q.multiSelect ? { multiSelect: true } : {}),
        allowOther: true,
      };
    });
    return { type: "user_input_request", payload: { ...base, questions } };
  }
  if (t === "exitplanmode") return { type: "proposed_plan", payload: { ...base, ...(str(i.plan) ? { text: str(i.plan) } : {}) } };
  if (t.startsWith("mcp__")) {
    const [, server, ...rest] = name.split("__");
    return { type: "mcp_tool", payload: { ...base, ...(server ? { server } : {}), title: rest.join("__") || name } };
  }
  return { type: "dynamic_tool", payload: base };
}

const BLOCKS_WITH_ITEMS = new Set(["text", "thinking", "tool_use", "server_tool_use"]);

/** Bookkeeping per main-chain record, kept for the last `RING` records (enough for `/rewind` to a recent message). */
type RingEntry = [uuid: string, lastItem: string, items: number, turns?: number];
const RING = 256;

export interface ClaudeState {
  v: 1;
  /** The native turn in progress (the uuid of the user record that began it). */
  turn?: string;
  open?: boolean;
  /** Melon ran a turn of its own after `turn` (the reader was fenced past it): records with no turn of their own start
   *  a new one instead of reopening it. */
  fenced?: boolean;
  /** The newest main-chain record. */
  head?: string;
  /** Items emitted from the main chain so far, and the newest one's native id. */
  items: number;
  lastItem?: string;
  /** Turns begun so far (a `/rewind` always goes back across at least one). */
  turns?: number;
  ring: RingEntry[];
  /** Open Task/Agent calls of this turn (inline sidechains go under the newest). */
  agents: string[];
  /** The assistant message ids counted into this turn's usage. */
  msg?: string;
  usage?: TurnUsage;
  /** The newest compaction item (its summary record comes next). */
  compaction?: string;
  title?: string;
  model?: string;
}

const fresh = (): ClaudeState => ({ v: 1, items: 0, ring: [], agents: [] });

export class ClaudeLogParser implements NativeParser {
  private s: ClaudeState;
  /** Parent links of every record seen in this run (a full parse can branch to any record). */
  private seen = new Map<string, { lastItem: string; items: number; turns: number }>();

  constructor(state?: unknown) {
    const s = state as ClaudeState | undefined;
    this.s = s && s.v === 1 ? { ...fresh(), ...structuredClone(s) } : fresh();
  }

  snapshot(): ClaudeState {
    return structuredClone(this.s);
  }
  openTurn(): string | undefined {
    return this.s.open ? this.s.turn : undefined;
  }
  head(): string | undefined {
    return this.s.head;
  }

  isTurnStart(text: string): boolean {
    if (!text.includes('"type":"user"')) return false;
    let r: Record<string, unknown>;
    try {
      r = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return false;
    }
    if (r.type !== "user" || r.isSidechain || r.isMeta || r.isCompactSummary) return false;
    const c = obj(r.message).content;
    if (Array.isArray(c) && c.some((b) => obj(b).type === "tool_result")) return false;
    const raw = typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => str(obj(b).text) ?? "").join("\n\n") : "";
    return !!raw && cleanUserText(raw) !== null;
  }

  line(l: NativeLine, out: NativeEvent[]): void {
    let r: Record<string, unknown>;
    try {
      r = JSON.parse(l.text) as Record<string, unknown>;
    } catch {
      return; // not JSON (a torn write already overwritten): skip it
    }
    if (!r || typeof r !== "object") return;
    const type = str(r.type);
    const at = timeOf(r.timestamp);
    switch (type) {
      case "summary": {
        const t = str(r.summary);
        if (t) this.title(t, "summary", out);
        return;
      }
      case "ai-title": {
        const t = str(r.aiTitle);
        if (t) this.title(t, "ai", out);
        return;
      }
      case "custom-title": {
        const t = str(r.customTitle);
        if (t) this.title(t, "custom", out);
        return;
      }
    }
    if (r.isSidechain) {
      this.sidechain(r, l, at, out);
      return;
    }
    const uuid = str(r.uuid);
    const parent = r.parentUuid === null ? null : str(r.parentUuid);
    if (type === "user") this.user(r, uuid, parent ?? null, l, at, out);
    else if (type === "attachment") this.attachment(r, uuid, l, at, out);
    else if (type === "assistant") this.assistant(r, uuid, l, at, out);
    else if (type === "system") this.system(r, uuid, l, at, out);
    if (uuid) this.chain(uuid);
  }

  private title(t: string, kind: "summary" | "ai" | "custom", out: NativeEvent[]): void {
    if (this.s.title === t) return;
    this.s.title = t;
    out.push({ t: "meta", title: t, titleKind: kind });
  }

  private chain(uuid: string): void {
    this.s.head = uuid;
    const e: RingEntry = [uuid, this.s.lastItem ?? "", this.s.items, this.s.turns ?? 0];
    this.s.ring.push(e);
    if (this.s.ring.length > RING) this.s.ring.splice(0, this.s.ring.length - RING);
    this.seen.set(uuid, { lastItem: e[1], items: e[2], turns: e[3] ?? 0 });
  }

  private emitItem(out: NativeEvent[], ev: Extract<NativeEvent, { t: "item" }>): void {
    out.push(ev);
    this.s.items++;
    this.s.lastItem = ev.id;
  }

  /** Claude continuing on its own after a background task's notice: a new turn with no prompt of its own. */
  private continuation(uuid: string | undefined, l: NativeLine, at: number | undefined, out: NativeEvent[]): void {
    this.endTurn("completed", at, out);
    const id = `cont-${uuid ?? l.offset}`;
    this.s.turn = id;
    this.s.open = true;
    delete this.s.fenced;
    this.s.turns = (this.s.turns ?? 0) + 1;
    this.s.agents = [];
    delete this.s.msg;
    delete this.s.usage;
    delete this.s.compaction;
    out.push({ t: "turn", turn: id, text: "", ...(at ? { at } : {}), offset: l.offset, continuation: true });
  }

  private ensureTurn(l: NativeLine, at: number | undefined, out: NativeEvent[]): string {
    // The last turn takes more records (an interrupted turn's closing lines), unless Melon ran a turn of its own since
    // (`fenced`): that one is never reopened, or later work lands under an old turn.
    if (this.s.turn && !this.s.fenced) return this.s.turn;
    // Records before any user message (a session that starts mid-way, a window): a turn of their own.
    const id = `pre-${l.offset}`;
    this.s.turn = id;
    this.s.open = true;
    delete this.s.fenced;
    out.push({ t: "turn", turn: id, text: "", ...(at ? { at } : {}), offset: l.offset });
    return id;
  }

  private endTurn(outcome: "completed" | "interrupted" | "failed", at: number | undefined, out: NativeEvent[]): void {
    if (!this.s.turn || !this.s.open) return;
    out.push({ t: "end", turn: this.s.turn, outcome, ...(at ? { at } : {}), ...(this.s.usage ? { usage: this.s.usage } : {}) });
    this.s.open = false;
    this.s.agents = [];
  }

  private user(r: Record<string, unknown>, uuid: string | undefined, parent: string | null, l: NativeLine, at: number | undefined, out: NativeEvent[]): void {
    const msg = obj(r.message);
    const content = msg.content;
    if (r.isCompactSummary) {
      const text = typeof content === "string" ? content : resultText(content).text;
      if (this.s.compaction && text) out.push({ t: "update", id: this.s.compaction, payload: { summary: text } });
      return;
    }
    if (r.isMeta) return;
    const blocks = Array.isArray(content) ? content.map(obj) : [];
    const results = blocks.filter((b) => b.type === "tool_result");
    for (const b of results) {
      const id = str(b.tool_use_id);
      if (!id) continue;
      const { text, images } = resultText(b.content);
      const extra = obj(r.toolUseResult);
      const agentId = str(extra.agentId);
      // AskUserQuestion's result: the answers by question text ("a, b" for several picks).
      const ans = obj(extra.answers);
      const answers = Object.keys(ans).length
        ? Object.fromEntries(Object.entries(ans).map(([q, v]) => [q, String(v ?? "").split(", ").filter(Boolean)]))
        : undefined;
      out.push({
        t: "update",
        id,
        status: b.is_error ? "failed" : "completed",
        ...(at ? { at } : {}),
        payload: {
          output: text,
          ...(b.is_error ? { isError: true } : {}),
          ...(images ? { outputBytes: Buffer.byteLength(text) } : {}),
          ...(agentId ? { taskId: agentId } : {}),
          ...(answers ? { answers } : {}),
          ...(typeof extra.totalDurationMs === "number" ? { durationMs: extra.totalDurationMs } : {}),
        },
      });
      const k = this.s.agents.indexOf(id);
      if (k >= 0) this.s.agents.splice(k, 1);
    }
    const raw = typeof content === "string" ? content : blocks.filter((b) => b.type === "text").map((b) => str(b.text) ?? "").join("\n\n");
    if (!raw) return;
    if (raw.startsWith("[Request interrupted by user")) {
      this.endTurn("interrupted", at, out);
      return;
    }
    if (results.length) return;
    const text = cleanUserText(raw);
    if (text === null) {
      // A background task finished and Claude Code fed its notice back in: Claude goes on by itself, in a turn of its
      // own (filing it under whatever turn came last put it days back in the conversation).
      if (/^\s*<task-notification>/.test(raw)) this.continuation(uuid, l, at, out);
      return;
    }
    // A new turn whose parent isn't the head, with a turn begun after that parent: `/rewind` (or an edited earlier
    // message). Only then: Claude Code also interleaves chains (parallel tool results, a background continuation),
    // and a prompt hanging off the other chain's leaf rewinds nothing.
    if (parent && this.s.head && parent !== this.s.head) {
      const known = this.seen.get(parent) ?? this.fromRing(parent);
      if (known) {
        if (known.turns < (this.s.turns ?? 0)) out.push({ t: "branch", parent, after: known.lastItem, offset: l.offset });
      } else out.push({ t: "branch", parent, offset: l.offset });
    }
    this.endTurn("completed", at, out);
    const id = uuid ?? `L${l.offset}`;
    const images = blocks.filter((b) => b.type === "image").length;
    this.s.turn = id;
    this.s.open = true;
    delete this.s.fenced;
    this.s.turns = (this.s.turns ?? 0) + 1;
    this.s.agents = [];
    delete this.s.msg;
    delete this.s.usage;
    delete this.s.compaction;
    out.push({ t: "turn", turn: id, text, ...(at ? { at } : {}), offset: l.offset, nativeId: id, ...(images ? { images } : {}) });
    this.s.items++;
    this.s.lastItem = id;
  }

  /**
   * A message the person sent while a turn ran (Claude Code folds it into the running turn): an `attachment` record of
   * type `queued_command`, not a `user` record. It shows in the turn where it landed, as a steer does.
   */
  private attachment(r: Record<string, unknown>, uuid: string | undefined, l: NativeLine, at: number | undefined, out: NativeEvent[]): void {
    const a = obj(r.attachment);
    if (a.type !== "queued_command") return;
    if (a.commandMode !== undefined && a.commandMode !== "prompt") return;
    const origin = obj(a.origin);
    if (origin.kind !== undefined && origin.kind !== "human") return;
    const raw = typeof a.prompt === "string" ? a.prompt : resultText(a.prompt).text;
    const text = raw ? cleanUserText(raw) : null;
    if (!text) return;
    const turn = this.ensureTurn(l, at, out);
    const id = uuid ?? `Q${l.offset}`;
    const steer = str(a.source_uuid) ?? id;
    this.emitItem(out, { t: "item", turn, id, type: "user_message", status: "completed", payload: { text, steer: { uuid: steer, status: "delivered" } }, ...(at ? { at } : {}), offset: l.offset });
  }

  private fromRing(uuid: string): { lastItem: string; items: number; turns: number } | undefined {
    for (let i = this.s.ring.length - 1; i >= 0; i--) {
      const e = this.s.ring[i]!;
      if (e[0] === uuid) return { lastItem: e[1], items: e[2], turns: e[3] ?? 0 };
    }
    return undefined;
  }

  private usage(msg: Record<string, unknown>): void {
    const id = str(msg.id);
    if (!id || id === this.s.msg) return;
    this.s.msg = id;
    const u = obj(msg.usage);
    const prev = this.s.usage ?? { inputTokens: 0, outputTokens: 0 };
    const cached = (num(u.cache_read_input_tokens) ?? 0) + (num(u.cache_creation_input_tokens) ?? 0);
    this.s.usage = {
      inputTokens: prev.inputTokens + (num(u.input_tokens) ?? 0) + cached,
      outputTokens: prev.outputTokens + (num(u.output_tokens) ?? 0),
      ...(cached || prev.cachedInputTokens ? { cachedInputTokens: (prev.cachedInputTokens ?? 0) + cached } : {}),
    };
  }

  private assistant(r: Record<string, unknown>, uuid: string | undefined, l: NativeLine, at: number | undefined, out: NativeEvent[]): void {
    const msg = obj(r.message);
    const model = str(msg.model);
    if (model && model !== "<synthetic>" && model !== this.s.model) {
      this.s.model = model;
      out.push({ t: "meta", model });
    }
    const blocks = Array.isArray(msg.content) ? msg.content.map(obj) : typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : [];
    const turn = this.ensureTurn(l, at, out);
    if (model !== "<synthetic>") this.usage(msg);
    const many = blocks.filter((b) => BLOCKS_WITH_ITEMS.has(str(b.type) ?? "")).length > 1;
    const idOf = (i: number) => (many ? `${uuid ?? `L${l.offset}`}#${i}` : (uuid ?? `L${l.offset}`));
    blocks.forEach((b, i) => {
      const bt = str(b.type);
      if (bt === "text") {
        const text = (str(b.text) ?? "").trim();
        if (!text) return;
        const error = r.isApiErrorMessage === true || (model === "<synthetic>" && /error|limit|overloaded/i.test(text));
        this.emitItem(out, { t: "item", turn, id: idOf(i), type: error ? "error" : "assistant_message", status: "completed", payload: { text }, ...(at ? { at } : {}), offset: l.offset });
      } else if (bt === "thinking") {
        const text = (str(b.thinking) ?? "").trim();
        if (!text) return;
        this.emitItem(out, { t: "item", turn, id: idOf(i), type: "reasoning", status: "completed", payload: { text }, ...(at ? { at } : {}), offset: l.offset });
      } else if (bt === "tool_use" || bt === "server_tool_use") {
        const id = str(b.id) ?? idOf(i);
        const name = str(b.name) ?? "tool";
        const { type, payload } = claudeToolItem(name, b.input);
        // A server tool (web search) has no tool_result record of its own.
        const status = bt === "server_tool_use" ? "completed" : "running";
        this.emitItem(out, { t: "item", turn, id, type, status, payload, ...(at ? { at } : {}), offset: l.offset });
        if (type === "subagent") this.s.agents.push(id);
      }
    });
    if (msg.stop_reason === "end_turn" || msg.stop_reason === "stop_sequence") this.endTurn("completed", at, out);
    else if (msg.stop_reason === "refusal") this.endTurn("failed", at, out);
  }

  private system(r: Record<string, unknown>, uuid: string | undefined, l: NativeLine, at: number | undefined, out: NativeEvent[]): void {
    const sub = str(r.subtype);
    if (sub === "turn_duration") {
      if (this.s.usage && typeof r.durationMs === "number") this.s.usage = { ...this.s.usage, durationMs: r.durationMs };
      this.endTurn("completed", at, out);
      return;
    }
    if (sub === "compact_boundary") {
      const m = obj(r.compactMetadata);
      const turn = this.ensureTurn(l, at, out);
      const id = uuid ?? `L${l.offset}`;
      const trigger = str(m.trigger);
      this.emitItem(out, {
        t: "item",
        turn,
        id,
        type: "compaction",
        status: "completed",
        payload: {
          text: str(r.content) ?? "Conversation compacted",
          ...(trigger === "manual" || trigger === "auto" ? { trigger } : {}),
          ...(num(m.preTokens) !== undefined ? { preTokens: num(m.preTokens) } : {}),
          ...(num(m.postTokens) !== undefined ? { postTokens: num(m.postTokens) } : {}),
          ...(num(m.durationMs) !== undefined ? { durationMs: num(m.durationMs) } : {}),
        },
        ...(at ? { at } : {}),
        offset: l.offset,
      });
      this.s.compaction = id;
      return;
    }
    if (sub === "api_error") {
      const turn = this.ensureTurn(l, at, out);
      const err = obj(r.error);
      const text = str(err.message) ?? str(r.content) ?? "The API returned an error; Claude Code retried.";
      this.emitItem(out, { t: "item", turn, id: uuid ?? `L${l.offset}`, type: "system_notice", status: "completed", payload: { text, notice: "retry" }, ...(at ? { at } : {}), offset: l.offset });
    }
  }

  /** An inline sidechain record (older CLIs): a child of the newest open Task/Agent call. */
  private sidechain(r: Record<string, unknown>, l: NativeLine, at: number | undefined, out: NativeEvent[]): void {
    const parent = this.s.agents[this.s.agents.length - 1];
    if (!parent) return;
    subagentRecord(r, l, at, parent, `sc`, this.s.turn, out);
  }
}

/** A subagent record → child items of the Task/Agent call `parent` (ids prefixed with the agent's id). */
function subagentRecord(r: Record<string, unknown>, l: NativeLine, at: number | undefined, parent: string, prefix: string, turn: string | undefined, out: NativeEvent[]): void {
  const type = str(r.type);
  const uuid = str(r.uuid) ?? `L${l.offset}`;
  const msg = obj(r.message);
  const blocks = Array.isArray(msg.content) ? msg.content.map(obj) : [];
  const p = (id: string) => `${prefix}/${id}`;
  const base = { ...(turn ? { turn } : {}), parent, ...(at ? { at } : {}), offset: l.offset };
  if (type === "assistant") {
    const many = blocks.filter((b) => BLOCKS_WITH_ITEMS.has(str(b.type) ?? "")).length > 1;
    blocks.forEach((b, i) => {
      const id = many ? `${uuid}#${i}` : uuid;
      const bt = str(b.type);
      if (bt === "text" && str(b.text)?.trim()) out.push({ t: "item", ...base, id: p(id), type: "assistant_message", status: "completed", payload: { text: str(b.text)!.trim() } });
      else if (bt === "thinking" && str(b.thinking)?.trim()) out.push({ t: "item", ...base, id: p(id), type: "reasoning", status: "completed", payload: { text: str(b.thinking)!.trim() } });
      else if (bt === "tool_use" || bt === "server_tool_use") {
        const { type: it, payload } = claudeToolItem(str(b.name) ?? "tool", b.input);
        out.push({ t: "item", ...base, id: p(str(b.id) ?? id), type: it, status: bt === "server_tool_use" ? "completed" : "running", payload });
      }
    });
  } else if (type === "user") {
    for (const b of blocks) {
      if (b.type !== "tool_result" || !str(b.tool_use_id)) continue;
      const { text } = resultText(b.content);
      out.push({ t: "update", id: p(str(b.tool_use_id)!), status: b.is_error ? "failed" : "completed", payload: { output: text, ...(b.is_error ? { isError: true } : {}) }, ...(at ? { at } : {}) });
    }
  }
}

/** A subagent transcript (`<session>/subagents/agent-<id>.jsonl`): every record is a child of the parent's call. */
export class ClaudeSubagentParser {
  constructor(
    readonly agentId: string,
    /** The parent session's Task/Agent tool_use id. */
    readonly toolUseId: string,
  ) {}
  line(l: NativeLine, out: NativeEvent[]): void {
    let r: Record<string, unknown>;
    try {
      r = JSON.parse(l.text) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!r || typeof r !== "object" || (r.type !== "assistant" && r.type !== "user")) return;
    subagentRecord(r, l, timeOf(r.timestamp), this.toolUseId, this.agentId, undefined, out);
  }
}

export interface ClaudeSubagentFile {
  agentId: string;
  path: string;
  /** The Task/Agent call in the parent session that ran it. */
  toolUseId?: string;
  agentType?: string;
  description?: string;
}

/** The subagent transcripts of a session (newer CLIs), with the tool call each belongs to. */
export function claudeSubagentFiles(sessionPath: string): ClaudeSubagentFile[] {
  const dir = join(dirname(sessionPath), basename(sessionPath, ".jsonl"), "subagents");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: ClaudeSubagentFile[] = [];
  for (const n of names) {
    const m = /^agent-([A-Za-z0-9_-]+)\.jsonl$/.exec(n);
    if (!m) continue;
    const agentId = m[1]!;
    const f: ClaudeSubagentFile = { agentId, path: join(dir, n) };
    const metaPath = join(dir, `agent-${agentId}.meta.json`);
    if (existsSync(metaPath)) {
      try {
        const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
        if (str(meta.toolUseId)) f.toolUseId = str(meta.toolUseId);
        if (str(meta.agentType)) f.agentType = str(meta.agentType);
        if (str(meta.description)) f.description = str(meta.description);
      } catch {
        /* being written */
      }
    }
    out.push(f);
  }
  return out;
}

/** The last complete record's uuid (for a fence: Melon's own turn ended there). Reads at most the last 256 KB. */
export function claudeLastUuid(path: string): string | undefined {
  let fd: number | null = null;
  try {
    const size = statSync(path).size;
    const len = Math.min(size, 256 * 1024);
    fd = openSync(path, "r");
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const s = lines[i]!.trim();
      if (!s.startsWith("{")) continue;
      try {
        const r = JSON.parse(s) as Record<string, unknown>;
        if (typeof r.uuid === "string" && !r.isSidechain) return r.uuid;
      } catch {
        /* partial */
      }
    }
  } catch {
    /* gone */
  } finally {
    if (fd !== null) closeSync(fd);
  }
  return undefined;
}
