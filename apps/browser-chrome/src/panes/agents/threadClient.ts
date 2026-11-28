/**
 * The thread client (docs/AGENT-SESSIONS.md §11): a subscription folds a snapshot or a bounded replay, then live frames,
 * into one view state. Committed events (`agent.thread`) are deduped by `seq` and applied in order as full-entity
 * upserts. Live-only `item.append` frames (`agent.live`) grow an overlay on the item's text; a frame that starts past
 * the text we hold is a gap, so the item is marked for a refetch instead of showing text with a hole in it. A persisted
 * `item.upserted` replaces the overlay (T3: `ThreadStream.ts` resume, `ThreadLiveEventCoalescer.ts`).
 *
 * Pure: `reduceThread` is tested without React. `useThreadSubscription` (useThread.ts) wires it to the Core.
 */
import type {
  ThreadEvent,
  ThreadInfo,
  ThreadItem,
  ThreadLive,
  ThreadLiveFrame,
  ThreadReplay,
  ThreadRequest,
  ThreadTurn,
  ViewDraft,
  ViewSnapshot,
} from "./threadTypes.js";

export interface ThreadState {
  /** Highest committed seq applied. */
  seq: number;
  thread: ThreadInfo | null;
  turns: Record<string, ThreadTurn>;
  items: Record<string, ThreadItem>;
  requests: Record<string, ThreadRequest>;
  live: ThreadLive | null;
  /** Streamed text past the persisted item text, by item id. */
  appends: Record<string, { text: string; kind: string }>;
  /** Items whose stream had a gap: refetch them. */
  stale: string[];
  /** Live elapsed time per running tool item. */
  progress: Record<string, number>;
  /** Older history exists (§11.2): pass this to `agents.historyPage`. */
  historyCursor?: string | null;
  /** The shared composer draft: undefined = this Core doesn't share drafts; null = none. */
  draft?: ViewDraft | null;
  deleted?: boolean;
}

export const emptyThreadState = (): ThreadState => ({
  seq: 0,
  thread: null,
  turns: {},
  items: {},
  requests: {},
  live: null,
  appends: {},
  stale: [],
  progress: {},
});

/** A replay as the pane folds it (WP1's ThreadReplay; `live` may be absent from an older build). */
export type ViewReplay = Omit<ThreadReplay, "live"> & { live?: ThreadLive | null };

export type ThreadAction =
  | { kind: "subscribe"; result: ViewSnapshot | ViewReplay }
  | { kind: "event"; seq: number; event: ThreadEvent }
  | { kind: "live"; frame: ThreadLiveFrame }
  | { kind: "items"; items: ThreadItem[] }
  | { kind: "history"; turns: ThreadTurn[]; items: ThreadItem[]; requests?: ThreadRequest[]; cursor: string | null }
  | { kind: "draft"; draft: ViewDraft | null }
  /** A kept copy of the view (threadCache.ts), shown until the subscription brings it up to date. */
  | { kind: "restore"; state: ThreadState }
  /** Live events that arrived together, applied as one change (one render). */
  | { kind: "batch"; actions: ThreadAction[] };

const byId = <T, K extends keyof T>(list: T[] | undefined, key: K): Record<string, T> => {
  const out: Record<string, T> = {};
  for (const x of list ?? []) out[String(x[key])] = x;
  return out;
};

/** The full text an item shows now: its persisted text plus whatever streamed past it. */
export function itemText(state: Pick<ThreadState, "items" | "appends">, itemId: string): string {
  const it = state.items[itemId];
  return (it?.payload.text ?? "") + (state.appends[itemId]?.text ?? "");
}

function applySnapshot(s: ViewSnapshot): ThreadState {
  const turns = byId(s.turns, "turnId");
  for (const q of s.queue ?? []) turns[q.turnId] = q;
  return {
    ...emptyThreadState(),
    seq: s.seq,
    thread: s.thread,
    turns,
    items: byId(s.items, "itemId"),
    requests: byId(s.requests, "requestId"),
    live: s.live ?? null,
    historyCursor: s.historyCursor ?? null,
    ...(s.draft !== undefined ? { draft: s.draft } : {}),
  };
}

/**
 * A snapshot over a view that already holds this thread (the copy kept from last time, or a view resyncing): the
 * snapshot is the newest page; what the view held before it stays when it joins up with it (no turns missing between),
 * so a long conversation reopens with its earlier messages already there instead of only the newest page.
 */
const STALE_TURN = new Set(["starting", "running", "waiting", "interrupting"]);

export function mergeOlder(prev: ThreadState, next: ThreadState): ThreadState {
  if (!prev.seq || !prev.thread || prev.thread.threadId !== next.thread?.threadId) return next;
  const held = Object.values(prev.turns).filter((t) => t.status !== "queued" && !t.turnId.startsWith("opt:"));
  if (!held.length) return next;
  const fresh = Object.values(next.turns).filter((t) => t.status !== "queued");
  const freshOldest = fresh.length ? Math.min(...fresh.map((t) => t.ordinal)) : Number.POSITIVE_INFINITY;
  const heldNewest = Math.max(...held.map((t) => t.ordinal));
  // A gap between them (the copy is from long ago): the snapshot alone, its older history paged in as usual.
  if (fresh.length && heldNewest < freshOldest - 1) return next;
  const keepTurns = held.filter((t) => t.ordinal < freshOldest || (t.ordinal === freshOldest && !(t.turnId in next.turns)));
  const oldestFresh = fresh.find((t) => t.ordinal === freshOldest);
  const turns = { ...next.turns };
  // Older than the snapshot's turns, a held turn can't still run (one turn runs at a time, and it's in the snapshot):
  // one the view still shows as running missed its end (a copy kept from a dropped update) and is settled here, or it
  // would show "Working" for ever.
  for (const t of keepTurns) turns[t.turnId] ??= STALE_TURN.has(t.status) ? { ...t, status: "completed" } : t;
  const kept = new Set([...keepTurns.map((t) => t.turnId), ...(oldestFresh ? [oldestFresh.turnId] : [])]);
  const settledTurns = new Set(keepTurns.map((t) => t.turnId));
  const live = new Set(next.thread?.background?.tasks?.length ? Object.values(next.items).map((i) => i.itemId) : []);
  const items = { ...next.items };
  // The older turns' items, and the rest of the snapshot's oldest turn when it came in part. Their rows can't still run
  // either, background work aside while the thread says some still runs.
  for (const it of Object.values(prev.items)) {
    if (!kept.has(it.turnId) || it.itemId in items) continue;
    const stale = settledTurns.has(it.turnId) && (it.status === "running" || it.status === "pending" || it.streaming) &&
      !(it.payload.background && next.thread?.background?.tasks?.length) && !live.has(it.itemId);
    items[it.itemId] = stale ? { ...it, status: "completed", streaming: false } : it;
  }
  const requests = { ...prev.requests, ...next.requests };
  return { ...next, turns, items, requests, historyCursor: keepTurns.length ? prev.historyCursor : next.historyCursor };
}

/** The oldest turn the view holds (queued ones aside): history below it is paged, never pushed. */
export function oldestLoadedOrdinal(state: Pick<ThreadState, "turns">): number | null {
  let min: number | null = null;
  for (const t of Object.values(state.turns)) if (t.status !== "queued" && (min === null || t.ordinal < min)) min = t.ordinal;
  return min;
}

function upsertItem(state: ThreadState, item: ThreadItem): ThreadState {
  const appends = state.appends[item.itemId] ? { ...state.appends } : state.appends;
  if (appends !== state.appends) delete appends[item.itemId];
  const stale = state.stale.includes(item.itemId) ? state.stale.filter((x) => x !== item.itemId) : state.stale;
  const progress = item.status !== "running" && item.itemId in state.progress ? { ...state.progress } : state.progress;
  if (progress !== state.progress) delete progress[item.itemId];
  return { ...state, items: { ...state.items, [item.itemId]: item }, appends, stale, progress };
}

/** One committed event (§10.1), as a full-entity upsert. */
export function applyEvent(state: ThreadState, ev: ThreadEvent): ThreadState {
  switch (ev.type) {
    case "thread.upserted":
      // The whole thread as it is now (the Core sends all of it): a field it dropped (a resumed queue's `queuePaused`)
      // must go here too, which a merge would keep.
      return { ...state, thread: ev.thread.provider ? ev.thread : { ...state.thread, ...ev.thread } };
    case "turn.upserted": {
      // A turn older than the loaded window (an import writing history below it, a replay carrying it): it comes in
      // with its page instead, or the view would fill with the whole session.
      // A running turn is always kept: it is the one the pane is waiting on.
      const running = ["starting", "running", "waiting", "interrupting"].includes(ev.turn.status);
      if (!state.turns[ev.turn.turnId] && state.historyCursor && ev.turn.status !== "queued" && !running) {
        const oldest = oldestLoadedOrdinal(state);
        if (oldest !== null && ev.turn.ordinal < oldest) return state;
      }
      return { ...state, turns: { ...state.turns, [ev.turn.turnId]: ev.turn } };
    }
    case "item.upserted":
      return upsertItem(state, ev.item as ThreadItem);
    case "request.upserted":
      return { ...state, requests: { ...state.requests, [ev.request.requestId]: ev.request } };
    case "ownership.changed":
      return state.thread ? { ...state, thread: { ...state.thread, availability: ev.availability } } : state;
    case "thread.deleted":
      return { ...state, deleted: true };
    default:
      return state;
  }
}

/** A live-only frame (§10.3). */
export function applyLive(state: ThreadState, frame: ThreadLiveFrame): ThreadState {
  switch (frame.type) {
    case "thread.live":
      return { ...state, live: frame.live };
    case "tool.progress":
      return { ...state, progress: { ...state.progress, [frame.itemId]: frame.elapsedMs } };
    case "item.append": {
      const { itemId, from, text, kind } = frame;
      // Tool input streams into the item's own upserts; nothing to grow here.
      if (kind === "tool_input") return state;
      const markStale = (): ThreadState =>
        state.stale.includes(itemId) ? state : { ...state, stale: [...state.stale, itemId] };
      // An append for an item we haven't seen (its upsert is still on the way) may only start at 0.
      if (!state.items[itemId] && from !== 0) return markStale();
      const have = itemText(state, itemId);
      if (from > have.length) return markStale();
      // An overlap (a resent frame) only adds what's new.
      const fresh = text.slice(have.length - from);
      if (!fresh) return state;
      const prev = state.appends[itemId];
      return { ...state, appends: { ...state.appends, [itemId]: { text: (prev?.text ?? "") + fresh, kind } } };
    }
    default:
      return state;
  }
}

export function reduceThread(state: ThreadState, action: ThreadAction): ThreadState {
  switch (action.kind) {
    case "batch": {
      let next = state;
      for (const a of action.actions) next = reduceThread(next, a);
      return next;
    }
    case "subscribe": {
      const r = action.result;
      if (r.kind === "snapshot") return mergeOlder(state, applySnapshot(r));
      let next = state;
      for (const e of [...r.events].sort((a, b) => a.seq - b.seq)) {
        if (e.seq <= next.seq) continue;
        next = { ...applyEvent(next, e), seq: e.seq };
      }
      if (r.live !== undefined) next = { ...next, live: r.live };
      return next.seq < r.seq ? { ...next, seq: r.seq } : next;
    }
    case "event":
      // Already applied (a replay overlapped the live stream).
      if (action.seq <= state.seq) return state;
      return { ...applyEvent(state, action.event), seq: action.seq };
    case "live":
      return applyLive(state, action.frame);
    case "items": {
      let next = state;
      for (const it of action.items) next = upsertItem(next, it);
      return next;
    }
    case "history": {
      const turns = { ...state.turns };
      for (const t of action.turns) turns[t.turnId] ??= t;
      const items = { ...state.items };
      for (const it of action.items) items[it.itemId] ??= it;
      const requests = { ...state.requests };
      for (const r of action.requests ?? []) requests[r.requestId] ??= r;
      return { ...state, turns, items, requests, historyCursor: action.cursor };
    }
    case "restore":
      // Only over an empty view: whatever the Core already sent is newer.
      return state.seq ? state : action.state;
    case "draft":
      // Older revs (a late snapshot, a replayed event) never undo a newer draft.
      if (action.draft && state.draft && action.draft.rev < state.draft.rev) return state;
      return { ...state, draft: action.draft };
    default:
      return state;
  }
}

/** Turns in order; queued ones separately, by queue position (§12.2). */
export function orderedTurns(state: Pick<ThreadState, "turns">): { timeline: ThreadTurn[]; queue: ThreadTurn[] } {
  const all = Object.values(state.turns);
  const timeline = all
    .filter((t) => t.status !== "queued" && t.status !== "cancelled")
    .sort((a, b) => a.ordinal - b.ordinal);
  const queue = all
    .filter((t) => t.status === "queued")
    .sort((a, b) => (a.queuePos ?? a.ordinal) - (b.queuePos ?? b.ordinal));
  return { timeline, queue };
}

/** A turn's top-level items, in order, with the streamed overlay folded into their text. */
export function turnItems(state: Pick<ThreadState, "items" | "appends">, turnId: string): ThreadItem[] {
  const out: ThreadItem[] = [];
  for (const it of Object.values(state.items)) {
    if (it.turnId !== turnId || it.parentItemId || it.payload.superseded) continue;
    const extra = state.appends[it.itemId];
    out.push(
      extra ? { ...it, streaming: true, payload: { ...it.payload, text: (it.payload.text ?? "") + extra.text } } : it,
    );
  }
  return out.sort((a, b) => a.ordinal - b.ordinal);
}

/** A turn's top-level items that an earlier branch left behind (Claude `/rewind`: `superseded`, §9.3), in order. */
export function supersededItems(state: Pick<ThreadState, "items">, turnId: string): ThreadItem[] {
  return Object.values(state.items)
    .filter((it) => it.turnId === turnId && !it.parentItemId && it.payload.superseded)
    .sort((a, b) => a.ordinal - b.ordinal);
}

/** A subagent's children (§10.2 `parentItemId`). */
export function childItems(state: Pick<ThreadState, "items">, parentId: string): ThreadItem[] {
  return Object.values(state.items)
    .filter((it) => it.parentItemId === parentId)
    .sort((a, b) => a.ordinal - b.ordinal);
}

/** True when the Core doesn't know the method: an older Core, so the pane stays on the legacy event log. */
export const isUnknownMethod = (e: unknown): boolean =>
  /no handler for method|unknown method|not found: agents\./i.test(String((e as Error)?.message ?? e));
