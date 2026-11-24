/**
 * `codex app-server` notifications and server requests → Melon's normalized ProviderEvents (docs/AGENT-SESSIONS.md
 * §10.5, §10.6). Stateful per runtime: it knows the native thread, the provider turn in flight, the items it opened
 * (type, start time, patch) and the subagent threads Codex spawned (their items nest under the spawning call).
 *
 * Item keys are Codex item ids (unique within a thread); a subagent thread's items are `<childThreadId>/<itemId>`.
 * Native ids follow the rollout parser's rules (src/native/types.ts) so live and imported records dedupe: an item's
 * `nativeId` is the ThreadItem `id` (the same id the rollout's `item_completed` record carries), a provider turn is
 * Codex's `turn.id` (= the rollout's `turn_id`, reported as `providerTurnId`). Rows Melon synthesizes (plan, live diff,
 * notices, errors) carry none: their rollout records have no id the live stream sees.
 */
import type { AgentQuestion, ItemPayload, ItemStatus, ItemType, PermissionDecision, PlanLimit, ProviderEvent, ProviderUsage, RequestKind, RequestPayload } from "@melon/types";
import { codexRateLimits, unwrapShell } from "../codex.js";
import { failureMessage } from "../failure.js";
import { imageMime, splitResultImages } from "../util.js";
import type {
  FileUpdateChange,
  ServerNotification,
  ServerRequest,
  ThreadItem,
  TokenUsageBreakdown,
} from "./protocol.gen.js";

type Method = ServerNotification["method"];
export type NotificationParams<M extends Method> = Extract<ServerNotification, { method: M }>["params"];
type RequestMethod = ServerRequest["method"];
export type ServerRequestParams<M extends RequestMethod> = Extract<ServerRequest, { method: M }>["params"];

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "bigint" ? Number(v) : undefined);

/** Added / removed line counts of a unified diff (file headers excluded). */
export function diffCounts(diff: string | undefined): { add: number; del: number } {
  let add = 0;
  let del = 0;
  for (const l of (diff ?? "").split("\n")) {
    if (l.startsWith("+++") || l.startsWith("---")) continue;
    if (l.startsWith("+")) add++;
    else if (l.startsWith("-")) del++;
  }
  return { add, del };
}

/** A Codex patch as the item's `changes` (with add/del per file, as the Changes panel shows them). */
export function patchChanges(changes: FileUpdateChange[] | undefined): NonNullable<ItemPayload["changes"]> {
  return (changes ?? []).map((c) => {
    const k = c.kind?.type;
    const moved = k === "update" && c.kind.type === "update" ? c.kind.move_path : null;
    // An added or deleted file's `diff` is its plain content, not a unified diff.
    const plain = k === "add" || k === "delete";
    const lines = plain ? (c.diff ?? "").split("\n").filter((l, i, all) => l !== "" || i < all.length - 1).length : 0;
    const { add, del } = plain ? { add: k === "add" ? lines : 0, del: k === "delete" ? lines : 0 } : diffCounts(c.diff);
    return {
      path: c.path,
      kind: k === "add" ? "create" : k === "delete" ? "delete" : moved ? "rename" : "modify",
      add,
      del,
      ...(c.diff ? { diff: c.diff } : {}),
    };
  });
}

/** The tool name a file change reads as ("Wrote", "Edited", "Deleted"). */
function patchTool(changes: NonNullable<ItemPayload["changes"]>): string {
  if (changes.length && changes.every((c) => c.kind === "create")) return "Write";
  if (changes.length && changes.every((c) => c.kind === "delete")) return "Delete";
  return "Edit";
}

const statusOf = (s: unknown, exitCode?: number): ItemStatus => {
  switch (s) {
    case "inProgress":
    case "pendingInit":
    case "running":
      return "running";
    case "failed":
    case "errored":
      return "failed";
    case "declined":
      return "declined";
    case "interrupted":
      return "interrupted";
    default:
      return exitCode !== undefined && exitCode !== 0 ? "failed" : "completed";
  }
};

const TOOL_LIKE: ReadonlySet<ItemType> = new Set(["command_execution", "file_change", "mcp_tool", "dynamic_tool", "web_search", "image", "subagent"]);

interface Open {
  type: ItemType;
  startedAt: number;
  lastProgressAt?: number;
  command?: string;
}

export interface CodexMapperOptions {
  /** The machine Codex runs on, for failure sentences ("on this Mac", "on build-box"). */
  where: string;
  now?: () => number;
}

/** Turn usage from the `last` breakdowns Codex reports per model request. */
interface TurnUsageAcc {
  input: number;
  cached: number;
  output: number;
  reasoning: number;
}

export class CodexMapper {
  /** The native thread this runtime drives. */
  threadId: string | undefined;
  /** The provider turn in flight (from turn/started or the turn/start response). */
  turnId: string | undefined;
  /** Melon's prompt uuid of the turn being started (reported with turn.started). */
  pendingPrompt: string | undefined;
  /** Melon's turn id of the turn being started (background commands that outlive it report into it). */
  pendingTurn: string | undefined;
  private melonTurn: string | undefined;
  /** Commands still running after their turn settled (Codex background terminals): key → Melon turn id. */
  private background = new Map<string, string>();
  /** The context window and last fill (contextUsage()). */
  context: { tokens: number; window?: number } | undefined;
  private reported = new Set<string>();
  private open = new Map<string, Open>();
  private patches = new Map<string, NonNullable<ItemPayload["changes"]>>();
  private children = new Map<string, string>();
  private lastError: string | undefined;
  private errorShown = false;
  private retries = 0;
  private usage: TurnUsageAcc = { input: 0, cached: 0, output: 0, reasoning: 0 };
  private compacted = false;
  private hookStop: string | undefined;
  private steerUuids = new Set<string>();
  private now: () => number;

  constructor(private o: CodexMapperOptions) {
    this.now = o.now ?? Date.now;
  }

  /** Commands still running after their turn ended. */
  get backgroundCount(): number {
    return this.background.size;
  }

  /** A steer Melon sent (a userMessage echo with its id confirms it). */
  noteSteer(uuid: string): void {
    this.steerUuids.add(uuid);
  }

  /** The provider turn started: once per provider turn id. */
  turnStarted(turnId: string): ProviderEvent[] {
    if (this.reported.has(turnId)) return [];
    this.reported.add(turnId);
    this.turnId = turnId;
    this.lastError = undefined;
    this.errorShown = false;
    this.retries = 0;
    this.compacted = false;
    this.hookStop = undefined;
    this.usage = { input: 0, cached: 0, output: 0, reasoning: 0 };
    const promptUuid = this.pendingPrompt;
    this.pendingPrompt = undefined;
    this.melonTurn = this.pendingTurn;
    this.pendingTurn = undefined;
    return [{ t: "turn.started", providerTurnId: turnId, ...(promptUuid ? { promptUuid } : {}) }];
  }

  private failure(text: string): { text: string; failure?: import("@melon/types").AgentFailure } {
    const m = failureMessage(text, "Codex", this.o.where);
    return { text: m.text, ...(m.failure ? { failure: m.failure } : {}) };
  }

  /** The turn ended (turn/completed, or the process went away with `status: failed`). */
  turnSettled(status: string | undefined, error?: string, durationMs?: number): ProviderEvent[] {
    const out: ProviderEvent[] = [];
    const providerTurnId = this.turnId;
    this.turnId = undefined;
    // Items Codex never completed (the turn was interrupted mid-command) end with it.
    for (const [key, it] of this.open) {
      if (key.includes("/")) continue;
      if (status === "completed" && it.type === "command_execution" && this.melonTurn) {
        // A command that outlives its turn (a background terminal): it keeps reporting into the turn it began in.
        this.background.set(key, this.melonTurn);
        out.push({ t: "item.update", key, payload: { background: true } });
        continue;
      }
      out.push({ t: "item.update", key, status: status === "completed" ? "completed" : "interrupted", streaming: false });
    }
    this.open.clear();
    const u = this.usage;
    const usage: ProviderUsage | undefined =
      u.input || u.output
        ? { inputTokens: u.input, outputTokens: u.output, cachedInputTokens: u.cached, reasoningTokens: u.reasoning, scope: "turn", ...(durationMs !== undefined ? { durationMs } : {}) }
        : durationMs !== undefined
          ? { inputTokens: 0, outputTokens: 0, durationMs, scope: "turn" }
          : undefined;
    if (status === "failed") {
      const raw = error ?? this.lastError ?? "Codex stopped with an error.";
      const f = this.failure(raw);
      if (!this.errorShown || (error && error !== this.lastError))
        out.push({ t: "item.open", key: `error-${providerTurnId ?? "x"}`, type: "error", payload: { text: f.text, ...(f.failure ? { failure: f.failure } : {}) }, status: "completed", streaming: false });
      out.push({ t: "turn.settled", ...(providerTurnId ? { providerTurnId } : {}), outcome: "failed", message: f.text, ...(f.failure ? { failure: f.failure } : {}), ...(usage ? { usage } : {}) });
    } else {
      if (this.hookStop) out.push({ t: "item.open", key: `hookstop-${providerTurnId ?? "x"}`, type: "system_notice", payload: { text: this.hookStop, notice: "info" }, status: "completed", streaming: false });
      out.push({ t: "turn.settled", ...(providerTurnId ? { providerTurnId } : {}), outcome: status === "interrupted" ? "interrupted" : "completed", ...(usage ? { usage } : {}) });
    }
    this.lastError = undefined;
    this.errorShown = false;
    return out;
  }

  /** Which key an item of `threadId` gets, and its parent (a subagent's items nest under the spawning call). */
  private scope(threadId: string | undefined): { prefix: string; parentKey?: string } | null {
    if (!threadId || !this.threadId || threadId === this.threadId) return { prefix: "" };
    const parent = this.children.get(threadId);
    return parent ? { prefix: `${threadId}/`, parentKey: parent } : null;
  }

  /** One notification → events. `thread/closed` for this thread is the runtime's to act on (see `closed`). */
  notification(method: string, params: Obj): ProviderEvent[] {
    const p = params;
    const sc = this.scope(str(p.threadId));
    if (!sc) return []; // another thread of the same app-server we don't follow
    const mine = sc.prefix === "";
    switch (method as Method) {
      case "thread/started":
        // The runtime reports its thread from the thread/start|resume|fork response; this notification also
        // announces the subagent threads Codex spawns (they must never become the native ref).
        return [];
      case "turn/started": {
        if (!mine) return [];
        const id = str(obj(p.turn).id);
        return id ? this.turnStarted(id) : [];
      }
      case "turn/completed": {
        if (!mine) return [];
        const turn = obj(p.turn);
        const id = str(turn.id);
        // A turn Melon didn't start (and never saw start) has nothing to settle.
        if (id && !this.reported.has(id)) return [];
        if (id && this.turnId && id !== this.turnId) return [];
        return this.turnSettled(str(turn.status), str(obj(turn.error).message), num(turn.durationMs));
      }
      case "item/started":
        return this.item(obj(p.item) as ThreadItem, "started", sc);
      case "item/completed":
        return this.item(obj(p.item) as ThreadItem, "completed", sc);
      case "item/agentMessage/delta":
      case "item/plan/delta": {
        const d = str(p.delta);
        return d ? [{ t: "item.append", key: sc.prefix + String(p.itemId), kind: "text", text: d }] : [];
      }
      case "item/reasoning/summaryTextDelta": {
        const d = str(p.delta);
        return d ? [{ t: "item.append", key: sc.prefix + String(p.itemId), kind: "reasoning", text: d }] : [];
      }
      case "item/reasoning/summaryPartAdded":
        // A new summary paragraph.
        return (num(p.summaryIndex) ?? 0) > 0 ? [{ t: "item.append", key: sc.prefix + String(p.itemId), kind: "reasoning", text: "\n\n" }] : [];
      case "item/commandExecution/outputDelta": {
        const key = sc.prefix + String(p.itemId);
        const d = str(p.delta);
        if (!d) return [];
        const bg = this.background.get(key);
        if (bg) return [{ t: "command.output", key, chunk: d, turnId: bg }];
        const out: ProviderEvent[] = [{ t: "command.output", key, chunk: d }];
        const it = this.open.get(key);
        const now = this.now();
        if (it && now - (it.lastProgressAt ?? 0) >= 1000) {
          it.lastProgressAt = now;
          out.push({ t: "tool.progress", key, elapsedMs: now - it.startedAt });
        }
        return out;
      }
      case "item/commandExecution/terminalInteraction": {
        const it = this.open.get(sc.prefix + String(p.itemId));
        const cmd = it?.command ? it.command.split("\n")[0]!.slice(0, 80) : "a command";
        return [{ t: "live", phase: "tool", hint: `Waiting for input in \`${cmd}\`` }];
      }
      case "item/fileChange/patchUpdated": {
        const key = sc.prefix + String(p.itemId);
        const changes = patchChanges(p.changes as FileUpdateChange[]);
        this.patches.set(key, changes);
        return [{ t: "item.update", key, payload: { changes, ...(changes[0] ? { path: changes[0].path } : {}), tool: patchTool(changes) } }];
      }
      case "item/fileChange/outputDelta":
        return []; // deprecated, no longer sent
      case "item/mcpToolCall/progress": {
        const m = str(p.message);
        return m ? [{ t: "item.update", key: sc.prefix + String(p.itemId), payload: { summary: m } }] : [];
      }
      case "turn/plan/updated": {
        if (!mine) return [];
        const steps = ((p.plan as Obj[] | undefined) ?? []).map((s) => ({
          text: str(s.step) ?? "",
          status: s.status === "completed" ? ("completed" as const) : s.status === "inProgress" ? ("in_progress" as const) : ("pending" as const),
        }));
        const explanation = str(p.explanation);
        return [
          {
            t: "item.open",
            key: "plan",
            type: "todo_list",
            payload: { steps, ...(explanation ? { explanation } : {}) },
            status: steps.length && steps.every((s) => s.status === "completed") ? "completed" : "running",
            streaming: false,
          },
        ];
      }
      case "turn/diff/updated": {
        if (!mine || typeof p.diff !== "string") return [];
        const diff = p.diff;
        const files = (diff.match(/^diff --git /gm) ?? []).length;
        const { add, del } = diffCounts(diff);
        // The provider's own live diff; the Core's checkpoint replaces it at turn end.
        return [{ t: "item.open", key: "diff", type: "checkpoint", payload: { diff, live: true, files, added: add, removed: del }, status: "completed", streaming: false }];
      }
      case "thread/tokenUsage/updated": {
        if (!mine) return [];
        const tu = obj(p.tokenUsage);
        const total = obj(tu.total) as Partial<TokenUsageBreakdown>;
        const last = obj(tu.last) as Partial<TokenUsageBreakdown>;
        if (!p.turnId || p.turnId === this.turnId) {
          this.usage.input += num(last.inputTokens) ?? 0;
          this.usage.cached += num(last.cachedInputTokens) ?? 0;
          this.usage.output += num(last.outputTokens) ?? 0;
          this.usage.reasoning += num(last.reasoningOutputTokens) ?? 0;
        }
        const window = num(tu.modelContextWindow);
        const tokens = num(last.totalTokens) ?? num(last.inputTokens) ?? 0;
        this.context = { tokens, ...(window ? { window } : {}) };
        return [
          {
            t: "usage",
            usage: {
              scope: "session",
              inputTokens: num(total.inputTokens) ?? 0,
              outputTokens: num(total.outputTokens) ?? 0,
              cachedInputTokens: num(total.cachedInputTokens) ?? 0,
              reasoningTokens: num(total.reasoningOutputTokens) ?? 0,
            },
            context: this.context,
          },
        ];
      }
      case "thread/compacted":
        // Deprecated in favour of the contextCompaction item; only older Codex versions rely on it.
        if (!mine || this.compacted) return [];
        this.compacted = true;
        return [{ t: "item.open", key: `compact-${this.turnId ?? "x"}`, type: "compaction", payload: { text: "Conversation compacted." }, status: "completed", streaming: false }];
      case "thread/name/updated": {
        const name = str(p.threadName);
        return mine && name ? [{ t: "meta", title: name }] : [];
      }
      case "hook/started":
      case "hook/completed": {
        const run = obj(p.run);
        const id = str(run.id);
        if (!id) return [];
        const status = str(run.status);
        const entries = ((run.entries as Obj[] | undefined) ?? []).map((e) => str(e.text)).filter(Boolean) as string[];
        const path = str(run.sourcePath);
        const hook = {
          name: path ? path.split("/").pop() : str(run.handlerType),
          event: str(run.eventName),
          ...(status ? { outcome: status } : {}),
          ...(entries.length ? { output: entries.join("\n") } : {}),
        };
        const key = `${sc.prefix}hook-${id}`;
        if (method === "hook/started")
          return [{ t: "item.open", key, type: "hook", payload: { hook }, status: "running", streaming: false, ...(sc.parentKey ? { parentKey: sc.parentKey } : {}) }];
        if (status === "stopped" && mine) {
          const reason = ((run.entries as Obj[] | undefined) ?? [])
            .filter((e) => e.kind === "stop")
            .map((e) => str(e.text) ?? "")
            .filter(Boolean)
            .join("\n");
          if (reason) this.hookStop = `${str(run.eventName) ?? "A"} hook stopped the turn: ${reason}`;
        }
        const durationMs = num(run.durationMs);
        return [
          {
            t: "item.update",
            key,
            status: status === "failed" || status === "blocked" ? "failed" : "completed",
            payload: { hook, ...(durationMs !== undefined ? { durationMs } : {}) },
          },
        ];
      }
      case "item/autoApprovalReview/started":
      case "item/autoApprovalReview/completed": {
        const id = str(p.reviewId);
        if (!id) return [];
        const key = `${sc.prefix}review-${id}`;
        if (method === "item/autoApprovalReview/started")
          return [{ t: "item.open", key, type: "system_notice", payload: { text: "Auto-reviewer checking…", notice: "info" }, status: "running", streaming: false }];
        const review = obj(p.review);
        const s = str(review.status);
        const verdict = s === "approved" ? "Auto-reviewer approved it" : s === "denied" ? "Auto-reviewer declined it" : s === "timedOut" ? "Auto-review timed out" : "Auto-review stopped";
        const why = str(review.rationale);
        return [{ t: "item.update", key, status: s === "denied" ? "declined" : "completed", payload: { text: why ? `${verdict}: ${why}` : `${verdict}.`, notice: s === "denied" ? "denial" : "info" } }];
      }
      case "model/rerouted": {
        if (!mine) return [];
        const to = str(p.toModel);
        return to ? [{ t: "item.open", key: `reroute-${this.turnId ?? "x"}-${to}`, type: "system_notice", payload: { text: `Running on ${to}`, notice: "reroute" }, status: "completed", streaming: false }] : [];
      }
      case "mcpServer/startupStatus/updated": {
        if (p.status !== "failed") return [];
        const name = str(p.name) ?? "An MCP server";
        const err = str(p.error);
        return [{ t: "item.open", key: `mcp-${name}-${this.now()}`, type: "system_notice", payload: { text: `MCP server ${name} failed to start${err ? `: ${err}` : "."}`, notice: "warning" }, status: "completed", streaming: false }];
      }
      case "error": {
        if (!mine) return [];
        const e = obj(p.error);
        const msg = str(e.message) ?? "Codex reported an error.";
        if (p.willRetry) {
          this.retries++;
          return [{ t: "live", phase: "retrying", retry: { attempt: this.retries, why: msg } }];
        }
        this.lastError = msg;
        this.errorShown = true;
        const f = this.failure(msg);
        return [{ t: "item.open", key: `error-${this.turnId ?? "x"}`, type: "error", payload: { text: f.text, ...(f.failure ? { failure: f.failure } : {}) }, status: "completed", streaming: false }];
      }
      case "warning":
      case "guardianWarning":
      case "configWarning":
      case "deprecationNotice": {
        const text = str(p.message) ?? [str(p.summary), str(p.details)].filter(Boolean).join(" ");
        if (!text) return [];
        return [{ t: "item.open", key: `warn-${this.now()}-${text.length}`, type: "system_notice", payload: { text, notice: "warning" }, status: "completed", streaming: false }];
      }
      case "account/rateLimits/updated":
        return codexLimits(obj(p.rateLimits), this.now());
      case "serverRequest/resolved":
        return []; // the runtime maps the JSON-RPC id to its request
      default:
        return [];
    }
  }

  /** item/started | item/completed. */
  private item(item: ThreadItem, phase: "started" | "completed", sc: { prefix: string; parentKey?: string }): ProviderEvent[] {
    const it = item as unknown as Obj;
    const id = str(it.id);
    if (!id) return [];
    const key = sc.prefix + id;
    const parent = sc.parentKey ? { parentKey: sc.parentKey } : {};
    const started = phase === "started";
    const now = this.now();
    const open = (type: ItemType, payload: ItemPayload, status: ItemStatus = "running", streaming = false): ProviderEvent[] => {
      this.open.set(key, { type, startedAt: num(it.startedAtMs) ?? now, ...(payload.command ? { command: payload.command } : {}) });
      return [{ t: "item.open", key, type, nativeId: key, payload, status, streaming, ...parent }];
    };
    const done = (type: ItemType, payload: ItemPayload, status: ItemStatus): ProviderEvent[] => {
      const bg = this.background.get(key);
      if (bg) {
        this.background.delete(key);
        return [{ t: "item.update", key, status, streaming: false, payload: { ...payload, background: true }, turnId: bg }];
      }
      const o = this.open.get(key);
      this.open.delete(key);
      const elapsed = o ? (num(it.completedAtMs) ?? now) - o.startedAt : undefined;
      const p: ItemPayload = { ...payload, ...(TOOL_LIKE.has(type) && payload.durationMs === undefined && elapsed !== undefined && elapsed >= 0 ? { durationMs: elapsed } : {}) };
      // Completed without a start (a resume mid-item, a fast item): open it settled.
      if (!o) return [{ t: "item.open", key, type, nativeId: key, payload: p, status, streaming: false, ...parent }];
      return [{ t: "item.update", key, status, streaming: false, payload: p }];
    };
    switch (it.type as ThreadItem["type"]) {
      case "userMessage": {
        // Melon's own message is already the turn's user item; a steer's echo confirms its delivery.
        const cid = str(it.clientId);
        if (started && cid && this.steerUuids.delete(cid)) return [{ t: "steer.delivered", promptUuid: cid }];
        return [];
      }
      case "agentMessage": {
        if (started) return open("assistant_message", { text: str(it.text) ?? "" }, "running", true);
        return done("assistant_message", { text: typeof it.text === "string" ? it.text : "" }, "completed");
      }
      case "plan": {
        if (started) return open("proposed_plan", { text: str(it.text) ?? "" }, "running", true);
        return done("proposed_plan", { text: typeof it.text === "string" ? it.text : "" }, "completed");
      }
      case "reasoning": {
        if (started) return open("reasoning", { text: "" }, "running", true);
        const parts = ((it.summary as string[] | undefined) ?? []).filter(Boolean);
        return done("reasoning", parts.length ? { text: parts.join("\n\n") } : {}, "completed");
      }
      case "commandExecution": {
        const command = unwrapShell(str(it.command)) ?? "";
        const cwd = str(it.cwd);
        const base: ItemPayload = { tool: "Bash", command, input: { command, ...(cwd ? { cwd } : {}) }, ...(cwd ? { cwd } : {}) };
        if (started) return open("command_execution", base);
        const exitCode = num(it.exitCode);
        const status = statusOf(it.status, exitCode);
        const durationMs = num(it.durationMs);
        return done(
          "command_execution",
          {
            ...base,
            output: str(it.aggregatedOutput) ?? "",
            ...(exitCode !== undefined ? { exitCode } : {}),
            ...(durationMs !== undefined ? { durationMs, elapsedMs: durationMs } : {}),
            ...(status === "failed" || status === "declined" ? { isError: true } : {}),
          },
          status,
        );
      }
      case "fileChange": {
        const changes = patchChanges(it.changes as FileUpdateChange[]);
        if (changes.length) this.patches.set(key, changes);
        const latest = changes.length ? changes : (this.patches.get(key) ?? []);
        const base: ItemPayload = {
          tool: patchTool(latest),
          changes: latest,
          ...(latest[0] ? { path: latest[0].path, input: { file_path: latest[0].path } } : {}),
        };
        if (started) return open("file_change", base);
        this.patches.delete(key);
        const status = statusOf(it.status);
        return done("file_change", { ...base, ...(status === "failed" || status === "declined" ? { isError: true, output: `Patch ${String(it.status)}` } : {}) }, status);
      }
      case "mcpToolCall": {
        const server = str(it.server) ?? "mcp";
        const tool = str(it.tool) ?? "tool";
        const base: ItemPayload = { tool: `mcp__${server}__${tool}`, server, title: tool, input: it.arguments };
        if (started) return open("mcp_tool", base);
        const err = obj(it.error);
        const durationMs = num(it.durationMs);
        if (str(err.message) || it.status === "failed")
          return done("mcp_tool", { ...base, output: str(err.message) ?? "The tool failed.", isError: true, ...(durationMs !== undefined ? { durationMs } : {}) }, "failed");
        const { result, images } = splitResultImages(obj(it.result).content ?? it.result);
        return done("mcp_tool", { ...base, output: resultText(result), ...(images.length ? { images } : {}), ...(durationMs !== undefined ? { durationMs } : {}) }, "completed");
      }
      case "dynamicToolCall": {
        const tool = str(it.tool) ?? "tool";
        const base: ItemPayload = { tool, title: tool, input: it.arguments };
        if (started) return open("dynamic_tool", base);
        const content = (it.contentItems as Obj[] | null) ?? [];
        const text = content.map((c) => (c.type === "inputText" ? str(c.text) : undefined)).filter(Boolean).join("\n");
        const failed = it.success === false || it.status === "failed";
        return done("dynamic_tool", { ...base, output: text, ...(failed ? { isError: true } : {}) }, failed ? "failed" : "completed");
      }
      case "collabAgentToolCall": {
        for (const child of (it.receiverThreadIds as string[] | undefined) ?? []) if (!this.children.has(child)) this.children.set(child, key);
        const prompt = str(it.prompt);
        const states = Object.values(obj(it.agentsStates)).map(obj);
        const summary = states.map((s) => str(s.message)).filter(Boolean).join("\n") || undefined;
        const base: ItemPayload = {
          tool: "Task",
          subagentType: str(it.tool),
          ...(prompt ? { description: prompt.split("\n")[0]!.slice(0, 200), input: { description: prompt.split("\n")[0]!.slice(0, 200), prompt } } : {}),
          ...(summary ? { summary } : {}),
        };
        if (started) return open("subagent", base);
        return done("subagent", base, statusOf(it.status));
      }
      case "webSearch": {
        const query = str(it.query) ?? str(obj(it.action).query) ?? "";
        const base: ItemPayload = { tool: "WebSearch", query, input: { query } };
        if (started) return open("web_search", base);
        const results = it.results as unknown[] | null;
        return done("web_search", { ...base, ...(results?.length ? { output: resultText(results) } : {}) }, "completed");
      }
      case "imageView": {
        const path = str(it.path) ?? "";
        const base: ItemPayload = { tool: "Read", path, input: { file_path: path } };
        if (started) return open("image", base);
        return done("image", { ...base, images: [{ mime: imageMime(path) ?? "image/png", path }] }, "completed");
      }
      case "imageGeneration": {
        const prompt = str(it.revisedPrompt) ?? "image";
        const path = str(it.savedPath);
        const base: ItemPayload = { tool: "GenerateImage", input: { prompt }, title: "Generate image" };
        if (started) return open("image", base);
        if (it.status === "failed" || !path) return done("image", { ...base, output: str(obj(it.failure).message) ?? "The image wasn't generated.", isError: true }, "failed");
        return done("image", { ...base, path, output: path, images: [{ mime: imageMime(path) ?? "image/png", path }] }, "completed");
      }
      case "sleep": {
        const ms = num(it.durationMs);
        const base: ItemPayload = { tool: "Sleep", title: "Wait", input: { durationMs: ms } };
        return started ? open("dynamic_tool", base) : done("dynamic_tool", base, "completed");
      }
      case "contextCompaction": {
        this.compacted = true;
        if (started) return open("compaction", { text: "Compacting the conversation…" });
        return done("compaction", { text: "Conversation compacted. Codex keeps a summary of what came before." }, "completed");
      }
      case "enteredReviewMode":
      case "exitedReviewMode": {
        if (!started) return [];
        const review = str(it.review);
        return [{ t: "item.open", key, type: "system_notice", nativeId: key, payload: { text: `${it.type === "enteredReviewMode" ? "Reviewing" : "Review finished"}${review ? `: ${review}` : ""}`, notice: "info" }, status: "completed", streaming: false, ...parent }];
      }
      case "hookPrompt": {
        if (!started) return [];
        const text = ((it.fragments as Obj[] | undefined) ?? []).map((f) => str(f.text)).filter(Boolean).join("\n");
        return text ? [{ t: "item.open", key, type: "hook", nativeId: key, payload: { hook: { event: "prompt", output: text } }, status: "completed", streaming: false, ...parent }] : [];
      }
      default:
        return []; // functionCallOutput, subAgentActivity: nothing to show on their own
    }
  }

  /** What Melon shows for a request and how it answers it. */
  request(method: string, params: Obj): MappedRequest | null {
    const p = params;
    const itemKey = (this.scope(str(p.threadId))?.prefix ?? "") + (str(p.itemId) ?? "");
    switch (method as RequestMethod) {
      case "item/commandExecution/requestApproval": {
        const command = unwrapShell(str(p.command)) ?? "";
        const cwd = str(p.cwd);
        return {
          kind: "approval",
          payload: { tool: "Bash", args: { command, ...(cwd ? { cwd } : {}) }, ...(str(p.reason) ? { reason: p.reason as string } : {}) },
          answer: (d) => ({ decision: d.decision === "allow" ? (d.remember ? "acceptForSession" : "accept") : "decline" }),
          cancel: () => ({ decision: "cancel" }),
        };
      }
      case "item/fileChange/requestApproval": {
        const changes = this.patches.get(itemKey) ?? [];
        const first = changes[0];
        const args = first
          ? { file_path: first.path, ...(first.diff ? { old_string: diffSide(first.diff, "-"), new_string: diffSide(first.diff, "+") } : {}), ...(changes.length > 1 ? { changes } : {}) }
          : { file_path: str(p.grantRoot) ?? "(files)" };
        return {
          kind: "approval",
          payload: { tool: patchTool(changes), args, ...(str(p.reason) ? { reason: p.reason as string } : {}), ...(str(p.grantRoot) ? { scope: p.grantRoot as string } : {}) },
          answer: (d) => ({ decision: d.decision === "allow" ? (d.remember ? "acceptForSession" : "accept") : "decline" }),
          cancel: () => ({ decision: "cancel" }),
        };
      }
      case "item/permissions/requestApproval":
        return {
          kind: "approval",
          payload: { tool: "Permissions", args: p.permissions, ...(str(p.reason) ? { reason: p.reason as string } : {}) },
          // Grant exactly what was asked, for the turn (or the session when remembered).
          answer: (d) =>
            d.decision === "allow" ? { permissions: p.permissions ?? {}, scope: d.remember ? "session" : "turn" } : { permissions: {}, scope: "turn" },
          cancel: () => ({ permissions: {}, scope: "turn" }),
        };
      case "item/tool/requestUserInput": {
        const questions: AgentQuestion[] = ((p.questions as Obj[] | undefined) ?? []).map((q) => ({
          id: str(q.id) ?? "",
          ...(str(q.header) ? { header: q.header as string } : {}),
          question: str(q.question) ?? "",
          options: ((q.options as Obj[] | null | undefined) ?? []).map((o) => ({ label: str(o.label) ?? "", ...(str(o.description) ? { description: o.description as string } : {}) })),
          allowOther: q.isOther !== false,
          ...(q.isSecret === true ? { secret: true } : {}),
        }));
        const answers = (given: Record<string, string[]> | undefined): Obj => {
          const out: Obj = {};
          for (const q of questions) out[q.id] = { answers: given?.[q.id] ?? [] };
          return { answers: out };
        };
        return { kind: "question", payload: { questions }, answer: (d) => answers(d.decision === "allow" ? d.answers : undefined), cancel: () => answers(undefined) };
      }
      case "mcpServer/elicitation/request": {
        const server = str(p.serverName) ?? "An MCP server";
        const message = str(p.message) ?? str(p.description) ?? str(p.title) ?? `${server} asks for input.`;
        const url = str(p.url);
        const q: AgentQuestion = {
          id: "response",
          header: server,
          question: url ? `${message}\n\n${url}` : message,
          options: url ? [{ label: "Done" }] : [],
          allowOther: !url,
        };
        return {
          kind: "elicitation",
          payload: { questions: [q], tool: `mcp__${server}`, ...(url ? { args: { url } } : {}) },
          answer: (d) =>
            d.decision === "allow"
              ? { action: "accept", content: url ? null : { response: d.answers?.response?.join("\n") ?? "" }, _meta: null }
              : { action: "decline", content: null, _meta: null },
          cancel: () => ({ action: "cancel", content: null, _meta: null }),
        };
      }
      default:
        return null;
    }
  }

  /** Is this `thread/closed` about the runtime's own thread? */
  closes(method: string, params: Obj): boolean {
    return method === "thread/closed" && !!this.threadId && params.threadId === this.threadId;
  }
}

export interface MappedRequest {
  kind: RequestKind;
  payload: RequestPayload;
  answer(d: PermissionDecision): unknown;
  cancel(): unknown;
}

/** One side of a unified diff (old = "-", new = "+"), for an Edit-style approval preview. */
function diffSide(diff: string, sign: "+" | "-"): string {
  return diff
    .split("\n")
    .filter((l) => l.startsWith(sign) && !l.startsWith(sign.repeat(3)))
    .map((l) => l.slice(1))
    .join("\n");
}

function resultText(r: unknown): string {
  if (typeof r === "string") return r;
  if (r == null) return "";
  if (Array.isArray(r))
    return r.map((b) => (b && typeof b === "object" && typeof (b as Obj).text === "string" ? ((b as Obj).text as string) : typeof b === "string" ? b : JSON.stringify(b))).join("\n");
  try {
    return JSON.stringify(r);
  } catch {
    return String(r);
  }
}

/** Codex's plan windows (5-hour, weekly) as Melon plan limits. */
export function codexLimits(snap: Obj, at: number): ProviderEvent[] {
  const out: ProviderEvent[] = [];
  for (const e of codexRateLimits(snap)) {
    if (e.t !== "rate_limit" || !e.window || typeof e.utilization !== "number") continue;
    const limit: PlanLimit = { window: e.window, used: e.utilization, status: e.status, at, ...(e.resetsAt ? { resetsAt: e.resetsAt } : {}) };
    out.push({ t: "limits", limit });
  }
  return out;
}
