/**
 * Today's Core (no `agents.subscribe`): fold its legacy `AgentEvent` log into the same thread shape a v2 Core sends, so
 * one timeline renders both (docs/AGENT-SESSIONS.md §17 keeps the legacy projection for a release). Built on
 * `buildItems` in agentModel.ts, which already knows how each provider's events pair up.
 */
import type { AgentEvent, AgentRun } from "@melon/types";
import { buildItems, describeTool, parseUnifiedDiff, type Item, type Usage } from "../agentModel.js";
import { emptyThreadState, type ThreadState } from "./threadClient.js";
import type { ItemPayload, ItemType, LivePhase, ThreadItem, ThreadTurn } from "./threadTypes.js";

/** A legacy tool call, as the closest v2 item type. */
export function legacyToolType(tool: string): ItemType {
  const name = tool.replace(/^mcp__[^_]+__/, "").toLowerCase();
  if (tool.startsWith("mcp__")) return "mcp_tool";
  const icon = describeTool(tool, {}).icon;
  if (icon === "terminal") return "command_execution";
  if (icon === "edit") return "file_change";
  if (icon === "file") return /notebook/.test(name) ? "file_read" : "file_read";
  if (icon === "search") return "file_search";
  if (icon === "globe") return /search/.test(name) ? "web_search" : "web_fetch";
  if (icon === "agent") return "subagent";
  if (icon === "list") return "todo_list";
  return "dynamic_tool";
}

const resultText = (r: unknown): string | undefined => {
  if (r == null) return undefined;
  if (typeof r === "string") return r;
  try {
    return JSON.stringify(r, null, 2);
  } catch {
    return String(r);
  }
};

export interface LegacyThread {
  state: ThreadState;
  usage?: Usage;
}

/**
 * The legacy log as thread state. `run` supplies what the log doesn't: whether a turn is running now, the queue, and
 * when the turn started.
 */
export function legacyThread(events: AgentEvent[], run: AgentRun | null, resolved: Set<string>): LegacyThread {
  const { items, usage } = buildItems(events, resolved);
  const state = emptyThreadState();
  const threadId = run?.id ?? ("legacy" as AgentRun["id"]);
  let turn: ThreadTurn | null = null;
  let ord = 0;
  let n = 0;
  const openTurn = (text?: string, at?: number): ThreadTurn => {
    const t: ThreadTurn = {
      turnId: `L${n++}`,
      threadId,
      ordinal: n,
      status: "completed",
      origin: "user",
      text,
      requestedAt: at,
      startedAt: at ?? null,
    };
    state.turns[t.turnId] = t;
    ord = 0;
    return t;
  };
  const push = (it: Item, type: ItemType, payload: ItemPayload, extra: Partial<ThreadItem> = {}): void => {
    const t = (turn ??= openTurn());
    const id = `${t.turnId}:${ord}`;
    state.items[id] = {
      itemId: id,
      threadId,
      turnId: t.turnId,
      ordinal: ord++,
      type,
      status: "completed",
      payload,
      ...extra,
    };
    void it;
  };
  for (const it of items) {
    switch (it.kind) {
      case "msg":
        if (it.role === "user") {
          turn = openTurn(it.text, it.at);
          push(it, "user_message", { text: it.text }, { startedAt: it.at ?? null });
        } else if (it.role === "assistant")
          push(
            it,
            "assistant_message",
            { text: it.text },
            { streaming: !!it.streaming, status: it.streaming ? "running" : "completed" },
          );
        else if (it.failure) push(it, "error", { text: it.text, failure: it.failure });
        else push(it, "system_notice", { text: it.text });
        break;
      case "thought":
        push(
          it,
          "reasoning",
          { text: it.text },
          {
            startedAt: it.at ?? null,
            completedAt: it.endAt ?? null,
            streaming: !!it.streaming,
            status: it.streaming ? "running" : "completed",
          },
        );
        break;
      case "tool": {
        const type = legacyToolType(it.tool);
        const d = describeTool(it.tool, it.args);
        const args = (it.args ?? {}) as Record<string, unknown>;
        const payload: ItemPayload = {
          tool: it.tool,
          input: it.args,
          isError: it.isError,
          ...(it.images?.length ? { images: it.images } : {}),
        };
        if (type === "command_execution") payload.command = d.target;
        if (d.edit)
          payload.changes = [
            { path: d.edit.path, add: d.edit.add, del: d.edit.del, kind: d.edit.created ? "create" : "modify" },
          ];
        if (typeof args.file_path === "string" || typeof args.path === "string")
          payload.path = String(args.file_path ?? args.path);
        if (type === "subagent") payload.description = d.target;
        if (type === "file_search" || type === "web_search") payload.query = d.target;
        if (type === "web_fetch") payload.url = d.target;
        payload.output = resultText(it.result);
        push(it, type, payload, {
          status: !it.done ? "running" : it.isError ? "failed" : "completed",
          nativeId: it.id,
        });
        break;
      }
      case "perm":
        push(
          it,
          "approval_request",
          { requestId: it.id, tool: it.question, input: it.args, text: it.reason },
          { status: "pending" },
        );
        break;
      case "ask":
        push(it, "user_input_request", { requestId: it.id, questions: it.questions }, { status: "pending" });
        break;
      case "plan":
        push(it, "todo_list", { steps: it.steps, explanation: it.explanation });
        break;
      case "diff": {
        const files = parseUnifiedDiff(it.diff);
        push(it, "checkpoint", {
          diff: it.diff,
          checkpoint: it.checkpoint,
          changes: files.map((f) => ({ path: f.path, add: f.add, del: f.del, kind: f.created ? "create" : "modify" })),
        });
        break;
      }
      case "end":
        if (turn) turn.completedAt = it.at ?? turn.completedAt ?? null;
        break;
    }
  }
  // The open turn: the run says whether it's still going.
  const busy = run?.state === "thinking" || run?.state === "running" || run?.state === "waiting";
  const last = turn as ThreadTurn | null;
  if (busy) {
    const t = last && !last.completedAt ? last : (last ?? openTurn(undefined, run?.turnStartedAt ?? run?.startedAt));
    t.status = run!.state === "waiting" ? "waiting" : "running";
    t.startedAt = run?.turnStartedAt ?? t.startedAt ?? run?.startedAt ?? null;
    t.completedAt = null;
    state.thread = threadInfoOf(run);
    state.thread.activeTurnId = t.turnId;
    const phase: LivePhase =
      run!.state === "waiting" ? "waiting_on_you" : run!.state === "thinking" ? "thinking" : "tool";
    state.live = { phase, since: t.startedAt ?? Date.now() };
  } else {
    state.thread = threadInfoOf(run);
    if (last && run?.state === "error") last.status = "failed";
  }
  // Queued messages (the run JSON's queue today) as queued turns.
  for (const [i, q] of (run?.queued ?? []).entries()) {
    state.turns[`Q${q.id}`] = {
      turnId: `Q${q.id}`,
      threadId,
      ordinal: 10_000 + i,
      status: "queued",
      queuePos: i,
      text: q.text,
      gate: null,
    };
  }
  return { state, usage };
}

function threadInfoOf(run: AgentRun | null): NonNullable<ThreadState["thread"]> {
  if (!run) return { threadId: "legacy" as AgentRun["id"] };
  return {
    threadId: run.id,
    spaceId: run.spaceId,
    provider: run.adapter,
    title: run.title,
    cwd: run.cwd,
    model: run.model,
    effort: run.effort,
    permissionMode: run.permissionMode,
    availability: {
      availability: run.state === "thinking" || run.state === "running" || run.state === "waiting" ? "melon" : "idle",
      sub:
        run.state === "waiting"
          ? "waiting_on_you"
          : run.state === "done" || run.state === "error"
            ? "ready"
            : "turn_running",
      checkedAt: 0,
    },
  };
}
