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
import type { DraftStore } from "./drafts.js";

/** T3 ThreadStream: THREAD_RESUME_MAX_REPLAY_EVENTS / _ENCODED_BYTES. */
export const MAX_REPLAY_EVENTS = 128;
export const MAX_REPLAY_BYTES = 1_048_576;
/** T3 threadHistoryPaging: maxUserTurns. */
export const PAGE_TURNS = 10;
/**
 * A snapshot carries the newest turns up to these bounds, a history page up to the larger ones (and `maxTurns`): a
 * long thread opens with its last few turns, whatever their size, and the rest pages in as the user scrolls up.
 */
export const SNAPSHOT_LIMITS = { turns: PAGE_TURNS, items: 150, bytes: 256 * 1024 } as const;
export const PAGE_LIMITS = { items: 200, bytes: 512 * 1024 } as const;

interface Limits {
  turns: number;
  items: number;
  bytes: number;
}

/** A client's smaller first snapshot, never above the defaults (whole numbers ≥ 1). */
export function snapshotLimits(first?: Partial<Limits>): Limits {
  const pick = (v: unknown, max: number): number =>
    typeof v === "number" && Number.isFinite(v) ? Math.max(1, Math.min(max, Math.floor(v))) : max;
  return { turns: pick(first?.turns, SNAPSHOT_LIMITS.turns), items: pick(first?.items, SNAPSHOT_LIMITS.items), bytes: pick(first?.bytes, SNAPSHOT_LIMITS.bytes) };
}

/** Where a page starts: before a turn, or inside one (its items below `below`, then the turns before it). */
type Before = { kind: "turn"; ordinal: number } | { kind: "partial"; turn: Turn; below: number } | null;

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
    private drafts?: DraftStore,
  ) {}

  /**
   * Committed events → `agent.thread` frames (and shell summaries for thread changes). `quiet`: only thread upserts go
   * out (an import writing older history below what clients show); `resync`: the same, then subscribers start over.
   */
  /** The Space each thread's last shell summary named (to tell the Space a thread left). */
  private shellSpace = new Map<string, string>();

  publish(events: ThreadEvent[], mode: "none" | "quiet" | "resync" = "none"): void {
    const summaries = new Set<string>();
    const threads = new Set<string>();
    for (const ev of events) {
      threads.add(ev.threadId);
      if (mode !== "none" && ev.type !== "thread.upserted") continue;
      this.bus.emit("agent.thread", { threadId: ev.threadId, seq: ev.seq, event: ev });
      if (ev.type === "thread.upserted" || ev.type === "ownership.changed" || ev.type === "request.upserted") summaries.add(ev.threadId);
    }
    if (mode === "resync") for (const id of threads) this.bus.emit("agent.resync", { threadId: id, reason: "resync_required" });
    for (const id of summaries) {
      const t = this.store.getThread(id);
      if (!t) continue;
      // A thread moved to another Space: the Space it left hears so too (its list and badge drop it).
      const before = this.shellSpace.get(id);
      this.shellSpace.set(id, t.spaceId);
      const movedFrom = before && before !== t.spaceId ? before : undefined;
      this.bus.emit("agent.shell", { summary: this.summary(t), ...(movedFrom ? { movedFrom } : {}) });
    }
  }

  live(threadId: string, frame: ThreadLiveFrame): void {
    this.bus.emit("agent.live", { threadId, frame });
  }

  /** `first` makes a snapshot smaller than the default (a phone opens with the turns it shows; the rest pages in). */
  subscribe(threadId: string, afterSeq?: number, first?: Partial<Limits>): ThreadSubscribeResult {
    const t = this.store.getThread(threadId);
    if (!t || t.deletedAt) throw new RpcError("not_found", "That session is no longer available.");
    if (afterSeq !== undefined && afterSeq >= 0) {
      const r = this.replay(t, afterSeq);
      if (r) return r;
    }
    return this.snapshot(t, first);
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

  snapshot(t: ThreadRow, first?: Partial<Limits>): ThreadSnapshot {
    const page = this.page(t.threadId, null, snapshotLimits(first), true);
    return {
      kind: "snapshot",
      seq: t.lastSeq,
      thread: publicThread(t),
      turns: page.turns,
      items: page.items,
      requests: page.requests,
      live: this.liveSource.live(t.threadId),
      queue: this.queue(t.threadId),
      historyCursor: page.cursor,
      draft: this.drafts?.get(t.threadId) ?? null,
    };
  }

  history(threadId: string, before: string | undefined, maxTurns = PAGE_TURNS): ThreadHistoryPage {
    if (!this.store.hasThread(threadId)) throw new RpcError("not_found", "That session is no longer available.");
    const n = Math.max(1, Math.min(50, Math.floor(Number.isFinite(maxTurns) ? maxTurns : PAGE_TURNS)));
    return this.page(threadId, this.parseCursor(threadId, before), { turns: n, ...PAGE_LIMITS }, false);
  }

  /**
   * Cursors: `t<turnId>` = the turns before that turn; `t<turnId>~<n>` = that turn's items with ordinal < n, then the
   * turns before it (a turn too big for one page); `o<ordinal>` = the turns below an ordinal (older clients). Turn ids
   * survive an import renumbering the turns; ordinals don't.
   */
  private parseCursor(threadId: string, before: string | undefined): Before {
    if (!before) return null;
    const o = /^o(\d+)$/.exec(before);
    if (o) return { kind: "turn", ordinal: Number(o[1]) };
    const m = /^t([^~]+)(?:~(\d+))?$/.exec(before);
    const turn = m ? this.store.getTurn(m[1]!) : undefined;
    if (!m || !turn || turn.threadId !== threadId) throw new RpcError("invalid_params", "Bad history cursor.");
    return m[2] !== undefined ? { kind: "partial", turn, below: Number(m[2]) } : { kind: "turn", ordinal: turn.ordinal };
  }

  /** The newest history before `before` within `lim`: whole turns, or the newest part of one too big for a page. */
  private page(threadId: string, before: Before, lim: Limits, withPending: boolean): ThreadHistoryPage {
    const turns: Turn[] = [];
    const items: Item[] = [];
    let bytes = 0;
    let cursor: string | null = null;
    let below: number | undefined;
    /** Take a turn's newest items that fit; true when that was all of them. */
    const takeTail = (turn: Turn, beforeItem: number | undefined): boolean => {
      const tail = this.store.itemsTail(threadId, turn.turnId, beforeItem, Math.max(1, lim.items - items.length), Math.max(1, lim.bytes - bytes));
      turns.push(turn);
      items.push(...tail);
      for (const i of tail) bytes += JSON.stringify(i.payload).length;
      const lowest = tail.length ? Math.min(...tail.map((i) => i.ordinal)) : 0;
      const rest = tail.length ? this.store.itemStats(threadId, turn.turnId, lowest).n : 0;
      if (!rest) return true;
      // The prompt shows with the part that is here; the rest of the turn is the next page.
      const user = this.store.userItem(threadId, turn.turnId);
      if (user && user.ordinal < lowest) items.push(user);
      cursor = `t${turn.turnId}~${lowest}`;
      return false;
    };
    if (before?.kind === "partial") {
      if (!takeTail(before.turn, before.below)) return this.finish(threadId, turns, items, cursor, withPending);
      below = before.turn.ordinal;
    } else if (before?.kind === "turn") below = before.ordinal;
    while (turns.length < lim.turns) {
      const next = this.store.turnPage(threadId, 1, below)[0];
      if (!next) return this.finish(threadId, turns, items, null, withPending);
      const st = this.store.itemStats(threadId, next.turnId);
      if (items.length + st.n <= lim.items && bytes + st.bytes <= lim.bytes) {
        turns.push(next);
        items.push(...this.store.itemsOfTurns(threadId, [next.turnId]));
        bytes += st.bytes;
        below = next.ordinal;
        continue;
      }
      // Nothing to show on this page yet (no turns, or only empty ones, as cancelled follow-ups): the newest part of
      // this turn. Otherwise it starts the next page.
      if (!items.length && !takeTail(next, undefined)) return this.finish(threadId, turns, items, cursor, withPending);
      if (turns.length && turns[turns.length - 1] !== next) break;
      below = next.ordinal;
    }
    const oldest = turns.reduce<Turn | undefined>((a, x) => (!a || x.ordinal < a.ordinal ? x : a), undefined);
    const more = below !== undefined && this.store.turnPage(threadId, 1, below).length > 0;
    return this.finish(threadId, turns, items, more && oldest ? `t${oldest.turnId}` : null, withPending);
  }

  private finish(threadId: string, turns: Turn[], items: Item[], cursor: string | null, withPending: boolean): ThreadHistoryPage {
    const sorted = [...turns].sort((a, b) => a.ordinal - b.ordinal);
    const ids = sorted.map((x) => x.turnId);
    return {
      turns: sorted,
      items: sortItems(this.withLive(threadId, dedupe(items)), sorted),
      requests: this.store.requestsOfTurns(threadId, ids, withPending),
      cursor,
    };
  }

  queue(threadId: string): Turn[] {
    return this.store.turnsWhere(threadId, ["queued"]).sort((a, b) => (a.queuePos ?? a.ordinal) - (b.queuePos ?? b.ordinal) || a.ordinal - b.ordinal);
  }

  /** Streaming items carry the text accumulated so far (the live overlay). Also used by `agents.items`: a stale item
   *  fetched without it came back with only its last saved text, behind the stream, and stayed stale. */
  withLive(threadId: string, items: Item[]): Item[] {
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
      // Background work still running after the turn: the badge keeps its spinner ("Waiting on N background tasks").
      ...(t.background?.tasks.length ? { background: t.background.tasks.length } : {}),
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

function dedupe(items: Item[]): Item[] {
  const seen = new Set<string>();
  return items.filter((i) => (seen.has(i.itemId) ? false : (seen.add(i.itemId), true)));
}
