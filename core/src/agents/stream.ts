/**
 * Client streaming (docs/AGENT-SESSIONS.md §11): snapshots, bounded replays and live frames per thread, the shell
 * stream of thread summaries, and history paging. Snapshots read projections, never the event log.
 */
import type {
  Item,
  ThreadEvent,
  ThreadHistoryPage,
  ThreadLive,
  ThreadLiveFrame,
  ThreadReplay,
  ThreadSnapshot,
  ThreadSubscribeResult,
  ThreadSummary,
  Turn,
} from "@melon/types";
import { RpcError } from "@melon/rpc-protocol";
import type { EventBus } from "../bus.js";
import { publicThread, type ThreadRow } from "./model.js";
import type { ThreadStore } from "./store.js";

/** T3 ThreadStream: THREAD_RESUME_MAX_REPLAY_EVENTS / _ENCODED_BYTES. */
export const MAX_REPLAY_EVENTS = 128;
export const MAX_REPLAY_BYTES = 1_048_576;
/** T3 threadHistoryPaging: maxUserTurns. */
export const PAGE_TURNS = 10;

export interface LiveSource {
  live(threadId: string): ThreadLive | null;
  /** Text streamed into items that isn't persisted yet: itemId → full text so far. */
  accumulated(threadId: string): Map<string, string>;
}

export class ThreadStreamHub {
  constructor(
    private bus: EventBus,
    private store: ThreadStore,
    private liveSource: LiveSource,
  ) {}

  /** Committed events → `agent.thread` frames (and shell summaries for thread changes). */
  publish(events: ThreadEvent[]): void {
    const summaries = new Set<string>();
    for (const ev of events) {
      this.bus.emit("agent.thread", { threadId: ev.threadId, seq: ev.seq, event: ev });
      if (ev.type === "thread.upserted" || ev.type === "ownership.changed" || ev.type === "request.upserted") summaries.add(ev.threadId);
    }
    for (const id of summaries) {
      const t = this.store.getThread(id);
      if (t) this.bus.emit("agent.shell", { summary: this.summary(t) });
    }
  }

  live(threadId: string, frame: ThreadLiveFrame): void {
    this.bus.emit("agent.live", { threadId, frame });
  }

  subscribe(threadId: string, afterSeq?: number): ThreadSubscribeResult {
    const t = this.store.getThread(threadId);
    if (!t || t.deletedAt) throw new RpcError("not_found", "That session is no longer available.");
    if (afterSeq !== undefined && afterSeq >= 0) {
      const r = this.replay(t, afterSeq);
      if (r) return r;
    }
    return this.snapshot(t);
  }

  /** A replay when the gap is small and still in the log; null → send a snapshot instead. */
  replay(t: ThreadRow, afterSeq: number): ThreadReplay | null {
    if (afterSeq > t.lastSeq) return null; // a seq from another store (reset, another Core)
    if ((t.internal?.prunedThrough ?? 0) > afterSeq) return null;
    const events = this.store.eventsAfter(t.threadId, afterSeq, MAX_REPLAY_EVENTS + 1);
    if (events.length > MAX_REPLAY_EVENTS) return null;
    let bytes = 0;
    for (const e of events) {
      bytes += Buffer.byteLength(JSON.stringify(e));
      if (bytes > MAX_REPLAY_BYTES) return null;
    }
    return { kind: "replay", events, seq: events.length ? events[events.length - 1]!.seq : afterSeq, live: this.liveSource.live(t.threadId) };
  }

  snapshot(t: ThreadRow): ThreadSnapshot {
    const turns = this.store.turnPage(t.threadId, PAGE_TURNS);
    const items = this.withLive(t.threadId, this.store.itemsOfTurns(t.threadId, turns.map((x) => x.turnId)));
    const queue = this.queue(t.threadId);
    const first = turns[0];
    return {
      kind: "snapshot",
      seq: t.lastSeq,
      thread: publicThread(t),
      turns,
      items: sortItems(items, turns),
      requests: this.store.requestsOfTurns(t.threadId, turns.map((x) => x.turnId)),
      live: this.liveSource.live(t.threadId),
      queue,
      historyCursor: first && this.store.turnPage(t.threadId, 1, first.ordinal).length ? `o${first.ordinal}` : null,
    };
  }

  history(threadId: string, before: string | undefined, maxTurns = PAGE_TURNS): ThreadHistoryPage {
    if (!this.store.hasThread(threadId)) throw new RpcError("not_found", "That session is no longer available.");
    const m = before ? /^o(\d+)$/.exec(before) : null;
    if (before && !m) throw new RpcError("invalid_params", "Bad history cursor.");
    const n = Math.max(1, Math.min(50, Math.floor(maxTurns)));
    const turns = this.store.turnPage(threadId, n, m ? Number(m[1]) : undefined);
    const first = turns[0];
    const more = !!first && this.store.turnPage(threadId, 1, first.ordinal).length > 0;
    const ids = turns.map((x) => x.turnId);
    return {
      turns,
      items: sortItems(this.withLive(threadId, this.store.itemsOfTurns(threadId, ids)), turns),
      requests: this.store.requestsOf(threadId).filter((r) => ids.includes(r.turnId)),
      cursor: more ? `o${first!.ordinal}` : null,
    };
  }

  queue(threadId: string): Turn[] {
    return this.store.turnsWhere(threadId, ["queued"]).sort((a, b) => (a.queuePos ?? a.ordinal) - (b.queuePos ?? b.ordinal) || a.ordinal - b.ordinal);
  }

  /** Streaming items carry the text accumulated so far (the live overlay). */
  private withLive(threadId: string, items: Item[]): Item[] {
    const acc = this.liveSource.accumulated(threadId);
    if (!acc.size) return items;
    return items.map((i) => {
      const text = acc.get(i.itemId);
      return text !== undefined && text.length > (i.payload.text?.length ?? 0) ? { ...i, payload: { ...i.payload, text } } : i;
    });
  }

  summary(t: ThreadRow): ThreadSummary {
    const live = this.liveSource.live(t.threadId);
    const seen = t.internal?.seenSeq ?? 0;
    return {
      threadId: t.threadId,
      spaceId: t.spaceId,
      provider: t.provider,
      title: t.title,
      availability: t.availability,
      ...(live ? { phase: live.phase } : {}),
      needsYou: t.counts.pendingRequests > 0,
      unseen: !t.activeTurnId && !!t.lastTurnStatus && t.lastSeq > seen && seen > 0,
      ...(t.activeTurnId ? { activeTurnId: t.activeTurnId } : {}),
      ...(t.turnStartedAt ? { turnStartedAt: t.turnStartedAt } : {}),
      queued: t.counts.queued,
      ...(t.lastTurnStatus ? { lastTurnStatus: t.lastTurnStatus } : {}),
      updatedAt: t.updatedAt,
    };
  }

  summaries(spaceId?: string): ThreadSummary[] {
    return this.store
      .listThreads(spaceId)
      .filter((t) => !t.archivedAt)
      .map((t) => this.summary(t));
  }
}

function sortItems(items: Item[], turns: Turn[]): Item[] {
  const ord = new Map(turns.map((t) => [t.turnId, t.ordinal]));
  return items.sort((a, b) => (ord.get(a.turnId) ?? 0) - (ord.get(b.turnId) ?? 0) || a.ordinal - b.ordinal);
}
