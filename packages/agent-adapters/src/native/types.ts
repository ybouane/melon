/**
 * What the native-session parsers produce (docs/AGENT-SESSIONS.md §9.2): provider records turned into turn and item
 * events, each with the byte offset of the line it came from and the provider's own ids, so the Core can dedupe,
 * resume from a byte offset and point at a record (branches, `/rewind`).
 *
 * Native ids (the same ones the live adapters must use, so a record read from the file and an item streamed live
 * dedupe):
 *   Claude  a message block = the record `uuid` (`uuid#<block>` when a record carries several blocks); a tool call =
 *           its `tool_use.id` (what the matching `tool_result` names); a subagent's records are `<agentId>/<id>`.
 *   Codex   an item = its `id` (`msg_…`, `rs_…`, `exec-…`) or the tool call's `call_id`; `L<offset>` when the record
 *           names nothing. A turn = its `turn_id`.
 */
import type { ItemPayload, ItemStatus, ItemType, TurnUsage } from "@melon/types";

export type NativeKind = "claude" | "codex";

/** One complete line of a native file: bytes [offset, end) (`end` includes the newline). */
export interface NativeLine {
  offset: number;
  end: number;
  text: string;
}

export type NativeEvent =
  /** Session metadata (titles are housekeeping records: they change metadata only). */
  | {
      t: "meta";
      sessionId?: string;
      cwd?: string;
      model?: string;
      title?: string;
      titleKind?: "custom" | "ai" | "summary" | "index";
      /** The app that wrote it (Claude `entrypoint`, Codex `originator`). */
      source?: string;
      startedAt?: number;
      subagent?: boolean;
      automation?: boolean;
    }
  /** A turn begins: a user message with real text (Claude), `task_started` (Codex). `nativeId` = the user record. */
  | { t: "turn"; turn: string; text: string; at?: number; offset: number; nativeId?: string; images?: number; continuation?: boolean }
  /** An item, upserted by native id. `turn` = the native turn it belongs to; `parent` = a subagent's tool item. */
  | { t: "item"; turn?: string; id: string; type: ItemType; status: ItemStatus; payload: ItemPayload; at?: number; parent?: string; offset: number }
  /** A change to an item already seen (a tool result completes its call). Ignored when the item is unknown. */
  | { t: "update"; id: string; status?: ItemStatus; payload?: Partial<ItemPayload>; at?: number }
  /** The turn settled. */
  | { t: "end"; turn: string; outcome: "completed" | "interrupted" | "failed"; at?: number; usage?: TurnUsage }
  /**
   * Claude `/rewind`: a new turn hangs off an earlier record, not the current head. Everything after `after` (the
   * last item to keep; "" = nothing) is an earlier attempt. When the parser doesn't know the record (`after`
   * absent), the Core resolves `parent` against its stored items.
   */
  | { t: "branch"; parent: string; after?: string; offset: number };

/** What a parser needs to carry on from a byte offset (kept in the native ref's cursor, JSON). */
export interface ParserSnapshot {
  provider: NativeKind;
  state: unknown;
}

export interface NativeParser {
  /** The newest record of the conversation (Claude: its uuid; Codex: the newest turn id) → the ref's `head_ref`. */
  head(): string | undefined;
  /** Feed one complete line; events are appended to `out`. */
  line(l: NativeLine, out: NativeEvent[]): void;
  /** Serializable state to carry on from the next offset. */
  snapshot(): unknown;
  /** The open turn (no end seen yet), if any. */
  openTurn(): string | undefined;
  /** Is this record the start of a turn? (Used to align a window on a turn boundary without parsing it.) */
  isTurnStart(text: string): boolean;
}
