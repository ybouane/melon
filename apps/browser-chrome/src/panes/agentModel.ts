/**
 * The agent tool's view model: folds the normalized event stream into turns (a prompt, then the agent's text, its work
 * and any approvals), and describes each tool call the way a person would ("Edited harvest.ts +3 −1").
 */
import type { AgentEvent, AgentFailure, AgentImage, AgentQuestion, AgentRun, NativeSessionInfo } from "@melon/types";
import { t as tr } from "@melon/i18n";

export type ToolItem = { kind: "tool"; id: string; tool: string; args: unknown; result?: unknown; isError?: boolean; done: boolean; images?: AgentImage[] };
/** The model's reasoning: `at`…`endAt` is how long it thought; `streaming` while it is still arriving. */
export type ThoughtItem = { kind: "thought"; text: string; at?: number; endAt?: number; streaming?: boolean };

export type Item =
  | { kind: "msg"; role: "user" | "assistant" | "system"; text: string; streaming?: boolean; at?: number; failure?: AgentFailure }
  | ToolItem
  | { kind: "perm"; id: string; question: string; args: unknown; reason?: string }
  | { kind: "plan"; steps: PlanStep[]; explanation?: string }
  | { kind: "ask"; id: string; questions: AgentQuestion[] }
  | ThoughtItem
  | { kind: "diff"; diff: string; checkpoint?: string }
  | { kind: "end"; at?: number };

export interface PlanStep {
  text: string;
  status: "pending" | "in_progress" | "completed";
}

export type Block =
  | { kind: "text"; text: string; streaming?: boolean }
  | { kind: "system"; text: string; failure?: AgentFailure }
  /** Tool calls and the reasoning between them, in order. */
  | { kind: "work"; steps: Array<ToolItem | ThoughtItem> }
  | { kind: "perm"; id: string; question: string; args: unknown; reason?: string }
  | { kind: "plan"; steps: PlanStep[]; explanation?: string }
  | { kind: "ask"; id: string; questions: AgentQuestion[] };

export interface FileChange {
  path: string;
  add: number;
  del: number;
  created: boolean;
}

export interface Turn {
  /** The prompt that started the turn. The first turn of a resumed transcript may have none. */
  prompt?: string;
  blocks: Block[];
  files: FileChange[];
  /** What this turn changed on disk, as a unified diff (checkpoint taken by the Core). */
  diff?: string;
  /** Tree id of the files before this turn; agents.revert puts them back. */
  checkpoint?: string;
  /** When the prompt was sent and when the turn ended (epoch ms), for "Worked for 2m 05s". */
  startedAt?: number;
  endedAt?: number;
}

/** Files, +/− counts and creations read straight from a unified diff: the ground truth, shell edits included. */
export function parseUnifiedDiff(diff: string): FileChange[] {
  const files: FileChange[] = [];
  let cur: FileChange | null = null;
  for (const line of diff.split("\n")) {
    const head = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (head) {
      cur = { path: head[2]!, add: 0, del: 0, created: false };
      files.push(cur);
    } else if (!cur) continue;
    else if (line.startsWith("new file mode")) cur.created = true;
    else if (line.startsWith("+") && !line.startsWith("+++")) cur.add++;
    else if (line.startsWith("-") && !line.startsWith("---")) cur.del++;
  }
  return files;
}

export interface Usage {
  /** Session totals: input (cached included), output, and the cached / reasoning parts when the provider says. */
  i: number;
  o: number;
  cached?: number;
  reasoning?: number;
  /** Claude's API-price figure for the session (only meaningful when paying by API key). */
  cost?: number;
  /** Tokens the context window holds right now (the latest call's prompt), and its size when the provider says. */
  ctx?: number;
  win?: number;
  /** The plan's usage windows the provider reported, by window ("five_hour", "seven_day", …): 0–1 used. */
  limits?: Record<string, { used?: number; resetsAt?: number; status: string; at?: number }>;
}

/** One plan usage window to show: 0–1 used, when it resets, when the provider said so. */
export interface PlanWindow {
  window: string;
  used: number;
  resetsAt?: number;
  status: string;
  at?: number;
}

const PLAN_ORDER = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet", "monthly", "primary", "secondary"];

/**
 * The plan windows worth showing: what this session's stream reported, merged with what the provider last reported on
 * this machine (any session), the newer report winning per window. A window past its reset no longer says anything
 * about usage and is dropped; nothing is shown that the provider didn't report.
 */
export function planWindows(
  session: Usage["limits"] | undefined,
  machine: ReadonlyArray<PlanWindow> | undefined,
  now = Date.now(),
): PlanWindow[] {
  const by = new Map<string, PlanWindow>();
  const take = (w: PlanWindow): void => {
    if (typeof w.used !== "number" || !Number.isFinite(w.used)) return;
    if (w.resetsAt && w.resetsAt <= now) return;
    const had = by.get(w.window);
    if (!had || (w.at ?? 0) > (had.at ?? 0)) by.set(w.window, w);
  };
  for (const [window, l] of Object.entries(session ?? {})) if (typeof l.used === "number") take({ window, used: l.used, resetsAt: l.resetsAt, status: l.status, at: l.at });
  for (const w of machine ?? []) take(w);
  const rank = (w: string): number => (PLAN_ORDER.indexOf(w) + 1 || 99);
  return [...by.values()].sort((a, b) => rank(a.window) - rank(b.window));
}

/** The two windows the compact meter shows: the short (5-hour) one and the weekly one, when reported. */
export function headlineWindows(list: PlanWindow[]): PlanWindow[] {
  const short = list.find((w) => w.window === "five_hour") ?? list.find((w) => w.window === "primary");
  const week = list.find((w) => w.window === "seven_day") ?? list.find((w) => w.window === "secondary") ?? list.find((w) => w.window === "monthly");
  return [short, week].filter((w): w is PlanWindow => Boolean(w));
}

export function buildItems(events: AgentEvent[], resolvedPerms: Set<string>): { items: Item[]; usage?: Usage } {
  const items: Item[] = [];
  let delta = "";
  let usage: Usage | undefined;
  const flushDelta = (): void => {
    if (delta) {
      items.push({ kind: "msg", role: "assistant", text: delta, streaming: true });
      delta = "";
    }
  };
  // Reasoning ends when anything else happens: stamp how long the open thought lasted.
  const closeThought = (at?: number): void => {
    const last = items[items.length - 1];
    if (last?.kind === "thought" && last.streaming) {
      last.streaming = false;
      last.endAt ??= at;
    }
  };
  // When the model last finished something (or the turn began): reasoning started then.
  let lastAt: number | undefined;
  for (const e of events) {
    if (e.t !== "thinking_delta" && e.t !== "thinking" && e.t !== "usage" && e.t !== "rate_limit") closeThought(e.at);
    switch (e.t) {
      case "thinking_delta": {
        flushDelta();
        const last = items[items.length - 1];
        if (last?.kind === "thought" && last.streaming) last.text += e.text;
        // Summaries start streaming only once the model has thought for a while: time it from when it began.
        else items.push({ kind: "thought", text: e.text, at: lastAt ?? e.at, streaming: true });
        break;
      }
      case "status":
        if (e.state === "done" || e.state === "error") items.push({ kind: "end", at: e.at });
        break;
      case "delta":
        delta += e.text;
        break;
      case "message":
        // A full assistant message supersedes any streamed buffer for the same turn.
        if (e.role === "assistant") delta = "";
        else flushDelta();
        items.push({ kind: "msg", role: e.role, text: e.text, at: e.at, ...(e.failure ? { failure: e.failure } : {}) });
        break;
      case "tool_call":
        flushDelta();
        items.push({ kind: "tool", id: e.id, tool: e.tool, args: e.args, done: false });
        break;
      case "tool_result": {
        const t = [...items].reverse().find((x) => x.kind === "tool" && x.id === e.id) as
          Extract<Item, { kind: "tool" }> | undefined;
        if (t) {
          t.result = e.result;
          t.isError = e.isError;
          t.done = true;
          if (e.images?.length) t.images = e.images;
        }
        break;
      }
      case "question":
        flushDelta();
        if (!resolvedPerms.has(e.id)) items.push({ kind: "ask", id: e.id, questions: e.questions });
        break;
      case "thinking": {
        // The complete reasoning: it replaces what streamed (Claude, Codex), or arrives alone (no streaming).
        flushDelta();
        const last = items[items.length - 1];
        if (last?.kind === "thought" && last.streaming) {
          last.text = e.text;
          last.streaming = false;
          last.endAt = e.at;
        } else if (last?.kind === "thought") {
          // Harnesses that send reasoning in chunks of complete events.
          last.text += e.text;
          last.endAt = e.at ?? last.endAt;
        } else items.push({ kind: "thought", text: e.text, at: lastAt ?? e.at, endAt: e.at });
        break;
      }
      case "permission_request":
        if (!resolvedPerms.has(e.id)) items.push({ kind: "perm", id: e.id, question: e.tool, args: e.args, reason: e.reason });
        break;
      case "plan": {
        flushDelta();
        // The plan is one living checklist per turn: update it in place instead of stacking copies.
        let at = -1;
        for (let k = items.length - 1; k >= 0; k--) {
          const it = items[k]!;
          if (it.kind === "msg" && it.role === "user") break;
          if (it.kind === "plan") {
            at = k;
            break;
          }
        }
        const plan: Item = { kind: "plan", steps: e.steps, explanation: e.explanation };
        if (at >= 0) items[at] = plan;
        else items.push(plan);
        break;
      }
      case "diff": {
        let at = -1;
        for (let k = items.length - 1; k >= 0; k--) {
          const it = items[k]!;
          if (it.kind === "msg" && it.role === "user") break;
          if (it.kind === "diff") {
            at = k;
            break;
          }
        }
        if (at >= 0) items[at] = { kind: "diff", diff: e.diff, checkpoint: e.checkpoint };
        else items.push({ kind: "diff", diff: e.diff, checkpoint: e.checkpoint });
        break;
      }
      case "usage": {
        // Claude reports each turn (add them up); Codex reports the thread's totals (replace).
        const add = e.scope === "turn" && usage;
        usage = {
          ...usage,
          i: (add ? usage!.i : 0) + e.inputTokens,
          o: (add ? usage!.o : 0) + e.outputTokens,
          cached: e.cachedInputTokens === undefined ? usage?.cached : (add ? (usage!.cached ?? 0) : 0) + e.cachedInputTokens,
          reasoning: e.reasoningTokens ?? usage?.reasoning,
          cost: e.costUsd ?? usage?.cost,
          ctx: e.contextTokens ?? usage?.ctx,
          win: e.contextWindow ?? usage?.win,
        };
        break;
      }
      case "rate_limit":
        usage = {
          i: 0,
          o: 0,
          ...usage,
          limits: { ...usage?.limits, [e.window ?? "limit"]: { used: e.utilization, resetsAt: e.resetsAt, status: e.status, at: e.at } },
        };
        break;
      default:
        break;
    }
    if (e.t === "message" || e.t === "tool_result" || e.t === "thinking" || (e.t === "status" && e.state !== "running")) lastAt = e.at ?? lastAt;
  }
  if (delta) items.push({ kind: "msg", role: "assistant", text: delta, streaming: true });
  return { items, usage };
}

/** Group items into turns, each starting at a prompt; consecutive tool calls form one block of work. */
export function buildTurns(items: Item[]): Turn[] {
  const turns: Turn[] = [];
  let cur: Turn | null = null;
  const open = (): Turn => {
    if (!cur) {
      cur = { blocks: [], files: [] };
      turns.push(cur);
    }
    return cur;
  };
  for (const it of items) {
    if (it.kind === "msg" && it.role === "user") {
      cur = { prompt: it.text, blocks: [], files: [], startedAt: it.at };
      turns.push(cur);
      continue;
    }
    const t = open();
    const last = t.blocks[t.blocks.length - 1];
    if (it.kind === "end") {
      t.endedAt = it.at ?? t.endedAt;
    } else if (it.kind === "tool" || it.kind === "thought") {
      // Reasoning and the tool calls around it are one stretch of work.
      if (last?.kind === "work") last.steps.push(it);
      else t.blocks.push({ kind: "work", steps: [it] });
    } else if (it.kind === "diff") {
      t.diff = it.diff;
      t.checkpoint = it.checkpoint;
    } else if (it.kind === "plan") {
      t.blocks.push({ kind: "plan", steps: it.steps, explanation: it.explanation });
    } else if (it.kind === "ask") {
      t.blocks.push({ kind: "ask", id: it.id, questions: it.questions });
    } else if (it.kind === "perm") {
      t.blocks.push({ kind: "perm", id: it.id, question: it.question, args: it.args, reason: it.reason });
    } else if (it.role === "system") {
      t.blocks.push({ kind: "system", text: it.text, ...(it.failure ? { failure: it.failure } : {}) });
    } else {
      t.blocks.push({ kind: "text", text: it.text, streaming: it.streaming });
    }
  }
  for (const t of turns) t.files = t.diff ? parseUnifiedDiff(t.diff) : filesChanged(t.blocks);
  return turns;
}

function filesChanged(blocks: Block[]): FileChange[] {
  const byPath = new Map<string, FileChange>();
  for (const b of blocks) {
    if (b.kind !== "work") continue;
    for (const s of b.steps) {
      if (s.kind !== "tool" || s.isError || !s.done) continue; // an edit waiting for approval hasn't changed anything yet
      const d = describeTool(s.tool, s.args);
      if (!d.edit) continue;
      const prev = byPath.get(d.edit.path);
      byPath.set(d.edit.path, {
        path: d.edit.path,
        add: (prev?.add ?? 0) + d.edit.add,
        del: (prev?.del ?? 0) + d.edit.del,
        created: prev?.created ?? d.edit.created,
      });
    }
  }
  return [...byPath.values()];
}

export type StepIcon = "file" | "edit" | "terminal" | "search" | "globe" | "agent" | "list" | "tool";

export interface StepDescription {
  icon: StepIcon;
  verb: string;
  /** The same action as a request, for approvals: "edit", "run". */
  ask: string;
  target: string;
  /** Present when the step changed a file. */
  edit?: { path: string; add: number; del: number; created: boolean };
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.length ? v : undefined);

function field(args: unknown, ...keys: string[]): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const rec = args as Record<string, unknown>;
  for (const k of keys) {
    const v = str(rec[k]);
    if (v) return v;
  }
  return undefined;
}

/** Lines in `b` that aren't in `a`, and the reverse: a cheap, order-insensitive stand-in for a real diff. */
export function lineDelta(before: string, after: string): { add: number; del: number } {
  const count = (lines: string[]): Map<string, number> => {
    const m = new Map<string, number>();
    for (const l of lines) m.set(l, (m.get(l) ?? 0) + 1);
    return m;
  };
  const a = before ? before.split("\n") : [];
  const b = after ? after.split("\n") : [];
  const ca = count(a);
  const cb = count(b);
  let add = 0;
  let del = 0;
  for (const [l, n] of cb) add += Math.max(0, n - (ca.get(l) ?? 0));
  for (const [l, n] of ca) del += Math.max(0, n - (cb.get(l) ?? 0));
  return { add, del };
}

export const baseName = (p: string): string => p.replace(/\/+$/, "").split("/").pop() || p;

/** Show paths relative to the project: agents often pass absolute ones. */
export function shortPath(p: string, cwd?: string): string {
  if (cwd && cwd !== "." && p.startsWith(cwd.replace(/\/+$/, "") + "/"))
    return p.slice(cwd.replace(/\/+$/, "").length + 1);
  return p;
}

export function describeTool(tool: string, args: unknown): StepDescription {
  const name = tool.replace(/^mcp__[^_]+__/, "");
  const lower = name.toLowerCase();
  const path = field(args, "file_path", "filePath", "path", "notebook_path", "file");
  if (/^(read|read_file|view|cat|notebookread)$/.test(lower)) {
    return { icon: "file", ask: "read", verb: tr("Read"), target: path ? baseName(path) : "a file" };
  }
  if (/^(write|write_file|create_file|create)$/.test(lower)) {
    const content = field(args, "content", "text") ?? "";
    const p = path ?? "a file";
    return {
      icon: "edit",
      ask: "create",
      verb: tr("Created"),
      target: baseName(p),
      edit: path ? { path, add: content ? content.split("\n").length : 0, del: 0, created: true } : undefined,
    };
  }
  if (/^(edit|multiedit|str_replace|str_replace_editor|apply_patch|patch|notebookedit)$/.test(lower)) {
    let add = 0;
    let del = 0;
    const rec = (args ?? {}) as Record<string, unknown>;
    const edits = Array.isArray(rec.edits) ? (rec.edits as Record<string, unknown>[]) : [rec];
    for (const e of edits) {
      const d = lineDelta(str(e.old_string) ?? str(e.oldText) ?? "", str(e.new_string) ?? str(e.newText) ?? "");
      add += d.add;
      del += d.del;
    }
    const p = path ?? "a file";
    return {
      icon: "edit",
      ask: "edit",
      verb: tr("Edited"),
      target: baseName(p),
      edit: path ? { path, add, del, created: false } : undefined,
    };
  }
  if (/^(bash|shell|exec|run|terminal|local_shell|command)$/.test(lower)) {
    const cmd =
      field(args, "command", "cmd") ??
      (Array.isArray((args as { command?: unknown })?.command)
        ? (args as { command: string[] }).command.join(" ")
        : undefined);
    return { icon: "terminal", ask: "run", verb: tr("Ran"), target: (cmd ?? "a command").split("\n")[0]! };
  }
  if (/^(grep|glob|search|find|ls|list|codebase_search|file_search)$/.test(lower)) {
    const q = field(args, "pattern", "query", "glob", "path");
    return {
      icon: "search",
      ask: lower === "ls" || lower === "list" ? "list" : "search",
      verb: lower === "ls" || lower === "list" ? tr("Listed") : tr("Searched"),
      target: q ?? "the project",
    };
  }
  if (/^(webfetch|websearch|fetch|web_search|browse)$/.test(lower)) {
    const q = field(args, "url", "query");
    return {
      icon: "globe",
      ask: lower.includes("search") ? tr("search the web for") : "fetch",
      verb: lower.includes("search") ? tr("Searched the web") : tr("Fetched"),
      target: q ?? "",
    };
  }
  if (/^(task|agent|subagent|dispatch_agent)$/.test(lower)) {
    return {
      icon: "agent",
      ask: tr("start a subagent for"),
      verb: tr("Delegated"),
      target: field(args, "description", "prompt") ?? "a subtask",
    };
  }
  if (/^(todowrite|todo|update_plan|plan)$/.test(lower)) {
    return { icon: "list", ask: tr("update the plan"), verb: tr("Updated the plan"), target: "" };
  }
  return { icon: "tool", ask: `use ${name} on`, verb: name, target: path ? baseName(path) : previewArgs(args) };
}

export function previewArgs(args: unknown): string {
  if (args == null) return "";
  if (typeof args === "string") return args;
  try {
    const s = JSON.stringify(args);
    return s.length > 80 ? s.slice(0, 80) + "…" : s;
  } catch {
    return "";
  }
}

/** "1m 12s", "48s". */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function relTime(ms: number, now = Date.now()): string {
  const d = Math.max(0, now - ms) / 1000;
  if (d < 45) return tr("just now");
  if (d < 3600) return tr("{value}m ago", { value: Math.round(d / 60) });
  if (d < 86400) return tr("{value}h ago", { value: Math.round(d / 3600) });
  return tr("{value}d ago", { value: Math.round(d / 86400) });
}

/** An "@path" being typed just before the caret, if any. */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const m = /(^|\s)@([\w./~-]*)$/.exec(text.slice(0, caret));
  if (!m) return null;
  return { start: caret - m[2]!.length - 1, query: m[2]! };
}

/** Split markdown into top-level blocks (at blank lines outside code fences), so a streaming reply re-renders only its
 *  last block instead of the whole message. */
export function splitMarkdownBlocks(text: string): string[] {
  const blocks: string[] = [];
  let cur: string[] = [];
  let fence: string | null = null;
  for (const line of text.split("\n")) {
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (f && (!fence || (f[0] === fence[0] && f.length >= fence.length))) fence = fence ? null : f;
    if (!fence && !f && line.trim() === "" && cur.length) {
      blocks.push(cur.join("\n"));
      cur = [];
      continue;
    }
    if (cur.length || line.trim() !== "") cur.push(line);
  }
  if (cur.length) blocks.push(cur.join("\n"));
  return blocks;
}

/** The first line of a model's reasoning, as a preview: Codex summaries open with a `**Title**`. */
export function thoughtPreview(text: string): string {
  const first = text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  return first.replace(/^#+\s*/, "").replace(/^\*\*(.+?)\*\*:?\s*$/, "$1").replace(/\*\*/g, "").slice(0, 160);
}

// ── Earlier sessions (Claude Code / Codex sessions started outside Melon) ─────────────────────────────────────────

export type SessionScope = "space" | "all";

export const sessionKey = (n: Pick<NativeSessionInfo, "provider" | "sessionId">): string => `${n.provider}:${n.sessionId}`;

/** A next page appended to what's listed (a session that moved up between pages is listed once). */
export function mergeSessionPages(prev: NativeSessionInfo[], next: NativeSessionInfo[]): NativeSessionInfo[] {
  const seen = new Set(prev.map(sessionKey));
  return [...prev, ...next.filter((n) => !seen.has(sessionKey(n)))];
}

/** The folder a row names: only when the session ran outside the Space's folder. */
export function rowFolder(n: NativeSessionInfo): string | undefined {
  return n.inSpace === false ? n.folder || n.cwd : undefined;
}

/** What picking a row does. Claude Code finds a session by the folder it ran in, so one whose folder is gone can't be
 *  carried on anywhere; Codex can carry on in the Space's folder instead. One open in another Space stays there. */
export type RowAction =
  | { kind: "pick" }
  | { kind: "moveToSpace"; folder: string }
  | { kind: "openElsewhere"; space: string }
  | { kind: "blocked"; reason: string; short: string };

export function rowAction(n: NativeSessionInfo): RowAction {
  // Open in another Space: carry it on there, or bring it to this one.
  if (n.openIn) return { kind: "openElsewhere", space: n.openIn };
  if (n.missing) {
    const folder = n.folder || n.cwd;
    if (n.provider === "codex") return { kind: "moveToSpace", folder };
    return {
      kind: "blocked",
      short: tr("Folder gone"),
      reason: tr("{folder} no longer exists, and Claude Code can only carry on a session in the folder it ran in.", { folder }),
    };
  }
  return { kind: "pick" };
}

/**
 * Another program has this earlier session open right now (the live index, §9.1): "Running in Claude Code · Terminal"
 * while it works, "Open in Codex app" while it sits idle. Picking it up still works: Melon follows it live and queues
 * your message until it's free.
 */
export function heldBadge(n: Pick<NativeSessionInfo, "availability">): { text: string; running: boolean; title: string } | undefined {
  const a = n.availability;
  if (!a) return undefined;
  const running = a.state === "running_external";
  return {
    text: `${running ? tr("Running in") : tr("Open in")} ${a.label}`,
    running,
    title: running ? tr("{label} is working in this session. Pick it up to follow it live; a message you send waits until it's free.", { label: a.label }) : tr("{label} has this session open. Pick it up to follow it; a message you send waits until it's free.", { label: a.label }),
  };
}

/** Where a picked-up session runs, when that isn't the Space's folder ("in ~/Projects/other"), for its tab and header. */
export function runFolderNote(run: Pick<AgentRun, "imported"> | null | undefined): string | undefined {
  if (run?.imported?.folder) return `in ${run.imported.folder}`;
  return undefined;
}

/** The agent tab's title: the session's, plus the folder it runs in when that's outside the Space. */
export function agentTabTitle(run: Pick<AgentRun, "title" | "imported"> | null | undefined): string {
  if (!run) return tr("Agent");
  const note = runFolderNote(run);
  const title = run.title || tr("Agent");
  return note ? `${title} · ${note}` : title;
}
