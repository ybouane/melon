/**
 * The thread shapes the pane renders: WP1's contracts (`@melon/types` agentThread.ts, docs/AGENT-SESSIONS.md §5–§12),
 * loosened where the pane also folds today's legacy event log into them (legacy.ts) and widened with a few optional
 * fields the pane already shows when a Core sends them (per-file +/- counts, subagent progress, Claude's work-group
 * label). Everything the pane reads past WP1's required fields is optional, so an older or newer Core shows less,
 * never breaks.
 */
import type {
  AgentQuestion,
  AvailabilityState,
  Item,
  ItemPayload as CoreItemPayload,
  RequestPayload,
  Thread,
  ThreadLive,
  ThreadRequest as CoreRequest,
  Turn,
} from "@melon/types";

export type {
  Availability,
  AvailabilityState,
  CommandOutputChunk,
  DispatchMode,
  Holder,
  ItemStatus,
  ItemType,
  LivePhase,
  RetryInfo,
  ThreadEvent,
  ThreadLive,
  ThreadLiveFrame,
  ThreadReplay,
  ThreadSnapshot,
  ThreadSubscribeResult,
} from "@melon/types";

/** A changed file; the +/- counts come from the turn's diff when the item doesn't carry them. */
export interface FileChangeEntry {
  path: string;
  kind?: "create" | "modify" | "delete" | "rename";
  add?: number;
  del?: number;
  /** This file's unified diff, when the provider gave one. */
  diff?: string;
}

export interface ItemPayload extends Omit<CoreItemPayload, "changes" | "output"> {
  changes?: FileChangeEntry[];
  /** A tool's result: text from a v2 Core, anything from the legacy log. */
  output?: unknown;
  /** Subagent progress (Claude task_progress): tokens, tool uses, the last tool. */
  tokens?: number;
  toolUses?: number;
  lastTool?: string;
  /** Live elapsed time of a running tool. */
  elapsedMs?: number;
  /** A background command (Stop applies). */
  background?: boolean;
  /** Claude's `tool_use_summary` for the work group this item is in. */
  groupLabel?: string;
  /** A question item's questions (legacy log). */
  questions?: AgentQuestion[];
  /** A dynamic / MCP tool's readable title. */
  title?: string;
}

export type ThreadItem = Omit<
  Item,
  "payload" | "threadId" | "streaming" | "updatedAt" | "parentItemId" | "startedAt" | "completedAt"
> & {
  payload: ItemPayload;
  threadId?: string;
  streaming?: boolean;
  updatedAt?: number;
  parentItemId?: string | null;
  startedAt?: number | null;
  completedAt?: number | null;
};

export type ThreadTurn = Pick<Turn, "turnId" | "ordinal" | "status"> &
  Partial<Omit<Turn, "turnId" | "ordinal" | "status" | "startedAt" | "completedAt">> & {
    startedAt?: number | null;
    completedAt?: number | null;
  };

export type ThreadInfo = Pick<Thread, "threadId"> & Partial<Omit<Thread, "threadId">>;

export type ThreadRequest = Pick<CoreRequest, "requestId" | "turnId" | "kind" | "status"> &
  Partial<Omit<CoreRequest, "requestId" | "turnId" | "kind" | "status" | "payload">> & { payload: RequestPayload };

/** What the reducer folds: a snapshot as the Core sends it, the pane's own types for its rows. */
export interface ViewSnapshot {
  kind: "snapshot";
  seq: number;
  thread: ThreadInfo;
  turns: ThreadTurn[];
  items: ThreadItem[];
  requests?: ThreadRequest[];
  live?: ThreadLive | null;
  queue?: ThreadTurn[];
  historyCursor?: string | null;
  /** The shared composer draft (absent from older Cores). */
  draft?: ViewDraft | null;
}

/** A thread's shared draft as the pane holds it (`agent.draft` events, the snapshot's `draft`). */
export interface ViewDraft {
  text: string;
  rev: number;
  deviceId?: string;
}

export type { AvailabilityState as AvailabilityInfo };

export const newCommandId = (): string =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `cmd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
