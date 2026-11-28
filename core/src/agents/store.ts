/**
 * ThreadStore (docs/AGENT-SESSIONS.md §5): projections, the event log, command receipts and the effect outbox in the
 * Core's SQLite (`ag_*` tables, schema v6). Every write goes through a `Tx`: entity puts are buffered, then written in
 * ONE `BEGIN IMMEDIATE … COMMIT` together with one full-entity `*.upserted` event per changed entity, the effects and
 * the receipt. A throw anywhere rolls all of it back. Reads inside a Tx see its own buffered writes.
 *
 * A Core without a durable DB uses SQLite in memory (same interface, same code).
 */
import { randomUUID } from "node:crypto";
import type {
  Item,
  NativeRef,
  ThreadEvent,
  ThreadEventBody,
  ThreadRequest,
  Turn,
  TurnStatus,
} from "@melon/types";
import { AGENT_THREADS_SCHEMA, openSqlite, type Db } from "../remote/db.js";
import { type EffectRow, type EffectType, type NativeCursor, PROCESS_BOUND, publicThread, type ThreadRow } from "./model.js";

export interface ReceiptRow {
  commandId: string;
  threadId?: string;
  type: string;
  client: string;
  acceptedAt: number;
  resultSeq?: number;
  status: "accepted" | "rejected";
  result?: unknown;
  error?: { code: string; message: string; details?: Record<string, unknown> };
}

export type CommittedEvent = ThreadEvent;

type Dirty =
  | { kind: "thread"; v: ThreadRow }
  | { kind: "turn"; v: Turn }
  | { kind: "item"; v: Item }
  | { kind: "request"; v: ThreadRequest }
  | { kind: "ref"; v: NativeRef; cursor?: NativeCursor | null; remove?: boolean };

const j = <T>(s: string | null | undefined): T | undefined => (s ? (JSON.parse(s) as T) : undefined);

export class ThreadStore {
  readonly db: Db;
  readonly durable: boolean;
  /** Test hook: throw after this many row writes inside the next commit (atomicity tests). */
  failAfterWrites: number | null = null;

  constructor(db: Db | null) {
    if (db) {
      this.db = db;
      this.durable = true;
    } else {
      this.db = openSqlite(":memory:");
      this.db.exec(AGENT_THREADS_SCHEMA);
      this.durable = false;
    }
  }

  // ── reads (outside a transaction) ───────────────────────────────────────────────────────────────────────────────
  getThread(id: string): ThreadRow | undefined {
    const r = this.db.prepare("SELECT payload_json FROM ag_threads WHERE thread_id=?").get(id) as { payload_json: string } | undefined;
    if (!r) return undefined;
    const t = JSON.parse(r.payload_json) as ThreadRow;
    t.lastSeq = this.lastSeq(id);
    return t;
  }
  lastSeq(threadId: string): number {
    const r = this.db.prepare("SELECT last_seq FROM ag_threads WHERE thread_id=?").get(threadId) as { last_seq: number } | undefined;
    return r?.last_seq ?? 0;
  }
  listThreads(spaceId?: string, includeDeleted = false): ThreadRow[] {
    const rows = (
      spaceId
        ? this.db.prepare("SELECT payload_json, last_seq FROM ag_threads WHERE space_id=? ORDER BY created_at").all(spaceId)
        : this.db.prepare("SELECT payload_json, last_seq FROM ag_threads ORDER BY created_at").all()
    ) as { payload_json: string; last_seq: number }[];
    return rows
      .map((r) => ({ ...(JSON.parse(r.payload_json) as ThreadRow), lastSeq: r.last_seq }))
      .filter((t) => includeDeleted || !t.deletedAt);
  }
  hasThread(id: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM ag_threads WHERE thread_id=?").get(id);
  }
  threadSpace(id: string): string | undefined {
    return (this.db.prepare("SELECT space_id FROM ag_threads WHERE thread_id=?").get(id) as { space_id: string } | undefined)?.space_id;
  }
  getTurn(id: string): Turn | undefined {
    return j<Turn>((this.db.prepare("SELECT payload_json FROM ag_turns WHERE turn_id=?").get(id) as { payload_json: string } | undefined)?.payload_json);
  }
  turnsWhere(threadId: string, statuses?: readonly TurnStatus[]): Turn[] {
    const rows = statuses
      ? this.db
          .prepare(`SELECT payload_json FROM ag_turns WHERE thread_id=? AND status IN (${statuses.map(() => "?").join(",")}) ORDER BY ordinal`)
          .all(threadId, ...statuses)
      : this.db.prepare("SELECT payload_json FROM ag_turns WHERE thread_id=? ORDER BY ordinal").all(threadId);
    return (rows as { payload_json: string }[]).map((r) => JSON.parse(r.payload_json) as Turn);
  }
  /** The newest `limit` non-queued turns with an ordinal below `beforeOrdinal`, oldest first. */
  turnPage(threadId: string, limit: number, beforeOrdinal?: number): Turn[] {
    const rows = this.db
      .prepare(
        "SELECT payload_json FROM ag_turns WHERE thread_id=? AND status<>'queued' AND ordinal<? ORDER BY ordinal DESC LIMIT ?",
      )
      .all(threadId, beforeOrdinal ?? Number.MAX_SAFE_INTEGER, limit) as { payload_json: string }[];
    return rows.map((r) => JSON.parse(r.payload_json) as Turn).reverse();
  }
  lastTurn(threadId: string): Turn | undefined {
    return j<Turn>(
      (this.db.prepare("SELECT payload_json FROM ag_turns WHERE thread_id=? AND status<>'queued' ORDER BY ordinal DESC LIMIT 1").get(threadId) as
        | { payload_json: string }
        | undefined)?.payload_json,
    );
  }
  countTurns(threadId: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM ag_turns WHERE thread_id=? AND status<>'queued'").get(threadId) as { n: number }).n;
  }
  getItem(id: string): Item | undefined {
    return j<Item>((this.db.prepare("SELECT payload_json FROM ag_items WHERE item_id=?").get(id) as { payload_json: string } | undefined)?.payload_json);
  }
  itemsOfTurns(threadId: string, turnIds: string[]): Item[] {
    if (!turnIds.length) return [];
    const out: Item[] = [];
    // Chunked: SQLite caps bound parameters.
    for (let i = 0; i < turnIds.length; i += 200) {
      const ids = turnIds.slice(i, i + 200);
      const rows = this.db
        .prepare(`SELECT payload_json FROM ag_items WHERE thread_id=? AND turn_id IN (${ids.map(() => "?").join(",")}) ORDER BY turn_id, ordinal`)
        .all(threadId, ...ids) as { payload_json: string }[];
      for (const r of rows) out.push(JSON.parse(r.payload_json) as Item);
    }
    return out;
  }
  /** How many items a turn has (below `beforeOrdinal`), and their stored size: what a history page would carry. */
  itemStats(threadId: string, turnId: string, beforeOrdinal?: number): { n: number; bytes: number } {
    const r = this.db
      .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(payload_json)),0) AS b FROM ag_items WHERE thread_id=? AND turn_id=? AND ordinal<?")
      .get(threadId, turnId, beforeOrdinal ?? Number.MAX_SAFE_INTEGER) as { n: number; b: number };
    return { n: r.n, bytes: r.b };
  }
  /**
   * A turn's newest items (below `beforeOrdinal`), newest first, until `maxItems` or `maxBytes` (at least one): the
   * part of a turn too big for one page.
   */
  itemsTail(threadId: string, turnId: string, beforeOrdinal: number | undefined, maxItems: number, maxBytes: number): Item[] {
    const list = this.db
      .prepare("SELECT payload_json FROM ag_items WHERE thread_id=? AND turn_id=? AND ordinal<? ORDER BY ordinal DESC LIMIT ?")
      .all(threadId, turnId, beforeOrdinal ?? Number.MAX_SAFE_INTEGER, Math.max(1, maxItems)) as { payload_json: string }[];
    const out: Item[] = [];
    let bytes = 0;
    for (const r of list) {
      if (out.length && bytes + r.payload_json.length > maxBytes) break;
      bytes += r.payload_json.length;
      out.push(JSON.parse(r.payload_json) as Item);
    }
    return out;
  }
  /** A turn's own user message (the prompt row), when it has one. */
  userItem(threadId: string, turnId: string): Item | undefined {
    return j<Item>(
      (this.db.prepare("SELECT payload_json FROM ag_items WHERE thread_id=? AND turn_id=? AND type='user_message' AND parent_item_id IS NULL ORDER BY ordinal LIMIT 1").get(threadId, turnId) as
        | { payload_json: string }
        | undefined)?.payload_json,
    );
  }
  getRequest(id: string): ThreadRequest | undefined {
    return j<ThreadRequest>(
      (this.db.prepare("SELECT payload_json FROM ag_requests WHERE request_id=?").get(id) as { payload_json: string } | undefined)?.payload_json,
    );
  }
  requestsOf(threadId: string, status?: ThreadRequest["status"]): ThreadRequest[] {
    const rows = (
      status
        ? this.db.prepare("SELECT payload_json FROM ag_requests WHERE thread_id=? AND status=? ORDER BY created_at").all(threadId, status)
        : this.db.prepare("SELECT payload_json FROM ag_requests WHERE thread_id=? ORDER BY created_at").all(threadId)
    ) as { payload_json: string }[];
    return rows.map((r) => JSON.parse(r.payload_json) as ThreadRequest);
  }
  /** The requests of these turns, and every pending one. */
  requestsOfTurns(threadId: string, turnIds: string[], withPending = true): ThreadRequest[] {
    if (!turnIds.length && !withPending) return [];
    const out = new Map<string, ThreadRequest>();
    if (withPending) for (const r of this.requestsOf(threadId, "pending")) out.set(r.requestId, r);
    for (let i = 0; i < turnIds.length; i += 200) {
      const ids = turnIds.slice(i, i + 200);
      const rows = this.db
        .prepare(`SELECT payload_json FROM ag_requests WHERE thread_id=? AND turn_id IN (${ids.map(() => "?").join(",")}) ORDER BY created_at`)
        .all(threadId, ...ids) as { payload_json: string }[];
      for (const r of rows) {
        const req = JSON.parse(r.payload_json) as ThreadRequest;
        out.set(req.requestId, req);
      }
    }
    return [...out.values()].sort((a, b) => a.createdAt - b.createdAt);
  }
  getRef(threadId: string): NativeRef | undefined {
    const r = this.db.prepare("SELECT * FROM ag_native_refs WHERE thread_id=?").get(threadId) as Record<string, unknown> | undefined;
    return r ? rowToRef(r) : undefined;
  }
  getCursor(threadId: string): NativeCursor | undefined {
    return j<NativeCursor>((this.db.prepare("SELECT cursor_json FROM ag_native_refs WHERE thread_id=?").get(threadId) as { cursor_json: string | null } | undefined)?.cursor_json);
  }
  refByNative(host: string, provider: string, nativeId: string): NativeRef | undefined {
    const r = this.db.prepare("SELECT * FROM ag_native_refs WHERE host=? AND provider=? AND native_id=?").get(host, provider, nativeId) as
      | Record<string, unknown>
      | undefined;
    return r ? rowToRef(r) : undefined;
  }
  listRefs(): NativeRef[] {
    return (this.db.prepare("SELECT * FROM ag_native_refs").all() as Record<string, unknown>[]).map(rowToRef);
  }

  /** Events of one thread after `afterSeq`, at most `limit` (the caller asks one more than it can use). */
  eventsAfter(threadId: string, afterSeq: number, limit: number): ThreadEvent[] {
    const rows = this.db
      .prepare("SELECT seq,event_id,command_id,thread_id,turn_id,type,at,payload_json FROM ag_events WHERE thread_id=? AND seq>? ORDER BY seq LIMIT ?")
      .all(threadId, afterSeq, limit) as EventRowRaw[];
    return rows.map(rowToEvent);
  }
  eventCount(threadId?: string): number {
    return (
      (threadId
        ? this.db.prepare("SELECT COUNT(*) AS n FROM ag_events WHERE thread_id=?").get(threadId)
        : this.db.prepare("SELECT COUNT(*) AS n FROM ag_events").get()) as { n: number }
    ).n;
  }

  getReceipt(commandId: string): ReceiptRow | undefined {
    const r = this.db.prepare("SELECT * FROM ag_command_receipts WHERE command_id=?").get(commandId) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return {
      commandId: r.command_id as string,
      threadId: (r.thread_id as string | null) ?? undefined,
      type: r.type as string,
      client: r.client as string,
      acceptedAt: r.accepted_at as number,
      resultSeq: (r.result_seq as number | null) ?? undefined,
      status: r.status as ReceiptRow["status"],
      result: j(r.result_json as string | null),
      error: j(r.error as string | null),
    };
  }
  /** A rejected command's receipt, written on its own (the command's transaction rolled back). */
  putRejectedReceipt(r: Omit<ReceiptRow, "status" | "result" | "resultSeq">): void {
    this.db
      .prepare(
        "INSERT INTO ag_command_receipts(command_id,thread_id,type,client,accepted_at,status,error) VALUES(?,?,?,?,?,'rejected',?) ON CONFLICT(command_id) DO NOTHING",
      )
      .run(r.commandId, r.threadId ?? null, r.type, r.client, r.acceptedAt, JSON.stringify(r.error ?? null));
  }

  // ── effects ─────────────────────────────────────────────────────────────────────────────────────────────────────
  getEffect(id: string): EffectRow | undefined {
    const r = this.db.prepare("SELECT * FROM ag_effects WHERE effect_id=?").get(id) as Record<string, unknown> | undefined;
    return r ? rowToEffect(r) : undefined;
  }
  effectsWhere(status: EffectRow["status"][], threadId?: string): EffectRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM ag_effects WHERE status IN (${status.map(() => "?").join(",")})${threadId ? " AND thread_id=?" : ""} ORDER BY created_at, rowid`,
      )
      .all(...status, ...(threadId ? [threadId] : [])) as Record<string, unknown>[];
    return rows.map(rowToEffect);
  }
  /** Claim runnable effects: pending and due, at most one running per thread (T3 EffectWorker). */
  claimEffects(owner: string, now: number, leaseMs: number, max = 16): EffectRow[] {
    return this.db.transaction(() => {
      const busy = new Set(
        (this.db.prepare("SELECT DISTINCT thread_id FROM ag_effects WHERE status='running' AND lease_expires_at>?").all(now) as { thread_id: string }[]).map(
          (r) => r.thread_id,
        ),
      );
      // A lease that ran out (its worker died) is pending again.
      this.db.prepare("UPDATE ag_effects SET status='pending', lease_owner=NULL, lease_expires_at=NULL WHERE status='running' AND lease_expires_at<=?").run(now);
      const rows = this.db
        .prepare("SELECT * FROM ag_effects WHERE status='pending' AND available_at<=? ORDER BY created_at, rowid LIMIT 200")
        .all(now) as Record<string, unknown>[];
      const out: EffectRow[] = [];
      for (const r of rows) {
        const e = rowToEffect(r);
        if (busy.has(e.threadId)) continue;
        busy.add(e.threadId);
        this.db
          .prepare("UPDATE ag_effects SET status='running', lease_owner=?, lease_expires_at=?, attempts=attempts+1, updated_at=? WHERE effect_id=?")
          .run(owner, now + leaseMs, now, e.effectId);
        out.push({ ...e, status: "running", attempts: e.attempts + 1 });
        if (out.length >= max) break;
      }
      return out;
    })();
  }
  finishEffect(id: string, status: "succeeded" | "failed" | "pending", error?: string, availableAt?: number): void {
    this.db
      .prepare(
        "UPDATE ag_effects SET status=?, lease_owner=NULL, lease_expires_at=NULL, last_error=?, updated_at=?, available_at=COALESCE(?, available_at) WHERE effect_id=?",
      )
      .run(status, error ?? null, Date.now(), availableAt ?? null, id);
  }
  extendLease(id: string, until: number): void {
    this.db.prepare("UPDATE ag_effects SET lease_expires_at=? WHERE effect_id=? AND status='running'").run(until, id);
  }

  // ── provider sessions / checkpoints ─────────────────────────────────────────────────────────────────────────────
  putProviderSession(s: { sessionId: string; threadId: string; provider: string; pid?: number; status: string; startedAt: number; exitedAt?: number; payload?: unknown }): void {
    this.db
      .prepare(
        `INSERT INTO ag_provider_sessions(session_id,thread_id,provider,pid,status,started_at,exited_at,payload_json) VALUES(?,?,?,?,?,?,?,?)
         ON CONFLICT(session_id) DO UPDATE SET pid=COALESCE(excluded.pid,pid), status=excluded.status, exited_at=excluded.exited_at, payload_json=excluded.payload_json`,
      )
      .run(s.sessionId, s.threadId, s.provider, s.pid ?? null, s.status, s.startedAt, s.exitedAt ?? null, JSON.stringify(s.payload ?? {}));
  }
  liveProviderSessions(): { sessionId: string; threadId: string; pid?: number; status: string }[] {
    return (this.db.prepare("SELECT session_id,thread_id,pid,status FROM ag_provider_sessions WHERE status<>'exited'").all() as {
      session_id: string;
      thread_id: string;
      pid: number | null;
      status: string;
    }[]).map((r) => ({ sessionId: r.session_id, threadId: r.thread_id, pid: r.pid ?? undefined, status: r.status }));
  }
  putCheckpoint(c: { turnId: string; threadId: string; tree: string; files: number; added: number; removed: number }): void {
    this.db
      .prepare(
        "INSERT INTO ag_checkpoints(turn_id,thread_id,tree,files,added,removed,created_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(turn_id) DO UPDATE SET tree=excluded.tree, files=excluded.files, added=excluded.added, removed=excluded.removed",
      )
      .run(c.turnId, c.threadId, c.tree, c.files, c.added, c.removed, Date.now());
  }

  // ── retention (§5) ──────────────────────────────────────────────────────────────────────────────────────────────
  /**
   * Prune upserts that were superseded by a later event for the same entity and are older than `olderThanMs`. The
   * latest event per entity always stays. Threads whose log lost events remember it (`prunedThrough`), so a replay
   * from before that point gets a snapshot. Returns how many events were deleted.
   */
  prune(olderThanMs = 7 * 24 * 3600_000, now = Date.now()): number {
    const cutoff = now - olderThanMs;
    return this.db.transaction(() => {
      const rows = this.db
        .prepare("SELECT seq, thread_id, type, payload_json FROM ag_events WHERE at<? ORDER BY seq")
        .all(cutoff) as { seq: number; thread_id: string; type: string; payload_json: string }[];
      if (!rows.length) return 0;
      const key = (r: { type: string; payload_json: string; thread_id: string }): string | null => {
        const b = JSON.parse(r.payload_json) as ThreadEventBody;
        switch (b.type) {
          case "thread.upserted":
            return `t:${r.thread_id}`;
          case "turn.upserted":
            return `u:${b.turn.turnId}`;
          case "item.upserted":
            return `i:${b.item.itemId}`;
          case "request.upserted":
            return `r:${b.request.requestId}`;
          case "native_ref.upserted":
            return `n:${r.thread_id}`;
          case "ownership.changed":
            return `o:${r.thread_id}`;
          default:
            return null;
        }
      };
      // The newest seq per entity across the WHOLE log (a newer event may be younger than the cutoff).
      const newest = new Map<string, number>();
      for (const r of this.db.prepare("SELECT seq, thread_id, type, payload_json FROM ag_events ORDER BY seq").all() as typeof rows) {
        const k = key(r);
        if (k) newest.set(k, r.seq);
      }
      const del = this.db.prepare("DELETE FROM ag_events WHERE seq=?");
      const pruned = new Map<string, number>();
      let n = 0;
      for (const r of rows) {
        const k = key(r);
        if (!k || newest.get(k) === r.seq) continue;
        del.run(r.seq);
        n++;
        pruned.set(r.thread_id, Math.max(pruned.get(r.thread_id) ?? 0, r.seq));
      }
      for (const [threadId, seq] of pruned) {
        const t = this.getThread(threadId);
        if (!t) continue;
        t.internal = { ...t.internal, prunedThrough: Math.max(t.internal?.prunedThrough ?? 0, seq) };
        this.db.prepare("UPDATE ag_threads SET payload_json=? WHERE thread_id=?").run(JSON.stringify(t), threadId);
      }
      return n;
    })();
  }

  /** Change Core-only thread fields without an event or an `updatedAt` bump (seen marks, prune bookkeeping). */
  patchInternal(threadId: string, fn: (i: NonNullable<ThreadRow["internal"]>, t: ThreadRow) => ThreadRow["internal"]): void {
    const t = this.getThread(threadId);
    if (!t) return;
    t.internal = fn(t.internal ?? {}, t);
    this.db.prepare("UPDATE ag_threads SET payload_json=? WHERE thread_id=?").run(JSON.stringify(t), threadId);
  }

  // ── writes ──────────────────────────────────────────────────────────────────────────────────────────────────────
  /** Run `fn` against a Tx and commit its writes, events, effects and receipt atomically. */
  transact<T>(fn: (tx: Tx) => T, opts: { commandId?: string; quiet?: boolean } = {}): { value: T; events: CommittedEvent[]; effects: EffectRow[] } {
    return this.db.transaction(() => {
      const tx = new Tx(this, opts);
      const value = fn(tx);
      const { events, effects } = tx.commit();
      return { value, events, effects };
    })();
  }

  /** Counts row writes for the failpoint. */
  writeHook(): void {
    if (this.failAfterWrites === null) return;
    if (this.failAfterWrites-- <= 0) {
      this.failAfterWrites = null;
      throw new Error("failpoint: simulated crash mid-commit");
    }
  }
}

interface EventRowRaw {
  seq: number;
  event_id: string;
  command_id: string | null;
  thread_id: string;
  turn_id: string | null;
  type: string;
  at: number;
  payload_json: string;
}
function rowToEvent(r: EventRowRaw): ThreadEvent {
  return {
    ...(JSON.parse(r.payload_json) as ThreadEventBody),
    seq: r.seq,
    eventId: r.event_id,
    threadId: r.thread_id as ThreadEvent["threadId"],
    ...(r.turn_id ? { turnId: r.turn_id } : {}),
    ...(r.command_id ? { commandId: r.command_id } : {}),
    at: r.at,
  };
}
function rowToRef(r: Record<string, unknown>): NativeRef {
  return {
    threadId: r.thread_id as NativeRef["threadId"],
    provider: r.provider as string,
    host: (r.host as string) ?? "",
    nativeId: r.native_id as string,
    strength: r.strength as NativeRef["strength"],
    ...(r.path ? { path: r.path as string } : {}),
    ...(r.head_ref ? { headRef: r.head_ref as string } : {}),
    updatedAt: r.updated_at as number,
  };
}
function rowToEffect(r: Record<string, unknown>): EffectRow {
  return {
    effectId: r.effect_id as string,
    commandId: r.command_id as string,
    threadId: r.thread_id as string,
    type: r.type as EffectType,
    payload: JSON.parse(r.payload_json as string) as Record<string, unknown>,
    status: r.status as EffectRow["status"],
    processBound: !!r.process_bound,
    attempts: r.attempts as number,
    availableAt: r.available_at as number,
    createdAt: r.created_at as number,
    ...(r.last_error ? { lastError: r.last_error as string } : {}),
  };
}

/**
 * One command's writes. `put*` buffer the full entity (the last put of an entity wins); `commit` writes each changed
 * entity's row and its `*.upserted` event, then the extra events, the effects and the thread's `last_seq`.
 */
export class Tx {
  private dirty = new Map<string, Dirty>();
  private extra: Array<{ threadId: string; turnId?: string; body: ThreadEventBody }> = [];
  private newEffects: Omit<EffectRow, "status" | "attempts">[] = [];
  readonly now = Date.now();

  constructor(
    readonly store: ThreadStore,
    readonly opts: { commandId?: string; quiet?: boolean },
  ) {}

  // reads (buffered writes first)
  thread(id: string): ThreadRow | undefined {
    const d = this.dirty.get(`thread:${id}`);
    if (d) return structuredClone(d.v as ThreadRow);
    return this.store.getThread(id);
  }
  turn(id: string): Turn | undefined {
    const d = this.dirty.get(`turn:${id}`);
    if (d) return structuredClone(d.v as Turn);
    return this.store.getTurn(id);
  }
  turnsWhere(threadId: string, statuses: readonly TurnStatus[]): Turn[] {
    const base = new Map(this.store.turnsWhere(threadId, statuses).map((t) => [t.turnId, t]));
    for (const d of this.dirty.values()) {
      if (d.kind !== "turn" || d.v.threadId !== threadId) continue;
      if (statuses.includes(d.v.status)) base.set(d.v.turnId, structuredClone(d.v));
      else base.delete(d.v.turnId);
    }
    return [...base.values()].sort((a, b) => a.ordinal - b.ordinal);
  }
  lastSettledOrRunningTurn(threadId: string): Turn | undefined {
    let best = this.store.lastTurn(threadId);
    for (const d of this.dirty.values())
      if (d.kind === "turn" && d.v.threadId === threadId && d.v.status !== "queued" && (!best || d.v.ordinal >= best.ordinal)) best = structuredClone(d.v);
    return best;
  }
  nextTurnOrdinal(threadId: string): number {
    let max = (this.store.db.prepare("SELECT MAX(ordinal) AS m FROM ag_turns WHERE thread_id=?").get(threadId) as { m: number | null }).m ?? 0;
    for (const d of this.dirty.values()) if (d.kind === "turn" && d.v.threadId === threadId) max = Math.max(max, d.v.ordinal);
    return max + 1;
  }
  item(id: string): Item | undefined {
    const d = this.dirty.get(`item:${id}`);
    if (d) return structuredClone(d.v as Item);
    return this.store.getItem(id);
  }
  itemByNative(threadId: string, nativeId: string): Item | undefined {
    for (const d of this.dirty.values()) if (d.kind === "item" && d.v.threadId === threadId && d.v.nativeId === nativeId) return structuredClone(d.v);
    const r = this.store.db.prepare("SELECT payload_json FROM ag_items WHERE thread_id=? AND native_id=?").get(threadId, nativeId) as { payload_json: string } | undefined;
    return r ? (JSON.parse(r.payload_json) as Item) : undefined;
  }
  /** A thread's items still running or pending, in any turn (a background command or subagent outlives its turn). */
  openItems(threadId: string): Item[] {
    const rows = this.store.db
      .prepare("SELECT payload_json FROM ag_items WHERE thread_id=? AND status IN ('running','pending')")
      .all(threadId) as { payload_json: string }[];
    const base = new Map(rows.map((r) => JSON.parse(r.payload_json) as Item).map((i) => [i.itemId, i]));
    for (const d of this.dirty.values()) if (d.kind === "item" && d.v.threadId === threadId) base.set(d.v.itemId, structuredClone(d.v));
    return [...base.values()].filter((i) => i.status === "running" || i.status === "pending");
  }
  itemsOfTurn(threadId: string, turnId: string): Item[] {
    const base = new Map(this.store.itemsOfTurns(threadId, [turnId]).map((i) => [i.itemId, i]));
    for (const d of this.dirty.values()) if (d.kind === "item" && d.v.turnId === turnId) base.set(d.v.itemId, structuredClone(d.v));
    return [...base.values()].sort((a, b) => a.ordinal - b.ordinal);
  }
  nextItemOrdinal(threadId: string, turnId: string): number {
    let max = (this.store.db.prepare("SELECT MAX(ordinal) AS m FROM ag_items WHERE thread_id=? AND turn_id=?").get(threadId, turnId) as { m: number | null }).m ?? 0;
    for (const d of this.dirty.values()) if (d.kind === "item" && d.v.turnId === turnId) max = Math.max(max, d.v.ordinal);
    return max + 1;
  }
  request(id: string): ThreadRequest | undefined {
    const d = this.dirty.get(`request:${id}`);
    if (d) return structuredClone(d.v as ThreadRequest);
    return this.store.getRequest(id);
  }
  requestsOf(threadId: string, status?: ThreadRequest["status"]): ThreadRequest[] {
    const base = new Map(this.store.requestsOf(threadId).map((r) => [r.requestId, r]));
    for (const d of this.dirty.values()) if (d.kind === "request" && d.v.threadId === threadId) base.set(d.v.requestId, structuredClone(d.v));
    return [...base.values()].filter((r) => !status || r.status === status).sort((a, b) => a.createdAt - b.createdAt);
  }
  ref(threadId: string): NativeRef | undefined {
    const d = this.dirty.get(`ref:${threadId}`);
    if (d) return d.kind === "ref" && d.remove ? undefined : structuredClone(d.v as NativeRef);
    return this.store.getRef(threadId);
  }
  refByNative(host: string, provider: string, nativeId: string): NativeRef | undefined {
    for (const d of this.dirty.values())
      if (d.kind === "ref" && !d.remove && d.v.host === host && d.v.provider === provider && d.v.nativeId === nativeId) return structuredClone(d.v);
    const r = this.store.refByNative(host, provider, nativeId);
    if (r && this.dirty.has(`ref:${r.threadId}`)) return undefined; // changed in this transaction
    return r;
  }

  // writes
  putThread(t: ThreadRow): void {
    t.updatedAt = this.now;
    this.touch(`thread:${t.threadId}`, { kind: "thread", v: structuredClone(t) });
  }
  putTurn(t: Turn): void {
    this.touch(`turn:${t.turnId}`, { kind: "turn", v: structuredClone(t) });
  }
  putItem(i: Item): void {
    i.updatedAt = this.now;
    this.touch(`item:${i.itemId}`, { kind: "item", v: structuredClone(i) });
  }
  putRequest(r: ThreadRequest): void {
    this.touch(`request:${r.requestId}`, { kind: "request", v: structuredClone(r) });
  }
  putRef(r: NativeRef, cursor?: NativeCursor | null): void {
    r.updatedAt = this.now;
    const prev = this.dirty.get(`ref:${r.threadId}`);
    const keepCursor = cursor === undefined && prev?.kind === "ref" ? prev.cursor : cursor;
    this.touch(`ref:${r.threadId}`, { kind: "ref", v: structuredClone(r), ...(keepCursor !== undefined ? { cursor: keepCursor } : {}) });
  }
  /** An event that isn't an entity upsert (ownership.changed, thread.deleted). */
  emit(threadId: string, body: ThreadEventBody, turnId?: string): void {
    this.extra.push({ threadId, body, ...(turnId ? { turnId } : {}) });
  }
  addEffect(threadId: string, type: EffectType, payload: Record<string, unknown>, opts: { availableAt?: number } = {}): string {
    const effectId = `ef_${randomUUID()}`;
    this.newEffects.push({
      effectId,
      commandId: this.opts.commandId ?? "core",
      threadId,
      type,
      payload,
      processBound: PROCESS_BOUND.has(type),
      availableAt: opts.availableAt ?? this.now,
      createdAt: this.now,
    });
    return effectId;
  }

  private touch(key: string, d: Dirty): void {
    // Re-inserting keeps first-touch order (entities are written, and their events numbered, in that order).
    this.dirty.set(key, d);
  }

  /** Write everything. Thread upserts go last so a thread event's `lastSeq` can be its own seq. */
  commit(): { events: CommittedEvent[]; effects: EffectRow[] } {
    const db = this.store.db;
    const events: CommittedEvent[] = [];
    const quiet = !!this.opts.quiet;
    const insertEvent = db.prepare(
      "INSERT INTO ag_events(event_id,command_id,thread_id,turn_id,type,at,payload_json) VALUES(?,?,?,?,?,?,?)",
    );
    const append = (threadId: string, body: ThreadEventBody, turnId?: string): CommittedEvent | null => {
      if (quiet) return null;
      this.store.writeHook();
      const eventId = `ev_${randomUUID()}`;
      const r = insertEvent.run(eventId, this.opts.commandId ?? null, threadId, turnId ?? null, body.type, this.now, JSON.stringify(body));
      const ev: CommittedEvent = {
        ...body,
        seq: Number(r.lastInsertRowid),
        eventId,
        threadId: threadId as CommittedEvent["threadId"],
        ...(turnId ? { turnId } : {}),
        ...(this.opts.commandId ? { commandId: this.opts.commandId } : {}),
        at: this.now,
      };
      events.push(ev);
      return ev;
    };
    const ordered = [...this.dirty.values()];
    const threads = ordered.filter((d) => d.kind === "thread");
    // Turns whose ordinal changed (a turn started ahead of ones queued before it) swap numbers: park the old rows on
    // free negative ordinals first, or the first upsert would collide on (thread, ordinal).
    for (const d of ordered) {
      if (d.kind !== "turn") continue;
      db.prepare("UPDATE ag_turns SET ordinal = -ordinal - 1 WHERE turn_id=? AND ordinal>0 AND ordinal<>?").run(d.v.turnId, d.v.ordinal);
    }
    for (const d of ordered) {
      if (d.kind === "thread") continue;
      this.store.writeHook();
      switch (d.kind) {
        case "turn": {
          const t = d.v;
          db.prepare(
            `INSERT INTO ag_turns(turn_id,thread_id,ordinal,origin,status,gate,queue_pos,requested_at,started_at,completed_at,payload_json)
             VALUES(?,?,?,?,?,?,?,?,?,?,?)
             ON CONFLICT(turn_id) DO UPDATE SET ordinal=excluded.ordinal, status=excluded.status, gate=excluded.gate, queue_pos=excluded.queue_pos,
               started_at=excluded.started_at, completed_at=excluded.completed_at, payload_json=excluded.payload_json`,
          ).run(t.turnId, t.threadId, t.ordinal, t.origin, t.status, t.gate ?? null, t.queuePos ?? null, t.requestedAt, t.startedAt ?? null, t.completedAt ?? null, JSON.stringify(t));
          append(t.threadId, { type: "turn.upserted", turn: t }, t.turnId);
          break;
        }
        case "item": {
          const i = d.v;
          db.prepare(
            `INSERT INTO ag_items(item_id,thread_id,turn_id,ordinal,parent_item_id,type,status,native_id,streaming,started_at,completed_at,updated_at,payload_json)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
             ON CONFLICT(item_id) DO UPDATE SET status=excluded.status, native_id=excluded.native_id, streaming=excluded.streaming,
               started_at=excluded.started_at, completed_at=excluded.completed_at, updated_at=excluded.updated_at, payload_json=excluded.payload_json`,
          ).run(i.itemId, i.threadId, i.turnId, i.ordinal, i.parentItemId ?? null, i.type, i.status, i.nativeId ?? null, i.streaming ? 1 : 0, i.startedAt ?? null, i.completedAt ?? null, i.updatedAt, JSON.stringify(i));
          append(i.threadId, { type: "item.upserted", item: i }, i.turnId);
          break;
        }
        case "request": {
          const r = d.v;
          db.prepare(
            `INSERT INTO ag_requests(request_id,thread_id,turn_id,item_id,kind,status,resumable,created_at,resolved_at,payload_json)
             VALUES(?,?,?,?,?,?,?,?,?,?)
             ON CONFLICT(request_id) DO UPDATE SET status=excluded.status, resolved_at=excluded.resolved_at, item_id=excluded.item_id, payload_json=excluded.payload_json`,
          ).run(r.requestId, r.threadId, r.turnId, r.itemId ?? null, r.kind, r.status, r.resumable ? 1 : 0, r.createdAt, r.resolvedAt ?? null, JSON.stringify(r));
          append(r.threadId, { type: "request.upserted", request: r }, r.turnId);
          break;
        }
        case "ref": {
          const r = d.v;
          if (d.remove) {
            db.prepare("DELETE FROM ag_native_refs WHERE thread_id=?").run(r.threadId);
            break;
          }
          db.prepare(
            `INSERT INTO ag_native_refs(thread_id,provider,host,native_id,strength,path,head_ref,cursor_json,updated_at) VALUES(?,?,?,?,?,?,?,?,?)
             ON CONFLICT(thread_id) DO UPDATE SET provider=excluded.provider, host=excluded.host, native_id=excluded.native_id,
               strength=excluded.strength, path=excluded.path, head_ref=excluded.head_ref,
               cursor_json=COALESCE(excluded.cursor_json, cursor_json), updated_at=excluded.updated_at`,
          ).run(r.threadId, r.provider, r.host, r.nativeId, r.strength, r.path ?? null, r.headRef ?? null, d.cursor ? JSON.stringify(d.cursor) : null, r.updatedAt);
          append(r.threadId, { type: "native_ref.upserted", ref: r });
          break;
        }
      }
    }
    for (const e of this.extra) append(e.threadId, e.body, e.turnId);
    const insEffect = db.prepare(
      `INSERT INTO ag_effects(effect_id,command_id,thread_id,type,payload_json,status,process_bound,attempts,available_at,created_at,updated_at)
       VALUES(?,?,?,?,?,'pending',?,0,?,?,?)`,
    );
    const effects: EffectRow[] = [];
    for (const e of this.newEffects) {
      this.store.writeHook();
      insEffect.run(e.effectId, e.commandId, e.threadId, e.type, JSON.stringify(e.payload), e.processBound ? 1 : 0, e.availableAt, e.createdAt, this.now);
      effects.push({ ...e, status: "pending", attempts: 0 });
    }
    // Threads last: the row with the newest seq of each touched thread, then its event.
    const lastSeqOf = new Map<string, number>();
    for (const ev of events) lastSeqOf.set(ev.threadId, ev.seq);
    for (const d of threads) {
      const t = d.v as ThreadRow;
      this.store.writeHook();
      const prevSeq = this.store.lastSeq(t.threadId);
      const pub = publicThread(t);
      const ev = quiet ? null : append(t.threadId, { type: "thread.upserted", thread: { ...pub, lastSeq: 0 } });
      const seq = ev?.seq ?? Math.max(prevSeq, lastSeqOf.get(t.threadId) ?? 0);
      t.lastSeq = seq;
      if (ev) {
        (ev as Extract<CommittedEvent, { type: "thread.upserted" }>).thread = { ...pub, lastSeq: seq };
        db.prepare("UPDATE ag_events SET payload_json=? WHERE seq=?").run(JSON.stringify({ type: "thread.upserted", thread: { ...pub, lastSeq: seq } }), seq);
      }
      db.prepare(
        `INSERT INTO ag_threads(thread_id,space_id,provider,title,cwd,model,effort,permission_mode,origin,parent_thread_id,availability,active_turn_id,last_seq,created_at,updated_at,archived_at,deleted_at,payload_json)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(thread_id) DO UPDATE SET space_id=excluded.space_id, title=excluded.title, cwd=excluded.cwd, model=excluded.model, effort=excluded.effort,
           permission_mode=excluded.permission_mode, availability=excluded.availability, active_turn_id=excluded.active_turn_id,
           last_seq=excluded.last_seq, updated_at=excluded.updated_at, archived_at=excluded.archived_at, deleted_at=excluded.deleted_at,
           payload_json=excluded.payload_json`,
      ).run(
        t.threadId,
        t.spaceId,
        t.provider,
        t.title,
        t.cwd,
        t.model ?? null,
        t.effort ?? null,
        t.permissionMode,
        t.origin,
        t.parentThreadId ?? null,
        t.availability.availability,
        t.activeTurnId ?? null,
        seq,
        t.createdAt,
        t.updatedAt,
        t.archivedAt ?? null,
        t.deletedAt ?? null,
        JSON.stringify(t),
      );
      lastSeqOf.delete(t.threadId);
    }
    // Threads with events but no thread row change: advance their last_seq.
    for (const [threadId, seq] of lastSeqOf) db.prepare("UPDATE ag_threads SET last_seq=MAX(last_seq,?) WHERE thread_id=?").run(seq, threadId);
    events.sort((a, b) => a.seq - b.seq);
    return { events, effects };
  }
}
