/**
 * Forking a thread (docs/AGENT-SESSIONS.md §10.6): a new, independent thread that holds the conversation up to one reply
 * and continues from there in its own native session. The original is only read.
 *
 * Forks are per turn: the point is the end of the reply the person picked. The provider's session is forked lazily, by
 * the fork's first message, so the point is pinned here: whatever the original does afterwards stays out of the fork.
 *  - Claude: `resume` + `forkSession` + `resumeSessionAt` = the last record of the kept turn in the session file.
 *  - Codex: `thread/fork` with `lastTurnId` = the kept turn's id.
 *  - Grok Build, Antigravity and the others have no native fork: they are refused, never imitated.
 */
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { RpcError } from "@melon/rpc-protocol";
import type { Item, Turn } from "@melon/types";
import type { ThreadRow } from "./model.js";
import { nativeTurnId } from "./native/apply.js";
import { isTerminal } from "./ops.js";
import type { ThreadStore, Tx } from "./store.js";

const FORKABLE: ReadonlySet<string> = new Set(["claude", "codex"]);
const PROVIDER_NAMES: Record<string, string> = { cursor: "Grok Build", antigravity: "Antigravity", opencode: "OpenCode" };

export function requireForkable(provider: string): void {
  if (!FORKABLE.has(provider)) throw new RpcError("unavailable", `${PROVIDER_NAMES[provider] ?? provider} can't fork a session.`);
}

export interface ForkPoint {
  /** The last turn the fork keeps. */
  point: Turn;
  /** Every turn the fork keeps, oldest first. */
  kept: Turn[];
  /** The first turn after the point that reached the provider; absent when the point is the end of the conversation. */
  next?: Turn;
}

/** Where a fork cuts: at the turn of `atItemId`, else after the last finished turn. */
export function forkPoint(store: ThreadStore, threadId: string, atItemId?: string): ForkPoint {
  const turns = store.turnsWhere(threadId).filter((t) => t.status !== "queued" && t.status !== "cancelled");
  let point: Turn | undefined;
  if (atItemId) {
    const item = store.getItem(atItemId);
    if (!item || item.threadId !== threadId) throw new RpcError("not_found", "That message isn't in this session.");
    point = turns.find((t) => t.turnId === item.turnId);
    if (!point || !isTerminal(point.status)) throw new RpcError("conflict", "Wait for that reply to finish, then fork from it.");
  } else {
    point = [...turns].reverse().find((t) => isTerminal(t.status));
    if (!point) throw new RpcError("unavailable", "There's nothing to fork from yet: the first reply hasn't finished.");
  }
  const cut = point.ordinal;
  const next = turns.find((t) => t.ordinal > cut);
  return { point, kept: turns.filter((t) => t.ordinal <= cut && isTerminal(t.status)), ...(next ? { next } : {}) };
}

/** The native session a fork starts from: the thread's own, or (a fork not yet written to) the one it forks. */
export function forkSource(t: ThreadRow, ref: { nativeId: string; strength: string } | undefined): string {
  const pending = t.internal?.forkFrom;
  const id = ref?.strength === "strong" ? ref.nativeId : (pending?.nativeId ?? ref?.nativeId);
  if (!id) throw new RpcError("unavailable", "That session has no saved provider session to fork from.");
  return id;
}

/** Codex's `lastTurnId`: the id of the newest kept turn that reached Codex. */
export function codexForkTurn(kept: readonly Turn[]): string | undefined {
  for (let i = kept.length - 1; i >= 0; i--) {
    const ids = kept[i]!.providerTurnIds;
    if (ids.length) return ids[ids.length - 1];
  }
  return undefined;
}

/**
 * The last record of the turn that started with `promptUuid` in a Claude session file: the chain that hangs from the
 * prompt, up to another turn's prompt. Undefined when the prompt isn't in the file.
 */
export async function claudeTurnEnd(path: string, promptUuid: string, otherPrompts: ReadonlySet<string>, o: { stopAtCompaction?: boolean } = {}): Promise<string | undefined> {
  const chain = new Set<string>();
  let end: string | undefined;
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  for await (const line of lines) {
    let r: { uuid?: unknown; parentUuid?: unknown; logicalParentUuid?: unknown; isSidechain?: unknown; subtype?: unknown };
    try {
      r = JSON.parse(line) as typeof r;
    } catch {
      continue;
    }
    if (typeof r?.uuid !== "string" || r.isSidechain) continue;
    if (!end) {
      if (r.uuid !== promptUuid) continue;
    } else {
      // A compaction boundary has no parent, only a logical one.
      const parent = r.parentUuid ?? r.logicalParentUuid;
      if (typeof parent !== "string" || !chain.has(parent) || otherPrompts.has(r.uuid)) continue;
      if (o.stopAtCompaction && r.subtype === "compact_boundary") continue;
    }
    chain.add(r.uuid);
    end = r.uuid;
  }
  return end;
}

const bare = (uuid: string): string => uuid.split("#")[0]!;

/** Claude's `resumeSessionAt` for a fork point, read from the session file that holds it. */
export async function claudeForkRecord(path: string, p: ForkPoint): Promise<string | undefined> {
  const prompt = p.point.promptUuid;
  if (!prompt) return undefined;
  const others = new Set([...p.kept, ...(p.next ? [p.next] : [])].flatMap((t) => (t.turnId !== p.point.turnId && t.promptUuid ? [bare(t.promptUuid)] : [])));
  return claudeTurnEnd(path, bare(prompt), others, { stopAtCompaction: !!p.next?.compact });
}

/**
 * Copy the kept turns and their items into the fork, under new ids. Native ids stay, so reading the fork's session file
 * never adds them twice. Checkpoints stay behind (the diff is shown, but only the original can revert to it).
 */
export function copyHistory(tx: Tx, from: ThreadRow, to: ThreadRow, kept: readonly Turn[]): void {
  const turnIds = new Map<string, string>();
  kept.forEach((turn) => {
    // A turn read from a session file is found again by an id made from its native one.
    const native = turn.origin === "import" || turn.origin === "external" ? (turn.providerTurnIds[0] ?? turn.promptUuid) : undefined;
    turnIds.set(turn.turnId, native ? nativeTurnId(to.threadId, bare(native)) : `tu_${randomUUID()}`);
  });
  const itemIds = new Map<string, string>();
  const items = tx.store.itemsOfTurns(from.threadId, kept.map((t) => t.turnId));
  for (const it of items) {
    const turnId = turnIds.get(it.turnId)!;
    itemIds.set(it.itemId, it.itemId.startsWith(`${it.turnId}:`) ? turnId + it.itemId.slice(it.turnId.length) : `${turnId}:i-${randomUUID().slice(0, 12)}`);
  }
  kept.forEach((turn, i) => {
    const { checkpointBase: _base, restartOf: _restart, continues: _continues, steeredInto: _steered, queuePos: _pos, gate: _gate, ...rest } = turn;
    tx.putTurn({ ...rest, turnId: turnIds.get(turn.turnId)!, threadId: to.threadId, ordinal: i + 1, steers: turn.steers.map(({ requeuedAs: _again, ...s }) => s) });
  });
  for (const it of items) {
    const { parentItemId, ...rest } = it;
    const { checkpoint: _tree, ...payload } = it.payload;
    const parent = parentItemId ? itemIds.get(parentItemId) : undefined;
    const open = it.status === "running" || it.status === "pending";
    const copy: Item = {
      ...rest,
      itemId: itemIds.get(it.itemId)!,
      threadId: to.threadId,
      turnId: turnIds.get(it.turnId)!,
      status: open ? "interrupted" : it.status,
      streaming: false,
      payload,
      ...(parent ? { parentItemId: parent } : {}),
    };
    tx.putItem(copy);
  }
}
