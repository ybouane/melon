/**
 * Agent threads (docs/AGENT-SESSIONS.md). The Core owns threads, turns and items in SQLite and writes them in one
 * transaction per command (receipt, events, projections, effects). Clients subscribe per thread: a snapshot or a
 * bounded replay, then live events, plus a separate channel for command output.
 *
 * Naming (D7): Thread = today's `AgentRun` (its id stays the `AgentRunId`); Turn = one dispatched user message and
 * everything it causes; Item = one thing in a turn (a message, a tool call, reasoning, a plan, a request, …).
 */
import type { AgentFailure, AgentImage, AgentQuestion, AgentRun, PermissionDecision, PlanLimit } from "./agent.js";
import type { AgentRunId, SpaceId } from "./ids.js";

/** A thread's id is the run id it always had (`melon://agents/?run=` keeps working). */
export type ThreadId = AgentRunId;

export type ThreadProvider = "claude" | "codex" | "cursor" | "opencode" | "mock" | (string & {});
export type ThreadOrigin = "melon" | "import" | "fork" | "mcp";

// ── ownership and availability (§7) ───────────────────────────────────────────────────────────────────────────────

/** Who has the native session loaded (§7.1). */
export type Availability = "idle" | "melon" | "open_external" | "running_external" | "released" | "unavailable";
/** Sub-state of `melon`. */
export type MelonSubstate = "ready" | "turn_running" | "waiting_on_you";
export type UnavailableReason =
  | "native_missing"
  | "folder_missing"
  | "provider_missing"
  | "signed_out"
  | "host_unreachable"
  | "no_native_session";

/** Another process that has the native session loaded. */
export interface Holder {
  pid?: number;
  /** "Claude Code · Terminal", "Codex app", "VS Code", "another Melon", … */
  label: string;
  cwd?: string;
  /** Epoch ms it was first seen holding the session. */
  since: number;
  /** Epoch ms it started its current turn (running_external only). */
  busySince?: number;
  /** certain = a sessions file / lock holder matched by pid and start time; heuristic = file activity only;
   *  unknown = Melon can't tell for this provider or host. */
  confidence: "certain" | "heuristic" | "unknown";
}

export interface AvailabilityState {
  availability: Availability;
  /** Set when `availability` is `melon`. */
  sub?: MelonSubstate;
  /** Set when `availability` is `unavailable`. */
  reason?: UnavailableReason;
  /** One plain sentence for the banner when unavailable. */
  reasonText?: string;
  /** Set when the session is held outside Melon. */
  holder?: Holder;
  /** §7.5: a Melon turn is running and another process opened the same session. Auto-release at settle. */
  conflict?: Holder;
  /** Epoch ms of the last check. */
  checkedAt: number;
}

// ── native refs (§6) ──────────────────────────────────────────────────────────────────────────────────────────────

/** strong = the provider confirmed the id; weak = the id Melon expects (it chose it) but nothing was written yet. */
export type NativeRefStrength = "strong" | "weak" | "none";

/** The link from a thread to its native session (Claude session UUID or Codex thread id). The cursor stays in the Core. */
export interface NativeRef {
  threadId: ThreadId;
  provider: ThreadProvider;
  /** "" = the machine the Core runs on; a plain-SSH host alias otherwise. */
  host: string;
  nativeId: string;
  strength: NativeRefStrength;
  /** The native file, when known. */
  path?: string;
  /** Claude: last record uuid; Codex: last turn id. */
  headRef?: string;
  updatedAt: number;
}

// ── turns (§5, §12) ───────────────────────────────────────────────────────────────────────────────────────────────

export type TurnOrigin = "user" | "mcp" | "external" | "import" | "continuation";
export type TurnStatus =
  | "queued"
  | "starting"
  | "running"
  | "waiting"
  | "interrupting"
  | "completed"
  | "interrupted"
  | "failed"
  | "cancelled";
/** Queued turns only. Absent/null = the next free slot. */
export type QueueGate = "external_free" | "manual";
/** How `agents.dispatch` treats a message (T3 `dispatchMode`, §12.1). */
export type DispatchMode = "auto" | "start" | "queue" | "steer" | "restart" | "defer";
/** What `auto` does while a Melon turn runs (the user's follow-up setting; ⌘Enter does the other). */
export type FollowUpBehavior = "queue" | "steer";

export interface TurnAttachment {
  kind: "image" | "file" | "text";
  name?: string;
  mime?: string;
  /** A path on the Core's machine, or a stored media ref. */
  path?: string;
  ref?: string;
  /** Inline text (pasted text ≥ 32 KiB becomes a `text` attachment). */
  text?: string;
}

export interface Steer {
  /** The prompt uuid Melon set on the offered message. */
  uuid: string;
  text: string;
  /** sent → delivered (the provider read it) | unread (the turn ended first: it became the next queued turn). */
  status: "sent" | "delivered" | "unread";
  at: number;
  /** The queued turn an unread steer became. */
  requeuedAs?: string;
}

/** Why a turn ended the way it did (besides a provider failure). */
export type TurnCause =
  | "user_interrupt"
  | "interrupted_before_start"
  | "interrupt_timeout"
  | "core_restart"
  | "provider_exited"
  | "native_session_busy"
  | "restart_requested";

export interface TurnFailure {
  /** One plain sentence. */
  message: string;
  failure?: AgentFailure;
  cause?: TurnCause;
}

export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
  durationMs?: number;
}

export interface Turn {
  turnId: string;
  threadId: ThreadId;
  /** 1-based position in the thread. */
  ordinal: number;
  origin: TurnOrigin;
  status: TurnStatus;
  /** Queued turns only. */
  gate?: QueueGate | null;
  /** Queued turns only: fractional, lowest goes first. */
  queuePos?: number | null;
  requestedAt: number;
  startedAt?: number;
  completedAt?: number;
  /** The message as sent to the provider. */
  text: string;
  attachments?: TurnAttachment[];
  /** The dispatch mode it was sent with. */
  mode: DispatchMode;
  /** The prompt uuid Melon set (Claude has no provider turn id; Codex reports its own in `providerTurnIds`). */
  promptUuid?: string;
  /** The provider's own turn ids (one turn can span several: restart, continuation). */
  providerTurnIds: string[];
  steers: Steer[];
  usage?: TurnUsage;
  failure?: TurnFailure;
  /** Who sent it: "pane:<origin>", "dev:<deviceId>", "mcp:<clientId>", "core". */
  client?: string;
  /** A provider-turn start was handed to the runtime (interrupt then goes to the provider, gated on `turn.started`). */
  dispatchedAt?: number;
  /** `restart` dispatch: the turn this one replaces. */
  restartOf?: string;
  /** Continuation (D8): the interrupted turn this continues. */
  continues?: string;
  /** The holder label for `external` turns ("Claude Code · Terminal"). */
  externalLabel?: string;
  /** A queued turn promoted to a steer: the turn it went into (this one is then `cancelled`). */
  steeredInto?: string;
  /** A compaction (Claude /compact, Codex thread/compact/start) rather than a message. */
  compact?: boolean;
  /** The tree the files had before the turn (the checkpoint taken at start; local folders only). */
  checkpointBase?: string;
}

// ── items (§10.2) ─────────────────────────────────────────────────────────────────────────────────────────────────

export type ItemType =
  | "user_message"
  | "assistant_message"
  | "reasoning"
  | "command_execution"
  | "file_change"
  | "file_read"
  | "file_search"
  | "web_search"
  | "web_fetch"
  | "mcp_tool"
  | "dynamic_tool"
  | "subagent"
  | "background_task"
  | "todo_list"
  | "proposed_plan"
  | "approval_request"
  | "user_input_request"
  | "compaction"
  | "hook"
  | "image"
  | "checkpoint"
  | "system_notice"
  | "error"
  | "divider";

export type ItemStatus = "pending" | "running" | "completed" | "failed" | "declined" | "interrupted";

export interface TodoStep {
  text: string;
  status: "pending" | "in_progress" | "completed";
}

/**
 * What an item carries. One shape for every type: each type uses the fields that apply (listed per field). Large tool
 * output is kept as a head+tail preview (`output`) with the full text in `outputRef` (read with `agents.media`).
 */
export interface ItemPayload {
  /** user/assistant message text, reasoning summary, plan markdown, notice/error/divider text. */
  text?: string;
  /** A user_input_request's answers, by question id (or text): from the person's reply, or read back from a session
   *  file (the tool result). */
  answers?: Record<string, string[]>;
  /** A user_input_request's questions (kept on the item so a session read back from its file shows them). */
  questions?: AgentQuestion[];
  /** Tool items: the tool's name as the provider reported it ("Bash", "Edit", "mcp__github__search", …). */
  tool?: string;
  /** Tool items: the tool input (the provider's own shape). */
  input?: unknown;
  /** Tool items: the result text (a preview when long). */
  output?: string;
  /** The full output, stored beside the thread when over 64 KB. */
  outputRef?: string;
  /** Total output size in bytes when `output` is a preview. */
  outputBytes?: number;
  isError?: boolean;
  images?: AgentImage[];
  /** command_execution */
  command?: string;
  cwd?: string;
  exitCode?: number;
  durationMs?: number;
  /** file_change / file_read: the main path; file_change may list several. */
  path?: string;
  changes?: Array<{ path: string; kind?: "create" | "modify" | "delete" | "rename"; add?: number; del?: number; diff?: string }>;
  /** file_search / web_search query; web_fetch url. */
  query?: string;
  url?: string;
  /** mcp_tool: the server name. */
  server?: string;
  /** subagent / background_task */
  taskId?: string;
  subagentType?: string;
  description?: string;
  summary?: string;
  /** subagent progress (Claude task_progress): tokens, tool uses, the last tool. */
  tokens?: number;
  toolUses?: number;
  lastTool?: string;
  /** A running tool's elapsed time (tool_progress). */
  elapsedMs?: number;
  /** A background command or task (Stop applies). */
  background?: boolean;
  /** Claude's `tool_use_summary` for the work group this item is in. */
  groupLabel?: string;
  /** A dynamic / MCP tool's readable title. */
  title?: string;
  /** todo_list */
  steps?: TodoStep[];
  explanation?: string;
  /** approval_request / user_input_request / proposed_plan: the request it shows. */
  requestId?: string;
  /** hook */
  hook?: { name?: string; event?: string; outcome?: string; exitCode?: number; output?: string };
  /** compaction */
  trigger?: "manual" | "auto";
  preTokens?: number;
  postTokens?: number;
  /** system_notice: what kind of notice. */
  notice?: "retry" | "limit" | "reroute" | "denial" | "info" | "restart" | "warning";
  /** error / system_notice with a fixable cause. */
  failure?: AgentFailure;
  /** checkpoint: the turn's unified diff and the tree before it (pass to `agents.revert`). */
  diff?: string;
  checkpoint?: string;
  files?: number;
  added?: number;
  removed?: number;
  /** checkpoint from a live provider diff (Codex `turn/diff/updated`), replaced by the final one. */
  live?: boolean;
  /** divider */
  divider?: "external" | "restart" | "compaction" | "import" | "release" | "fork";
  /** user_message: the attachments sent with it; a steer's uuid and status. */
  attachments?: TurnAttachment[];
  steer?: { uuid: string; status: Steer["status"] };
  /** An earlier branch hidden behind "Earlier attempt" (Claude `/rewind`, §9.3). */
  superseded?: boolean;
}

export interface Item {
  itemId: string;
  threadId: ThreadId;
  turnId: string;
  /** Position in the turn. */
  ordinal: number;
  /** A subagent's children point at the subagent item. */
  parentItemId?: string;
  type: ItemType;
  status: ItemStatus;
  /** Claude record uuid(+#block) / Codex item id or call id. */
  nativeId?: string;
  /** Text is still arriving (live `item.append` frames carry it). */
  streaming: boolean;
  startedAt?: number;
  completedAt?: number;
  updatedAt: number;
  payload: ItemPayload;
}

// ── requests (approvals, questions, plan reviews) ─────────────────────────────────────────────────────────────────

export type RequestKind = "approval" | "question" | "plan_review" | "elicitation";
export type RequestStatus = "pending" | "answered" | "expired" | "cancelled";

export interface RequestPayload {
  /** approval / plan_review: the tool and its input. */
  tool?: string;
  args?: unknown;
  reason?: string;
  scope?: string;
  /** question */
  questions?: AgentQuestion[];
  /** plan_review: the plan markdown. */
  plan?: string;
  /** The answer, once answered. */
  decision?: PermissionDecision;
  /** Who answered: a client id, "provider" or "other_client". */
  answeredBy?: string;
  /** The provider's own id for it (requests are namespaced per thread in Melon). */
  providerRequestId?: string;
}

export interface ThreadRequest {
  requestId: string;
  threadId: ThreadId;
  turnId: string;
  itemId?: string;
  kind: RequestKind;
  status: RequestStatus;
  /** false = dies with the provider process (T3 "not_resumable"). */
  resumable: boolean;
  createdAt: number;
  resolvedAt?: number;
  payload: RequestPayload;
}

// ── live state (not persisted, §10.3) ─────────────────────────────────────────────────────────────────────────────

export type LivePhase =
  | "starting"
  | "requesting"
  | "thinking"
  | "streaming"
  | "tool"
  | "compacting"
  | "retrying"
  | "waiting_on_you"
  | "settling";

export interface RetryInfo {
  attempt: number;
  max?: number;
  delayMs?: number;
  why?: string;
}

/** The live overlay of a thread with a running turn: in `thread.live` frames and in snapshots. */
export interface ThreadLive {
  phase: LivePhase;
  hint?: string;
  since: number;
  retry?: RetryInfo;
  thinkingTokens?: number;
}

export interface ContextUsage {
  tokens: number;
  window?: number;
  /** Claude `getContextUsage()` categories, when known. */
  categories?: Array<{ name: string; tokens: number }>;
}

export interface ThreadUsage extends TurnUsage {
  /** "turn" counts add up (Claude), "session" counts replace (Codex). */
  scope?: "turn" | "session";
}

export interface SlashCommand {
  name: string;
  description?: string;
}

// ── threads ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** Queue held: after a Core restart (D8) or a Stop (T3 "queueHeld"). The next message the user sends releases it. */
export interface QueuePause {
  reason: "core_restart" | "stopped" | "usage_limit" | "provider_exited";
  since: number;
  resumesAt?: number;
}

export interface Thread {
  threadId: ThreadId;
  spaceId: SpaceId;
  provider: ThreadProvider;
  title: string;
  cwd: string;
  /** The selected model id (UI-facing). */
  model?: string;
  effort?: string;
  permissionMode: string;
  origin: ThreadOrigin;
  parentThreadId?: ThreadId;
  availability: AvailabilityState;
  activeTurnId?: string;
  /** The newest event sequence for this thread (snapshots carry it; replays resume from it). */
  lastSeq: number;
  createdAt: number;
  updatedAt: number;
  archivedAt?: number;
  deletedAt?: number;
  usage?: ThreadUsage;
  context?: ContextUsage;
  counts: { turns: number; queued: number; pendingRequests: number };
  /** Picked up from a session started outside Melon (today's `AgentRun.imported`). */
  imported?: AgentRun["imported"];
  /** The link to the native session (without its cursor). */
  nativeRef?: NativeRef;
  queuePaused?: QueuePause;
  /** "Take over when it closes" is armed (§8). */
  takeOverArmed?: boolean;
  /** Release requested while a turn ran: release at settle. */
  releaseAtSettle?: boolean;
  /** The status of the newest settled turn. */
  lastTurnStatus?: TurnStatus;
  /** Work the agent started in the background (commands, subagents, monitors) that still runs after its turn ended:
   *  the conversation shows "Waiting on 2 background tasks" instead of looking finished. Absent when there is none. */
  background?: { tasks: BackgroundTask[]; since: number };
  /** When the current (or last) turn began: the "Working for 12s" clock. */
  turnStartedAt?: number;
  slashCommands?: SlashCommand[];
  /** The legacy transcript file (agents/<run>/transcript.jsonl), for old clients. */
  transcriptPath?: string;
  /**
   * A picked-up session's history is still being read (§9.2): the newest part first ("recent"), then everything
   * before it ("history"), then subagent transcripts. Absent once it is all in; `error` when reading it failed.
   */
  importProgress?: ImportProgress;
}

export interface ImportProgress {
  phase: "recent" | "history" | "subagents" | "reparse";
  bytesDone: number;
  bytesTotal: number;
  startedAt: number;
  error?: string;
}

/** The shell stream's row per thread (`agents.subscribeSpace`): sidebar dots, tab badges, Melon Mobile lists. */
export interface ThreadSummary {
  threadId: ThreadId;
  spaceId: SpaceId;
  provider: ThreadProvider;
  title: string;
  availability: AvailabilityState;
  phase?: LivePhase;
  /** A request waits for the user. */
  needsYou: boolean;
  /** A turn settled since a client last had the thread open (on any device: a device that checks it clears it for all). */
  unseen: boolean;
  /** A device is working in this session right now (its tab is in view and the person is at it): the others stay quiet. */
  attended?: boolean;
  activeTurnId?: string;
  turnStartedAt?: number;
  queued: number;
  /** Background tasks still running after the turn ended (absent when none). */
  background?: number;
  lastTurnStatus?: TurnStatus;
  updatedAt: number;
}

// ── domain events (persisted, full-entity upserts, §10.1) ─────────────────────────────────────────────────────────

export type ThreadEventBody =
  | { type: "thread.upserted"; thread: Thread }
  | { type: "turn.upserted"; turn: Turn }
  | { type: "item.upserted"; item: Item }
  | { type: "request.upserted"; request: ThreadRequest }
  | { type: "ownership.changed"; availability: AvailabilityState; previous: AvailabilityState }
  | { type: "native_ref.upserted"; ref: NativeRef }
  | { type: "thread.deleted"; threadId: ThreadId };

export type ThreadEventType = ThreadEventBody["type"];

export type ThreadEvent = ThreadEventBody & {
  /** Global sequence (one stream per thread; gaps between a thread's seqs are other threads' events). */
  seq: number;
  eventId: string;
  threadId: ThreadId;
  turnId?: string;
  /** The command that caused it (absent for monitor/provider batches). */
  commandId?: string;
  at: number;
};

// ── live-only frames (§10.3) ──────────────────────────────────────────────────────────────────────────────────────

export type ThreadLiveFrame =
  /** Streamed text for an item. `from` = character offset: a client whose text is shorter than `from` refetches. */
  | { type: "item.append"; itemId: string; from: number; text: string; kind: "text" | "reasoning" | "tool_input" }
  /** The live overlay changed; `live: null` = no turn is running. */
  | { type: "thread.live"; live: ThreadLive | null }
  | { type: "tool.progress"; itemId: string; elapsedMs: number };

/** A chunk of a command's output (`agents.commandOutput` subscribers only, §11.3). */
export interface CommandOutputChunk {
  itemId: string;
  seq: number;
  chunk: string;
}

// ── subscribe / history / wait (§11, §12.5) ───────────────────────────────────────────────────────────────────────

export interface ThreadSnapshot {
  kind: "snapshot";
  seq: number;
  thread: Thread;
  /** The latest page of turns, oldest first (queued turns are in `queue`). */
  turns: Turn[];
  /** The items of those turns, by turn then ordinal. Streaming items carry the text accumulated so far. */
  items: Item[];
  /** Pending requests (and the ones resolved within the page). */
  requests: ThreadRequest[];
  live: ThreadLive | null;
  /** Queued turns in delivery order. */
  queue: Turn[];
  /** Pass to `agents.historyPage` for older history; null = this is everything. Opaque. */
  historyCursor: string | null;
  /** The thread's shared composer draft (null = none). Absent from older Cores. */
  draft?: AgentDraft | null;
}

export interface ThreadReplay {
  kind: "replay";
  /** Events after `afterSeq`, in order (at most 128 / 1 MiB; otherwise a snapshot is returned instead). */
  events: ThreadEvent[];
  /** The newest seq for the thread (= the last event's seq, or `afterSeq` when nothing changed). */
  seq: number;
  live: ThreadLive | null;
}

export type ThreadSubscribeResult = ThreadSnapshot | ThreadReplay;

/**
 * A page of older history. Pages are bounded by turns, items and bytes, so a turn too big for one page comes in parts:
 * the oldest turn of a page may then carry only its newest items (plus its user message), and the next page carries
 * the rest of it. Merge by id.
 */
export interface ThreadHistoryPage {
  turns: Turn[];
  items: Item[];
  requests: ThreadRequest[];
  /** Pass as `before` for the page before this one; null = nothing older. Opaque. */
  cursor: string | null;
}

// ── composer drafts and new-thread defaults ───────────────────────────────────────────────────────────────────────

/** A thread's composer draft, shared across devices (`agents.draft` / `agents.setDraft`, event `agent.draft`). */
export interface AgentDraft {
  /** The composer's text (markdown). "" only in `agent.draft` events: the draft was cleared. */
  text: string;
  /** Bumped on every change (compare-and-set base for `agents.setDraft`). */
  rev: number;
  /** Who wrote it last ("core" when a sent prompt cleared it). */
  deviceId: string;
  updatedAt: number;
}

/** `agents.setDraft`: the new rev, or a conflict (the draft changed since `baseRev`; nothing was written). */
export type SetDraftResult = { rev: number } | { conflict: true; current: AgentDraft | null };

/** The last model and effort used with a provider: the default for its new threads. */
export interface ProviderDefaults {
  model?: string;
  effort?: string;
}

/** `agents.defaults` (and event `agent.defaults`): per provider. */
export type AgentDefaults = Partial<Record<ThreadProvider, ProviderDefaults>>;

export type WaitUntil = "settled" | "needs_input" | "any";

export interface WaitResult {
  /** The turn's status (or the thread's last turn status when no turn was named and none is active). */
  status: TurnStatus | "idle";
  timedOut: boolean;
  turn?: Turn;
  /** The last assistant text of the turn, at most 4 KB. */
  lastAssistantText?: string;
  pendingRequests: ThreadRequest[];
}

// ── commands and their results (§12) ──────────────────────────────────────────────────────────────────────────────

export type QueueAction = "list" | "edit" | "cancel" | "reorder" | "promote_to_steer" | "send_now" | "resume";

/** Typed errors every agents RPC can return (RpcError.code). */
export type AgentErrorCode =
  | "busy"
  | "native_session_busy"
  | "unavailable"
  | "not_found"
  | "conflict"
  | "invalid_params"
  | "forbidden";

/** `details` of a `native_session_busy` error: what holds it and what the user can do instead (D3). */
export interface NativeSessionBusyDetails {
  state: "open_external" | "running_external";
  holder: Holder;
  /** Follow live, Queue for when it's free, Fork now, Take over when it closes. */
  choices: Array<"follow" | "queue" | "fork" | "take_over">;
}

/** What an accepted command returns. A retried command (same commandId) returns the first result. */
export interface CommandResult {
  commandId: string;
  /** The newest seq the command produced (wait for it to see the change in your stream). */
  seq: number;
  threadId?: ThreadId;
  turnId?: string;
  /** What happened: "started", "queued", "steered", "restarting", "deferred", "cancelled", "interrupted",
   *  "interrupting", "answered", "configured", "released", "armed", "noop", … */
  outcome: string;
  /** A retried command: this is the stored result of the first one. */
  duplicate?: boolean;
  /** Release: the command that continues the session in its CLI, run in `cwd`. */
  resumeCommand?: { command: string; cwd: string };
  /** Queue list. */
  queue?: Turn[];
}

/** Dispatch params (`agents.dispatch`). */
export interface DispatchParams {
  commandId: string;
  threadId: ThreadId;
  text: string;
  attachments?: TurnAttachment[];
  mode: DispatchMode;
  /** steer: the turn to steer into (refused with `conflict` when it is no longer the active turn). */
  targetTurnId?: string;
  /** What `auto` does while a turn runs (default "queue"). */
  followUp?: FollowUpBehavior;
}

// ── provider events (adapter → Core, §10.6) ───────────────────────────────────────────────────────────────────────

export type ProviderUsage = ThreadUsage;

/** One piece of background work an agent started. */
export interface BackgroundTask {
  id: string;
  kind: "command" | "agent" | "monitor" | "task";
  /** What it is, in the agent's words ("Run the browser suites"). */
  label?: string;
}

export type ProviderEvent =
  | { t: "native"; nativeId: string; path?: string }
  | { t: "turn.started"; providerTurnId: string; promptUuid?: string }
  /** The provider started a turn of its own while none of Melon's was open (Claude Code going on after a background
   *  task it started finished): Melon shows it as a turn with this id, ended by the next `turn.settled`. */
  | { t: "turn.own"; turnId: string; providerTurnId: string }
  /** The background work still running in the agent's process (the full list, replacing the last one). */
  | { t: "background"; tasks: BackgroundTask[] }
  | {
      t: "turn.settled";
      providerTurnId?: string;
      outcome: "completed" | "interrupted" | "failed";
      usage?: ProviderUsage;
      failure?: AgentFailure;
      /** The provider's own words for a failure. */
      message?: string;
      backgroundWork?: boolean;
    }
  /** `status`/`streaming` default to running/true for message and reasoning types, running/false otherwise. */
  | {
      t: "item.open";
      key: string;
      type: ItemType;
      nativeId?: string;
      parentKey?: string;
      payload: ItemPayload;
      status?: ItemStatus;
      streaming?: boolean;
    }
  | { t: "item.append"; key: string; kind: "text" | "reasoning" | "tool_input"; text: string }
  /** `turnId`: the Melon turn the item was opened in, when that isn't the active one (a background task that finishes
   *  after its turn settled). Absent = the active turn. */
  | { t: "item.update"; key: string; status?: ItemStatus; payload?: Partial<ItemPayload>; streaming?: boolean; turnId?: string }
  | { t: "request"; requestId: string; kind: RequestKind; resumable: boolean; payload: RequestPayload; itemKey?: string }
  | { t: "request.resolved"; requestId: string; by: "provider" | "other_client" }
  | { t: "steer.delivered" | "steer.unread"; promptUuid: string }
  | { t: "live"; phase?: LivePhase; hint?: string; retry?: RetryInfo; thinkingTokens?: number }
  | { t: "tool.progress"; key: string; elapsedMs: number }
  | { t: "command.output"; key: string; chunk: string; turnId?: string }
  | { t: "usage"; usage: ProviderUsage; context?: ContextUsage }
  | { t: "limits"; limit: PlanLimit }
  | { t: "meta"; title?: string; model?: string; effort?: string; permissionMode?: string; slashCommands?: SlashCommand[] }
  | { t: "exit"; code?: number; reason?: string };

// ── MCP (§14) ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** What an MCP client may do (T3 RuntimeMode + read-only). A client never launches or sends to a thread whose
 *  permission mode is broader than its own level, and never answers approvals. */
export type McpAccess = "read-only" | "approval-required" | "auto-accept-edits" | "auto" | "full-access";

/** A client of Melon's MCP server (`ag_mcp_clients`): one the user added or paired (external), or the token of one of
 *  Melon's own provider processes (session, revoked when the process exits). Tokens are only ever shown once. */
export interface McpClientInfo {
  clientId: string;
  label: string;
  kind: "external" | "session";
  access: McpAccess;
  /** Session clients: the thread whose provider process holds the token. */
  threadId?: ThreadId;
  createdAt: number;
  lastUsedAt?: number;
  revokedAt?: number;
}

/** The stdio bridge asked to be paired (first run of `melon-mcp` without a token). Melon asks the user. */
export interface McpPairingRequest {
  pairingId: string;
  /** "Claude Code (~/proj)" — what the client calls itself, and where it runs. */
  label: string;
  cwd?: string;
  pid?: number;
  requestedAt: number;
  expiresAt: number;
}

/** How to connect an MCP client to Melon (Settings ▸ Agents). */
export interface McpConnectInfo {
  /** The bridge launcher (an executable, then its arguments). null = this Core can't find its bridge. */
  command: string[] | null;
  /** `claude mcp add …` for Claude Code. */
  claudeCode: string | null;
  /** The `[mcp_servers.melon]` block for Codex's config.toml. */
  codexToml: string | null;
  /** The Core socket the bridge talks to (null = this Core has no local socket, e.g. a dev TCP Core). */
  socket: string | null;
}

/**
 * Melon's MCP server for one of its own provider processes (§14.1), handed to the runtime in `SpawnSpec.mcp` and in
 * the adapter request's `extra.melonMcp`. Bound to the thread: its access is the thread's permission mode.
 */
export interface MelonMcpSession {
  /** The server name to register it under ("melon"). */
  name: string;
  /** Claude (Agent SDK): pass as `options.mcpServers[name]`. An in-process `{ type: "sdk", name, instance }` server;
   *  live, not serializable, connect it once. */
  sdkServer?: unknown;
  /** A fresh in-process server like `sdkServer`, for a runtime that starts more than one `query()` (an instance can
   *  only be connected once). */
  newSdkServer?: () => unknown;
  /** Providers that start MCP servers themselves (Codex `mcp_servers.<name>`): the stdio bridge with a session token
   *  file. The token is revoked when the provider process exits. */
  stdio?: { command: string; args: string[]; env: Record<string, string> };
}
