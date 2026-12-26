/**
 * Internal shapes of the agents subsystem (docs/AGENT-SESSIONS.md §4): commands, callers, effects and the Core-only
 * fields kept on a thread. The wire types live in @melon/types (agentThread.ts).
 */
import type {
  AgentRun,
  AvailabilityState,
  DispatchMode,
  FollowUpBehavior,
  Holder,
  ItemPayload,
  NativeRefStrength,
  PermissionDecision,
  ProviderEvent,
  QueueAction,
  Thread,
  ThreadOrigin,
  TurnAttachment,
  TurnOrigin,
  UnavailableReason,
} from "@melon/types";

/** Who sent a command: "pane:<origin>", "dev:<deviceId>", "mcp:<clientId>", "core". */
export interface Caller {
  client: string;
}
export const CORE: Caller = { client: "core" };

/** Fields the Core keeps on a thread that clients never see. */
export interface ThreadInternal {
  /** Fork: start the first runtime from this native session (and record). */
  forkFrom?: { threadId: string; nativeId: string; atNativeId?: string };
  /** The legacy agent_events of this run still have to be folded into turns and items. */
  legacyBackfill?: "pending" | "done";
  /** The person gave this session access to Melon's MCP server (browser + session control). Off unless set. */
  melonMcp?: boolean;
  /** Events up to here may have been pruned: a replay from before it gets a snapshot. */
  prunedThrough?: number;
  /** The last turn was cut off (Core restart, provider died): resume with CLAUDE_CODE_RESUME_INTERRUPTED_TURN. */
  resumeInterrupted?: boolean;
  /** A client had the thread open when its last turn settled (the shell stream's `unseen`). */
  seenSeq?: number;
  /** When the last turn settled, and when a client last had the thread open (ms): unseen = settled after seen. */
  settledAt?: number;
  seenAt?: number;
  /** Continuation chain (D8 auto-continue limits). */
  continuations?: number[];
  /** The plain-SSH host the provider runs on (its native files are there, not here). */
  host?: string;
}

export type ThreadRow = Thread & { internal?: ThreadInternal };

/** The native cursor (§9.3), Core-only. */
export interface NativeCursor {
  dev?: number;
  ino?: number;
  size?: number;
  offset?: number;
  lastLineHash?: string;
  fenceAt?: number;
  /** The file's mtime when last read (a same-size rewrite still shows). */
  mtimeMs?: number;
  /** The parser's state at `offset` (native/reconcile.ts): open turn, Claude chain head, Codex record kind. */
  state?: unknown;
  /** Claude subagent transcripts: agent id → byte offset read. */
  subs?: Record<string, number>;
  /** The file it was read from (a Codex rollout moves when it is compressed). */
  path?: string;
}

/** What the monitor saw for a thread's native session. */
export interface Observation {
  state: "none" | "open_external" | "running_external" | "unavailable";
  holder?: Holder;
  reason?: UnavailableReason;
  reasonText?: string;
  /** A second process on a session a live Melon runtime holds (§7.5). */
  secondWriter?: Holder;
}

export interface NewThread {
  threadId?: string;
  spaceId: string;
  provider: string;
  title: string;
  cwd: string;
  model?: string;
  effort?: string;
  permissionMode: string;
  origin: ThreadOrigin;
  parentThreadId?: string;
  imported?: AgentRun["imported"];
  transcriptPath?: string;
  nativeRef?: { nativeId: string; strength: NativeRefStrength; path?: string; host?: string };
  forkFrom?: ThreadInternal["forkFrom"];
  /** Plain-SSH Space: the host alias (native refs are keyed by it; this machine's monitor leaves it alone). */
  host?: string;
  /** Imported history: user/assistant messages folded into turns. */
  history?: Array<{ role: "user" | "assistant"; text: string; at?: number }>;
  createdAt?: number;
}

/** Every state change is one of these (§4 rule 1). */
export type AgentCommand =
  | { type: "thread.create"; commandId: string; thread: NewThread; prompt?: { text: string; attachments?: TurnAttachment[] } }
  | {
      type: "turn.dispatch";
      commandId: string;
      threadId: string;
      text: string;
      attachments?: TurnAttachment[];
      mode: DispatchMode;
      targetTurnId?: string;
      followUp?: FollowUpBehavior;
      origin?: TurnOrigin;
      continues?: string;
    }
  | { type: "queue"; commandId: string; threadId: string; action: Exclude<QueueAction, "list">; turnId?: string; text?: string; beforeTurnId?: string | null }
  | { type: "turn.interrupt"; commandId: string; threadId: string; turnId?: string }
  | { type: "request.respond"; commandId: string; threadId: string; requestId: string; decision: PermissionDecision }
  | { type: "thread.configure"; commandId: string; threadId: string; model?: string; effort?: string; permissionMode?: string; runtimeModel?: string }
  | { type: "thread.rename"; commandId: string; threadId: string; title: string }
  | { type: "thread.move"; commandId: string; threadId: string; spaceId: string; whileBusy?: boolean }
  | { type: "thread.release"; commandId: string; threadId: string; interrupt?: boolean }
  | { type: "thread.takeOver"; commandId: string; threadId: string; arm: boolean }
  | { type: "thread.compact"; commandId: string; threadId: string }
  | { type: "thread.stopTask"; commandId: string; threadId: string; itemId: string }
  | { type: "thread.fork"; commandId: string; threadId: string; atItemId?: string; atNativeId?: string; title?: string; newThreadId?: string; nativeId?: string; transcriptPath?: string }
  | { type: "thread.revertNote"; commandId: string; threadId: string; text: string }
  | { type: "thread.touch"; commandId: string; threadId: string; patch: Partial<Pick<Thread, "title" | "model" | "effort" | "permissionMode">> }
  /** The provider moved the session to another folder (Claude's `/cd`). Core only: no client may choose a folder. */
  | { type: "thread.relocate"; commandId: string; threadId: string; cwd: string; path: string }
  /** Provider events of one runtime, batched for 50 ms (§5). */
  | { type: "provider.batch"; commandId: string; threadId: string; sessionId: string; events: ProviderEvent[] }
  /** The runtime registry: a runtime came up for the thread, or its process exited. */
  | { type: "runtime.state"; commandId: string; threadId: string; sessionId: string; state: "ready" | "exited"; pid?: number; reason?: string; nativeId?: string }
  /** The start effect handed the turn to the provider (or couldn't). */
  | { type: "turn.dispatched"; commandId: string; threadId: string; turnId: string; promptUuid: string; baseTree?: string | null }
  | { type: "turn.startFailed"; commandId: string; threadId: string; turnId: string; code: string; message: string; holder?: Holder; observedState?: Observation["state"] }
  | { type: "turn.interruptTimeout"; commandId: string; threadId: string; turnId: string }
  | { type: "steer.failed"; commandId: string; threadId: string; turnId: string; uuid: string }
  | { type: "checkpoint.captured"; commandId: string; threadId: string; turnId: string; diff: string; tree: string; files: number; added: number; removed: number }
  | { type: "ownership.observe"; commandId: string; threadId: string; observation: Observation }
  | { type: "native.fence"; commandId: string; threadId: string; cursor: NativeCursor }
  | { type: "thread.recover"; commandId: string; threadId: string }
  /** Turns and items read from the native file (import, reconciliation: native/reconcile.ts). */
  | NativeApplyCommand;

export type AgentCommandType = AgentCommand["type"];

/** A batch of native events applied to a thread (§9.2 import, §9.3 reconciliation). */
export interface NativeApplyCommand {
  type: "native.apply";
  commandId: string;
  threadId: string;
  events: import("@melon/agent-adapters").native.NativeEvent[];
  /** import: the picked-up history; external: turns written outside Melon after the fence. */
  origin: "import" | "external";
  /** Who wrote external turns ("Claude Code · Terminal"). */
  label?: string;
  /** An import's newest part ("recent": numbered from RECENT_BASE) or what came before it ("history": below). */
  placement?: "recent" | "history";
  /** The cursor after this batch (replaces the stored one; `subs` are merged). */
  cursor?: NativeCursor;
  subs?: Record<string, number>;
  head?: string;
  /** The thread's import progress; null = done. */
  progress?: Thread["importProgress"] | null;
  /** Imported turns above the window move below the history (the import finished). */
  renumber?: boolean;
  /** A full re-read after a rewrite: a native turn with the text of a Melon turn is that turn (skipped). */
  reparse?: boolean;
  /** Items gone from a rewritten file: marked superseded (never deleted). */
  supersede?: string[];
  /** "3 messages added in Claude Code (Terminal) · 10:42", at the top of the first external turn of a reconcile. */
  divider?: { turnId: string; text: string };
  /** Filled in by the reducer (not persisted): what this batch added. */
  stats?: { turns: number; messages: number; firstTurn?: string };
}

/** Effect types (§4 rule 2). Process-bound ones are only meaningful to a live process (T3 PROCESS_BOUND_EFFECT_TYPES). */
export type EffectType =
  | "provider-turn.start"
  | "provider-turn.steer"
  | "provider-turn.interrupt"
  | "request.respond"
  | "runtime.configure"
  | "runtime.release"
  | "runtime.acquire"
  | "runtime.compact"
  | "runtime.stopTask"
  | "checkpoint.capture"
  | "native.fence"
  | "native.rename";

export const PROCESS_BOUND: ReadonlySet<EffectType> = new Set([
  "provider-turn.start",
  "provider-turn.steer",
  "provider-turn.interrupt",
  "request.respond",
  "runtime.configure",
  "runtime.release",
  "runtime.acquire",
  "runtime.compact",
  "runtime.stopTask",
]);

export interface EffectRow {
  effectId: string;
  commandId: string;
  threadId: string;
  type: EffectType;
  payload: Record<string, unknown>;
  status: "pending" | "running" | "succeeded" | "failed";
  processBound: boolean;
  attempts: number;
  availableAt: number;
  createdAt: number;
  lastError?: string;
}

/** A tool output above this is stored beside the thread with a head+tail preview on the item (§5). */
export const LARGE_OUTPUT = 64 * 1024;
export const OUTPUT_PREVIEW = 8 * 1024;

/** T3 RestartContinuation CONTINUE_PROMPT. */
export const CONTINUE_PROMPT =
  "Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.";

export const idleAvailability = (at = Date.now()): AvailabilityState => ({ availability: "idle", checkedAt: at });

/** Strip Core-only fields before a thread leaves the Core. */
export function publicThread(t: ThreadRow): Thread {
  if (!t.internal) return t;
  const { internal: _i, ...rest } = t;
  return rest;
}

export type PartialPayload = Partial<ItemPayload>;
