/**
 * Wire framing for the state-sync/intents bridge (PLAN.md §2.3). All frames are JSON.
 * Three traffic classes share one connection:
 *   1. request/response  — typed RPC methods (view → Core, with a reply)
 *   2. events            — Core → view push (incremental state patches)
 *   3. streams           — raw data (terminal bytes, big file reads) bypassing fine-grained sync
 */
import type { CoreEventName, CoreEventPayload } from "./events.js";
import type { RpcErrorCode } from "./remote.js";
import type { RpcMethodName, RpcParams, RpcResult } from "./methods.js";

export interface RpcRequestFrame<M extends RpcMethodName = RpcMethodName> {
  t: "req";
  id: number;
  method: M;
  params: RpcParams<M>;
}

export type RpcResponseFrame<M extends RpcMethodName = RpcMethodName> =
  { t: "res"; id: number; ok: true; result: RpcResult<M> } | { t: "res"; id: number; ok: false; error: RpcErrorBody };

/** Error payload on the wire. `code` is a typed RpcErrorCode (older Cores omit it); `retryable` mirrors RpcError. */
export interface RpcErrorBody {
  message: string;
  code?: RpcErrorCode | string;
  retryable?: boolean;
  stack?: string;
  details?: Record<string, unknown>;
}

export interface EventFrame<E extends CoreEventName = CoreEventName> {
  t: "evt";
  event: E;
  payload: CoreEventPayload<E>;
}

/** A raw stream of bytes/text identified by streamId (e.g. a PTY: streamId = terminal id). */
export type StreamFrame =
  | { t: "stream.open"; streamId: string; kind: StreamKind; meta?: Record<string, unknown> }
  | { t: "stream.data"; streamId: string; data: string }
  | { t: "stream.close"; streamId: string; error?: string };

export type StreamKind = "pty" | "agent" | "file";

export type ClientFrame = RpcRequestFrame | StreamFrame;
export type ServerFrame = RpcResponseFrame | EventFrame | StreamFrame;

export type AnyFrame = ClientFrame | ServerFrame;

export const PROTOCOL_VERSION = 1;
/** Default WebSocket port the Core's sync bridge listens on (overridable via env/RPC). */
export const DEFAULT_CORE_PORT = 8787;
