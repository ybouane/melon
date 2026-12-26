/**
 * The command policy (docs/AGENT-SESSIONS.md §5 write path, §7.2, §12): given a command and the projections, decide
 * what changes (through the Tx) and which effects follow, or reject with a typed RpcError. It never touches a process.
 */
import { randomUUID } from "node:crypto";
import { RpcError } from "@melon/rpc-protocol";
import type { BackgroundTask, CommandResult, ThreadId, Turn } from "@melon/types";
import { asAgentRunId, asSpaceId } from "@melon/types";
import { type AgentCommand, type Caller, CONTINUE_PROMPT, CORE, idleAvailability, type ThreadRow } from "./model.js";
import {
  activeTurn,
  addItem,
  addNotice,
  drain,
  endWithoutProvider,
  isExternal,
  isTerminal,
  MAX_INPUT_CHARS,
  newTurn,
  queued,
  queuePosition,
  recount,
  refreshMelon,
  requireThread,
  setAvailability,
  settle,
  startTurn,
  isActive,
} from "./ops.js";
import { codexForkTurn, copyHistory, forkPoint, forkSource, requireForkable } from "./fork.js";
import { applyProviderEvents, requestIdFor, resolveRequestItem, resumeAfterRequest } from "./reduce.js";
import type { Tx } from "./store.js";
import { applyNative } from "./native/apply.js";

export type Decision = Omit<CommandResult, "commandId" | "seq">;

const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/** The CLI command that carries a released session on (§8 Release). */
export function resumeCommandFor(thread: ThreadRow, nativeId?: string): CommandResult["resumeCommand"] | undefined {
  const id = nativeId ?? thread.nativeRef?.nativeId;
  if (!id) return undefined;
  if (thread.provider === "claude") return { command: `claude --resume ${id}`, cwd: thread.cwd };
  if (thread.provider === "codex") return { command: `codex resume ${id}`, cwd: thread.cwd };
  return undefined;
}

export function decide(tx: Tx, cmd: AgentCommand, caller: Caller): Decision {
  switch (cmd.type) {
    case "thread.create":
      return createThread(tx, cmd, caller);
    case "turn.dispatch":
      return dispatch(tx, cmd, caller);
    case "queue":
      return queueOp(tx, cmd, caller);
    case "turn.interrupt":
      return interrupt(tx, requireThread(tx, cmd.threadId), cmd.turnId, { pause: true });
    case "request.respond":
      return respond(tx, cmd, caller);
    case "thread.configure": {
      const t = requireThread(tx, cmd.threadId);
      if (cmd.effort !== undefined && !EFFORTS.includes(cmd.effort)) throw new RpcError("invalid_params", "Unknown effort level.");
      if (cmd.model !== undefined) t.model = cmd.model;
      if (cmd.effort !== undefined) t.effort = cmd.effort;
      if (cmd.permissionMode !== undefined) t.permissionMode = cmd.permissionMode;
      tx.putThread(t);
      if (t.availability.availability === "melon")
        tx.addEffect(t.threadId, "runtime.configure", { model: cmd.runtimeModel ?? cmd.model, effort: cmd.effort, permissionMode: cmd.permissionMode });
      return { threadId: t.threadId, outcome: "configured" };
    }
    case "thread.rename": {
      // The person named it (its tab, or the pane): a title the provider generates later doesn't replace it.
      const t = requireThread(tx, cmd.threadId);
      const title = cmd.title.replace(/\s+/g, " ").trim().slice(0, 200);
      if (!title) throw new RpcError("invalid_params", "A title is needed.");
      if (t.title === title) return { threadId: t.threadId, outcome: "noop" };
      t.title = title;
      tx.putThread(t);
      // Claude Code shows the name too (its /resume list, Melon's earlier sessions): written into its session file.
      if (t.provider === "claude") tx.addEffect(t.threadId, "native.rename", { title });
      return { threadId: t.threadId, outcome: "renamed" };
    }
    case "thread.move": {
      // Carried on in another Space (its old one was deleted, or the person moved it): the conversation stays the same.
      const t = requireThread(tx, cmd.threadId);
      if (t.spaceId === cmd.spaceId) return { threadId: t.threadId, outcome: "noop" };
      // Its tab moved to another Space on the same computer: the conversation goes with it, working or not (a turn
      // doesn't depend on its Space). Carrying on a session elsewhere waits for its turn to end.
      if (!cmd.whileBusy && activeTurn(tx, t)) throw new RpcError("busy", "It's working right now: wait for it to finish, then move it.");
      t.spaceId = cmd.spaceId as never;
      tx.putThread(t);
      return { threadId: t.threadId, outcome: "moved" };
    }
    case "thread.release":
      return release(tx, cmd);
    case "thread.takeOver":
      return takeOver(tx, cmd);
    case "thread.compact": {
      const t = requireThread(tx, cmd.threadId);
      if (activeTurn(tx, t)) throw new RpcError("busy", "Wait for the agent to finish this turn first.");
      const turn = newTurn(tx, t, { text: "/compact", mode: "start", origin: "user", status: "starting", client: caller.client });
      turn.compact = true;
      startTurn(tx, t, turn);
      recount(tx, t);
      tx.putThread(t);
      return { threadId: t.threadId, turnId: turn.turnId, outcome: "started" };
    }
    case "thread.stopTask": {
      const t = requireThread(tx, cmd.threadId);
      const it = tx.item(cmd.itemId);
      if (!it || it.threadId !== t.threadId) throw new RpcError("not_found", "That task isn't in this session.");
      if (t.availability.availability !== "melon") throw new RpcError("unavailable", "That task isn't running in Melon.");
      tx.addEffect(t.threadId, "runtime.stopTask", { itemId: it.itemId, taskId: it.payload.taskId ?? it.nativeId ?? it.itemId });
      return { threadId: t.threadId, outcome: "stopping" };
    }
    case "thread.fork":
      return fork(tx, cmd, caller);
    case "thread.revertNote": {
      const t = requireThread(tx, cmd.threadId);
      addNotice(tx, t, cmd.text, { notice: "info" });
      tx.putThread(t);
      return { threadId: t.threadId, outcome: "noted" };
    }
    case "thread.touch": {
      const t = requireThread(tx, cmd.threadId);
      Object.assign(t, cmd.patch);
      tx.putThread(t);
      return { threadId: t.threadId, outcome: "updated" };
    }
    case "thread.relocate": {
      const t = requireThread(tx, cmd.threadId);
      const ref = tx.ref(cmd.threadId);
      t.cwd = cmd.cwd;
      if (ref) tx.putRef({ ...ref, path: cmd.path });
      addNotice(tx, t, `This session moved to ${cmd.cwd}. It carries on there.`, { notice: "info" });
      tx.putThread(t);
      return { threadId: t.threadId, outcome: "updated" };
    }
    case "provider.batch": {
      const t = tx.thread(cmd.threadId);
      if (!t) return { outcome: "noop" };
      const before = JSON.stringify(t);
      applyProviderEvents(tx, t, cmd.events);
      // Most batches only touch items: no thread event every 50 ms while text streams.
      if (JSON.stringify(t) !== before) tx.putThread(t);
      return { threadId: t.threadId, outcome: "applied" };
    }
    case "runtime.state":
      return runtimeState(tx, cmd);
    case "turn.dispatched": {
      const t = requireThread(tx, cmd.threadId);
      const turn = tx.turn(cmd.turnId);
      if (!turn) return { outcome: "noop" };
      turn.dispatchedAt = tx.now;
      turn.promptUuid = cmd.promptUuid;
      if (cmd.baseTree) turn.checkpointBase = cmd.baseTree;
      tx.putTurn(turn);
      tx.putThread(t);
      return { threadId: t.threadId, turnId: turn.turnId, outcome: "dispatched" };
    }
    case "turn.startFailed":
      return startFailed(tx, cmd);
    case "turn.interruptTimeout": {
      const t = requireThread(tx, cmd.threadId);
      const turn = tx.turn(cmd.turnId);
      if (!turn || turn.status !== "interrupting") return { outcome: "noop" };
      settle(tx, t, turn, "interrupted", { failure: { message: "Stopped (the provider didn't respond).", cause: "interrupt_timeout" } });
      if (t.availability.availability === "melon") setAvailability(tx, t, { availability: "idle" });
      tx.putThread(t);
      return { threadId: t.threadId, turnId: turn.turnId, outcome: "interrupted" };
    }
    case "steer.failed": {
      const t = requireThread(tx, cmd.threadId);
      const turn = tx.turn(cmd.turnId);
      const s = turn?.steers.find((x) => x.uuid === cmd.uuid);
      if (!turn || !s || s.status !== "sent") return { outcome: "noop" };
      s.status = "unread";
      const next = newTurn(tx, t, { text: s.text, mode: "queue", origin: "user", status: "queued", at: "head", client: turn.client });
      s.requeuedAs = next.turnId;
      tx.putTurn(next);
      tx.putTurn(turn);
      const it = tx.item(`${turn.turnId}:steer-${s.uuid}`);
      if (it) {
        it.payload = { ...it.payload, steer: { uuid: s.uuid, status: "unread" } };
        tx.putItem(it);
      }
      addNotice(tx, t, "The turn ended before it could take your message: it is delivered as the next message.", { turn, notice: "info" });
      drain(tx, t);
      recount(tx, t);
      tx.putThread(t);
      return { threadId: t.threadId, turnId: next.turnId, outcome: "requeued" };
    }
    case "checkpoint.captured": {
      const t = requireThread(tx, cmd.threadId);
      const turn = tx.turn(cmd.turnId);
      if (!turn) return { outcome: "noop" };
      const id = `${turn.turnId}:diff`;
      const it = tx.item(id);
      const payload = { diff: cmd.diff, checkpoint: cmd.tree, files: cmd.files, added: cmd.added, removed: cmd.removed, live: false };
      if (it) {
        it.payload = { ...it.payload, ...payload };
        it.status = "completed";
        tx.putItem(it);
      } else addItem(tx, turn, "checkpoint", payload, { itemId: id });
      tx.putThread(t);
      return { threadId: t.threadId, turnId: turn.turnId, outcome: "captured" };
    }
    case "ownership.observe":
      return observe(tx, cmd);
    case "native.fence": {
      const ref = tx.ref(cmd.threadId);
      if (!ref) return { outcome: "noop" };
      tx.putRef(ref, cmd.cursor);
      return { threadId: asAgentRunId(cmd.threadId), outcome: "fenced" };
    }
    case "thread.recover":
      return recover(tx, cmd);
    case "native.apply":
      return applyNative(tx, cmd);
  }
}

// ── thread.create ─────────────────────────────────────────────────────────────────────────────────────────────────
function createThread(tx: Tx, cmd: Extract<AgentCommand, { type: "thread.create" }>, caller: Caller): Decision {
  const n = cmd.thread;
  const threadId = n.threadId ?? randomUUID();
  if (tx.thread(threadId)) throw new RpcError("conflict", "A session with that id already exists.");
  if (n.nativeRef) {
    const host = n.nativeRef.host ?? n.host ?? "";
    const other = tx.refByNative(host, n.provider, n.nativeRef.nativeId);
    if (other) {
      const o = tx.thread(other.threadId);
      throw new RpcError("conflict", "That session is already open in Melon.", { threadId: other.threadId, spaceId: o?.spaceId });
    }
  }
  const at = n.createdAt ?? tx.now;
  const thread: ThreadRow = {
    threadId: asAgentRunId(threadId),
    spaceId: asSpaceId(n.spaceId),
    provider: n.provider,
    title: n.title,
    cwd: n.cwd,
    ...(n.model ? { model: n.model } : {}),
    ...(n.effort ? { effort: n.effort } : {}),
    permissionMode: n.permissionMode,
    origin: n.origin,
    ...(n.parentThreadId ? { parentThreadId: asAgentRunId(n.parentThreadId) } : {}),
    availability: idleAvailability(tx.now),
    lastSeq: 0,
    createdAt: at,
    updatedAt: tx.now,
    counts: { turns: 0, queued: 0, pendingRequests: 0 },
    ...(n.imported ? { imported: n.imported } : {}),
    ...(n.transcriptPath ? { transcriptPath: n.transcriptPath } : {}),
    ...(n.forkFrom || n.host ? { internal: { ...(n.forkFrom ? { forkFrom: n.forkFrom } : {}), ...(n.host ? { host: n.host } : {}) } } : {}),
  };
  if (n.nativeRef) {
    tx.putRef({
      threadId: thread.threadId,
      provider: n.provider,
      host: n.nativeRef.host ?? n.host ?? "",
      nativeId: n.nativeRef.nativeId,
      strength: n.nativeRef.strength,
      ...(n.nativeRef.path ? { path: n.nativeRef.path } : {}),
      updatedAt: tx.now,
    });
    thread.nativeRef = tx.ref(thread.threadId);
  }
  // Imported history: one turn per user message, the replies in it.
  if (n.history?.length) {
    let turn: Turn | undefined;
    for (const m of n.history) {
      if (m.role === "user" || !turn) {
        if (turn) tx.putTurn(turn);
        turn = newTurn(tx, thread, { text: m.role === "user" ? m.text : "", mode: "start", origin: "import", status: "completed" });
        turn.requestedAt = m.at ?? at;
        turn.completedAt = m.at ?? at;
        tx.putTurn(turn);
        if (m.role === "user") {
          addItem(tx, turn, "user_message", { text: m.text }, { itemId: `${turn.turnId}:user` });
          continue;
        }
      }
      addItem(tx, turn, "assistant_message", { text: m.text });
    }
    if (turn) tx.putTurn(turn);
    thread.lastTurnStatus = "completed";
  }
  let turnId: string | undefined;
  if (cmd.prompt) {
    const turn = newTurn(tx, thread, { text: cmd.prompt.text, attachments: cmd.prompt.attachments, mode: "start", origin: caller.client.startsWith("mcp:") ? "mcp" : "user", status: "starting", client: caller.client });
    startTurn(tx, thread, turn);
    turnId = turn.turnId;
  }
  recount(tx, thread);
  tx.putThread(thread);
  return { threadId: thread.threadId, ...(turnId ? { turnId } : {}), outcome: turnId ? "started" : "created" };
}

// ── dispatch (§12.1) ──────────────────────────────────────────────────────────────────────────────────────────────
/**
 * `held` is the caller's own copy of the thread, when it has one and saves it afterwards. Every load is a fresh copy, so
 * loading a second one here would let the caller's save erase what starting the turn wrote (the active turn).
 */
function dispatch(tx: Tx, cmd: Extract<AgentCommand, { type: "turn.dispatch" }>, caller: Caller, held?: ThreadRow): Decision {
  const t = held ?? requireThread(tx, cmd.threadId);
  const text = cmd.text ?? "";
  if (!text.trim() && !cmd.attachments?.length) throw new RpcError("invalid_params", "The message is empty.");
  if (text.length > MAX_INPUT_CHARS) throw new RpcError("invalid_params", `The message is too long (${text.length.toLocaleString("en-US")} characters; at most ${MAX_INPUT_CHARS.toLocaleString("en-US")}).`);
  const origin = cmd.origin ?? (caller.client.startsWith("mcp:") ? "mcp" : "user");
  // T3: a message the user sends after Stop releases the held queue; an agent's does not.
  if (origin === "user" && t.queuePaused && t.queuePaused.reason !== "usage_limit") delete t.queuePaused;
  const base = { text, attachments: cmd.attachments, mode: cmd.mode, origin, client: caller.client } as const;
  const finish = (d: Decision): Decision => {
    if (cmd.continues && d.turnId) {
      const turn = tx.turn(d.turnId);
      if (turn) {
        turn.continues = cmd.continues;
        tx.putTurn(turn);
      }
    }
    recount(tx, t);
    tx.putThread(t);
    return d;
  };
  const enqueue = (gate: Turn["gate"], at: "head" | "tail" = "tail", outcome = "queued"): Decision => {
    const turn = newTurn(tx, t, { ...base, status: "queued", gate, at });
    tx.putTurn(turn);
    const started = drain(tx, t);
    return finish({ threadId: t.threadId, turnId: turn.turnId, outcome: started?.turnId === turn.turnId ? "started" : outcome });
  };
  // Open in another app (Claude Code, the Claude app): send anyway, as T3 does. The provider resumes the session from
  // its file; Codex itself refuses a second writer, and that refusal fails the turn with its reason (startFailed).
  const a = t.availability;
  if (a.availability === "unavailable") {
    if (cmd.mode === "defer") return enqueue("manual", "tail", "deferred");
    throw new RpcError("unavailable", a.reasonText ?? "This session can't be resumed.", { reason: a.reason });
  }
  const active = activeTurn(tx, t);
  const mode = cmd.mode === "auto" ? (active ? (cmd.followUp ?? "queue") : "start") : cmd.mode;
  if (!active) {
    if (mode === "defer") return enqueue("manual", "tail", "deferred");
    if (mode === "queue") return enqueue(null);
    const turn = newTurn(tx, t, { ...base, status: "starting" });
    startTurn(tx, t, turn);
    return finish({ threadId: t.threadId, turnId: turn.turnId, outcome: "started" });
  }
  switch (mode) {
    case "start":
      throw new RpcError("busy", "A turn is running. Queue the message or steer it in.", { activeTurnId: active.turnId });
    case "queue":
      return enqueue(null);
    case "defer":
      return enqueue("manual", "tail", "deferred");
    case "steer": {
      if (cmd.targetTurnId && cmd.targetTurnId !== active.turnId) throw new RpcError("conflict", "That turn has ended; your message wasn't steered in.", { activeTurnId: active.turnId });
      if (active.status === "interrupting") return enqueue(null, "head");
      steerInto(tx, t, active, text, caller);
      return finish({ threadId: t.threadId, turnId: active.turnId, outcome: "steered" });
    }
    case "restart": {
      const turn = newTurn(tx, t, { ...base, status: "queued", gate: null, at: "head" });
      turn.restartOf = active.turnId;
      tx.putTurn(turn);
      interrupt(tx, t, active.turnId, { pause: false });
      return finish({ threadId: t.threadId, turnId: turn.turnId, outcome: "restarting" });
    }
    default:
      throw new RpcError("invalid_params", `Unknown dispatch mode: ${String(mode)}`);
  }
}

/** Deliver text into the running turn (§12.3). Before the provider has the turn, it joins the pending prompt. */
function steerInto(tx: Tx, t: ThreadRow, active: Turn, text: string, caller: Caller): void {
  const uuid = randomUUID();
  const folded = active.status === "starting" && !active.dispatchedAt;
  active.steers.push({ uuid, text, status: folded ? "delivered" : "sent", at: tx.now });
  if (folded) active.text = `${active.text}\n\n${text}`;
  tx.putTurn(active);
  addItem(tx, active, "user_message", { text, steer: { uuid, status: folded ? "delivered" : "sent" } }, { itemId: `${active.turnId}:steer-${uuid}` });
  if (!folded) tx.addEffect(t.threadId, "provider-turn.steer", { turnId: active.turnId, uuid, text, client: caller.client });
}

// ── queue (§12.2) ─────────────────────────────────────────────────────────────────────────────────────────────────
function queueOp(tx: Tx, cmd: Extract<AgentCommand, { type: "queue" }>, caller: Caller): Decision {
  const t = requireThread(tx, cmd.threadId);
  const done = (outcome: string, turnId?: string): Decision => {
    recount(tx, t);
    tx.putThread(t);
    return { threadId: t.threadId, ...(turnId ? { turnId } : {}), outcome, queue: queued(tx, t.threadId) };
  };
  if (cmd.action === "resume") {
    delete t.queuePaused;
    const started = drain(tx, t);
    return done(started ? "started" : "resumed", started?.turnId);
  }
  const turn = cmd.turnId ? tx.turn(cmd.turnId) : undefined;
  if (!turn || turn.threadId !== t.threadId) throw new RpcError("not_found", "That message isn't in this session's queue.");
  if (turn.status !== "queued") throw new RpcError("conflict", "That message isn't queued any more.", { status: turn.status });
  switch (cmd.action) {
    case "edit": {
      const text = cmd.text ?? "";
      if (!text.trim()) throw new RpcError("invalid_params", "The message is empty.");
      if (text.length > MAX_INPUT_CHARS) throw new RpcError("invalid_params", "The message is too long.");
      turn.text = text;
      tx.putTurn(turn);
      return done("edited", turn.turnId);
    }
    case "cancel":
      turn.status = "cancelled";
      turn.completedAt = tx.now;
      tx.putTurn(turn);
      return done("cancelled", turn.turnId);
    case "reorder": {
      const q = queued(tx, t.threadId).filter((x) => x.turnId !== turn.turnId);
      const before = cmd.beforeTurnId ? q.findIndex((x) => x.turnId === cmd.beforeTurnId) : -1;
      if (cmd.beforeTurnId && before < 0) throw new RpcError("not_found", "The message to move it before isn't queued.");
      if (before < 0) turn.queuePos = q.length ? (q[q.length - 1]!.queuePos ?? 0) + 1 : 1;
      else {
        const hi = q[before]!.queuePos ?? 0;
        const lo = before > 0 ? (q[before - 1]!.queuePos ?? hi - 2) : hi - 2;
        turn.queuePos = (lo + hi) / 2;
      }
      tx.putTurn(turn);
      return done("reordered", turn.turnId);
    }
    case "promote_to_steer": {
      const active = activeTurn(tx, t);
      if (!active || active.status === "interrupting") return sendNow(tx, t, turn, done);
      turn.status = "cancelled";
      turn.steeredInto = active.turnId;
      turn.completedAt = tx.now;
      tx.putTurn(turn);
      steerInto(tx, t, active, turn.text, caller);
      return done("steered", active.turnId);
    }
    case "send_now":
      return sendNow(tx, t, turn, done);
  }
}

function sendNow(tx: Tx, t: ThreadRow, turn: Turn, done: (o: string, id?: string) => Decision): Decision {
  if (activeTurn(tx, t)) {
    turn.gate = null;
    turn.queuePos = queuePosition(tx, t.threadId, "head");
    tx.putTurn(turn);
    return done("next", turn.turnId);
  }
  delete t.queuePaused;
  startTurn(tx, t, turn);
  return done("started", turn.turnId);
}

// ── interrupt (§12.4) ─────────────────────────────────────────────────────────────────────────────────────────────
function interrupt(tx: Tx, t: ThreadRow, turnId: string | undefined, o: { pause: boolean }): Decision {
  // A turn still marked as running that the thread no longer counts as its active one has nothing left to stop: Stop
  // ends it, so the conversation can't stay "working" for ever.
  const stray = (x: Turn | undefined) => !!x && isActive(x.status) && x.turnId !== t.activeTurnId && x.origin !== "external" && x.origin !== "import";
  const turn = turnId ? tx.turn(turnId) : (activeTurn(tx, t) ?? tx.turnsWhere(t.threadId, ["starting", "running", "waiting", "interrupting"]).find(stray));
  const out = (outcome: string): Decision => {
    recount(tx, t);
    tx.putThread(t);
    return { threadId: t.threadId, ...(turn ? { turnId: turn.turnId } : {}), outcome };
  };
  if (!turn || turn.threadId !== t.threadId) return out("noop");
  if (turn.status === "queued") {
    turn.status = "cancelled";
    turn.completedAt = tx.now;
    tx.putTurn(turn);
    return out("cancelled");
  }
  if (isTerminal(turn.status)) return out("noop");
  if (stray(turn)) {
    endWithoutProvider(tx, t, turn, "interrupted", { message: "Stopped.", cause: "user_interrupt" });
    return out("interrupted");
  }
  if (turn.status === "interrupting") return out("interrupting");
  // T3 ThreadStop: a Stop holds the queue; the next message the user sends releases it.
  if (o.pause && queued(tx, t.threadId).length) t.queuePaused = { reason: "stopped", since: tx.now };
  if (turn.status === "starting" && !turn.dispatchedAt) {
    // Never handed to the provider: the start effect sees the status and does nothing (T3 Orchestrator).
    endWithoutProvider(tx, t, turn, "interrupted", { message: "Stopped before it started.", cause: "interrupted_before_start" });
    if (t.availability.availability === "melon") refreshMelon(tx, t);
    if (!o.pause) drain(tx, t);
    return out("interrupted");
  }
  turn.status = "interrupting";
  tx.putTurn(turn);
  for (const r of tx.requestsOf(t.threadId, "pending")) {
    if (r.turnId !== turn.turnId) continue;
    r.status = "cancelled";
    r.resolvedAt = tx.now;
    tx.putRequest(r);
    resolveRequestItem(tx, r, "interrupted");
  }
  tx.addEffect(t.threadId, "provider-turn.interrupt", { turnId: turn.turnId });
  refreshMelon(tx, t);
  return out("interrupting");
}

// ── respond ───────────────────────────────────────────────────────────────────────────────────────────────────────
function respond(tx: Tx, cmd: Extract<AgentCommand, { type: "request.respond" }>, caller: Caller): Decision {
  const t = requireThread(tx, cmd.threadId);
  const r = tx.request(cmd.requestId) ?? tx.request(requestIdFor(t.threadId, cmd.requestId));
  if (!r || r.threadId !== t.threadId) throw new RpcError("not_found", "That request isn't in this session.");
  if (r.status !== "pending") throw new RpcError("conflict", r.status === "answered" ? "That was already answered." : "That request is no longer open.", { status: r.status });
  r.status = "answered";
  r.resolvedAt = tx.now;
  r.payload = { ...r.payload, decision: cmd.decision, answeredBy: caller.client };
  tx.putRequest(r);
  resolveRequestItem(tx, r, cmd.decision.decision === "allow" ? "completed" : "declined");
  tx.addEffect(t.threadId, "request.respond", { requestId: r.requestId, providerRequestId: r.payload.providerRequestId ?? r.requestId, decision: cmd.decision });
  resumeAfterRequest(tx, t, r.turnId);
  recount(tx, t);
  tx.putThread(t);
  return { threadId: t.threadId, turnId: r.turnId, outcome: "answered" };
}

// ── release / take over (§8) ──────────────────────────────────────────────────────────────────────────────────────
function release(tx: Tx, cmd: Extract<AgentCommand, { type: "thread.release" }>): Decision {
  const t = requireThread(tx, cmd.threadId);
  const resumeCommand = resumeCommandFor(t);
  const active = activeTurn(tx, t);
  if (active) {
    if (!cmd.interrupt) throw new RpcError("busy", "A turn is running. Stop it first, or interrupt and release.", { activeTurnId: active.turnId });
    t.releaseAtSettle = true;
    interrupt(tx, t, active.turnId, { pause: false });
    tx.putThread(t);
    return { threadId: t.threadId, turnId: active.turnId, outcome: "interrupting", ...(resumeCommand ? { resumeCommand } : {}) };
  }
  if (isExternal(t.availability)) throw new RpcError("conflict", `It is already open in ${t.availability.holder?.label ?? "another program"}.`);
  if (t.availability.availability === "melon") tx.addEffect(t.threadId, "runtime.release", { reason: "release" });
  delete t.takeOverArmed;
  setAvailability(tx, t, { availability: "released" });
  tx.addEffect(t.threadId, "native.fence", {});
  tx.putThread(t);
  return { threadId: t.threadId, outcome: "released", ...(resumeCommand ? { resumeCommand } : {}) };
}

function takeOver(tx: Tx, cmd: Extract<AgentCommand, { type: "thread.takeOver" }>): Decision {
  const t = requireThread(tx, cmd.threadId);
  if (!cmd.arm) {
    delete t.takeOverArmed;
    tx.putThread(t);
    return { threadId: t.threadId, outcome: "disarmed" };
  }
  const a = t.availability.availability;
  if (a === "melon") return { threadId: t.threadId, outcome: "noop" };
  if (a === "unavailable") throw new RpcError("unavailable", t.availability.reasonText ?? "This session can't be resumed.");
  if (isExternal(t.availability)) {
    t.takeOverArmed = true;
    tx.putThread(t);
    return { threadId: t.threadId, outcome: "armed" };
  }
  tx.addEffect(t.threadId, "runtime.acquire", { purpose: "takeover" });
  delete t.takeOverArmed;
  setAvailability(tx, t, { availability: "melon", sub: "ready" });
  tx.putThread(t);
  return { threadId: t.threadId, outcome: "acquiring" };
}

// ── fork ──────────────────────────────────────────────────────────────────────────────────────────────────────────
function fork(tx: Tx, cmd: Extract<AgentCommand, { type: "thread.fork" }>, caller: Caller): Decision {
  const src = requireThread(tx, cmd.threadId);
  requireForkable(src.provider);
  if (src.importProgress) throw new RpcError("busy", "This session's history is still being read. Try again in a moment.");
  const nativeId = forkSource(src, tx.ref(src.threadId));
  const { point, kept, next } = forkPoint(tx.store, src.threadId, cmd.atItemId);
  // Pin the point: the provider forks at the fork's first message, and the original may have gone on by then.
  const atNativeId = src.provider === "codex" ? codexForkTurn(kept) : cmd.atNativeId;
  if (!atNativeId && next) throw new RpcError("unavailable", "The provider can't fork at that message. Fork from the latest reply instead.");
  const d = createThread(
    tx,
    {
      type: "thread.create",
      commandId: cmd.commandId,
      thread: {
        threadId: cmd.newThreadId,
        spaceId: src.spaceId,
        provider: src.provider,
        title: cmd.title ?? (src.title.endsWith(" (fork)") ? src.title : `${src.title} (fork)`),
        cwd: src.cwd,
        ...(src.model ? { model: src.model } : {}),
        ...(src.effort ? { effort: src.effort } : {}),
        permissionMode: src.permissionMode,
        origin: "fork",
        parentThreadId: src.threadId,
        ...(src.internal?.host ? { host: src.internal.host } : {}),
        ...(cmd.nativeId ? { nativeRef: { nativeId: cmd.nativeId, strength: "weak" as const } } : {}),
        ...(cmd.transcriptPath ? { transcriptPath: cmd.transcriptPath } : {}),
        forkFrom: { threadId: src.threadId, nativeId, ...(atNativeId ? { atNativeId } : {}) },
      },
    },
    caller,
  );
  const copy = requireThread(tx, d.threadId!);
  copyHistory(tx, src, copy, kept);
  const last = tx.lastSettledOrRunningTurn(copy.threadId)!;
  addItem(tx, last, "divider", { divider: "fork", text: `Forked from “${src.title}”` }, { itemId: `${last.turnId}:sys-fork` });
  copy.lastTurnStatus = point.status;
  recount(tx, copy);
  tx.putThread(copy);
  return { ...d, outcome: "forked" };
}

// ── runtime lifecycle ─────────────────────────────────────────────────────────────────────────────────────────────
function runtimeState(tx: Tx, cmd: Extract<AgentCommand, { type: "runtime.state" }>): Decision {
  const t = tx.thread(cmd.threadId);
  if (!t) return { outcome: "noop" };
  if (cmd.state === "ready") {
    if (!isExternal(t.availability)) setAvailability(tx, t, { availability: "melon", sub: "ready" });
    refreshMelon(tx, t);
    tx.putThread(t);
    return { threadId: t.threadId, outcome: "ready" };
  }
  // The provider process exited. Background work still running in it stopped too: unless the person released the session
  // on purpose, the agent is asked to pick that work back up (T3's lost background work).
  if (cmd.reason === "released") delete t.background;
  else lostBackgroundWork(tx, t, "The agent's process exited");
  const active = activeTurn(tx, t);
  if (active && !(active.status === "starting" && !active.dispatchedAt)) {
    const interrupted = active.status === "interrupting";
    settle(tx, t, active, interrupted ? "interrupted" : "failed", {
      failure: interrupted
        ? { message: "Stopped.", cause: "user_interrupt" }
        : { message: cmd.reason ? `The agent stopped: ${cmd.reason}` : "The agent process exited during the turn.", cause: "provider_exited" },
      drain: false,
    });
    if (!interrupted && queued(tx, t.threadId).length) t.queuePaused = { reason: "provider_exited", since: tx.now };
  }
  const a = t.availability.availability;
  if (a === "melon") setAvailability(tx, t, { availability: "idle" });
  if (!activeTurn(tx, t)) drain(tx, t);
  tx.addEffect(t.threadId, "native.fence", {});
  recount(tx, t);
  tx.putThread(t);
  return { threadId: t.threadId, outcome: "exited" };
}

function startFailed(tx: Tx, cmd: Extract<AgentCommand, { type: "turn.startFailed" }>): Decision {
  const t = requireThread(tx, cmd.threadId);
  const turn = tx.turn(cmd.turnId);
  if (!turn || turn.status !== "starting") return { outcome: "noop" };
  if (cmd.code === "native_session_busy") {
    // Codex refused a second writer (T3 CodexAdapterV2): the turn fails with Codex's reason; the user quits the other
    // client and sends again. Nothing is queued behind the other app.
    endWithoutProvider(tx, t, turn, "failed", { message: cmd.message, cause: "native_session_busy" });
    addNotice(tx, t, cmd.message, { type: "error", turn });
    const holder = cmd.holder ?? { label: "another Codex client", since: tx.now, confidence: "unknown" as const };
    setAvailability(tx, t, { availability: cmd.observedState === "running_external" ? "running_external" : "open_external", holder });
  } else {
    endWithoutProvider(tx, t, turn, "failed", { message: cmd.message, cause: cmd.code === "unavailable" ? undefined : "provider_exited" });
    addNotice(tx, t, cmd.message, { type: "error", turn });
    if (t.availability.availability === "melon") setAvailability(tx, t, cmd.code === "unavailable" ? { availability: "unavailable", reasonText: cmd.message } : { availability: "idle" });
  }
  recount(tx, t);
  tx.putThread(t);
  return { threadId: t.threadId, turnId: turn.turnId, outcome: "failed" };
}

// ── ownership (§7.2) ──────────────────────────────────────────────────────────────────────────────────────────────
function observe(tx: Tx, cmd: Extract<AgentCommand, { type: "ownership.observe" }>): Decision {
  const t = tx.thread(cmd.threadId);
  if (!t) return { outcome: "noop" };
  const o = cmd.observation;
  const a = t.availability;
  const active = activeTurn(tx, t);
  let outcome = "unchanged";
  if (o.state === "open_external" || o.state === "running_external") {
    const holder = o.holder ?? o.secondWriter!;
    if ((a.availability === "melon" || active) && t.provider === "claude") {
      // Claude Code lets two processes write one session (T3 keeps its process too): Melon's own stays, with a note of
      // who else has it open, instead of being closed after every turn (which made each message start a new process).
      if (!a.conflict || a.conflict.pid !== holder.pid) {
        setAvailability(tx, t, { ...a, availability: "melon", conflict: holder });
        outcome = "conflict";
      }
    } else if (a.availability === "melon" || active) {
      if (active) {
        // §7.5: keep the turn, say so, release at settle.
        if (!a.conflict || a.conflict.pid !== holder.pid) {
          setAvailability(tx, t, { ...a, availability: "melon", sub: a.sub ?? "turn_running", conflict: holder });
          outcome = "conflict";
        }
      } else {
        // Melon's process had nothing in flight: close it at once and let the other one have it.
        tx.addEffect(t.threadId, "runtime.release", { reason: "second_writer" });
        setAvailability(tx, t, { availability: o.state, holder });
        outcome = "yielded";
      }
    } else {
      setAvailability(tx, t, { availability: o.state, holder: { ...holder, since: a.holder && a.holder.pid === holder.pid ? a.holder.since : holder.since } });
      outcome = o.state;
    }
  } else if (o.state === "unavailable") {
    if (a.availability !== "melon" && !active) {
      setAvailability(tx, t, { availability: "unavailable", ...(o.reason ? { reason: o.reason } : {}), ...(o.reasonText ? { reasonText: o.reasonText } : {}) });
      outcome = "unavailable";
    }
  } else {
    if (isExternal(a) || a.availability === "unavailable") {
      setAvailability(tx, t, { availability: "idle" });
      outcome = "freed";
      if (t.takeOverArmed) {
        delete t.takeOverArmed;
        tx.addEffect(t.threadId, "runtime.acquire", { purpose: "takeover" });
        setAvailability(tx, t, { availability: "melon", sub: "ready" });
        outcome = "taken_over";
      }
      // The `external_free` gate opens: the queued message goes (§8 Queue for when it's free).
      drain(tx, t);
    } else if (a.conflict) {
      const { conflict: _c, ...rest } = a;
      setAvailability(tx, t, rest);
      outcome = "conflict_cleared";
    }
  }
  recount(tx, t);
  tx.putThread(t);
  return { threadId: t.threadId, outcome };
}

// ── startup recovery (§13) ────────────────────────────────────────────────────────────────────────────────────────
function recover(tx: Tx, cmd: Extract<AgentCommand, { type: "thread.recover" }>): Decision {
  const t = tx.thread(cmd.threadId);
  if (!t) return { outcome: "noop" };
  let cut = 0;
  // Requests that died with their process expire (before the turns settle, which would cancel them).
  for (const r of tx.requestsOf(t.threadId, "pending")) {
    if (r.resumable) continue;
    r.status = "expired";
    r.resolvedAt = tx.now;
    tx.putRequest(r);
    resolveRequestItem(tx, r, "interrupted");
  }
  for (const turn of tx.turnsWhere(t.threadId, ["starting", "running", "waiting", "interrupting"])) {
    // A turn read from the native file (another process ran it): its file says how it ends, not a Melon restart.
    if (turn.origin === "external" || turn.origin === "import") continue;
    settle(tx, t, turn, "interrupted", { failure: { message: "Melon restarted while this was running. Nothing was re-run.", cause: "core_restart" }, drain: false });
    addItem(tx, turn, "divider", { divider: "restart", text: "Melon restarted while this was running. Nothing was re-run." }, { itemId: `${turn.turnId}:sys-restart` });
    cut++;
  }
  if (t.availability.availability === "melon" || t.availability.conflict) setAvailability(tx, t, { availability: "idle" });
  if (queued(tx, t.threadId).length) t.queuePaused = { reason: "core_restart", since: tx.now };
  if (cut) t.internal = { ...t.internal, resumeInterrupted: true };
  // Background work the agent waited on died with Melon's previous run: it is asked to pick it back up.
  lostBackgroundWork(tx, t, "Melon restarted");
  recount(tx, t);
  tx.putThread(t);
  return { threadId: t.threadId, outcome: cut ? "recovered" : "clean" };
}

/**
 * Background work lost with the agent's process (T3 `background_work.lost` + its restart continuation): the conversation
 * says what stopped, and a continuation turn asks the agent to check what finished and resume or restart what it still
 * needs (it decides; a dev server it no longer needs stays down). Not when another program holds the session now (it
 * isn't Melon's to resume), and not for a deleted or archived conversation.
 */
function lostBackgroundWork(tx: Tx, t: ThreadRow, why: string): void {
  const lost = t.background?.tasks ?? [];
  delete t.background;
  if (!lost.length || t.deletedAt || t.archivedAt) return;
  const list = lost.map((b) => `“${b.label ?? b.id}”`).join(", ");
  const resumable = !isExternal(t.availability) && !t.availability.conflict;
  addNotice(tx, t, `${why} while the agent waited on background work (${list}). That work stopped with it.${resumable ? " Melon asked the agent to pick it back up." : ""}`, { notice: "info" });
  if (!resumable) return;
  try {
    dispatch(tx, { type: "turn.dispatch", commandId: "", threadId: t.threadId, text: lostWorkPrompt(lost, why), mode: "auto", origin: "continuation" }, CORE, t);
  } catch {
    /* it can't be sent now (an empty thread, a closed session): the notice says what happened */
  }
}

/** What the continuation tells the agent (T3's restart note, in Melon's words). */
export function lostWorkPrompt(lost: BackgroundTask[], why: string): string {
  const kind = (b: BackgroundTask) => (b.kind === "agent" ? "subagent" : b.kind === "monitor" ? "monitor" : b.kind === "command" ? "background command" : "background task");
  const lines = lost.map((b) => {
    const resume = b.kind === "agent" ? ` (you can resume it with SendMessage to '${b.id}')` : "";
    return `- ${b.label ?? "(no description)"}: ${kind(b)} ${b.id}${resume}`;
  });
  return [
    `[Melon] ${why} while you were waiting on background work, and this work was stopped with your process:`,
    ...lines,
    "Check what finished and what didn't (output files and logs may hold partial results), then resume or restart what you still need and carry on with what you were doing.",
  ].join("\n");
}

export const continuePrompt = (): string => CONTINUE_PROMPT;
export type { ThreadId };
