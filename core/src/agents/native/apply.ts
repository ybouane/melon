/**
 * The `native.apply` reducer (docs/AGENT-SESSIONS.md §9.2, §9.3): turn and item events read from a native file,
 * applied to a thread's projections inside one transaction, so clients get them as ordinary `agent.thread` events.
 *
 *  - Turns get deterministic ids from their native turn (`tu_n<hash>`), items are upserted by native id (the unique
 *    `ag_items(thread_id, native_id)` index): reading the same bytes twice changes nothing.
 *  - A native turn that is one of Melon's own (its prompt uuid / Codex turn id is on a Melon turn) is skipped whole:
 *    Melon already has it from the live stream. After a rewrite the text of a turn Melon sent also counts.
 *  - External turns read while a Melon turn waits to start (or queued turns wait) go before them: they happened first.
 *  - `/rewind`: items after the branch point are marked `superseded` ("Earlier attempt"), never deleted.
 */
import { createHash } from "node:crypto";
import type { Item, ItemStatus, Turn, TurnStatus } from "@melon/types";
import type { NativeApplyCommand, ThreadRow } from "../model.js";
import { recount } from "../ops.js";
import type { Tx } from "../store.js";

type NativeEvent = NativeApplyCommand["events"][number];
type Decision = { threadId?: ThreadRow["threadId"]; outcome: string };

/** Turns of an import's newest part are numbered from here until the history before them is in (then renumbered). */
export const RECENT_BASE = 1_000_000;

const ALL: readonly TurnStatus[] = ["queued", "starting", "running", "waiting", "interrupting", "completed", "interrupted", "failed", "cancelled"];
const SETTLED: readonly TurnStatus[] = ["completed", "interrupted", "failed", "cancelled"];
const TERMINAL_ITEM: ReadonlySet<ItemStatus> = new Set(["completed", "failed", "declined", "interrupted"]);
const NATIVE_ORIGINS = new Set(["import", "external"]);

const h = (s: string): string => createHash("sha1").update(s).digest("hex").slice(0, 20);
/** The Melon turn id of a native turn. */
export const nativeTurnId = (threadId: string, nativeTurn: string): string => `tu_n${h(`${threadId}\0${nativeTurn}`)}`;
const safe = (id: string): string => (id.length <= 96 && /^[\w.#/-]+$/.test(id) ? id : h(id));
export const nativeItemId = (turnId: string, nativeId: string): string => `${turnId}:n-${safe(nativeId)}`;

export function applyNative(tx: Tx, cmd: NativeApplyCommand): Decision {
  const t = tx.thread(cmd.threadId);
  if (!t || t.deletedAt) return { outcome: "noop" };
  const before = JSON.stringify(t);
  const a = new Applier(tx, t, cmd);
  for (const ev of cmd.events) a.apply(ev);
  if (cmd.supersede?.length) a.supersedeIds(cmd.supersede);
  if (cmd.divider) a.divider(cmd.divider.turnId, cmd.divider.text);
  if (cmd.renumber) a.renumber();
  const ref = tx.ref(t.threadId);
  if (ref && (cmd.cursor || cmd.head || cmd.subs)) {
    const prev = tx.store.getCursor(t.threadId) ?? {};
    const subs = { ...(prev.subs ?? {}), ...(cmd.cursor?.subs ?? {}), ...(cmd.subs ?? {}) };
    const cursor = cmd.cursor ? { ...cmd.cursor, ...(Object.keys(subs).length ? { subs } : {}) } : cmd.subs ? { ...prev, subs } : undefined;
    const headChanged = !!cmd.head && cmd.head !== ref.headRef;
    if (cmd.head) ref.headRef = cmd.head;
    if (cursor || headChanged) {
      tx.putRef(ref, cursor);
      // The ref's event carries no cursor: only a new head is worth one for clients.
      if (headChanged) t.nativeRef = tx.ref(t.threadId);
    }
  }
  if (cmd.progress === null) delete t.importProgress;
  else if (cmd.progress) t.importProgress = cmd.progress;
  if (a.created || a.lastStatus || a.renumbered) {
    if (a.lastStatus && !t.activeTurnId) t.lastTurnStatus = a.lastStatus;
    recount(tx, t);
    // While an import's newest part sits above RECENT_BASE (or until its renumbering commits), ordinals don't count turns.
    if (t.counts.turns > RECENT_BASE / 2) t.counts = { ...t.counts, turns: tx.store.countTurns(t.threadId) + a.created };
  }
  if (JSON.stringify(t) !== before) tx.putThread(t);
  return { threadId: t.threadId, outcome: "applied" };
}

class Applier {
  private turns = new Map<string, Turn | null>();
  /** Melon turns that ended with nothing but their prompt, taking the provider's answer from the file (see emptyMelonTurn). */
  private adopted = new Set<string>();
  private melonIdx: { byNative: Map<string, string>; byText: Map<string, Turn[]> } | null = null;
  private provider: string;
  created = 0;
  renumbered = false;
  lastStatus: TurnStatus | undefined;
  private stats: NonNullable<NativeApplyCommand["stats"]>;

  constructor(
    private tx: Tx,
    private t: ThreadRow,
    private cmd: NativeApplyCommand,
  ) {
    this.provider = t.provider;
    this.stats = cmd.stats ?? { turns: 0, messages: 0 };
    cmd.stats = this.stats;
  }

  /** Melon's own turns, by the ids the provider writes for them (and by text, after a rewrite). */
  private melon() {
    if (this.melonIdx) return this.melonIdx;
    const byNative = new Map<string, string>();
    const byText = new Map<string, Turn[]>();
    for (const turn of this.tx.turnsWhere(this.t.threadId, ALL)) {
      if (NATIVE_ORIGINS.has(turn.origin)) continue;
      if (turn.promptUuid) byNative.set(turn.promptUuid, turn.turnId);
      for (const p of turn.providerTurnIds) byNative.set(p, turn.turnId);
      if (this.cmd.reparse && turn.text) byText.set(turn.text, [...(byText.get(turn.text) ?? []), turn]);
    }
    return (this.melonIdx = { byNative, byText });
  }

  /** The Melon turn of a native turn: a Turn, null (one of Melon's own: skip it), or undefined (not seen yet). */
  private resolve(nativeTurn: string): Turn | null | undefined {
    if (this.turns.has(nativeTurn)) {
      const c = this.turns.get(nativeTurn)!;
      return c ? (this.tx.turn(c.turnId) ?? c) : null;
    }
    const turn = this.tx.turn(nativeTurnId(this.t.threadId, nativeTurn));
    if (turn) {
      this.turns.set(nativeTurn, turn);
      return turn;
    }
    if (this.melon().byNative.has(nativeTurn)) {
      const empty = this.emptyMelonTurn(this.melon().byNative.get(nativeTurn)!);
      this.turns.set(nativeTurn, empty);
      return empty;
    }
    return undefined;
  }

  /**
   * One of Melon's turns that ended with nothing but its prompt, though the provider did answer it in the file: Melon
   * took an earlier result for its end (an idle Claude session's queued task notification ran first). Its answer is
   * read from the file into it. Any other Melon turn: null (Melon has it already).
   */
  private emptyMelonTurn(turnId: string): Turn | null {
    const turn = this.tx.turn(turnId);
    if (!turn || NATIVE_ORIGINS.has(turn.origin) || !SETTLED.includes(turn.status)) return null;
    if (this.adopted.has(turnId)) return turn;
    if (turn.usage?.outputTokens) return null;
    if (this.tx.itemsOfTurn(this.t.threadId, turnId).some((i) => i.type !== "user_message")) return null;
    this.adopted.add(turnId);
    return turn;
  }

  apply(ev: NativeEvent): void {
    switch (ev.t) {
      case "turn":
        return this.turn(ev);
      case "item":
        return this.item(ev);
      case "update":
        return this.update(ev);
      case "end":
        return this.end(ev);
      case "branch":
        return this.branch(ev);
      case "meta":
        return this.meta(ev);
    }
  }

  private turn(ev: Extract<NativeEvent, { t: "turn" }>): void {
    const r = this.resolve(ev.turn);
    if (r === null) return;
    if (r) {
      if (!r.text && ev.text) {
        r.text = ev.text;
        this.tx.putTurn(r);
      }
      return;
    }
    if (ev.nativeId && this.melon().byNative.has(ev.nativeId)) {
      this.turns.set(ev.turn, this.emptyMelonTurn(this.melon().byNative.get(ev.nativeId)!));
      return;
    }
    if (this.cmd.reparse && ev.text) {
      // A rewritten file: a turn Melon sent has the same text (its prompt uuid may not be in the file).
      const same = this.melon().byText.get(ev.text);
      if (same?.length) {
        same.shift();
        this.turns.set(ev.turn, null);
        return;
      }
    }
    const turn = this.create(ev.turn, ev.text, ev.at, ev.nativeId);
    // Claude went on by itself after a background task finished (as Melon's own runtime says it, reduce.ts `turn.own`).
    if (ev.continuation)
      this.putNewItem(turn, `${turn.turnId}:sys-own`, "system_notice", "completed", { text: "Continued after a background task finished" }, ev.at ?? this.tx.now);
  }

  private create(nativeTurn: string, text: string, at: number | undefined, nativeId?: string): Turn {
    const tx = this.tx;
    const when = at ?? tx.now;
    const turn: Turn = {
      turnId: nativeTurnId(this.t.threadId, nativeTurn),
      threadId: this.t.threadId,
      ordinal: this.ordinal(),
      origin: this.cmd.origin,
      status: "running",
      requestedAt: when,
      startedAt: when,
      text,
      mode: "start",
      providerTurnIds: this.provider === "codex" ? [nativeTurn] : [],
      steers: [],
      ...(this.provider === "claude" && nativeId ? { promptUuid: nativeId } : {}),
      ...(this.cmd.origin === "external" && this.cmd.label ? { externalLabel: this.cmd.label } : {}),
    };
    tx.putTurn(turn);
    this.turns.set(nativeTurn, turn);
    this.created++;
    this.stats.turns++;
    this.stats.firstTurn ??= turn.turnId;
    if (text) {
      const existing = nativeId ? tx.itemByNative(this.t.threadId, nativeId) : undefined;
      if (!existing) {
        this.putNewItem(turn, `${turn.turnId}:user`, "user_message", "completed", { text }, when, nativeId);
        this.stats.messages++;
      }
    }
    return turn;
  }

  /** Where a new native turn goes: before Melon turns still waiting to start (they come after it), else last. */
  private ordinal(): number {
    const tx = this.tx;
    const db = tx.store.db;
    if (this.cmd.placement === "history") {
      let max = (db.prepare("SELECT MAX(ordinal) AS m FROM ag_turns WHERE thread_id=? AND ordinal<?").get(this.t.threadId, RECENT_BASE) as { m: number | null }).m ?? 0;
      for (const turn of this.turns.values()) if (turn && turn.ordinal < RECENT_BASE) max = Math.max(max, turn.ordinal);
      return max + 1;
    }
    if (this.cmd.placement === "recent") return Math.max(RECENT_BASE, tx.nextTurnOrdinal(this.t.threadId));
    const waiting = tx
      .turnsWhere(this.t.threadId, ["queued", "starting"])
      .filter((x) => !NATIVE_ORIGINS.has(x.origin) && !(x.status === "starting" && x.dispatchedAt));
    if (!waiting.length) return tx.nextTurnOrdinal(this.t.threadId);
    const m = Math.min(...waiting.map((x) => x.ordinal));
    // Make room: every turn from `m` on moves up one (highest first, so no two share an ordinal mid-commit).
    const later = tx.turnsWhere(this.t.threadId, ALL).filter((x) => x.ordinal >= m).sort((a, b) => b.ordinal - a.ordinal);
    for (const x of later) {
      x.ordinal += 1;
      tx.putTurn(x);
    }
    return m;
  }

  private putNewItem(turn: Turn, itemId: string, type: Item["type"], status: ItemStatus, payload: Item["payload"], at: number, nativeId?: string, parentItemId?: string): Item {
    const tx = this.tx;
    const item: Item = {
      itemId,
      threadId: this.t.threadId,
      turnId: turn.turnId,
      ordinal: tx.nextItemOrdinal(this.t.threadId, turn.turnId),
      type,
      status,
      streaming: false,
      startedAt: at,
      ...(TERMINAL_ITEM.has(status) ? { completedAt: at } : {}),
      updatedAt: tx.now,
      payload,
      ...(nativeId ? { nativeId } : {}),
      ...(parentItemId ? { parentItemId } : {}),
    };
    tx.putItem(item);
    return item;
  }

  private item(ev: Extract<NativeEvent, { t: "item" }>): void {
    const tx = this.tx;
    let turn: Turn | null | undefined = ev.turn ? this.resolve(ev.turn) : undefined;
    if (turn === null) return;
    const parent = ev.parent ? tx.itemByNative(this.t.threadId, ev.parent) : undefined;
    if (ev.parent && !parent) return; // a subagent whose call isn't here (yet)
    if (!turn && parent) {
      turn = tx.turn(parent.turnId);
      // A child of one of Melon's own calls: Melon streamed those live.
      if (turn && !NATIVE_ORIGINS.has(turn.origin)) return;
    }
    if (!turn && ev.turn) turn = this.create(ev.turn, "", ev.at);
    if (!turn) return;
    // An adopted Melon turn has its prompt already.
    if (this.adopted.has(turn.turnId) && ev.type === "user_message" && !ev.parent) return;
    const existing = tx.itemByNative(this.t.threadId, ev.id);
    if (existing) {
      this.merge(existing, ev.status, ev.payload, ev.at);
      return;
    }
    this.putNewItem(turn, nativeItemId(turn.turnId, ev.id), ev.type, ev.status, ev.payload, ev.at ?? tx.now, ev.id, parent?.itemId);
    if (ev.type === "user_message" || ev.type === "assistant_message") this.stats.messages++;
    if (ev.type === "user_message" && !turn.text && ev.payload.text && !ev.payload.steer) {
      const fresh = tx.turn(turn.turnId) ?? turn;
      fresh.text = ev.payload.text;
      tx.putTurn(fresh);
    }
  }

  private merge(it: Item, status: ItemStatus | undefined, payload: Partial<Item["payload"]> | undefined, at: number | undefined): void {
    let changed = false;
    if (payload) {
      const next = { ...it.payload, ...payload, ...(it.payload.superseded ? { superseded: true } : {}) };
      if (JSON.stringify(next) !== JSON.stringify(it.payload)) {
        it.payload = next;
        changed = true;
      }
    }
    // Never back from settled to running (the call record read again after its result).
    if (status && status !== it.status && !(TERMINAL_ITEM.has(it.status) && !TERMINAL_ITEM.has(status))) {
      it.status = status;
      if (TERMINAL_ITEM.has(status)) it.completedAt = at ?? this.tx.now;
      changed = true;
    }
    if (changed) this.tx.putItem(it);
  }

  private update(ev: Extract<NativeEvent, { t: "update" }>): void {
    const it = this.tx.itemByNative(this.t.threadId, ev.id);
    if (it) this.merge(it, ev.status, ev.payload, ev.at);
  }

  private end(ev: Extract<NativeEvent, { t: "end" }>): void {
    const turn = this.resolve(ev.turn);
    if (!turn) return;
    if (this.adopted.has(turn.turnId)) {
      // Its status stands (Melon settled it); what the answer cost is the file's.
      if (ev.usage && !turn.usage?.outputTokens) {
        turn.usage = ev.usage;
        this.tx.putTurn(turn);
      }
      return;
    }
    if (!NATIVE_ORIGINS.has(turn.origin)) return;
    const tx = this.tx;
    const status: TurnStatus = ev.outcome;
    if (turn.status !== status || !turn.completedAt) {
      turn.status = status;
      turn.completedAt = ev.at ?? tx.now;
      if (ev.usage) turn.usage = ev.usage;
      tx.putTurn(turn);
      this.lastStatus = status;
    }
    for (const it of tx.itemsOfTurn(this.t.threadId, turn.turnId)) {
      if (it.status !== "running" && it.status !== "pending") continue;
      it.status = status === "completed" ? "completed" : "interrupted";
      it.completedAt ??= ev.at ?? tx.now;
      tx.putItem(it);
    }
  }

  private branch(ev: Extract<NativeEvent, { t: "branch" }>): void {
    const tx = this.tx;
    let anchor: Item | undefined;
    if (ev.after !== "") {
      // Unknown to the parser and to Melon (or the end of one of Melon's own turns): not a branch it can place.
      anchor = tx.itemByNative(this.t.threadId, ev.after ?? ev.parent);
      if (!anchor) return;
    }
    const anchorTurn = anchor ? tx.turn(anchor.turnId) : undefined;
    const from = anchorTurn?.ordinal ?? 0;
    const turns = tx.turnsWhere(this.t.threadId, SETTLED.concat(["running", "waiting", "interrupting", "starting"]) as TurnStatus[]).filter((x) => x.ordinal >= from);
    for (const turn of turns) {
      for (const it of tx.itemsOfTurn(this.t.threadId, turn.turnId)) {
        if (anchor && turn.turnId === anchor.turnId && it.ordinal <= anchor.ordinal) continue;
        if (it.payload.superseded || it.type === "divider") continue;
        it.payload = { ...it.payload, superseded: true };
        tx.putItem(it);
      }
    }
  }

  private meta(ev: Extract<NativeEvent, { t: "meta" }>): void {
    if (!ev.title) return;
    // Titles are housekeeping: a rename in the CLI carries over; a generated one only replaces a placeholder.
    if (ev.titleKind === "custom" || (ev.titleKind === "ai" && (!this.t.title || this.t.title === "Untitled session"))) this.t.title = ev.title;
  }

  supersedeIds(ids: string[]): void {
    for (const id of ids) {
      const it = this.tx.item(id);
      if (!it || it.payload.superseded) continue;
      it.payload = { ...it.payload, superseded: true };
      this.tx.putItem(it);
    }
  }

  divider(turnId: string, text: string): void {
    const tx = this.tx;
    const turn = tx.turn(turnId);
    if (!turn) return;
    const id = `${turn.turnId}:div-ext`;
    const it = tx.item(id);
    if (it) {
      if (it.payload.text !== text) {
        it.payload = { ...it.payload, text };
        tx.putItem(it);
      }
      return;
    }
    tx.putItem({
      itemId: id,
      threadId: this.t.threadId,
      turnId: turn.turnId,
      ordinal: 0,
      type: "divider",
      status: "completed",
      streaming: false,
      startedAt: turn.requestedAt,
      completedAt: turn.requestedAt,
      updatedAt: tx.now,
      payload: { divider: "external", text },
    });
  }

  /** The import is in: its newest turns (numbered from RECENT_BASE) follow the history read after them. */
  renumber(): void {
    const tx = this.tx;
    const all = tx.turnsWhere(this.t.threadId, ALL);
    const low = all.filter((x) => x.ordinal < RECENT_BASE);
    let next = low.reduce((m, x) => Math.max(m, x.ordinal), 0) + 1;
    for (const x of all.filter((y) => y.ordinal >= RECENT_BASE).sort((a, b) => a.ordinal - b.ordinal)) {
      x.ordinal = next++;
      tx.putTurn(x);
    }
    this.renumbered = true;
  }
}
