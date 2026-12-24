/**
 * Melon's MCP tools (docs/AGENT-SESSIONS.md §14.4), named after T3's `t3_*` toolkit. Each tool checks the caller's
 * access level (capabilities.ts `mcpAllowed`), then calls the agents RPCs as `mcp:<clientId>`: the same validation,
 * receipts and typed errors as every other client. The rules on top (T3): a caller never launches or sends to a thread
 * whose permission mode is broader than its own access, approvals are never answered over MCP, launches record their
 * parent, launch depth is capped at 3 and launches at 10 a minute per client. A thread's own session can't drive itself.
 */
import { reportMarkdown, reportTitle } from "../../browser/problems.js";
import { BROWSER_TOOLS, target as browserTab } from "../../browser/tools.js";
import { problemsIn } from "../../browser/watch.js";
import { randomUUID } from "node:crypto";
import { RpcError } from "@melon/rpc-protocol";
import type {
  AgentRun,
  CommandResult,
  Item,
  McpAccess,
  ModelInfo,
  PlatformInfo,
  NoteNode,
  Space,
  Task,
  Thread,
  ThreadHistoryPage,
  ThreadRequest,
  ThreadSummary,
  Turn,
  WaitResult,
} from "@melon/types";
import {
  accessForPermissionMode,
  defaultPermissionModeFor,
  mcpAccessRank,
  mcpAllowed,
  mcpModeWithin,
  mcpToolNeeds,
} from "../../capabilities.js";

export const MAX_LAUNCH_DEPTH = 3;
export const LAUNCHES_PER_MINUTE = 10;
export const MAX_WAIT_MS = 45_000;
export const READ_MAX_CHARS = 16_000;

/** Who is calling. `thread`: one of Melon's own threads (in-process server or session token): its access is the
 *  thread's permission mode, live. `unpaired`: a bridge waiting for the user to allow it. */
export interface McpIdentity {
  clientId: string;
  kind: "external" | "session" | "thread" | "unpaired";
  label: string;
  threadId?: string;
  /** External clients: the level the user gave them. */
  access?: McpAccess;
}

/** A milestone (§14.4): what a coordinating agent wants to hear about without reading every event. */
export interface Milestone {
  cursor: number;
  type: "thread.created" | "thread.turn_settled" | "thread.needs_input" | "thread.input_resolved" | "thread.ownership_changed";
  threadId: string;
  spaceId?: string;
  turnId?: string;
  requestId?: string;
  status?: string;
  kind?: string;
  availability?: string;
  title?: string;
  at: number;
}

export interface MilestoneSource {
  after(cursor: number, o: { threadId?: string; spaceId?: string; types?: string[]; limit: number }): Milestone[];
  head(): number;
  /** Resolves when a milestone newer than `cursor` arrives, or after `ms`. */
  waitFor(cursor: number, ms: number): Promise<void>;
}

export interface ToolEnv {
  identity: McpIdentity;
  /** An agents/spaces RPC as this caller. */
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  milestones: MilestoneSource;
  /** The command channel to the shell, for the browser_* tools. */
  browser?: import("../../browser/bridge.js").BrowserBridge;
  /** Count a launch (or fork) against the client's per-minute budget; throws `rate_limited` past it. */
  noteLaunch(clientId: string): void;
}

type Args = Record<string, unknown>;
type Json = Record<string, unknown>;

interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: Json;
  readOnly: boolean;
  destructive?: boolean;
  run(a: Args, env: ToolEnv, access: McpAccess): Promise<ToolOut>;
}

/** A tool's answer: structured data, and optionally the text shown instead of the JSON (transcripts). */
interface ToolOut {
  data: Json;
  text?: string;
  /** Pictures shown to the model after the text (screenshots). */
  images?: { data: string; mimeType: string }[];
}

// ── argument checks ───────────────────────────────────────────────────────────────────────────────────────────────

const bad = (m: string): RpcError => new RpcError("invalid_params", m);
function str(a: Args, k: string, o: { required?: boolean; max?: number } = {}): string | undefined {
  const v = a[k];
  if (v === undefined || v === null || v === "") {
    if (o.required) throw bad(`${k} is required.`);
    return undefined;
  }
  if (typeof v !== "string") throw bad(`${k} must be text.`);
  if (o.max && v.length > o.max) throw bad(`${k} must be at most ${o.max} characters.`);
  return v;
}
function int(a: Args, k: string, min: number, max: number, dflt: number): number {
  const v = a[k];
  if (v === undefined || v === null) return dflt;
  if (typeof v !== "number" || !Number.isFinite(v)) throw bad(`${k} must be a number.`);
  return Math.max(min, Math.min(max, Math.floor(v)));
}
function bool(a: Args, k: string): boolean | undefined {
  const v = a[k];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "boolean") throw bad(`${k} must be true or false.`);
  return v;
}
function oneOf<T extends string>(a: Args, k: string, values: readonly T[], dflt?: T): T {
  const v = a[k] ?? dflt;
  if (typeof v !== "string" || !(values as readonly string[]).includes(v)) throw bad(`${k} must be one of: ${values.join(", ")}.`);
  return v as T;
}
const USER_COMMAND_ID = /^[A-Za-z0-9_.-]{1,64}$/;
/** The caller's commandId, namespaced per client (a retry with the same id returns the first result; one client
 *  can't collide with, or read, another's receipts). */
function commandId(a: Args, env: ToolEnv): string {
  const c = a.commandId;
  const prefix = `m:${env.identity.clientId}:`;
  if (c === undefined || c === null || c === "") return prefix + randomUUID();
  if (typeof c !== "string" || !USER_COMMAND_ID.test(c)) throw bad("commandId must be 1–64 letters, digits or _.-");
  return prefix + c;
}

const forbidden = (m: string): RpcError => new RpcError("forbidden", m);

function notSelf(env: ToolEnv, threadId: string, what: string): void {
  if (env.identity.threadId && env.identity.threadId === threadId) throw bad(`That's this session itself: it can't ${what} itself.`);
}

async function threadOf(env: ToolEnv, threadId: string): Promise<Thread> {
  return env.call<Thread>("agents.thread", { threadId });
}

/** The target runs with a mode no broader than the caller's access. */
function within(t: Thread, access: McpAccess): void {
  if (!mcpModeWithin(t.permissionMode, access))
    throw forbidden(`This session runs with ${t.permissionMode} permissions, broader than your access (${access}). A client can't drive a session with broader permissions than its own.`);
}

/** MCP launch depth of a thread: how many MCP launches led to it. */
async function depthOf(env: ToolEnv, threadId: string): Promise<number> {
  let depth = 0;
  let id: string | undefined = threadId;
  const seen = new Set<string>();
  while (id && !seen.has(id) && depth <= MAX_LAUNCH_DEPTH + 1) {
    seen.add(id);
    let t: Thread;
    try {
      t = await threadOf(env, id);
    } catch {
      break;
    }
    if (t.origin !== "mcp" || !t.parentThreadId) break;
    depth++;
    id = t.parentThreadId;
  }
  return depth;
}

/** The Space asked about; one of Melon's own sessions may leave it out and means its own. */
async function spaceOf(a: Args, env: ToolEnv): Promise<string> {
  const given = str(a, "spaceId", { max: 200 });
  if (given) return given;
  if (!env.identity.threadId) throw bad("spaceId is required.");
  return (await threadOf(env, env.identity.threadId)).spaceId;
}

/** A time as a tool takes it: ISO 8601 with its offset (or Z), so nobody's time zone is guessed. "" takes one off. */
function time(a: Args, k: string): number | null | undefined {
  if (a[k] === "") return null;
  const v = str(a, k, { max: 40 });
  if (v === undefined) return undefined;
  const ms = /T.*(Z|[+-]\d\d:?\d\d)$/i.test(v) ? Date.parse(v) : NaN;
  if (!Number.isFinite(ms) || ms <= 0) throw bad(`${k} must be a date and time with its offset, like 2027-01-31T16:00:00-05:00.`);
  return ms;
}

function taskRow(t: Task): Json {
  return {
    id: t.id,
    title: t.title,
    status: t.status,
    ...(t.due ? { due: iso(t.due), ...(t.status !== "done" && t.due < Date.now() ? { overdue: true } : {}) } : {}),
    ...(t.remindAt && !t.remindedAt ? { remindAt: iso(t.remindAt) } : {}),
    ...(t.url ? { url: t.url } : {}),
    ...(t.noteId ? { noteId: t.noteId } : {}),
    ...(t.agentRunId ? { threadId: t.agentRunId } : {}),
    updatedAt: iso(t.updatedAt),
  };
}

const iso = (ms?: number): string | undefined => (ms ? new Date(ms).toISOString() : undefined);
const clip = (s: string | undefined, n: number): string => {
  if (!s) return "";
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n - 1) + "…" : one;
};

function threadRow(t: Thread, s?: ThreadSummary): Json {
  return {
    threadId: t.threadId,
    spaceId: t.spaceId,
    title: t.title,
    provider: t.provider,
    ...(t.model ? { model: t.model } : {}),
    permissionMode: t.permissionMode,
    availability: t.availability.availability,
    ...(t.availability.sub ? { sub: t.availability.sub } : {}),
    ...(t.availability.holder ? { holder: t.availability.holder.label } : {}),
    ...(s?.phase ? { phase: s.phase } : {}),
    needsYou: s?.needsYou ?? t.counts.pendingRequests > 0,
    ...(t.activeTurnId ? { activeTurnId: t.activeTurnId } : {}),
    queued: t.counts.queued,
    turns: t.counts.turns,
    ...(t.lastTurnStatus ? { lastTurnStatus: t.lastTurnStatus } : {}),
    origin: t.origin,
    ...(t.parentThreadId ? { parentThreadId: t.parentThreadId } : {}),
    updatedAt: iso(t.updatedAt),
    ...(t.archivedAt ? { archived: true } : {}),
  };
}

function requestRow(r: ThreadRequest): Json {
  const answerable = r.kind === "question";
  return {
    requestId: r.requestId,
    threadId: r.threadId,
    turnId: r.turnId,
    kind: r.kind,
    answerable,
    ...(r.payload.tool ? { tool: r.payload.tool } : {}),
    ...(r.payload.reason ? { reason: clip(r.payload.reason, 500) } : {}),
    ...(r.payload.questions ? { questions: r.payload.questions.filter((q) => !q.secret).map((q) => ({ id: q.id, question: q.question, options: q.options.map((o) => o.label), ...(q.multiSelect ? { multiSelect: true } : {}), ...(q.allowOther ? { allowOther: true } : {}) })) } : {}),
    ...(r.payload.plan ? { plan: clip(r.payload.plan, 2000) } : {}),
    ...(answerable ? {} : { note: "Only the person can answer this in Melon (approvals are never answered over MCP)." }),
    createdAt: iso(r.createdAt),
  };
}

function turnRow(t: Turn): Json {
  return {
    turnId: t.turnId,
    ordinal: t.ordinal,
    status: t.status,
    origin: t.origin,
    text: clip(t.text, 1000),
    ...(t.gate ? { gate: t.gate } : {}),
    ...(t.failure ? { failure: t.failure.message } : {}),
    requestedAt: iso(t.requestedAt),
    ...(t.completedAt ? { completedAt: iso(t.completedAt) } : {}),
  };
}

// ── transcript rendering (melon_thread_read) ──────────────────────────────────────────────────────────────────────

const WORK: ReadonlySet<string> = new Set([
  "command_execution",
  "file_change",
  "file_read",
  "file_search",
  "web_search",
  "web_fetch",
  "mcp_tool",
  "dynamic_tool",
  "background_task",
  "hook",
  "image",
  "checkpoint",
]);

function describeWork(i: Item): string {
  const p = i.payload;
  const failed = i.status === "failed" || p.isError || (typeof p.exitCode === "number" && p.exitCode !== 0) ? " (failed)" : i.status === "declined" ? " (declined)" : "";
  let d: string;
  switch (i.type) {
    case "command_execution":
      d = `$ ${clip(p.command ?? (p.input as { command?: string } | undefined)?.command, 120)}`;
      break;
    case "file_change":
      d = `edited ${clip(p.changes?.map((c) => c.path).join(", ") || p.path, 120)}`;
      break;
    case "file_read":
      d = `read ${clip(p.path, 120)}`;
      break;
    case "file_search":
      d = `searched ${clip(p.query, 80)}`;
      break;
    case "web_search":
      d = `web search "${clip(p.query, 80)}"`;
      break;
    case "web_fetch":
      d = `fetched ${clip(p.url, 120)}`;
      break;
    case "mcp_tool":
      d = `${p.server ? p.server + "." : ""}${p.title ?? p.tool ?? "tool"}`;
      break;
    case "checkpoint":
      d = `${p.files ?? 0} file(s) changed (+${p.added ?? 0} −${p.removed ?? 0})`;
      break;
    case "hook":
      d = `hook ${p.hook?.name ?? p.hook?.event ?? ""}`.trim();
      break;
    case "background_task":
      d = `background: ${clip(p.description ?? p.command, 100)}`;
      break;
    default:
      d = clip(p.title ?? p.tool ?? i.type, 100);
  }
  return d + failed;
}

function renderItem(i: Item, expand: boolean): string | null {
  const p = i.payload;
  if (p.superseded && !expand) return null;
  switch (i.type) {
    case "user_message":
      return `User${p.steer ? " (steer)" : ""}: ${p.text ?? ""}`;
    case "assistant_message":
      return `Assistant: ${p.text ?? ""}`;
    case "reasoning":
      return expand && p.text ? `Thinking: ${clip(p.text, 800)}` : null;
    case "todo_list":
      return `Plan: ${(p.steps ?? []).map((s) => `[${s.status === "completed" ? "x" : s.status === "in_progress" ? "~" : " "}] ${s.text}`).join("; ")}`;
    case "proposed_plan":
      return `Proposed plan:\n${p.text ?? ""}`;
    case "approval_request":
      return `Asked to approve: ${p.tool ?? p.title ?? "an action"}${i.status === "pending" ? " (waiting for the person)" : ""}`;
    case "user_input_request":
      return `Asked the person a question${i.status === "pending" ? " (waiting)" : ""}`;
    case "subagent":
      return `Subagent${p.subagentType ? ` (${p.subagentType})` : ""}: ${clip(p.description, 200)}${p.summary ? ` — ${clip(p.summary, 300)}` : ""}`;
    case "compaction":
      return "— the context was compacted —";
    case "divider":
      return `— ${p.text ?? p.divider ?? ""} —`;
    case "error":
      return `Error: ${p.text ?? p.failure?.detail ?? p.failure?.kind ?? ""}`;
    case "system_notice":
      return `Notice: ${p.text ?? ""}`;
    default:
      if (!WORK.has(i.type)) return null;
      if (!expand) return null; // grouped by the caller
      return `  · ${describeWork(i)}${p.output ? `\n    ${clip(p.output, 400)}` : ""}`;
  }
}

function renderTurn(turn: Turn, items: Item[], expand: boolean): string {
  const lines = [
    `## Turn ${turn.ordinal} · ${turn.status}${turn.origin !== "user" ? ` · from ${turn.origin}` : ""} · ${iso(turn.requestedAt) ?? ""} · turnId ${turn.turnId}`,
  ];
  if (!items.some((i) => i.type === "user_message") && turn.text) lines.push(`User: ${turn.text}`);
  let group: Item[] = [];
  const flush = (): void => {
    if (!group.length) return;
    const parts = group.map(describeWork);
    const shown = parts.slice(0, 6).join(", ");
    lines.push(`· ${group.length} step${group.length === 1 ? "" : "s"}: ${shown}${parts.length > 6 ? `, … (+${parts.length - 6} more)` : ""}`);
    group = [];
  };
  for (const i of items) {
    if (i.parentItemId && !expand) continue; // a subagent's own steps
    if (WORK.has(i.type) && !expand) {
      group.push(i);
      continue;
    }
    flush();
    const line = renderItem(i, expand);
    if (line) lines.push(line);
  }
  flush();
  if (turn.failure) lines.push(`Ended: ${turn.failure.message}`);
  return lines.join("\n");
}

// ── the tools ─────────────────────────────────────────────────────────────────────────────────────────────────────

const S = {
  threadId: { type: "string", description: "The session (thread) id." },
  spaceId: { type: "string", description: "A Space id (melon_space_list)." },
  commandId: { type: "string", description: "Your id for this command (1–64 letters, digits, _.-). Retrying with the same id returns the first result instead of acting twice." },
  turnId: { type: "string", description: "A turn id; omit for the active (or last) turn." },
};
const obj = (properties: Json, required: string[] = []): Json => ({ type: "object", properties, required, additionalProperties: false });

export const TOOLS: ToolDef[] = [
  {
    name: "melon_space_list",
    title: "List Spaces",
    description: "Melon's Spaces (projects): their folders, the machine they run on, and the agent providers there.",
    inputSchema: obj({}),
    readOnly: true,
    async run(_a, env) {
      const spaces = await env.call<Space[]>("spaces.list", {});
      let platforms: PlatformInfo[] | null = null;
      try {
        platforms = await Promise.race([env.call<PlatformInfo[]>("agents.platforms", {}), new Promise<null>((r) => setTimeout(() => r(null), 4000).unref?.())]);
      } catch {
        platforms = null;
      }
      const local = platforms?.filter((p) => p.available).map((p) => p.id);
      return {
        data: {
          spaces: spaces.map((s) => ({
            spaceId: s.id,
            name: s.name,
            folder: s.folder?.path ?? null,
            ...(s.folder?.ssh ? { host: s.folder.ssh } : {}),
            ...(s.folder?.environmentId ? { server: s.folder.environmentId } : {}),
            ...(local && !s.folder?.ssh && !s.folder?.environmentId ? { providers: local } : {}),
          })),
        },
      };
    },
  },
  {
    name: "melon_thread_list",
    title: "List sessions",
    description: "Agent sessions (threads), newest first: who holds each (Melon, an external CLI, nobody), what it's doing, and whether it waits for the person. Paged.",
    inputSchema: obj({
      spaceId: S.spaceId,
      availability: { type: "string", enum: ["idle", "melon", "open_external", "running_external", "released", "unavailable"] },
      phase: { type: "string", description: "Only sessions in this live phase (thinking, tool, streaming, waiting_on_you, …)." },
      needsYou: { type: "boolean", description: "Only sessions waiting for the person (an approval or a question)." },
      query: { type: "string", description: "Words in the title." },
      includeArchived: { type: "boolean" },
      offset: { type: "integer", minimum: 0 },
      limit: { type: "integer", minimum: 1, maximum: 100 },
    }),
    readOnly: true,
    async run(a, env) {
      const spaceId = str(a, "spaceId", { max: 200 });
      const availability = str(a, "availability", { max: 40 });
      const phase = str(a, "phase", { max: 40 });
      const needsYou = bool(a, "needsYou");
      const query = str(a, "query", { max: 200 })?.toLowerCase();
      const offset = int(a, "offset", 0, 100_000, 0);
      const limit = int(a, "limit", 1, 100, 25);
      const p = spaceId ? { spaceId } : {};
      const [threads, shell] = await Promise.all([
        env.call<Thread[]>("agents.threads", { ...p, ...(bool(a, "includeArchived") ? { includeArchived: true } : {}) }),
        env.call<{ threads: ThreadSummary[] }>("agents.subscribeSpace", p),
      ]);
      const sum = new Map(shell.threads.map((s) => [s.threadId as string, s]));
      const rows = threads
        .filter((t) => !t.deletedAt)
        .filter((t) => !availability || t.availability.availability === availability)
        .filter((t) => !phase || sum.get(t.threadId)?.phase === phase)
        .filter((t) => needsYou === undefined || (sum.get(t.threadId)?.needsYou ?? t.counts.pendingRequests > 0) === needsYou)
        .filter((t) => !query || t.title.toLowerCase().includes(query))
        .sort((x, y) => y.updatedAt - x.updatedAt);
      const page = rows.slice(offset, offset + limit);
      return { data: { threads: page.map((t) => threadRow(t, sum.get(t.threadId))), total: rows.length, offset, nextOffset: offset + limit < rows.length ? offset + limit : null } };
    },
  },
  {
    name: "melon_thread_read",
    title: "Read a session",
    description: `A session's transcript, newest turns last, at most ${READ_MAX_CHARS} characters per call. Tool steps are summarized as one line per group unless expand is true. Pass the returned "before" cursor for older turns, or a turnId for one turn.`,
    inputSchema: obj(
      {
        threadId: S.threadId,
        before: { type: "string", description: "The cursor from a previous read: turns before it." },
        turnId: { type: "string", description: "Read just this turn." },
        maxTurns: { type: "integer", minimum: 1, maximum: 20 },
        expand: { type: "boolean", description: "Show every tool step (with a bit of its output) and the reasoning." },
        maxChars: { type: "integer", minimum: 500, maximum: READ_MAX_CHARS },
      },
      ["threadId"],
    ),
    readOnly: true,
    async run(a, env) {
      const threadId = str(a, "threadId", { required: true, max: 200 })!;
      const expand = bool(a, "expand") ?? false;
      const maxChars = int(a, "maxChars", 500, READ_MAX_CHARS, READ_MAX_CHARS);
      const t = await threadOf(env, threadId);
      let page: ThreadHistoryPage;
      const turnId = str(a, "turnId", { max: 200 });
      if (turnId) {
        const w = await env.call<WaitResult>("agents.wait", { threadId, turnId, timeoutMs: 0 });
        if (!w.turn || w.turn.threadId !== threadId) throw new RpcError("not_found", "That turn isn't in this session.");
        page = { turns: [w.turn], items: await env.call<Item[]>("agents.items", { threadId, turnId }), requests: [], cursor: null };
      } else {
        const before = str(a, "before", { max: 40 });
        page = await env.call<ThreadHistoryPage>("agents.historyPage", { threadId, ...(before ? { before } : {}), maxTurns: int(a, "maxTurns", 1, 20, 5) });
      }
      const byTurn = new Map<string, Item[]>();
      for (const i of page.items) (byTurn.get(i.turnId) ?? byTurn.set(i.turnId, []).get(i.turnId)!).push(i);
      const blocks = page.turns.map((turn) => ({ ordinal: turn.ordinal, text: renderTurn(turn, byTurn.get(turn.turnId) ?? [], expand) }));
      const head = `# ${t.title}\nthreadId ${t.threadId} · ${t.provider}${t.model ? ` (${t.model})` : ""} · ${t.permissionMode} · ${t.availability.availability}${t.availability.holder ? ` (${t.availability.holder.label})` : ""}${t.activeTurnId ? ` · turn ${t.activeTurnId} running` : ""}`;
      let cursor = page.cursor;
      let truncated = false;
      const size = (): number => head.length + blocks.reduce((n, b) => n + b.text.length + 2, 0) + 200;
      while (blocks.length > 1 && size() > maxChars) {
        blocks.shift();
        cursor = `o${blocks[0]!.ordinal}`;
        truncated = true;
      }
      if (blocks.length === 1 && size() > maxChars) {
        const room = Math.max(200, maxChars - head.length - 300);
        const b = blocks[0]!;
        b.text = `${b.text.slice(0, Math.floor(room * 0.25))}\n[… ${b.text.length - room} characters cut: read this turn with turnId and a smaller part, or without expand …]\n${b.text.slice(b.text.length - Math.floor(room * 0.75))}`;
        truncated = true;
      }
      const more = cursor && !turnId ? `\n\n(Older turns: call again with before="${cursor}".)` : "";
      const text = `${head}${more}\n\n${blocks.map((b) => b.text).join("\n\n") || "(no turns yet)"}`;
      return { data: { threadId: t.threadId, turns: blocks.length, before: turnId ? null : cursor, truncated }, text };
    },
  },
  {
    name: "melon_thread_launch",
    title: "Start a session",
    description: "Start a new agent session in a Space with a first message. Its permission mode can't be broader than your access. Returns the threadId and turnId; follow it with melon_thread_wait.",
    inputSchema: obj(
      {
        spaceId: S.spaceId,
        prompt: { type: "string", description: "The first message." },
        provider: { type: "string", enum: ["claude", "codex"], description: "Default: claude." },
        model: { type: "string", description: "A model id (default: the provider's default)." },
        effort: { type: "string" },
        permissionMode: { type: "string", enum: ["default", "acceptEdits", "auto", "plan", "bypassPermissions"], description: "Default: the broadest your access allows, short of bypassPermissions." },
      },
      ["spaceId", "prompt"],
    ),
    readOnly: false,
    async run(a, env, access) {
      const spaceId = str(a, "spaceId", { required: true, max: 200 })!;
      const prompt = str(a, "prompt", { required: true, max: 200_000 })!;
      const providers = process.env.MELON_ENABLE_MOCK_AGENT ? (["claude", "codex", "mock"] as const) : (["claude", "codex"] as const);
      const provider = oneOf(a, "provider", providers, "claude");
      const permissionMode = str(a, "permissionMode", { max: 40 }) ?? defaultPermissionModeFor(access);
      if (!mcpModeWithin(permissionMode, access))
        throw forbidden(`${permissionMode} is broader than your access (${access}): a session can't run with broader permissions than the client that starts it.`);
      const parent = env.identity.threadId;
      const depth = parent ? (await depthOf(env, parent)) + 1 : 0;
      if (depth > MAX_LAUNCH_DEPTH) throw forbidden(`Sessions started over MCP can nest at most ${MAX_LAUNCH_DEPTH} deep: this one can't start another.`);
      let model = str(a, "model", { max: 200 });
      if (provider === "mock") model = "mock";
      else {
        const models = await env.call<ModelInfo[]>("agents.models", {});
        if (model) {
          const m = models.find((x) => x.id === model);
          if (m && m.harness !== provider) throw bad(`${model} is a ${m.harness} model, not ${provider}.`);
        } else {
          const mine = models.filter((x) => x.harness === provider && !x.hidden);
          model = (mine.find((x) => x.available) ?? mine[0])?.id;
          if (!model) throw new RpcError("unavailable", `No ${provider} model is available.`);
        }
      }
      env.noteLaunch(env.identity.clientId);
      const effort = str(a, "effort", { max: 40 });
      const run = await env.call<AgentRun>("agents.start", {
        spaceId,
        model,
        request: { prompt, extra: { permissionMode, ...(effort ? { effort } : {}) } },
        ...(parent ? { parentThreadId: parent } : {}),
      });
      let turnId: string | undefined;
      try {
        turnId = (await threadOf(env, run.id)).activeTurnId;
      } catch {
        /* reported without it */
      }
      return { data: { threadId: run.id, ...(turnId ? { turnId } : {}), provider, model, permissionMode, ...(parent ? { parentThreadId: parent, depth } : {}), next: "Call melon_thread_wait with this threadId to wait for the turn." } };
    },
  },
  {
    name: "melon_thread_send",
    title: "Send a message",
    description: "Send a message to a session. mode: auto (start it, or queue behind a running turn), queue, steer (into the running turn), restart (stop the running turn and start this one). Idempotent with commandId.",
    inputSchema: obj(
      {
        threadId: S.threadId,
        text: { type: "string" },
        mode: { type: "string", enum: ["auto", "queue", "steer", "restart"] },
        targetTurnId: { type: "string", description: "steer: the turn you mean (refused when it's no longer the running one)." },
        commandId: S.commandId,
      },
      ["threadId", "text"],
    ),
    readOnly: false,
    async run(a, env, access) {
      const threadId = str(a, "threadId", { required: true, max: 200 })!;
      const text = str(a, "text", { required: true, max: 200_000 })!;
      const mode = oneOf(a, "mode", ["auto", "queue", "steer", "restart"] as const, "auto");
      notSelf(env, threadId, "send a message to");
      within(await threadOf(env, threadId), access);
      const targetTurnId = str(a, "targetTurnId", { max: 200 });
      const r = await env.call<CommandResult>("agents.dispatch", { commandId: commandId(a, env), threadId, text, mode, followUp: "queue", ...(targetTurnId ? { targetTurnId } : {}) });
      return { data: { ...r, next: "Call melon_thread_wait with threadId (and turnId) to wait for it." } };
    },
  },
  {
    name: "melon_thread_wait",
    title: "Wait for a session",
    description: `Wait until a turn settles or needs input (at most ${MAX_WAIT_MS / 1000} s). Returns at once when it already holds. On timeout: if the result has "next", end your turn (waiting longer won't help: it needs the person, or is queued behind someone else); without "next", call again.`,
    inputSchema: obj(
      {
        threadId: S.threadId,
        turnId: S.turnId,
        until: { type: "string", enum: ["settled", "needs_input", "any"] },
        timeoutMs: { type: "integer", minimum: 0, maximum: MAX_WAIT_MS },
      },
      ["threadId"],
    ),
    readOnly: true,
    async run(a, env) {
      const threadId = str(a, "threadId", { required: true, max: 200 })!;
      notSelf(env, threadId, "wait for");
      const turnId = str(a, "turnId", { max: 200 });
      const until = oneOf(a, "until", ["settled", "needs_input", "any"] as const, "settled");
      const timeoutMs = int(a, "timeoutMs", 0, MAX_WAIT_MS, MAX_WAIT_MS);
      const w = await env.call<WaitResult>("agents.wait", { threadId, ...(turnId ? { turnId } : {}), until, timeoutMs });
      const data: Json = {
        status: w.status,
        timedOut: w.timedOut,
        ...(w.turn ? { turnId: w.turn.turnId, turn: turnRow(w.turn) } : {}),
        ...(w.lastAssistantText ? { lastAssistantText: w.lastAssistantText } : {}),
        pendingRequests: w.pendingRequests.map(requestRow),
      };
      const next = await nextHint(env, threadId, w);
      if (next) data.next = next;
      else if (w.timedOut) data.hint = "Still working: call melon_thread_wait again.";
      if (w.pendingRequests.some((r) => r.kind === "question")) data.hint = "It asked a question: answer it with melon_pending_request (action respond).";
      return { data };
    },
  },
  {
    name: "melon_thread_interrupt",
    title: "Stop a turn",
    description: "Stop a session's turn: a queued one is cancelled, a running one is interrupted. Defaults to the active turn.",
    inputSchema: obj({ threadId: S.threadId, turnId: S.turnId, commandId: S.commandId }, ["threadId"]),
    readOnly: false,
    destructive: true,
    async run(a, env) {
      const threadId = str(a, "threadId", { required: true, max: 200 })!;
      notSelf(env, threadId, "interrupt");
      const turnId = str(a, "turnId", { max: 200 });
      const r = await env.call<CommandResult | undefined>("agents.interrupt", { commandId: commandId(a, env), threadId, ...(turnId ? { turnId } : {}) });
      return { data: (r ?? { outcome: "noop" }) as Json };
    },
  },
  {
    name: "melon_queue",
    title: "Queued messages",
    description: "A session's queued messages: list, read, edit, cancel, reorder (before another queued turn, or last with beforeTurnId null), promote_to_steer.",
    inputSchema: obj(
      {
        threadId: S.threadId,
        action: { type: "string", enum: ["list", "read", "edit", "cancel", "reorder", "promote_to_steer"] },
        turnId: { type: "string", description: "The queued turn (all actions but list)." },
        text: { type: "string", description: "edit: the new text." },
        beforeTurnId: { type: ["string", "null"], description: "reorder: put it before this queued turn (null = last)." },
        commandId: S.commandId,
      },
      ["threadId", "action"],
    ),
    readOnly: false,
    async run(a, env, access) {
      const threadId = str(a, "threadId", { required: true, max: 200 })!;
      const action = oneOf(a, "action", ["list", "read", "edit", "cancel", "reorder", "promote_to_steer"] as const);
      if (action === "list" || action === "read") {
        const r = await env.call<CommandResult>("agents.queue", { threadId, action: "list" });
        const queue = r.queue ?? [];
        if (action === "list") return { data: { queue: queue.map(turnRow) } };
        const turnId = str(a, "turnId", { required: true, max: 200 })!;
        const t = queue.find((x) => x.turnId === turnId);
        if (!t) throw new RpcError("not_found", "That turn isn't queued.");
        return { data: { turn: { ...turnRow(t), text: t.text } } };
      }
      notSelf(env, threadId, "change the queue of");
      const turnId = str(a, "turnId", { required: true, max: 200 })!;
      if (action === "edit" || action === "promote_to_steer") within(await threadOf(env, threadId), access);
      const text = str(a, "text", { max: 200_000 });
      if (action === "edit" && text === undefined) throw bad("text is required.");
      const before = a.beforeTurnId;
      if (before !== undefined && before !== null && typeof before !== "string") throw bad("beforeTurnId must be a turn id or null.");
      const r = await env.call<CommandResult>("agents.queue", {
        commandId: commandId(a, env),
        threadId,
        action,
        turnId,
        ...(text !== undefined ? { text } : {}),
        ...(action === "reorder" ? { beforeTurnId: before ?? null } : {}),
      });
      return { data: r as unknown as Json };
    },
  },
  {
    name: "melon_pending_request",
    title: "Questions waiting",
    description: "What a session waits for: list, read, or respond. Only questions can be answered here; approvals (and plan reviews) are always left to the person in Melon.",
    inputSchema: obj(
      {
        threadId: S.threadId,
        action: { type: "string", enum: ["list", "read", "respond"] },
        requestId: { type: "string" },
        answers: { type: "object", additionalProperties: { type: ["string", "array"], items: { type: "string" } }, description: "respond: question id → the chosen option label(s) or your own text." },
        decline: { type: "boolean", description: "respond: decline to answer." },
        commandId: S.commandId,
      },
      ["threadId", "action"],
    ),
    readOnly: false,
    async run(a, env, access) {
      const threadId = str(a, "threadId", { required: true, max: 200 })!;
      const action = oneOf(a, "action", ["list", "read", "respond"] as const);
      const w = await env.call<WaitResult>("agents.wait", { threadId, timeoutMs: 0 });
      if (action === "list") return { data: { pendingRequests: w.pendingRequests.map(requestRow) } };
      const requestId = str(a, "requestId", { required: true, max: 200 })!;
      const r = w.pendingRequests.find((x) => x.requestId === requestId);
      if (!r) throw new RpcError("not_found", "That request isn't waiting any more.");
      if (action === "read") return { data: { request: requestRow(r) } };
      if (r.kind !== "question") throw forbidden("Approvals can never be answered over MCP: the person answers them in Melon.");
      notSelf(env, threadId, "answer");
      // An answer steers the session as a message does, so the same rule holds: not in one with wider permissions.
      within(await threadOf(env, threadId), access);
      let decision: { decision: "allow"; answers: Record<string, string[]> } | { decision: "deny"; reason: string };
      if (bool(a, "decline")) decision = { decision: "deny", reason: "Declined." };
      else {
        const raw = a.answers;
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad("answers is required (question id → answer).");
        const answers: Record<string, string[]> = {};
        const ids = new Set((r.payload.questions ?? []).map((q) => q.id));
        for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
          if (!ids.has(k)) throw bad(`There's no question ${k} in that request.`);
          const list = typeof v === "string" ? [v] : Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : null;
          if (!list || list.some((x) => x.length > 10_000)) throw bad(`The answer to ${k} must be text or a list of texts.`);
          answers[k] = list;
        }
        decision = { decision: "allow", answers };
      }
      const res = await env.call<CommandResult>("agents.respond", { commandId: commandId(a, env), threadId, requestId, decision });
      return { data: res as unknown as Json };
    },
  },
  {
    name: "melon_thread_fork",
    title: "Fork a session",
    description: "A new session that continues from this one's history (optionally from an item). It starts on its first message (melon_thread_send).",
    inputSchema: obj({ threadId: S.threadId, atItemId: { type: "string" }, title: { type: "string" }, commandId: S.commandId }, ["threadId"]),
    readOnly: false,
    async run(a, env, access) {
      const threadId = str(a, "threadId", { required: true, max: 200 })!;
      within(await threadOf(env, threadId), access);
      env.noteLaunch(env.identity.clientId);
      const atItemId = str(a, "atItemId", { max: 200 });
      const title = str(a, "title", { max: 200 });
      const r = await env.call<CommandResult>("agents.fork", { commandId: commandId(a, env), threadId, ...(atItemId ? { atItemId } : {}), ...(title ? { title } : {}) });
      return { data: r as unknown as Json };
    },
  },
  {
    name: "melon_thread_handoff",
    title: "Hand a session over",
    description: "Who holds a session's native session, and moving it: status; release (Melon closes its process and returns the command that resumes it in the CLI); take_over (take it back now, or when the CLI closes it).",
    inputSchema: obj(
      {
        threadId: S.threadId,
        action: { type: "string", enum: ["status", "release", "take_over"] },
        interrupt: { type: "boolean", description: "release: stop a running turn first (otherwise a running turn refuses)." },
        arm: { type: "boolean", description: "take_over: false disarms a pending take-over." },
        commandId: S.commandId,
      },
      ["threadId", "action"],
    ),
    readOnly: false,
    async run(a, env) {
      const threadId = str(a, "threadId", { required: true, max: 200 })!;
      const action = oneOf(a, "action", ["status", "release", "take_over"] as const);
      if (action === "status") {
        const av = await env.call<Thread["availability"]>("agents.availability", { threadId, refresh: true });
        const t = await threadOf(env, threadId);
        return { data: { threadId, availability: av.availability, ...(av.sub ? { sub: av.sub } : {}), ...(av.holder ? { holder: av.holder } : {}), ...(av.reasonText ? { reason: av.reasonText } : {}), ...(t.nativeRef ? { provider: t.provider, nativeSessionId: t.nativeRef.nativeId, cwd: t.cwd } : {}) } };
      }
      notSelf(env, threadId, "hand over");
      if (action === "release") {
        const r = await env.call<CommandResult>("agents.release", { commandId: commandId(a, env), threadId, ...(bool(a, "interrupt") ? { interrupt: true } : {}) });
        return { data: r as unknown as Json };
      }
      const r = await env.call<CommandResult>("agents.takeOver", { commandId: commandId(a, env), threadId, arm: bool(a, "arm") ?? true });
      return { data: r as unknown as Json };
    },
  },
  {
    name: "melon_session_search",
    title: "Find native sessions",
    description: "Claude Code / Codex sessions on the Space's machine (started in a terminal, the Codex app, …), searchable, for melon_session_import.",
    inputSchema: obj(
      {
        spaceId: S.spaceId,
        query: { type: "string" },
        scope: { type: "string", enum: ["space", "all"], description: "space: this Space's folder (default); all: every folder." },
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      ["spaceId"],
    ),
    readOnly: true,
    async run(a, env) {
      const spaceId = str(a, "spaceId", { required: true, max: 200 })!;
      const scope = oneOf(a, "scope", ["space", "all"] as const, "space");
      const query = str(a, "query", { max: 200 });
      const r = await env.call<Json>("agents.searchSessions", { spaceId, scope, ...(query ? { query } : {}), offset: int(a, "offset", 0, 100_000, 0), limit: int(a, "limit", 1, 100, 20) });
      return { data: r };
    },
  },
  {
    name: "melon_session_import",
    title: "Pick up a native session",
    description: "Open a native Claude Code / Codex session in Melon (with its history) so it can be read and continued. An already linked session returns its thread.",
    inputSchema: obj(
      {
        spaceId: S.spaceId,
        provider: { type: "string", enum: ["claude", "codex"] },
        sessionId: { type: "string" },
        scope: { type: "string", enum: ["space", "all"] },
      },
      ["spaceId", "provider", "sessionId"],
    ),
    readOnly: false,
    async run(a, env) {
      const spaceId = str(a, "spaceId", { required: true, max: 200 })!;
      const provider = oneOf(a, "provider", ["claude", "codex"] as const);
      const sessionId = str(a, "sessionId", { required: true, max: 128 })!;
      const scope = oneOf(a, "scope", ["space", "all"] as const, "space");
      const r = await env.call<{ runId: string }>("agents.importSession", { spaceId, provider, sessionId, scope });
      return { data: { threadId: r.runId } };
    },
  },
  {
    name: "melon_today",
    title: "A Space's day",
    description:
      "What a Space's day looks like: its open tasks (due ones first), the sessions waiting for the person, and the names of notes changed lately. For planning: propose the plan first, and add or change tasks (melon_task) only once the person agrees.",
    inputSchema: obj({ spaceId: { type: "string", description: "A Space id (melon_space_list). A session in Melon may omit it for its own Space." } }),
    readOnly: true,
    async run(a, env) {
      const spaceId = await spaceOf(a, env);
      const [tasks, threads, notes] = await Promise.all([
        env.call<Task[]>("tasks.list", { spaceId }),
        env.call<Thread[]>("agents.threads", { spaceId }),
        // Notes may be unavailable on this machine: the rest is still worth having.
        env.call<{ nodes: NoteNode[] }>("notes.tree", { spaceId }).catch(() => ({ nodes: [] as NoteNode[] })),
      ]);
      const open = tasks.filter((t) => t.status !== "done").sort((x, y) => (x.due ?? Infinity) - (y.due ?? Infinity) || y.updatedAt - x.updatedAt);
      return {
        data: {
          spaceId,
          now: iso(Date.now()),
          tasks: open.slice(0, 100).map(taskRow),
          ...(open.length > 100 ? { moreTasks: open.length - 100 } : {}),
          waiting: threads.filter((t) => t.counts.pendingRequests > 0).slice(0, 20).map((t) => ({ threadId: t.threadId, title: t.title })),
          recentNotes: notes.nodes
            .filter((n) => n.kind === "note")
            .sort((x, y) => y.updatedAt - x.updatedAt)
            .slice(0, 10)
            .map((n) => ({ noteId: n.id, title: n.title, ...(n.url ? { url: n.url } : {}), updatedAt: iso(n.updatedAt) })),
        },
      };
    },
  },
  {
    name: "melon_task",
    title: "Tasks",
    description:
      "A Space's task list: list it, add a task, or change one (its status, time, reminder or links). Add or change tasks the person asked for or agreed to; for a plan of your own, propose it first.",
    inputSchema: obj(
      {
        action: { type: "string", enum: ["list", "create", "update"] },
        spaceId: { type: "string", description: "A Space id (melon_space_list). A session in Melon may omit it for its own Space." },
        id: { type: "string", description: "update: the task's id." },
        title: { type: "string" },
        status: { type: "string", enum: ["todo", "doing", "done"], description: "update only." },
        due: { type: "string", description: "ISO 8601 with its offset, like 2027-01-31T16:00:00-05:00; \"\" takes it off." },
        remindAt: { type: "string", description: "When to remind the person: as due." },
        url: { type: "string", description: "The website it's about; \"\" takes it off." },
      },
      ["action"],
    ),
    readOnly: false,
    async run(a, env) {
      const action = oneOf(a, "action", ["list", "create", "update"] as const);
      const spaceId = await spaceOf(a, env);
      if (action === "list") return { data: { spaceId, tasks: (await env.call<Task[]>("tasks.list", { spaceId })).slice(-500).map(taskRow) } };
      const title = str(a, "title", { required: action === "create", max: 500 });
      const url = a.url === "" ? null : str(a, "url", { max: 4096 });
      const due = time(a, "due");
      const remindAt = time(a, "remindAt");
      const details = { ...(due !== undefined ? { due } : {}), ...(remindAt !== undefined ? { remindAt } : {}), ...(url !== undefined ? { url } : {}) };
      if (action === "create") return { data: { task: taskRow(await env.call<Task>("tasks.create", { spaceId, title, ...details })) } };
      const id = str(a, "id", { required: true, max: 200 })!;
      const status = a.status === undefined ? undefined : oneOf(a, "status", ["todo", "doing", "done"] as const);
      // One of Melon's own sessions that takes a task on is linked to it, so the person can open it from the list.
      const mine = status && status !== "todo" && env.identity.threadId ? { agentRunId: env.identity.threadId } : {};
      const patch = { ...(title ? { title } : {}), ...(status ? { status } : {}), ...details, ...mine };
      if (!Object.keys(patch).length) throw bad("Nothing to change.");
      return { data: { task: taskRow(await env.call<Task>("tasks.update", { spaceId, id, patch })) } };
    },
  },
  {
    name: "browser_report",
    title: "Save a problem report",
    description:
      "Save what browser_problems found on a tab as a note in the Space, with a title, summary and steps you write, and optionally a task for it. Use it when the person asks for a report. It stays in Melon: filing it on GitHub, Linear or anywhere else is a separate step the person has to ask for.",
    inputSchema: obj(
      {
        tabId: { type: "string" },
        spaceId: { type: "string", description: "A Space id (melon_space_list). A session in Melon may omit it for its own Space." },
        title: { type: "string", description: "What is broken, in a few words." },
        summary: { type: "string", description: "What happens, what should happen, and the likely cause if you know it." },
        steps: { type: "array", items: { type: "string" }, description: "How to make it happen, one step each." },
        task: { type: "boolean", description: "Also add a task linked to the note (default false)." },
      },
      ["title", "summary"],
    ),
    readOnly: false,
    async run(a, env, access) {
      const words = {
        title: str(a, "title", { required: true, max: 200 })!,
        summary: str(a, "summary", { required: true, max: 4000 })!,
        steps: Array.isArray(a.steps) ? a.steps.filter((s): s is string => typeof s === "string" && !!s.trim()).slice(0, 30).map((s) => s.slice(0, 500)) : [],
      };
      const spaceId = await spaceOf(a, env);
      const tab = await browserTab(a, env, access);
      const p = await problemsIn(env.browser!, tab.id);
      const title = reportTitle(p, words);
      const url = /^https?:/.test(p.url) ? { url: p.url } : {};
      const { node } = await env.call<{ node: { id: string } }>("notes.create", { spaceId, parentId: null, kind: "note", title, markdown: reportMarkdown(p, words), ...url });
      const task = bool(a, "task") ? await env.call<Task>("tasks.create", { spaceId, title, noteId: node.id, ...url }) : null;
      return { data: { noteId: node.id, title, ...(task ? { taskId: task.id } : {}) } };
    },
  },
  {
    name: "melon_events",
    title: "Milestones",
    description: `Milestones after a cursor (thread.created, thread.turn_settled, thread.needs_input, thread.input_resolved, thread.ownership_changed), waiting up to ${MAX_WAIT_MS / 1000} s when there are none yet. Start without a cursor to get the current one.`,
    inputSchema: obj({
      after: { type: "integer", minimum: 0, description: "The cursor from the last call (omit: start from now)." },
      threadId: { type: "string" },
      spaceId: { type: "string" },
      types: { type: "array", items: { type: "string" } },
      timeoutMs: { type: "integer", minimum: 0, maximum: MAX_WAIT_MS },
      limit: { type: "integer", minimum: 1, maximum: 200 },
    }),
    readOnly: true,
    async run(a, env) {
      const m = env.milestones;
      if (a.after === undefined || a.after === null) return { data: { events: [], cursor: m.head(), hint: "Call again with after=cursor." } };
      const after = int(a, "after", 0, Number.MAX_SAFE_INTEGER, 0);
      const threadId = str(a, "threadId", { max: 200 });
      const spaceId = str(a, "spaceId", { max: 200 });
      const types = Array.isArray(a.types) ? a.types.filter((x): x is string => typeof x === "string").slice(0, 10) : undefined;
      const limit = int(a, "limit", 1, 200, 50);
      const timeoutMs = int(a, "timeoutMs", 0, MAX_WAIT_MS, MAX_WAIT_MS);
      const filter = { ...(threadId ? { threadId } : {}), ...(spaceId ? { spaceId } : {}), ...(types?.length ? { types } : {}), limit };
      let events = m.after(after, filter);
      const deadline = Date.now() + timeoutMs;
      let cursor = Math.max(after, m.head());
      while (!events.length && Date.now() < deadline) {
        await m.waitFor(cursor, deadline - Date.now());
        events = m.after(after, filter);
        cursor = Math.max(after, m.head());
      }
      if (events.length) cursor = events[events.length - 1]!.cursor;
      return { data: { events, cursor, timedOut: !events.length } };
    },
  },
];

/** On a wait timeout: a reason to stop waiting (the turn needs the person, or isn't going to run soon). */
async function nextHint(env: ToolEnv, threadId: string, w: WaitResult): Promise<string | undefined> {
  if (!w.timedOut) return undefined;
  if (w.pendingRequests.some((r) => r.kind !== "question"))
    return "It's waiting for the person to approve something in Melon (approvals can't be answered over MCP). End your turn; check back later with melon_thread_wait.";
  if (w.turn?.status === "queued" && w.turn.gate)
    return w.turn.gate === "manual"
      ? "That message is parked until someone sends it. End your turn."
      : "It's queued until the session's other holder (a terminal or the Codex app) lets go. End your turn; check back later.";
  try {
    const t = await threadOf(env, threadId);
    if (t.availability.availability === "running_external" || t.availability.availability === "open_external")
      return `${t.availability.holder?.label ?? "Another program"} has this session. End your turn; check back later.`;
  } catch {
    /* no hint */
  }
  return undefined;
}

// ── listing and calling ───────────────────────────────────────────────────────────────────────────────────────────

TOOLS.push(...(BROWSER_TOOLS as unknown as ToolDef[]));
const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

/** The tools a caller can see: everything it may use at least partly (an unpaired bridge sees all of them, so the
 *  client knows what it will get once allowed). */
export function listTools(access: McpAccess | null, unpaired: boolean): Json[] {
  return TOOLS.filter((t) => unpaired || (access && mcpAccessRank(access) >= mcpAccessRank(minNeed(t.name)))).map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: { title: t.title, readOnlyHint: t.readOnly, destructiveHint: !!t.destructive, openWorldHint: false },
  }));
}

function minNeed(tool: string): McpAccess {
  const n = mcpToolNeeds(tool, "list");
  return n ?? "full-access";
}

export const TOOL_NAMES: readonly string[] = TOOLS.map((t) => t.name);

/** The MCP `tools/call` result for `name` with `args`, as `env.identity` with `access`. */
export async function callTool(name: string, args: unknown, env: ToolEnv, access: McpAccess | null): Promise<Json> {
  const tool = TOOL_BY_NAME.get(name);
  if (!tool) return errorResult("invalid_params", `There's no tool ${name}.`);
  const a = (args && typeof args === "object" && !Array.isArray(args) ? args : {}) as Args;
  if (env.identity.kind === "unpaired")
    return errorResult("unauthenticated", "Melon hasn't allowed this MCP client yet. Allow it in the card Melon shows (or give it a token from Settings ▸ Agents), then try again.");
  const action = typeof a.action === "string" ? a.action : undefined;
  if (!access) return errorResult("forbidden", "This client has no access to Melon's agents any more.");
  if (!mcpAllowed(access, name, action)) {
    const need = mcpToolNeeds(name, action);
    return errorResult("forbidden", `${name}${action ? ` (${action})` : ""} needs ${need} access; this client has ${access}.`);
  }
  try {
    const out = await tool.run(a, env, access);
    return {
      content: [{ type: "text", text: out.text ?? JSON.stringify(out.data) }, ...(out.images ?? []).map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType }))],
      structuredContent: out.data,
    };
  } catch (e) {
    if (e instanceof RpcError) return errorResult(e.code, e.message, e.details);
    return errorResult("internal", (e as Error)?.message ?? String(e));
  }
}

function errorResult(code: string, message: string, details?: unknown): Json {
  const error = { code, message, ...(details !== undefined ? { details } : {}) };
  return { isError: true, content: [{ type: "text", text: `${code}: ${message}` }], structuredContent: { error } };
}

/** A thread identity's live access: its permission mode. */
export function threadAccess(t: Thread | undefined): McpAccess | null {
  return t && !t.deletedAt ? accessForPermissionMode(t.permissionMode) : null;
}
