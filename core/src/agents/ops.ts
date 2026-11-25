/**
 * Projection operations shared by the command policy and the provider-event reducer: starting, queueing, settling
 * and draining turns, availability transitions and notices. They only write through a Tx (§4 rule 1: nothing else
 * writes projections) and add effects for the work that must happen after commit (§4 rule 2).
 */
import { randomUUID } from "node:crypto";
import { RpcError } from "@melon/rpc-protocol";
import type {
  AgentFailure,
  AvailabilityState,
  DispatchMode,
  Item,
  ItemPayload,
  ItemType,
  MelonSubstate,
  TurnAttachment,
  TurnFailure,
  TurnOrigin,
  Turn,
  TurnStatus,
} from "@melon/types";
import type { ThreadRow } from "./model.js";
import type { Tx } from "./store.js";

export const ACTIVE: readonly TurnStatus[] = ["starting", "running", "waiting", "interrupting"];
export const TERMINAL: readonly TurnStatus[] = ["completed", "interrupted", "failed", "cancelled"];
export const isActive = (s: TurnStatus): boolean => ACTIVE.includes(s);
export const isTerminal = (s: TurnStatus): boolean => TERMINAL.includes(s);
export const isExternal = (a: AvailabilityState): boolean => a.availability === "open_external" || a.availability === "running_external";

export function requireThread(tx: Tx, threadId: string): ThreadRow {
  const t = tx.thread(threadId);
  if (!t || t.deletedAt) throw new RpcError("not_found", "That session is no longer available.");
  return t;
}

/** Queued turns in delivery order (lowest queue position first). */
export function queued(tx: Tx, threadId: string): Turn[] {
  return tx.turnsWhere(threadId, ["queued"]).sort((a, b) => (a.queuePos ?? a.ordinal) - (b.queuePos ?? b.ordinal) || a.ordinal - b.ordinal);
}

export function activeTurn(tx: Tx, thread: ThreadRow): Turn | undefined {
  if (!thread.activeTurnId) return undefined;
  const t = tx.turn(thread.activeTurnId);
  return t && isActive(t.status) ? t : undefined;
}

export function newTurn(
  tx: Tx,
  thread: ThreadRow,
  o: { text: string; attachments?: TurnAttachment[]; mode: DispatchMode; origin: TurnOrigin; client?: string; status: TurnStatus; gate?: Turn["gate"]; at?: "head" | "tail" },
): Turn {
  const turn: Turn = {
    turnId: `tu_${randomUUID()}`,
    threadId: thread.threadId,
    ordinal: tx.nextTurnOrdinal(thread.threadId),
    origin: o.origin,
    status: o.status,
    requestedAt: tx.now,
    text: o.text,
    ...(o.attachments?.length ? { attachments: o.attachments } : {}),
    mode: o.mode,
    providerTurnIds: [],
    steers: [],
    ...(o.client ? { client: o.client } : {}),
  };
  if (o.status === "queued") {
    turn.gate = o.gate ?? null;
    turn.queuePos = queuePosition(tx, thread.threadId, o.at ?? "tail");
  }
  return turn;
}

export function queuePosition(tx: Tx, threadId: string, at: "head" | "tail"): number {
  const q = queued(tx, threadId);
  if (!q.length) return 1;
  return at === "head" ? (q[0]!.queuePos ?? 1) - 1 : (q[q.length - 1]!.queuePos ?? q.length) + 1;
}

/** Add an item at the end of a turn. */
export function addItem(
  tx: Tx,
  turn: Pick<Turn, "turnId" | "threadId">,
  type: ItemType,
  payload: ItemPayload,
  o: { itemId?: string; status?: Item["status"]; streaming?: boolean; nativeId?: string; parentItemId?: string } = {},
): Item {
  const item: Item = {
    itemId: o.itemId ?? `${turn.turnId}:i-${randomUUID().slice(0, 12)}`,
    threadId: turn.threadId,
    turnId: turn.turnId,
    ordinal: tx.nextItemOrdinal(turn.threadId, turn.turnId),
    type,
    status: o.status ?? "completed",
    streaming: o.streaming ?? false,
    startedAt: tx.now,
    ...(o.status === "running" || o.status === "pending" ? {} : { completedAt: tx.now }),
    updatedAt: tx.now,
    payload,
    ...(o.nativeId ? { nativeId: o.nativeId } : {}),
    ...(o.parentItemId ? { parentItemId: o.parentItemId } : {}),
  };
  tx.putItem(item);
  return item;
}

/** A notice in the thread's newest turn (or a fresh holder turn when it has none). */
export function addNotice(tx: Tx, thread: ThreadRow, text: string, o: { type?: ItemType; failure?: AgentFailure; notice?: ItemPayload["notice"]; divider?: ItemPayload["divider"]; turn?: Turn } = {}): Item {
  let turn = o.turn ?? (thread.activeTurnId ? tx.turn(thread.activeTurnId) : undefined) ?? tx.lastSettledOrRunningTurn(thread.threadId);
  if (!turn) {
    turn = newTurn(tx, thread, { text: "", mode: "start", origin: "external", status: "completed" });
    turn.completedAt = tx.now;
    tx.putTurn(turn);
  }
  // `:sys-` ids are Melon's own notices: old clients get them as system messages (legacy.ts).
  return addItem(
    tx,
    turn,
    o.type ?? "system_notice",
    {
      text,
      ...(o.failure ? { failure: o.failure } : {}),
      ...(o.notice ? { notice: o.notice } : {}),
      ...(o.divider ? { divider: o.divider } : {}),
    },
    { itemId: `${turn.turnId}:sys-${randomUUID().slice(0, 12)}` },
  );
}

/** The `melon` sub-state for a thread whose runtime is (or will be) Melon's. */
export function melonSub(tx: Tx, thread: ThreadRow): MelonSubstate {
  const a = activeTurn(tx, thread);
  if (!a) return "ready";
  return a.status === "waiting" ? "waiting_on_you" : "turn_running";
}

const sameHolder = (a?: AvailabilityState["holder"], b?: AvailabilityState["holder"]): boolean =>
  (!a && !b) || (!!a && !!b && a.pid === b.pid && a.label === b.label && a.busySince === b.busySince && a.confidence === b.confidence);

/** Set availability; an actual change is an `ownership.changed` event. */
export function setAvailability(tx: Tx, thread: ThreadRow, next: Omit<AvailabilityState, "checkedAt">): void {
  const prev = thread.availability;
  const value: AvailabilityState = { ...next, checkedAt: tx.now };
  for (const k of Object.keys(value) as (keyof AvailabilityState)[]) if (value[k] === undefined) delete value[k];
  const changed =
    prev.availability !== value.availability ||
    prev.sub !== value.sub ||
    prev.reason !== value.reason ||
    !sameHolder(prev.holder, value.holder) ||
    !sameHolder(prev.conflict, value.conflict);
  if (!changed) return;
  thread.availability = value;
  tx.emit(thread.threadId, { type: "ownership.changed", availability: value, previous: prev });
}

/** Recompute the melon sub-state (after a turn or request changed). */
export function refreshMelon(tx: Tx, thread: ThreadRow): void {
  if (thread.availability.availability !== "melon") return;
  setAvailability(tx, thread, { ...thread.availability, sub: melonSub(tx, thread) });
}

export function recount(tx: Tx, thread: ThreadRow): void {
  const q = tx.turnsWhere(thread.threadId, ["queued"]).length;
  const pending = tx.requestsOf(thread.threadId, "pending").length;
  thread.counts = { turns: Math.max(0, tx.nextTurnOrdinal(thread.threadId) - 1 - q), queued: q, pendingRequests: pending };
}

/** Make `turn` the active turn and hand it to the provider after commit (the `provider-turn.start` effect). */
export function startTurn(tx: Tx, thread: ThreadRow, turn: Turn): void {
  // The transcript lists turns by ordinal, so the turn starting now takes the lowest ordinal among it and the turns still
  // waiting: a turn put at the head of the queue (an unread steer) was numbered after the ones it overtakes, and would
  // otherwise sit above the turns that ran before it while its replies streamed in the middle of the conversation.
  const pool = [turn, ...queued(tx, thread.threadId).filter((t) => t.turnId !== turn.turnId)];
  const ords = pool.map((t) => t.ordinal).sort((a, b) => a - b);
  pool.forEach((t, i) => {
    if (t.ordinal === ords[i]) return;
    t.ordinal = ords[i]!;
    if (t !== turn) tx.putTurn(t);
  });
  turn.status = "starting";
  delete turn.gate;
  delete turn.queuePos;
  tx.putTurn(turn);
  // The message itself is the turn's first item (queued turns get theirs only when they start: an edit changes it).
  addItem(tx, turn, "user_message", { text: turn.text, ...(turn.attachments ? { attachments: turn.attachments } : {}) }, { itemId: `${turn.turnId}:user` });
  thread.activeTurnId = turn.turnId;
  thread.turnStartedAt = tx.now;
  if (thread.availability.availability !== "melon") {
    // Melon is taking the session (the start effect acquires it; a refusal puts the turn back in the queue).
    setAvailability(tx, thread, { availability: "melon", sub: "turn_running" });
  } else refreshMelon(tx, thread);
  tx.addEffect(thread.threadId, "provider-turn.start", { turnId: turn.turnId });
}

/** Start the next queued turn whose gate is open, when nothing else runs (§12.2 drain). */
export function drain(tx: Tx, thread: ThreadRow): Turn | undefined {
  if (activeTurn(tx, thread)) return undefined;
  if (thread.queuePaused) return undefined;
  const a = thread.availability;
  // Another app having the session open doesn't hold the queue (T3): only a session that can't be resumed does.
  if (a.availability === "unavailable") return undefined;
  if (tx.requestsOf(thread.threadId, "pending").length) return undefined;
  const next = queued(tx, thread.threadId).find((t) => t.gate !== "manual");
  if (!next) return undefined;
  startTurn(tx, thread, next);
  return next;
}

/**
 * A turn ended. An accepted interrupt never ends it as completed (T3 3f09ad91). Unread steers become the next queued
 * turns; pending requests die with the turn; then the checkpoint, the native fence, an auto-release and the drain.
 */
export function settle(
  tx: Tx,
  thread: ThreadRow,
  turn: Turn,
  outcome: "completed" | "interrupted" | "failed" | "cancelled",
  o: { failure?: TurnFailure; usage?: Turn["usage"]; drain?: boolean } = {},
): void {
  if (isTerminal(turn.status)) return;
  const status: TurnStatus = turn.status === "interrupting" && outcome === "completed" ? "interrupted" : outcome;
  turn.status = status;
  turn.completedAt = tx.now;
  if (o.usage) turn.usage = o.usage;
  if (o.failure) turn.failure = o.failure;
  else if (status === "interrupted" && !turn.failure) turn.failure = { message: "Stopped.", cause: "user_interrupt" };
  // Steers the provider never read: delivered as the next message instead (§12.3).
  const unread = turn.steers.filter((s) => s.status === "sent");
  // Ahead of anything already queued, in the order they were sent (so their ordinals follow that order too).
  const head = queuePosition(tx, thread.threadId, "head") - unread.length + 1;
  for (const [i, s] of unread.entries()) {
    s.status = "unread";
    const next = newTurn(tx, thread, { text: s.text, mode: "queue", origin: "user", status: "queued", client: turn.client });
    next.queuePos = head + i;
    s.requeuedAs = next.turnId;
    tx.putTurn(next);
    const it = tx.item(`${turn.turnId}:steer-${s.uuid}`);
    if (it) {
      it.payload = { ...it.payload, steer: { uuid: s.uuid, status: "unread" } };
      tx.putItem(it);
    }
  }
  if (unread.length) addNotice(tx, thread, unread.length === 1 ? "The turn ended before it read your message: it is delivered as the next message." : "The turn ended before it read your messages: they are delivered next.", { turn, notice: "info" });
  tx.putTurn(turn);
  for (const r of tx.requestsOf(thread.threadId, "pending")) {
    if (r.turnId !== turn.turnId) continue;
    r.status = "cancelled";
    r.resolvedAt = tx.now;
    tx.putRequest(r);
  }
  for (const it of tx.itemsOfTurn(thread.threadId, turn.turnId)) {
    if (!it.streaming && it.status !== "running" && it.status !== "pending") continue;
    // A background command or subagent outlives its turn: its own notification settles the row.
    if (status === "completed" && it.payload.background && it.status === "running" && !it.streaming) continue;
    it.streaming = false;
    if (it.status === "running" || it.status === "pending") it.status = status === "completed" ? "completed" : "interrupted";
    it.completedAt ??= tx.now;
    tx.putItem(it);
  }
  if (thread.activeTurnId === turn.turnId) delete thread.activeTurnId;
  thread.lastTurnStatus = status;
  if (status === "interrupted" || status === "failed") thread.internal = { ...thread.internal, resumeInterrupted: true };
  else if (thread.internal?.resumeInterrupted) thread.internal = { ...thread.internal, resumeInterrupted: false };
  if (turn.checkpointBase) tx.addEffect(thread.threadId, "checkpoint.capture", { turnId: turn.turnId, baseTree: turn.checkpointBase, cwd: thread.cwd });
  tx.addEffect(thread.threadId, "native.fence", {});
  if (o.failure?.failure?.kind === "usage_limit")
    thread.queuePaused = { reason: "usage_limit", since: tx.now, ...(o.failure.failure.resetsAt ? { resumesAt: o.failure.failure.resetsAt } : {}) };
  const a = thread.availability;
  if (thread.releaseAtSettle && a.availability === "melon") {
    delete thread.releaseAtSettle;
    tx.addEffect(thread.threadId, "runtime.release", { reason: "release" });
    setAvailability(tx, thread, { availability: "released" });
  } else if (a.conflict && a.availability === "melon" && thread.provider !== "claude") {
    // §7.5: another process opened the session during the turn: let it have it now.
    tx.addEffect(thread.threadId, "runtime.release", { reason: "second_writer" });
    setAvailability(tx, thread, { availability: "open_external", holder: a.conflict });
  } else refreshMelon(tx, thread);
  if (o.drain !== false) drain(tx, thread);
}

/** A runtime-less turn end used by the policy itself (interrupt before start, a refused start). */
export function endWithoutProvider(tx: Tx, thread: ThreadRow, turn: Turn, status: "interrupted" | "failed" | "cancelled", failure: TurnFailure): void {
  turn.status = status;
  turn.completedAt = tx.now;
  turn.failure = failure;
  tx.putTurn(turn);
  if (thread.activeTurnId === turn.turnId) delete thread.activeTurnId;
  if (status !== "cancelled") thread.lastTurnStatus = status;
}

export const MAX_INPUT_CHARS = 120_000;
