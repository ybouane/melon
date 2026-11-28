/**
 * The provider-event reducer: a batch of normalized ProviderEvents (§10.6) from one runtime, applied to the thread's
 * projections inside one `provider.batch` transaction. Live-only events (`live`, `tool.progress`, `command.output`,
 * `limits`) never reach here: the ingestor turns them into frames. The same code folds legacy runs during the backfill.
 */
import type { Item, ItemStatus, ItemType, ProviderEvent, Turn, ThreadRequest } from "@melon/types";
import type { ThreadRow } from "./model.js";
import { activeTurn, addItem, isTerminal, newTurn, recount, refreshMelon, settle, setAvailability } from "./ops.js";
import type { Tx } from "./store.js";

const STREAMED: ReadonlySet<ItemType> = new Set(["assistant_message", "reasoning", "proposed_plan"]);
const TERMINAL_ITEM: ReadonlySet<ItemStatus> = new Set(["completed", "failed", "declined", "interrupted"]);

export const itemIdFor = (turnId: string, key: string): string => `${turnId}:${key}`;
export const requestIdFor = (threadId: string, providerId: string): string => `rq_${threadId}_${providerId}`;

const REQUEST_ITEM: Record<ThreadRequest["kind"], ItemType> = {
  approval: "approval_request",
  question: "user_input_request",
  plan_review: "proposed_plan",
  elicitation: "user_input_request",
};

export interface ReduceOptions {
  /** Backfill: events for a turn that isn't the thread's active one. */
  turn?: Turn;
}

/** Apply one runtime's events. Returns the turn they were applied to (if any). */
export function applyProviderEvents(tx: Tx, thread: ThreadRow, events: ProviderEvent[], opts: ReduceOptions = {}): void {
  const turnNow = (): Turn | undefined => opts.turn ?? activeTurn(tx, thread);
  for (const ev of events) {
    switch (ev.t) {
      case "native": {
        const ref = tx.ref(thread.threadId);
        const host = ref?.host ?? thread.internal?.host ?? "";
        const other = tx.refByNative(host, thread.provider, ev.nativeId);
        if (other && other.threadId !== thread.threadId) break; // one Melon thread per native session (§6)
        tx.putRef({
          threadId: thread.threadId,
          provider: thread.provider,
          host,
          nativeId: ev.nativeId,
          strength: "strong",
          ...(ev.path ?? (ref?.nativeId === ev.nativeId ? ref?.path : undefined) ? { path: ev.path ?? ref!.path! } : {}),
          ...(ref?.headRef && ref.nativeId === ev.nativeId ? { headRef: ref.headRef } : {}),
          updatedAt: tx.now,
        });
        thread.nativeRef = tx.ref(thread.threadId);
        break;
      }
      case "background": {
        // The list replaces the last one; `since` keeps when the waiting began.
        if (ev.tasks.length) thread.background = { tasks: ev.tasks.slice(0, 20), since: thread.background?.since ?? tx.now };
        else {
          delete thread.background;
          // Nothing runs in the background any more: a background row whose own notice never came (the process that
          // ran it stopped, a notice that was lost) is done too, instead of showing as running forever.
          for (const it of tx.openItems(thread.threadId)) {
            if (!it.payload.background || it.streaming) continue;
            it.status = "completed";
            it.completedAt ??= tx.now;
            tx.putItem(it);
          }
        }
        break;
      }
      case "turn.own": {
        // The provider went on by itself (a background task it started finished): its own turn, so what it says and
        // does shows, and a message sent meanwhile queues or steers behind it as behind any turn.
        if (opts.turn || activeTurn(tx, thread) || tx.turn(ev.turnId)) break;
        const turn = newTurn(tx, thread, { text: "", mode: "start", origin: "external", status: "running" });
        turn.turnId = ev.turnId;
        turn.startedAt = tx.now;
        turn.providerTurnIds = [ev.providerTurnId];
        tx.putTurn(turn);
        addItem(tx, turn, "system_notice", { text: "Continued after a background task finished" }, { itemId: `${turn.turnId}:sys-own` });
        thread.activeTurnId = turn.turnId;
        thread.turnStartedAt = tx.now;
        refreshMelon(tx, thread);
        break;
      }
      case "turn.started": {
        const turn = turnNow();
        if (!turn) break;
        if (!turn.providerTurnIds.includes(ev.providerTurnId)) turn.providerTurnIds.push(ev.providerTurnId);
        if (turn.status === "starting") turn.status = "running";
        turn.startedAt ??= tx.now;
        tx.putTurn(turn);
        refreshMelon(tx, thread);
        break;
      }
      case "turn.settled": {
        const turn = turnNow();
        if (!turn || isTerminal(turn.status)) break;
        const failed = ev.outcome === "failed";
        settle(tx, thread, turn, ev.outcome, {
          ...(ev.usage ? { usage: ev.usage } : {}),
          ...(failed || ev.failure ? { failure: { message: ev.message ?? "The turn failed.", ...(ev.failure ? { failure: ev.failure } : {}) } } : {}),
          drain: !opts.turn,
        });
        break;
      }
      case "item.open": {
        const turn = turnNow();
        if (!turn) break;
        const id = itemIdFor(turn.turnId, ev.key);
        const existing = tx.item(id) ?? (ev.nativeId ? tx.itemByNative(thread.threadId, ev.nativeId) : undefined);
        if (existing) {
          existing.payload = { ...existing.payload, ...ev.payload };
          if (ev.nativeId && !existing.nativeId && !tx.itemByNative(thread.threadId, ev.nativeId)) existing.nativeId = ev.nativeId;
          if (ev.status) existing.status = ev.status;
          if (ev.streaming !== undefined) existing.streaming = ev.streaming;
          tx.putItem(existing);
          break;
        }
        const status = ev.status ?? "running";
        const parent = ev.parentKey ? itemIdFor(turn.turnId, ev.parentKey) : undefined;
        addItem(tx, turn, ev.type, ev.payload, {
          itemId: id,
          status,
          streaming: ev.streaming ?? (STREAMED.has(ev.type) && !TERMINAL_ITEM.has(status)),
          ...(ev.nativeId ? { nativeId: ev.nativeId } : {}),
          ...(parent ? { parentItemId: parent } : {}),
        });
        break;
      }
      case "item.append": {
        if (ev.kind === "tool_input") break; // live only
        const turn = turnNow();
        const it = turn && tx.item(itemIdFor(turn.turnId, ev.key));
        if (!it) break;
        it.payload = { ...it.payload, text: (it.payload.text ?? "") + ev.text };
        tx.putItem(it);
        break;
      }
      case "item.update": {
        // A background task can settle its row after its turn ended: the event then names that turn.
        const turnId = ev.turnId ?? turnNow()?.turnId;
        const it = turnId ? tx.item(itemIdFor(turnId, ev.key)) : undefined;
        if (!it) break;
        if (ev.payload) it.payload = { ...it.payload, ...ev.payload };
        if (ev.status) {
          it.status = ev.status;
          if (TERMINAL_ITEM.has(ev.status)) {
            it.completedAt = tx.now;
            it.streaming = false;
          }
        }
        if (ev.streaming !== undefined) it.streaming = ev.streaming;
        tx.putItem(it);
        break;
      }
      case "request": {
        const turn = turnNow();
        if (!turn) break;
        const requestId = requestIdFor(thread.threadId, ev.requestId);
        if (tx.request(requestId)) break;
        const item = addItem(
          tx,
          turn,
          REQUEST_ITEM[ev.kind],
          {
            requestId,
            ...(ev.payload.tool ? { tool: ev.payload.tool } : {}),
            ...(ev.payload.args !== undefined ? { input: ev.payload.args } : {}),
            ...(ev.payload.plan ? { text: ev.payload.plan } : {}),
            // A question keeps its questions on the item too, so it reads the same once its request is gone.
            ...(ev.payload.questions?.length ? { questions: ev.payload.questions } : {}),
          },
          { itemId: itemIdFor(turn.turnId, ev.itemKey ?? `req-${ev.requestId}`), status: "pending" },
        );
        const req: ThreadRequest = {
          requestId,
          threadId: thread.threadId,
          turnId: turn.turnId,
          itemId: item.itemId,
          kind: ev.kind,
          status: "pending",
          resumable: ev.resumable,
          createdAt: tx.now,
          payload: { ...ev.payload, providerRequestId: ev.requestId },
        };
        tx.putRequest(req);
        if (turn.status === "running" || turn.status === "starting") {
          turn.status = "waiting";
          tx.putTurn(turn);
        }
        refreshMelon(tx, thread);
        break;
      }
      case "request.resolved": {
        const r = tx.request(requestIdFor(thread.threadId, ev.requestId));
        if (!r || r.status !== "pending") break;
        r.status = "answered";
        r.resolvedAt = tx.now;
        r.payload = { ...r.payload, answeredBy: ev.by };
        tx.putRequest(r);
        resolveRequestItem(tx, r, "completed");
        resumeAfterRequest(tx, thread, r.turnId);
        break;
      }
      case "steer.delivered":
      case "steer.unread": {
        const turn = turnNow();
        const s = turn?.steers.find((x) => x.uuid === ev.promptUuid);
        if (!turn || !s || s.status !== "sent") break;
        if (ev.t === "steer.delivered") {
          s.status = "delivered";
        } else {
          s.status = "unread";
          const next = newTurn(tx, thread, { text: s.text, mode: "queue", origin: "user", status: "queued", at: "head", client: turn.client });
          s.requeuedAs = next.turnId;
          tx.putTurn(next);
        }
        tx.putTurn(turn);
        const it = tx.item(`${turn.turnId}:steer-${s.uuid}`);
        if (it) {
          it.payload = { ...it.payload, steer: { uuid: s.uuid, status: s.status } };
          tx.putItem(it);
        }
        break;
      }
      case "usage": {
        const u = ev.usage;
        const prev = thread.usage;
        const add = u.scope === "turn" && prev;
        thread.usage = {
          inputTokens: (add ? prev!.inputTokens : 0) + u.inputTokens,
          outputTokens: (add ? prev!.outputTokens : 0) + u.outputTokens,
          ...(u.cachedInputTokens !== undefined || prev?.cachedInputTokens !== undefined
            ? { cachedInputTokens: (add ? (prev!.cachedInputTokens ?? 0) : 0) + (u.cachedInputTokens ?? 0) }
            : {}),
          ...(u.reasoningTokens !== undefined ? { reasoningTokens: u.reasoningTokens } : prev?.reasoningTokens !== undefined ? { reasoningTokens: prev.reasoningTokens } : {}),
          ...(u.costUsd !== undefined ? { costUsd: u.costUsd } : prev?.costUsd !== undefined ? { costUsd: prev.costUsd } : {}),
          ...(u.scope ? { scope: u.scope } : {}),
        };
        if (ev.context) thread.context = ev.context;
        const turn = turnNow();
        if (turn) {
          turn.usage = { inputTokens: u.inputTokens, outputTokens: u.outputTokens, ...(u.costUsd !== undefined ? { costUsd: u.costUsd } : {}) };
          tx.putTurn(turn);
        }
        break;
      }
      case "meta": {
        if (ev.title) thread.title = ev.title;
        if (ev.model) thread.model = ev.model;
        if (ev.effort) thread.effort = ev.effort;
        if (ev.permissionMode) thread.permissionMode = ev.permissionMode;
        if (ev.slashCommands) thread.slashCommands = ev.slashCommands;
        break;
      }
      default:
        break; // live-only events and `exit` (the registry reports exits as runtime.state)
    }
  }
  recount(tx, thread);
  if (thread.availability.availability === "melon") refreshMelon(tx, thread);
  else if (thread.availability.availability === "idle" && activeTurn(tx, thread)) setAvailability(tx, thread, { availability: "melon", sub: "turn_running" });
}

export function resolveRequestItem(tx: Tx, r: ThreadRequest, status: Item["status"]): void {
  if (!r.itemId) return;
  const it = tx.item(r.itemId);
  if (!it) return;
  it.status = status;
  it.completedAt = tx.now;
  // A question's answers stay on its item (the conversation shows them once the request is settled).
  const answers = (r.payload.decision as { answers?: Record<string, string[]> } | undefined)?.answers;
  if (answers) it.payload = { ...it.payload, answers };
  tx.putItem(it);
}

/** The turn waited on a request: it runs again when no other request of it is pending. */
export function resumeAfterRequest(tx: Tx, thread: ThreadRow, turnId: string): void {
  const turn = tx.turn(turnId);
  if (!turn || turn.status !== "waiting") return;
  if (tx.requestsOf(thread.threadId, "pending").some((x) => x.turnId === turnId)) return;
  turn.status = "running";
  tx.putTurn(turn);
  refreshMelon(tx, thread);
}
