/**
 * What the timeline shows, derived from thread state (docs/AGENT-SESSIONS.md §16.1). Pure, so the wording is tested.
 *
 * A turn reads: the prompt, then the agent's words and its work, grouped. Consecutive work items (tool calls, reasoning,
 * hooks, notices) form a work group with a one-line summary ("Ran 2 commands, edited 3 files"), T3's
 * `summarizeToolGroup` (`packages/client-runtime/src/work-log/presentation.ts`). While a turn runs, its latest group stays
 * open, and the tail of the timeline shows what is happening now: the current action in present tense ("Running npm
 * test"), the latest thought, and "Working for 1m 05s" with the phase. Once it settles, its work folds into one row.
 */
import { baseName, describeTool, parseUnifiedDiff, shortPath } from "../agentModel.js";
import { childItems, orderedTurns, type ThreadState } from "./threadClient.js";
import type { FileChangeEntry, ItemType, LivePhase, ThreadInfo, ThreadItem, ThreadRequest, ThreadTurn } from "./threadTypes.js";
import { t as tr } from "@melon/i18n";

/** Item types that are "work": folded into a work group. */
const WORK_TYPES = new Set<ItemType>([
  "reasoning",
  "command_execution",
  "file_change",
  "file_read",
  "file_search",
  "web_search",
  "web_fetch",
  "mcp_tool",
  "dynamic_tool",
  "subagent",
  "background_task",
  "hook",
  "image",
  "system_notice",
]);

/** Work that has its own place while it runs (the subagent bar), so it isn't "the current action". */
const NOT_ACTIONS = new Set<ItemType>(["reasoning", "system_notice", "subagent", "background_task", "hook"]);

export type TimelineRow =
  /** `inline`: steers shown as their own rows further down the turn (the prompt's chips leave them out). */
  | { kind: "user"; key: string; turn: ThreadTurn; text: string; item?: ThreadItem; inline?: string[] }
  /** A message sent into the running turn (a steer), where it landed between the turn's work (T3's steer rows). */
  | { kind: "steer"; key: string; item: ThreadItem; text: string; status: "sent" | "delivered" | "unread"; first: boolean }
  /** `at`: when the turn finished, on its last answer (the message's time). */
  | { kind: "assistant"; key: string; item: ThreadItem; text: string; streaming: boolean; at?: number }
  | {
      kind: "work";
      key: string;
      turnId: string;
      items: ThreadItem[];
      summary: string;
      live: boolean;
      failed: number;
      tookMs?: number;
      folded: boolean;
    }
  | { kind: "todo"; key: string; item: ThreadItem }
  | { kind: "plan"; key: string; item: ThreadItem; request?: ThreadRequest }
  | { kind: "approval"; key: string; item: ThreadItem; request?: ThreadRequest }
  | { kind: "question"; key: string; item: ThreadItem; request?: ThreadRequest }
  | { kind: "divider"; key: string; item: ThreadItem; text: string }
  | { kind: "notice"; key: string; item: ThreadItem }
  | {
      kind: "files";
      key: string;
      turn: ThreadTurn;
      files: FileChangeEntry[];
      diff?: string;
      tree?: string;
      turnIndex: number;
    }
  | {
      kind: "live";
      key: string;
      action?: { item: ThreadItem; label: string; detail?: string; elapsedMs?: number };
      thought?: { lines: string[]; startedAt?: number; live?: boolean };
    }
  | { kind: "working"; key: string; since?: number; phase?: LivePhase; hint?: string }
  /** No turn runs, but work the agent started in the background still does: it will be back when that finishes. */
  | { kind: "waiting"; key: string; since: number; tasks: { id: string; kind: string; label?: string }[] }
  /** Turns written outside Melon: the Core's own divider ("3 messages added in Claude Code (Terminal) · 10:42",
   *  `text`), or one the pane makes for a run of external turns that has none (an older Core). */
  | { kind: "external"; key: string; turn: ThreadTurn; label: string; count: number; text?: string }
  /** What a `/rewind` left behind (§9.3), folded: "Earlier attempt · 2 messages, ran 1 command". */
  | { kind: "earlier"; key: string; items: ThreadItem[]; turns: number; summary: string };

const ACTIVE_TURN = new Set(["starting", "running", "waiting", "interrupting"]);
export const isTurnActive = (t: Pick<ThreadTurn, "status">): boolean => ACTIVE_TURN.has(t.status);
export const isItemActive = (it: Pick<ThreadItem, "status" | "streaming">): boolean =>
  it.status === "running" || it.status === "pending" || !!it.streaming;

// ── Describing one item ──────────────────────────────────────────────────────────────────────────

export type WorkAction =
  "command" | "edit" | "read" | "code-search" | "search" | "fetch" | "delegate" | "mcp" | "other" | "hook" | "notice";

export function workAction(it: Pick<ThreadItem, "type" | "payload">): WorkAction {
  switch (it.type) {
    case "command_execution":
    case "background_task":
      return "command";
    case "file_change":
      return "edit";
    case "file_read":
    case "image":
      return "read";
    case "file_search":
      return "code-search";
    case "web_search":
      return "search";
    case "web_fetch":
      return "fetch";
    case "subagent":
      return "delegate";
    case "mcp_tool":
      return "mcp";
    case "hook":
      return "hook";
    case "system_notice":
      return "notice";
    default:
      return "other";
  }
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** `one`: the file's name when the clause covers a single file ("Read AppDelegate.swift", as Claude Code says it). */
const CLAUSE: Record<WorkAction, (n: number, one?: string) => string> = {
  command: (n) => tr("Ran {value}", { value: plural(n, "command", "commands") }),
  edit: (n, one) => (n === 1 && one ? tr("Edited {one}", { one }) : tr("Edited {value}", { value: plural(n, "file", "files") })),
  read: (n, one) => (n === 1 && one ? tr("Read {one}", { one }) : tr("Read {value}", { value: plural(n, "file", "files") })),
  "code-search": (n) => (n === 1 ? tr("Searched the code") : tr("Searched the code {n} times", { n })),
  search: (n) => (n === 1 ? tr("Searched the web") : tr("Searched the web {n} times", { n })),
  fetch: (n) => tr("Fetched {value}", { value: plural(n, "page", "pages") }),
  delegate: (n) => tr("Delegated to {value}", { value: plural(n, "subagent", "subagents") }),
  mcp: (n) => tr("Used {value}", { value: plural(n, "tool", "tools") }),
  other: (n) => tr("Used {value}", { value: plural(n, "tool", "tools") }),
  hook: (n) => tr("Ran {value}", { value: plural(n, "hook", "hooks") }),
  notice: (n) => plural(n, "update", "updates"),
};
// Changes first, as T3 ranks them (summaryActionPriority): what the agent did to the project matters most.
const PRIORITY: Record<WorkAction, number> = {
  command: 0,
  edit: 0,
  delegate: 0,
  read: 1,
  "code-search": 1,
  search: 1,
  fetch: 1,
  mcp: 1,
  hook: 2,
  other: 2,
  notice: 3,
};

/** Files an item touched: edits count distinct paths, so "edited 3 files" means three files. */
function editedPaths(it: ThreadItem): string[] {
  const ch = it.payload.changes?.map((c) => c.path) ?? [];
  if (ch.length) return ch;
  return it.payload.path ? [it.payload.path] : [it.itemId];
}

/**
 * The one-line summary of a work group: at most three clauses, changes first, the rest counted
 * ("Ran 2 commands, edited 3 files, and 4 other steps"). Reasoning alone reads "Thought". Claude's own
 * `tool_use_summary` wins when it labelled the group.
 */
export function summarizeWork(items: ReadonlyArray<ThreadItem>): string {
  const own = items.map((i) => i.payload.groupLabel).find((x): x is string => typeof x === "string" && x.length > 0);
  if (own) return own;
  const tools = items.filter((i) => i.type !== "reasoning");
  if (!tools.length) return items.length > 1 ? tr("Thought {count} times", { count: items.length }) : tr("Thought");
  const groups = new Map<WorkAction, { first: number; ids: Set<string> }>();
  tools.forEach((it, i) => {
    const a = workAction(it);
    const g = groups.get(a) ?? { first: i, ids: new Set<string>() };
    // Files count once each, however often they were read or edited.
    if (a === "edit") for (const p of editedPaths(it)) g.ids.add(p);
    else if (a === "read" && it.payload.path) g.ids.add(it.payload.path);
    else g.ids.add(it.itemId);
    groups.set(a, g);
  });
  const fileName = (ids: Set<string>): string | undefined => {
    const [only] = [...ids];
    return ids.size === 1 && only && only.includes("/") ? only.slice(only.lastIndexOf("/") + 1) : ids.size === 1 && only && /\.\w+$/.test(only) ? only : undefined;
  };
  const ranked = [...groups.entries()]
    .map(([action, g]) => ({ action, first: g.first, count: g.ids.size, one: action === "edit" || action === "read" ? fileName(g.ids) : undefined }))
    .sort((a, b) => PRIORITY[a.action] - PRIORITY[b.action] || a.first - b.first);
  const shown = ranked.slice(0, 3).sort((a, b) => a.first - b.first);
  const rest = ranked.slice(3).reduce((n, g) => n + g.count, 0);
  const clauses = shown.map((g) => CLAUSE[g.action](g.count, g.one));
  if (rest > 0) clauses.push(plural(rest, "other step", "other steps"));
  const running = tools.filter(isItemActive).length;
  if (running > 0) clauses.push(tr("{running} still running", { running }));
  return clauses.map((c, i) => (i === 0 ? c : c.charAt(0).toLowerCase() + c.slice(1))).join(", ");
}

/** An item's tool name and input, for the shared tool describer. */
function toolOf(it: ThreadItem): { tool: string; args: unknown } {
  const p = it.payload;
  if (p.tool) {
    // The item's own fields fill in what the tool input lacks (a Core may send `command` / `path` without the input).
    const input = p.input && typeof p.input === "object" ? (p.input as Record<string, unknown>) : {};
    const filled: Record<string, unknown> = { ...input };
    if (p.command && filled.command == null) filled.command = p.command;
    if (p.path && filled.file_path == null && filled.path == null) filled.file_path = p.path;
    if (p.query && filled.pattern == null && filled.query == null) filled.query = p.query;
    if (p.url && filled.url == null) filled.url = p.url;
    if ((p.description ?? p.summary) && filled.description == null) filled.description = p.description ?? p.summary;
    return { tool: p.tool, args: p.input != null && typeof p.input !== "object" ? p.input : filled };
  }
  switch (it.type) {
    case "command_execution":
    case "background_task":
      return { tool: "Bash", args: { command: p.command ?? "" } };
    case "file_change":
      return {
        tool: p.changes?.some((c) => c.kind === "create") ? "Write" : "Edit",
        args: { file_path: p.path ?? p.changes?.[0]?.path },
      };
    case "file_read":
      return { tool: "Read", args: { file_path: p.path } };
    case "file_search":
      return { tool: "Grep", args: { pattern: p.query } };
    case "web_search":
      return { tool: "WebSearch", args: { query: p.query } };
    case "web_fetch":
      return { tool: "WebFetch", args: { url: p.url } };
    case "subagent":
      return { tool: "Task", args: { description: p.description ?? p.summary } };
    default:
      return { tool: p.title ?? it.type, args: p.input ?? {} };
  }
}

export interface ItemDescription {
  /** Past tense ("Ran", "Edited"). */
  verb: string;
  /** Present tense, while it runs ("Running", "Editing"). */
  present: string;
  target: string;
  icon: ReturnType<typeof describeTool>["icon"];
  mono: boolean;
  add?: number;
  del?: number;
}

const PRESENT: Record<string, string> = {
  Read: tr("Reading"),
  Created: tr("Writing"),
  Edited: tr("Editing"),
  Ran: tr("Running"),
  Listed: tr("Listing"),
  Searched: tr("Searching for"),
  "Searched the web": tr("Searching the web for"),
  Fetched: tr("Fetching"),
  Delegated: tr("Delegating"),
  "Updated the plan": tr("Updating the plan"),
};

export function describeItem(it: ThreadItem, cwd?: string): ItemDescription {
  const { tool, args } = toolOf(it);
  const d = describeTool(tool, args);
  const p = it.payload;
  let target = d.target;
  // Paths read relative to the project, as the agent's folder sees them.
  const a = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  const argPath = [a.file_path, a.filePath, a.path, a.notebook_path].find(
    (x): x is string => typeof x === "string" && x.length > 0,
  );
  const path = p.path ?? p.changes?.[0]?.path ?? argPath;
  if (path && (d.icon === "file" || d.icon === "edit")) target = shortPath(path, cwd);
  if (it.type === "file_change" && (p.changes?.length ?? 0) > 1) target = `${p.changes!.length} files`;
  if (it.type === "subagent")
    target = [p.subagentType, p.description ?? p.summary].filter(Boolean).join(" · ") || target;
  if (it.type === "hook") {
    const h = p.hook ?? {};
    return {
      verb: tr("Hook {value}", { value: h.name ?? "" }).trim(),
      present: tr("Running hook {value}", { value: h.name ?? "" }).trim(),
      target: [h.event, h.outcome].filter(Boolean).join(" · "),
      icon: "tool",
      mono: false,
    };
  }
  if (it.type === "system_notice")
    return { verb: tr("Note"), present: tr("Note"), target: oneLine(p.text ?? ""), icon: "list", mono: false };
  if (it.type === "mcp_tool" || it.type === "dynamic_tool") {
    const name = (p.title ?? tool).replace(/^mcp__([^_]+)__/, "$1 · ");
    return { verb: name, present: tr("Using {name}", { name }), target: d.target === name ? "" : target, icon: "tool", mono: false };
  }
  // Counts the item carries (per file), else what its input says (Edit's old/new strings).
  const counted = p.changes?.some((c) => c.add != null || c.del != null);
  const add = counted ? p.changes!.reduce((n, c) => n + (c.add ?? 0), 0) : d.edit?.add;
  const del = counted ? p.changes!.reduce((n, c) => n + (c.del ?? 0), 0) : d.edit?.del;
  return {
    verb: d.verb,
    present: PRESENT[d.verb] ?? d.verb,
    target,
    icon: d.icon,
    mono: d.icon === "terminal",
    ...(d.icon === "edit" ? { add, del } : {}),
  };
}

const oneLine = (s: string): string =>
  s
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean) ?? "";

/** "Running npm test", "Editing src/app.ts": what the agent is doing right now. */
export function presentTense(it: ThreadItem, cwd?: string): string {
  const d = describeItem(it, cwd);
  return d.target ? `${d.present} ${d.target}` : d.present;
}

/** The last `n` non-empty lines of the latest thought, markdown stripped (T3 `liveThoughtLine`). */
export function thoughtTail(markdown: string, n = 4): string[] {
  const lines = markdown
    .split("\n")
    .map((l) =>
      l
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/^[ \t]*(?:#{1,6}|[-*+]|\d+\.)[ \t]+/, "")
        .replace(/`+|\*\*|~~/g, "")
        .replace(/(^|[^\w*])[*_]([^*_\n]+)[*_](?![\w*])/g, "$1$2")
        .trim(),
    )
    .filter(Boolean);
  return lines.slice(-n);
}

// ── Elapsed time ────────────────────────────────────────────────────────────────────────────────

/** "48s", "1m 05s", "2h 03m" (T3 AgentElapsed: seconds padded once minutes show). */
export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  if (m === 0) return `${s}s`;
  const h = Math.floor(m / 60);
  if (h === 0) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${h}h ${String(m % 60).padStart(2, "0")}m`;
}

const PHASE_HINT: Partial<Record<LivePhase, string>> = {
  starting: tr("Starting"),
  requesting: tr("Waiting for the model"),
  thinking: tr("Thinking"),
  compacting: tr("Compacting context"),
  waiting_on_you: tr("Waiting for you"),
  settling: tr("Finishing"),
};

/** The phase hint after "Working for …": "Retrying 2/10 in 8s", "Compacting context". */
export function phaseHint(
  live:
    | {
        phase?: LivePhase;
        hint?: string;
        retry?: { attempt: number; max?: number; delayMs?: number; why?: string };
        thinkingTokens?: number;
      }
    | null
    | undefined,
): string | undefined {
  if (!live) return undefined;
  if (live.hint) return live.hint;
  if (live.phase === "retrying" && live.retry) {
    const of = live.retry.max ? `${live.retry.attempt}/${live.retry.max}` : String(live.retry.attempt);
    const wait = live.retry.delayMs ? ` in ${Math.max(1, Math.round(live.retry.delayMs / 1000))}s` : "";
    return `${live.retry.why ? `${live.retry.why} · ` : ""}${tr("Retrying {of}", { of })}${wait}`;
  }
  if (live.phase === "thinking" && live.thinkingTokens) {
    const t = live.thinkingTokens;
    return tr("Thinking · ~{count} tokens", { count: t >= 1000 ? `${(t / 1000).toFixed(t >= 10_000 ? 0 : 1)}k` : t });
  }
  return live.phase ? PHASE_HINT[live.phase] : undefined;
}

// ── Todo / plan ─────────────────────────────────────────────────────────────────────────────────

export function todoSummary(todos: ReadonlyArray<{ text: string; status: string }>): {
  done: number;
  total: number;
  current?: string;
} {
  const done = todos.filter((t) => t.status === "completed").length;
  const current =
    todos.find((t) => t.status === "in_progress")?.text ?? todos.find((t) => t.status === "pending")?.text;
  return { done, total: todos.length, ...(current && done < todos.length ? { current } : {}) };
}

// ── The timeline ────────────────────────────────────────────────────────────────────────────────

export interface TimelineOptions {
  cwd?: string;
  /** Whether a turn is running now (the legacy Core says so through the run, a v2 Core through the turn). */
  now?: number;
  /** Rows kept from the last build of this thread (`newTimelineCache`): unchanged settled turns are reused. */
  cache?: TimelineCache;
}

/** Files a turn changed: its checkpoint's diff (ground truth, counts included), else what its edit items say. */
export function turnFiles(items: ThreadItem[]): { files: FileChangeEntry[]; diff?: string; tree?: string } {
  const cp = [...items].reverse().find((i) => i.type === "checkpoint");
  if (cp) {
    const fromDiff = cp.payload.diff
      ? parseUnifiedDiff(cp.payload.diff).map((f): FileChangeEntry => ({
          path: f.path,
          add: f.add,
          del: f.del,
          kind: f.created ? "create" : "modify",
        }))
      : [];
    const files = fromDiff.length ? fromDiff : (cp.payload.changes ?? []);
    if (files.length) return { files, diff: cp.payload.diff, tree: cp.payload.checkpoint };
  }
  const by = new Map<string, FileChangeEntry>();
  for (const it of items) {
    if (it.type !== "file_change" || it.status !== "completed") continue;
    for (const c of it.payload.changes ?? []) {
      const prev = by.get(c.path);
      by.set(c.path, {
        path: c.path,
        kind: prev?.kind ?? c.kind,
        add: (prev?.add ?? 0) + (c.add ?? 0),
        del: (prev?.del ?? 0) + (c.del ?? 0),
      });
    }
  }
  return { files: [...by.values()], ...(cp ? { diff: cp.payload.diff, tree: cp.payload.checkpoint } : {}) };
}

/** "Earlier attempt · 2 messages, ran 1 command": what a folded earlier branch held. */
export function earlierSummary(items: ReadonlyArray<ThreadItem>): string {
  const msgs = items.filter((i) => i.type === "user_message" || i.type === "assistant_message").length;
  const work = items.filter((i) => WORK_TYPES.has(i.type) && i.type !== "system_notice");
  const parts: string[] = [];
  if (msgs) parts.push(plural(msgs, "message", "messages"));
  if (work.length) {
    const w = summarizeWork(work);
    parts.push(parts.length ? w.charAt(0).toLowerCase() + w.slice(1) : w);
  }
  return parts.length ? tr("Earlier attempt · {value}", { value: parts.join(", ") }) : tr("Earlier attempt");
}

const isExternalDivider = (i: ThreadItem): boolean => i.type === "divider" && i.payload.divider === "external";

/**
 * The thread's items and requests indexed once per build: a turn's rows then cost what that turn holds, not what the
 * whole thread holds (`turnItems` per turn was a scan of every item, so a long session grew quadratically).
 */
interface ThreadIndex {
  top: Map<string, ThreadItem[]>;
  hidden: Map<string, ThreadItem[]>;
  reqById: Record<string, ThreadRequest>;
  reqByItem: Map<string, ThreadRequest>;
  reqByTurn: Map<string, ThreadRequest[]>;
}

/** The item index of an `items` object, built once per object (streamed text doesn't change it: it lives in `appends`). */
const itemIndexCache = new WeakMap<ThreadState["items"], { top: Map<string, ThreadItem[]>; hidden: Map<string, ThreadItem[]> }>();
const requestIndexCache = new WeakMap<ThreadState["requests"], { reqByItem: Map<string, ThreadRequest>; reqByTurn: Map<string, ThreadRequest[]> }>();

function indexItems(items: ThreadState["items"]): { top: Map<string, ThreadItem[]>; hidden: Map<string, ThreadItem[]> } {
  const hit = itemIndexCache.get(items);
  if (hit) return hit;
  const top = new Map<string, ThreadItem[]>();
  const hidden = new Map<string, ThreadItem[]>();
  for (const it of Object.values(items)) {
    if (it.parentItemId) continue;
    const into = it.payload.superseded ? hidden : top;
    const list = into.get(it.turnId);
    if (list) list.push(it);
    else into.set(it.turnId, [it]);
  }
  for (const list of top.values()) list.sort((a, b) => a.ordinal - b.ordinal);
  for (const list of hidden.values()) list.sort((a, b) => a.ordinal - b.ordinal);
  const ix = { top, hidden };
  itemIndexCache.set(items, ix);
  return ix;
}

/**
 * The thread indexed by turn. The item index is built once per `items` object; streamed text (a few items at a time) is
 * laid over copies of just those turns' lists, so a long thread isn't re-indexed for every streamed word.
 */
function indexThread(state: ThreadState): ThreadIndex {
  const base = indexItems(state.items);
  let top = base.top;
  const streaming = Object.entries(state.appends);
  if (streaming.length) {
    top = new Map(base.top);
    for (const [itemId, extra] of streaming) {
      const it = state.items[itemId];
      if (!it || it.parentItemId || it.payload.superseded) continue;
      const list = top.get(it.turnId);
      if (!list) continue;
      const i = list.findIndex((x) => x.itemId === itemId);
      if (i < 0) continue;
      const copy = list === base.top.get(it.turnId) ? [...list] : list;
      copy[i] = { ...it, streaming: true, payload: { ...it.payload, text: (it.payload.text ?? "") + extra.text } };
      top.set(it.turnId, copy);
    }
  }
  let req = requestIndexCache.get(state.requests);
  if (!req) {
    const reqByItem = new Map<string, ThreadRequest>();
    const reqByTurn = new Map<string, ThreadRequest[]>();
    for (const r of Object.values(state.requests)) {
      if (r.itemId && !reqByItem.has(r.itemId)) reqByItem.set(r.itemId, r);
      const list = reqByTurn.get(r.turnId);
      if (list) list.push(r);
      else reqByTurn.set(r.turnId, [r]);
    }
    req = { reqByItem, reqByTurn };
    requestIndexCache.set(state.requests, req);
  }
  return { top, hidden: base.hidden, reqById: state.requests, ...req };
}

/** The request an approval / question item stands for, when the Core sent it separately. */
function requestOf(ix: ThreadIndex, it: ThreadItem): ThreadRequest | undefined {
  const id = it.payload.requestId;
  if (id && ix.reqById[id]) return ix.reqById[id];
  return ix.reqByItem.get(it.itemId);
}

/**
 * Rows already built, kept between builds (T3 `useIncrementalTimelineEntries`): a settled turn whose turn, items and
 * requests are the same objects as last time gives back the same row objects, so the list's memoized rows don't
 * render again. A live frame then rebuilds only the turn that is running.
 */
export interface TimelineCache {
  turns: Map<string, CachedTurn>;
  earlier: Map<string, Extract<TimelineRow, { kind: "earlier" }>>;
}
interface CachedTurn {
  turn: ThreadTurn;
  index: number;
  items: ThreadItem[];
  reqs: Array<ThreadRequest | undefined>;
  ext: string;
  rows: TimelineRow[];
}
export const newTimelineCache = (): TimelineCache => ({ turns: new Map(), earlier: new Map() });

const sameList = <T>(a: ReadonlyArray<T>, b: ReadonlyArray<T>): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

const REQUEST_TYPES = new Set<ItemType>(["approval_request", "user_input_request", "proposed_plan"]);

export function buildTimeline(state: ThreadState, opts: TimelineOptions = {}): TimelineRow[] {
  const rows: TimelineRow[] = [];
  const { timeline } = orderedTurns(state);
  const ix = indexThread(state);
  const cache = opts.cache;
  const seen = new Set<string>();
  // Only the newest turn that started can be running (one runs at a time): an older one still marked running missed its
  // end, and mustn't keep the view on "Working".
  const newestStarted = [...timeline].reverse().find((t) => t.status !== "queued");
  const lastActive = newestStarted && isTurnActive(newestStarted) ? newestStarted : undefined;
  const external = (t: ThreadTurn | undefined): boolean => !!t && t.origin === "external";
  // Runs of turns written outside Melon, found once: at a run's first turn, how many messages it holds and whether the
  // Core already marked it with a divider.
  const extRun = new Map<string, { count: number; divided: boolean }>();
  for (let k = 0; k < timeline.length; k++) {
    if (!external(timeline[k]) || external(timeline[k - 1])) continue;
    let count = 0;
    let divided = false;
    for (let j = k; j < timeline.length && external(timeline[j]); j++)
      for (const i of ix.top.get(timeline[j]!.turnId) ?? []) {
        if (isExternalDivider(i)) divided = true;
        if (i.type === "user_message" || i.type === "assistant_message") count++;
      }
    extRun.set(timeline[k]!.turnId, { count, divided });
  }
  // What `/rewind` superseded collects here and folds into one row before whatever comes next.
  let earlier: ThreadItem[] = [];
  let earlierTurns = new Set<string>();
  const flushEarlier = (): void => {
    if (!earlier.length) return;
    const key = `earlier:${earlier[0]!.itemId}`;
    const prev = cache?.earlier.get(key);
    const row =
      prev && prev.turns === earlierTurns.size && sameList(prev.items, earlier)
        ? prev
        : { kind: "earlier" as const, key, items: earlier, turns: earlierTurns.size, summary: earlierSummary(earlier) };
    cache?.earlier.set(key, row);
    rows.push(row);
    earlier = [];
    earlierTurns = new Set();
  };
  timeline.forEach((turn, turnIndex) => {
    const live = turn === lastActive;
    const hidden = ix.hidden.get(turn.turnId) ?? [];
    const items = ix.top.get(turn.turnId) ?? [];
    if (!items.length && hidden.length) {
      // The whole turn was an earlier attempt.
      earlier.push(...hidden);
      earlierTurns.add(turn.turnId);
      return;
    }
    flushEarlier();
    seen.add(turn.turnId);
    const run = extRun.get(turn.turnId);
    const ext = run ? `${run.count}:${run.divided}` : "";
    const reqs = [
      ...(ix.reqByTurn.get(turn.turnId) ?? []),
      ...items.filter((i) => REQUEST_TYPES.has(i.type)).map((i) => requestOf(ix, i)),
    ];
    const hit = !live ? cache?.turns.get(turn.turnId) : undefined;
    if (
      hit &&
      hit.turn === turn &&
      hit.index === turnIndex &&
      hit.ext === ext &&
      sameList(hit.items, items) &&
      sameList(hit.reqs, reqs)
    ) {
      rows.push(...hit.rows);
    } else {
      const start = rows.length;
      turnRows(rows, state, ix, turn, turnIndex, items, hidden, live, run, opts);
      if (cache) {
        if (live) cache.turns.delete(turn.turnId);
        else cache.turns.set(turn.turnId, { turn, index: turnIndex, items, reqs, ext, rows: rows.slice(start) });
      }
    }
    if (hidden.length) {
      // The tail of the turn a `/rewind` went back to.
      earlier.push(...hidden);
      earlierTurns.add(turn.turnId);
    }
  });
  flushEarlier();
  if (cache) for (const id of cache.turns.keys()) if (!seen.has(id)) cache.turns.delete(id);
  if (lastActive) {
    rows.push({
      kind: "working",
      key: "working",
      since: lastActive.startedAt ?? lastActive.requestedAt ?? state.live?.since,
      phase: state.live?.phase,
      hint: phaseHint(state.live),
    });
  } else if (state.thread?.background?.tasks.length) {
    const b = state.thread.background;
    rows.push({ kind: "waiting", key: "waiting", since: b.since, tasks: b.tasks });
  }
  return rows;
}

/** One turn's rows: its prompt, its words and grouped work, its cards, and (settled) its files or (live) what it's doing. */
function turnRows(
  rows: TimelineRow[],
  state: ThreadState,
  ix: ThreadIndex,
  turn: ThreadTurn,
  turnIndex: number,
  items: ThreadItem[],
  hidden: ThreadItem[],
  live: boolean,
  run: { count: number; divided: boolean } | undefined,
  opts: TimelineOptions,
): void {
  const userItem = items.find((i) => i.type === "user_message" && !i.payload.steer);
  const prompt = userItem?.payload.text ?? (hidden.some((i) => i.type === "user_message") ? undefined : turn.text);
  // Turns added outside Melon: the Core's divider when it sent one; for a run of external turns without one, the
  // pane says it at the run's first turn.
  const coreDivider = items.find(isExternalDivider);
  if (coreDivider)
    rows.push({
      kind: "external",
      key: `item:${coreDivider.itemId}`,
      turn,
      label: turn.externalLabel ?? tr("another app"),
      count: 0,
      text: coreDivider.payload.text ?? "",
    });
  else if (run && !run.divided)
    rows.push({
      kind: "external",
      key: `${turn.turnId}:ext`,
      turn,
      label: turn.externalLabel ?? tr("another app"),
      count: run.count,
    });
  // Every later user message is a steer: it lands where it was read, splitting the work around it.
  const steerItems = items.filter((i) => i.type === "user_message" && i !== userItem && (i.payload.text ?? "") !== "");
  const inline = steerItems.map((i) => i.payload.steer?.uuid).filter((u): u is string => !!u);
  if (prompt != null && prompt !== "")
    rows.push({ kind: "user", key: `${turn.turnId}:user`, turn, text: prompt, item: userItem, ...(inline.length ? { inline } : {}) });

  // Work items gathered between other rows; a settled turn folds all its work into one group.
  const settledFold =
    !live && items.some((i) => WORK_TYPES.has(i.type) && i.type !== "reasoning" && i.type !== "system_notice");
  let group: ThreadItem[] = [];
  let foldAt = -1;
  const allWork: ThreadItem[] = [];
  const flush = (): void => {
    if (!group.length) return;
    if (settledFold) {
      allWork.push(...group);
      if (foldAt < 0) {
        foldAt = rows.length;
        rows.push({
          kind: "work",
          key: `${turn.turnId}:work`,
          turnId: turn.turnId,
          items: [],
          summary: "",
          live: false,
          failed: 0,
          folded: true,
        });
      }
    } else {
      rows.push({
        kind: "work",
        key: `${turn.turnId}:g:${group[0]!.itemId}`,
        turnId: turn.turnId,
        items: group,
        summary: summarizeWork(group),
        live: live && group.some(isItemActive),
        failed: group.filter((i) => i.status === "failed").length,
        folded: false,
      });
    }
    group = [];
  };
  for (const it of items) {
    if (it.type === "checkpoint") continue;
    if (it.type === "user_message") {
      if (!steerItems.includes(it)) continue;
      flush();
      const prev = rows[rows.length - 1];
      rows.push({
        kind: "steer",
        key: `item:${it.itemId}`,
        item: it,
        text: it.payload.text ?? "",
        status: it.payload.steer?.status ?? "delivered",
        // Back-to-back steers carry one label.
        first: prev?.kind !== "steer",
      });
      continue;
    }
    if (WORK_TYPES.has(it.type)) {
      group.push(it);
      continue;
    }
    flush();
    switch (it.type) {
      case "assistant_message":
        if ((it.payload.text ?? "") !== "" || it.streaming)
          rows.push({
            kind: "assistant",
            key: `item:${it.itemId}`,
            item: it,
            text: it.payload.text ?? "",
            streaming: !!it.streaming && live,
          });
        break;
      case "todo_list":
        rows.push({ kind: "todo", key: `item:${it.itemId}`, item: it });
        break;
      case "proposed_plan":
        rows.push({ kind: "plan", key: `item:${it.itemId}`, item: it, request: requestOf(ix, it) });
        break;
      case "approval_request": {
        const request = requestOf(ix, it);
        const pending = request ? request.status === "pending" : it.status === "pending";
        const isPlan =
          (request?.kind ?? "") === "plan_review" || (it.payload.tool ?? request?.payload.tool) === "ExitPlanMode";
        // A plan stays once decided (it says how); a decided tool approval has nothing left to show.
        if (pending || isPlan) rows.push({ kind: isPlan ? "plan" : "approval", key: `item:${it.itemId}`, item: it, request });
        break;
      }
      case "user_input_request": {
        // Questions stay in the conversation once answered, with the answers (T3 shows question + answer too).
        const request = requestOf(ix, it);
        rows.push({ kind: "question", key: `item:${it.itemId}`, item: it, request });
        break;
      }
      case "compaction":
        rows.push({ kind: "divider", key: `item:${it.itemId}`, item: it, text: compactionLabel(it) });
        break;
      case "divider":
        // "Forked from …" closes the copied conversation: after the turn's files (below).
        if (!isExternalDivider(it) && it.payload.divider !== "fork")
          rows.push({ kind: "divider", key: `item:${it.itemId}`, item: it, text: it.payload.text ?? "" });
        break;
      case "error":
        rows.push({ kind: "notice", key: `item:${it.itemId}`, item: it });
        break;
      default:
        break;
    }
  }
  flush();
  // A pending request no item stands for (a Core that sends requests only): its card still shows, at the turn's end.
  const shown = new Set(items.map((i) => i.payload.requestId).filter(Boolean));
  for (const r of ix.reqByTurn.get(turn.turnId) ?? []) {
    if (r.status !== "pending" || shown.has(r.requestId) || (r.itemId && state.items[r.itemId])) continue;
    const it: ThreadItem = {
      itemId: `req:${r.requestId}`,
      turnId: turn.turnId,
      ordinal: Number.MAX_SAFE_INTEGER,
      type: r.kind === "question" || r.kind === "elicitation" ? "user_input_request" : "approval_request",
      status: "pending",
      payload: {
        requestId: r.requestId,
        tool: r.payload.tool,
        input: r.payload.args,
        questions: r.payload.questions,
      },
    };
    const kind =
      r.kind === "question" || r.kind === "elicitation"
        ? "question"
        : r.kind === "plan_review" || r.payload.tool === "ExitPlanMode"
          ? "plan"
          : "approval";
    rows.push({ kind, key: `req:${r.requestId}`, item: it, request: r } as TimelineRow);
  }
  // The turn's last answer carries the time it finished.
  if (!live) {
    for (let k = rows.length - 1; k >= 0; k--) {
      const r = rows[k]!;
      if (r.kind === "user") break;
      if (r.kind === "assistant") {
        const at = turn.completedAt ?? r.item.completedAt;
        if (at) rows[k] = { ...r, at };
        break;
      }
    }
  }
  if (settledFold && foldAt >= 0) {
    const took =
      turn.startedAt && turn.completedAt && turn.completedAt > turn.startedAt
        ? turn.completedAt - turn.startedAt
        : undefined;
    rows[foldAt] = {
      kind: "work",
      key: `${turn.turnId}:work`,
      turnId: turn.turnId,
      items: allWork,
      summary: summarizeWork(allWork),
      live: false,
      failed: allWork.filter((i) => i.status === "failed").length,
      ...(took ? { tookMs: took } : {}),
      folded: true,
    };
  }
  if (!live) {
    const f = turnFiles(items);
    if (f.files.length)
      rows.push({
        kind: "files",
        key: `${turn.turnId}:files`,
        turn,
        files: f.files,
        diff: f.diff,
        tree: f.tree,
        turnIndex,
      });
  } else {
    // What is happening now: a thought that is still streaming, else the running action (subagents have their own
    // bar), with the latest thought under it when that thought is the newest work.
    const lastWork = [...items].reverse().find((i) => WORK_TYPES.has(i.type) && i.type !== "system_notice");
    const thinking = lastWork?.type === "reasoning" ? lastWork : undefined;
    const running =
      thinking && isItemActive(thinking)
        ? undefined
        : [...items].reverse().find((i) => WORK_TYPES.has(i.type) && !NOT_ACTIONS.has(i.type) && isItemActive(i));
    if (running || thinking?.payload.text) {
      const elapsedMs = running ? (state.progress[running.itemId] ?? running.payload.elapsedMs) : undefined;
      rows.push({
        kind: "live",
        key: `${turn.turnId}:live`,
        ...(running
          ? {
              action: {
                item: running,
                label: presentTense(running, opts.cwd),
                ...(elapsedMs != null ? { elapsedMs } : {}),
              },
            }
          : {}),
        ...(thinking?.payload.text
          ? {
              thought: {
                lines: thoughtTail(thinking.payload.text),
                startedAt: thinking.startedAt ?? undefined,
                live: isItemActive(thinking),
              },
            }
          : {}),
      });
    }
  }
  const forked = items.find((i) => i.type === "divider" && i.payload.divider === "fork");
  if (forked) rows.push({ kind: "divider", key: `item:${forked.itemId}`, item: forked, text: forked.payload.text ?? "" });
}

/**
 * A picked-up session still reading its history (§9.2 `importProgress`): the line over the timeline and how far along
 * it is (0–1; absent while the size isn't known). Null once it's all in.
 */
export function importStatus(
  thread: Pick<ThreadInfo, "importProgress"> | null | undefined,
): { text: string; fraction?: number; error?: string } | null {
  const p = thread?.importProgress;
  if (!p) return null;
  if (p.error) return { text: tr("Couldn't read the whole history"), error: p.error };
  const fraction = p.bytesTotal > 0 ? Math.max(0, Math.min(1, p.bytesDone / p.bytesTotal)) : undefined;
  const pct = fraction !== undefined ? ` · ${Math.round(fraction * 100)}%` : "";
  switch (p.phase) {
    case "recent":
      return { text: tr("Importing history · newest messages first"), ...(fraction !== undefined ? { fraction } : {}) };
    case "history":
      return { text: tr("Importing earlier history{pct}", { pct }), ...(fraction !== undefined ? { fraction } : {}) };
    case "subagents":
      return { text: tr("Importing subagent transcripts"), fraction: 1 };
    case "reparse":
      return { text: tr("The session file changed outside Melon: reading it again{pct}", { pct }), ...(fraction !== undefined ? { fraction } : {}) };
  }
}

export function compactionLabel(it: ThreadItem): string {
  if (it.status === "running") return tr("Compacting context");
  if (it.status === "failed") return tr("Context compaction failed");
  const k = (n: number): string => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
  const p = it.payload;
  return p.preTokens && p.postTokens
    ? tr("Compacted · {value} → {value2} tokens", { value: k(p.preTokens), value2: k(p.postTokens) })
    : tr("Compacted the conversation");
}

/** Live subagents for the bar above the composer. */
const liveSubagentCache = new WeakMap<ThreadState["items"], ThreadItem[]>();
/** Running subagents and background tasks (one scan per `items` object, not per streamed word). */
export function liveSubagents(state: ThreadState): ThreadItem[] {
  const hit = liveSubagentCache.get(state.items);
  if (hit) return hit;
  // Running means: in the turn that runs now, or background work while the thread still has some. A row whose end
  // never reached this view (a dropped update, a copy kept from before) doesn't stay in the bar for hours.
  const bg = !!(state.thread as { background?: { tasks?: unknown[] } } | null)?.background?.tasks?.length;
  const out = Object.values(state.items).filter((i) => {
    if (!(i.type === "subagent" || i.type === "background_task") || !isItemActive(i)) return false;
    const turn = state.turns[i.turnId];
    if (turn && isTurnActive(turn)) return true;
    return (i.type === "background_task" || !!i.payload.background) && bg;
  });
  liveSubagentCache.set(state.items, out);
  return out;
}

/** The children of a subagent row, for its expanded view. */
export const subagentChildren = childItems;

/** Pending requests ("needs you"), newest last. */
export function pendingRequests(state: ThreadState): ThreadRequest[] {
  return Object.values(state.requests)
    .filter((r) => r.status === "pending")
    .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
}

const pendingItemCache = new WeakMap<ThreadState["items"], ThreadItem | null>();
/** An approval or question item still waiting (one scan per `items` object). */
function pendingRequestItem(items: ThreadState["items"]): ThreadItem | undefined {
  let hit = pendingItemCache.get(items);
  if (hit === undefined) {
    hit = Object.values(items).find((i) => (i.type === "approval_request" || i.type === "user_input_request") && i.status === "pending") ?? null;
    pendingItemCache.set(items, hit);
  }
  return hit ?? undefined;
}

/** The ThreadNow line under the header (T3 ThreadNow.tsx): needs you, background work, external holder. */
export function threadNowLine(
  state: ThreadState,
  opts: { cwd?: string } = {},
): { tone: "needs" | "busy" | "external"; text: string } | null {
  const need = pendingRequests(state)[0];
  const pendingItem = need ? undefined : pendingRequestItem(state.items);
  if (need || pendingItem) {
    const tool = need?.payload.tool ?? pendingItem?.payload.tool;
    const input = need?.payload.args ?? pendingItem?.payload.input;
    const kind = need?.kind ?? (pendingItem?.type === "user_input_request" ? "question" : "approval");
    if (kind === "question" || kind === "elicitation") return { tone: "needs", text: tr("Needs you: answer a question") };
    if (kind === "plan_review" || tool === "ExitPlanMode") return { tone: "needs", text: tr("Needs you: review the plan") };
    const d = describeTool(tool ?? "tool", input);
    const target = d.icon === "edit" || d.icon === "file" ? baseName(d.target) : d.target;
    return { tone: "needs", text: tr("Needs you: {what}", { what: target ? `${d.ask} ${target}` : d.ask }) };
  }
  const bg = liveSubagents(state).filter((i) => i.type === "background_task" || i.payload.background);
  if (bg.length) return { tone: "busy", text: `${plural(bg.length, "background task", "background tasks")} running` };
  void opts;
  return null;
}

/** The words a row shows, for find in the conversation: messages, plans, notices, and each step of folded work. */
export function rowSearchText(row: TimelineRow, cwd?: string): string {
  switch (row.kind) {
    case "user":
    case "steer":
    case "assistant":
    case "divider":
      return row.text;
    case "work":
      return [
        row.summary,
        ...row.items.map((it) => {
          const d = describeItem(it, cwd);
          // The same words once each (a command is often its own target).
          const parts = [d.verb, d.target, it.payload.command, it.type === "reasoning" ? "" : it.payload.text];
          return [...new Set(parts.filter((x): x is string => !!x))].join(" ");
        }),
      ].join("\n");
    case "plan":
      return String(row.request?.payload.plan ?? row.item.payload.text ?? "");
    case "todo":
      return (row.item.payload.steps ?? []).map((t) => t.text).join("\n");
    case "notice":
      return row.item.payload.text ?? "";
    case "files":
      return row.files.map((f) => f.path).join("\n");
    case "external":
      return row.text ?? "";
    case "earlier":
      return row.summary;
    default:
      return "";
  }
}

/** Where `query` occurs in the rows (case-insensitive): one entry per occurrence, in reading order. */
export function findInRows(rows: ReadonlyArray<TimelineRow>, query: string, cwd?: string): Array<{ row: number; nth: number }> {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const out: Array<{ row: number; nth: number }> = [];
  rows.forEach((r, row) => {
    const text = rowSearchText(r, cwd).toLowerCase();
    let at = text.indexOf(q);
    let nth = 0;
    while (at >= 0) {
      out.push({ row, nth: nth++ });
      at = text.indexOf(q, at + q.length);
    }
  });
  return out;
}
