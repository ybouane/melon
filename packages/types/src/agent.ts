/**
 * Provider-agnostic agent integration (PLAN.md §7.1). Melon does NOT build or
 * orchestrate agents; it integrates existing tools (Claude Code, Codex, OpenCode) and
 * normalizes their status into one event stream so the badges/Activity work uniformly.
 */
import type { AgentRunId, SpaceId } from "./ids.js";

/** A harness that runs a model (its SDK/CLI). One harness can serve several models. */
export type AdapterId = "claude" | "codex" | "cursor" | "opencode" | "mock" | (string & {});

/**
 * A selectable model (PLAN.md §7). The UI presents models; the Core routes each to the right
 * harness behind the scenes (Claude Code for Claude models, Codex for GPT models, …).
 */
export interface ModelInfo {
  /** Stable id selected in the UI (e.g. "claude-opus-4-8", "gpt-5-codex"). */
  id: string;
  /** Display name. */
  label: string;
  /** Which harness/SDK runs it. */
  harness: AdapterId;
  /** True when the harness's CLI/SDK is installed and runnable. */
  available: boolean;
  /** Reasoning-effort levels this model accepts (absent = the model has no effort knob). */
  efforts?: string[];
  defaultEffort?: string;
  /** Hidden by the provider (e.g. superseded) — kept out of pickers unless selected. */
  hidden?: boolean;
  description?: string;
}

/** Result of probing one harness on this machine: installed? which version? signed in as whom? */
export type ProviderStatus = "ready" | "warning" | "error" | "missing";
export interface ProviderHealth {
  status: ProviderStatus;
  installed: boolean;
  version?: string;
  /** Absolute path of the binary that will run (PATH hit, app bundle, or vendored SDK copy). */
  binaryPath?: string;
  auth: "authenticated" | "unauthenticated" | "unknown";
  /** How the user is signed in: subscription login vs API key. */
  authMethod?: "subscription" | "apikey" | "external";
  account?: { email?: string; plan?: string; organization?: string };
  /** One human sentence for the UI when status isn't "ready". */
  message?: string;
  slashCommands?: Array<{ name: string; description?: string }>;
  checkedAt: number;
}

/**
 * A selectable PLATFORM (a harness) shown in the new-session picker, with its models. The platform
 * is chosen up front and fixed for the session; the model can change within it (PLAN.md §7).
 */
export interface PlatformInfo {
  id: AdapterId;
  label: string;
  models: ModelInfo[];
  available: boolean;
  /** Shell command to install the harness CLI (shown / run when not available). */
  installHint?: string;
  /** Shell command that updates the CLI in place (offered when it is too old). */
  updateHint?: string;
  /** How the harness authenticates: an interactive login command, an API key, or nothing. */
  auth?: "oauth" | "apikey" | "none";
  /** Command that performs the interactive login (auth === "oauth"). */
  authHint?: string;
  /** Env var the harness reads when auth === "apikey" (e.g. OPENAI_API_KEY). */
  apiKeyEnv?: string;
  /** Docs/setup URL. */
  docsUrl?: string;
  /** Approx context-window size (tokens) of the platform's default model, for the context meter. */
  contextWindow?: number;
  /** Live detection result (installed / version / signed-in account). */
  health?: ProviderHealth;
  /**
   * The subscription's usage windows (5-hour, weekly, …) as the provider last reported them on this machine, newest
   * first by `at`. Only what Claude Code / Codex reported: absent until a session has run since the Core started.
   */
  planLimits?: PlanLimit[];
}

/** One plan usage window as the provider reported it. */
export interface PlanLimit {
  /** "five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet", "monthly", … */
  window: string;
  /** 0–1 of the window used. */
  used: number;
  /** epoch ms the window resets. */
  resetsAt?: number;
  status: "allowed" | "allowed_warning" | "rejected";
  /** epoch ms the provider reported it. */
  at: number;
}

/** Normalized lifecycle state, drives the ambient badges (PLAN.md §13.3). */
export type AgentState = "thinking" | "running" | "waiting" | "done" | "error";

export interface AgentRequest {
  /** Working directory — pre-set to the Space's folder (PLAN.md §7.2). */
  cwd: string;
  /** The user prompt / task. */
  prompt: string;
  /** Optional model override; otherwise the tool's default. */
  model?: string;
  /** Resume a previous session id if the adapter supports it. */
  resumeSessionId?: string;
  /** Files/notes to inject as context (convenience; the tool owns its real context). */
  contextFiles?: string[];
  /** Extra adapter-specific options, passed through untouched. */
  extra?: Record<string, unknown>;
}

export type PermissionDecision =
  | { decision: "allow"; remember?: boolean; /** Answers to a `question` event: question id → chosen labels / typed text. */ answers?: Record<string, string[]> }
  | { decision: "deny"; reason?: string };

/** One question the agent asks the user mid-turn (Claude's AskUserQuestion, Codex's request_user_input). */
export interface AgentQuestion {
  id: string;
  header?: string;
  question: string;
  options: Array<{ label: string; description?: string }>;
  multiSelect?: boolean;
  /** Free-text answers are welcome in addition to the options. */
  allowOther?: boolean;
  secret?: boolean;
}

/** An image a tool returned: inline base64 from the adapter; the Core moves it to a file and keeps only `ref`. */
export interface AgentImage {
  mime: string;
  data?: string;
  /** Name of the stored copy, read back with `agents.media`. */
  ref?: string;
  /** Where it lives on disk, when the image is a file the agent looked at. */
  path?: string;
}

/**
 * Why a turn failed, when it is one of the well-known reasons the user can act on. `action` is what fixes it: run the
 * provider's sign-in, install or update in a terminal, wait (`resetsAt`), retry, or reconnect the remote machine.
 */
export type AgentFailureKind =
  | "not_installed"
  | "signed_out"
  | "auth_expired"
  | "outdated"
  | "usage_limit"
  | "billing"
  | "rate_limited"
  | "overloaded"
  | "network"
  | "model_unavailable"
  | "start_timeout"
  | "disconnected";
export interface AgentFailure {
  kind: AgentFailureKind;
  action?: "install" | "signin" | "update" | "retry" | "reconnect";
  /** When a usage limit lifts (epoch ms). */
  resetsAt?: number;
  /** The provider's own words, for the details line. */
  detail?: string;
}

/** Normalized event stream every adapter emits (PLAN.md §7.1). `at` is when the Core received it (epoch ms). */
export type AgentEvent = (
  /** A system message may carry `failure`: a turn that ended for a reason the user can fix, with what to do. */
  | { t: "message"; role: "user" | "assistant" | "system"; text: string; failure?: AgentFailure }
  /** A streaming assistant-text delta for the in-progress turn (premium token streaming). */
  | { t: "delta"; text: string }
  | { t: "tool_call"; tool: string; args: unknown; id: string }
  | { t: "tool_result"; id: string; result: unknown; isError?: boolean; images?: AgentImage[] }
  | { t: "rate_limit"; status: "allowed" | "allowed_warning" | "rejected"; window?: string; /** epoch ms */ resetsAt?: number; /** 0–1 */ utilization?: number }
  | { t: "question"; id: string; questions: AgentQuestion[] }
  | { t: "permission_request"; id: string; tool: string; args: unknown; scope?: string; reason?: string }
  /**
   * Token usage as the provider reports it. `scope` says what the counts cover: "turn" (Claude's result: add them up for
   * the session) or "session" (Codex's thread totals: the latest replaces the last). Input includes cached tokens.
   * `costUsd` is Claude's own API-price figure for the session so far.
   */
  | {
      t: "usage";
      inputTokens: number;
      outputTokens: number;
      cachedInputTokens?: number;
      reasoningTokens?: number;
      scope?: "turn" | "session";
      costUsd?: number;
      contextTokens?: number;
      contextWindow?: number;
    }
  /** The agent's reasoning summary (streamed). Shown collapsed in the work log. */
  | { t: "thinking"; text: string }
  /** Reasoning as it streams; the matching `thinking` event replaces what streamed. */
  | { t: "thinking_delta"; text: string }
  /** The agent's own checklist (Codex plan updates, Claude TodoWrite). Replaces the previous plan. */
  | { t: "plan"; steps: Array<{ text: string; status: "pending" | "in_progress" | "completed" }>; explanation?: string }
  /** Unified diff of everything the current turn changed so far. */
  | { t: "diff"; diff: string; /** Tree id of the files before the turn: pass to agents.revert to undo it. */ checkpoint?: string }
  | { t: "file_changed"; path: string; kind: "create" | "modify" | "delete" }
  | { t: "status"; state: AgentState }
  | { t: "session"; sessionId: string }
) & { at?: number };

export interface AdapterCaps {
  mcp: boolean;
  subagents: boolean;
  streaming: boolean;
  permissions: boolean;
  resume: boolean;
}

/**
 * The adapter interface implemented per provider (PLAN.md §7.1). Lives in
 * @melon/agent-adapters; the Core's `agents` module owns instances.
 */
export interface AgentAdapter {
  readonly id: AdapterId;
  /**
   * Begin the session and return its long-lived normalized event stream. For multi-turn harnesses
   * (e.g. Claude) the stream stays open across turns; `req.prompt` is the first turn.
   */
  start(req: AgentRequest): AsyncIterable<AgentEvent>;
  /** Push a follow-up user turn into a live session (multi-turn adapters only). */
  send?(text: string): void;
  /** Deliver a message INTO the running turn (steering) instead of after it. Absent = not supported. */
  steer?(text: string): void;
  /** Switch the model mid-session (best-effort). */
  setModel?(model: string): void;
  /** Switch the reasoning effort mid-session, from the next turn on (best-effort). */
  setEffort?(effort: string): void;
  /** Switch the permission mode mid-session (default|acceptEdits|plan|bypassPermissions|…). */
  setPermissionMode?(mode: string): void;
  respondToPermission(id: string, decision: PermissionDecision): void;
  interrupt(): void;
  /** End the session for good and stop its provider process (its Space was deleted). */
  close?(): void;
  /** Free up context in the live session (Claude's /compact, Codex's thread/compact/start). Absent = not supported. */
  compact?(): void;
  /** Resolves once the provider process has exited (so another may safely take over the same session). */
  exited?(): Promise<void>;
  /** The provider process's pid on this machine, once it runs (Melon excludes its own processes from external-holder
   *  detection). Undefined for a process on another host. */
  pid?(): number | undefined;
  capabilities(): AdapterCaps;
}

/** A long-lived agent run as the Core tracks it (a resource, independent of tabs). */
/** A Claude Code or Codex session started outside Melon (in a terminal, the Codex app), found on disk for a Space. */
export interface NativeSessionInfo {
  provider: "claude" | "codex";
  /** The provider's own id: Claude's session UUID or Codex's thread id. */
  sessionId: string;
  cwd: string;
  title: string;
  model?: string;
  startedAt: number;
  updatedAt: number;
  messageCount: number;
  /** A very long session: the count covers only its start and its latest part. */
  partial?: boolean;
  /** The Melon session already linked to it (picked up before, or started in Melon). */
  runId?: AgentRunId;
  /** The app that ran it, in words ("Claude Code", "Codex app", "VS Code", …). */
  sourceLabel?: string;
  /** The first thing you asked, one line. */
  firstPrompt?: string;
  /** The folder it ran in, short ("~/Projects/foo", the home folder of the machine it's on). */
  folder?: string;
  /** It ran in the Space's folder (or below it). */
  inSpace?: boolean;
  /** Its folder no longer exists on that machine (unknown on a plain-SSH host: left out). */
  missing?: boolean;
  /** Already open in another Space as a Melon session (that Space's name): carry on there. */
  openIn?: string;
  /** Open or running in another program right now (§9.1 "Running in Terminal"); absent = nobody has it loaded. */
  availability?: { state: "open_external" | "running_external"; label: string };
}

/** A page of earlier sessions (`agents.searchSessions`). */
export interface NativeSessionPage {
  sessions: NativeSessionInfo[];
  /** Another page follows (ask with `offset` = how many you have). */
  hasMore: boolean;
  /** Matches counted so far; the full count when `complete`. */
  matched: number;
  complete: boolean;
}

export interface AgentRun {
  id: AgentRunId;
  /** The Space (project) this run belongs to. */
  spaceId: SpaceId;
  /** The harness running it. */
  adapter: AdapterId;
  /** The selected model id (UI-facing), if model-routed. */
  model?: string;
  /** Current permission mode (default|acceptEdits|plan|bypassPermissions|…). */
  permissionMode?: string;
  /** Reasoning effort (low|medium|high|xhigh|max), as picked at start or changed since. */
  effort?: string;
  cwd: string;
  state: AgentState;
  title: string;
  startedAt: number;
  /** When the current (or last) turn began — the "Working for 12s" clock. */
  turnStartedAt?: number;
  endedAt?: number;
  /** Follow-ups waiting for the running turn to end, oldest first. */
  queued?: { id: string; text: string; at: number }[];
  /** Rolling totals surfaced where the tool exposes them. */
  usage?: { inputTokens: number; outputTokens: number; costUsd?: number };
  /** Path to the persisted transcript (agents/<run>/transcript.jsonl). */
  transcriptPath: string;
  /** Picked up from a session started outside Melon: which one, and when. */
  imported?: {
    provider: "claude" | "codex";
    sessionId: string;
    at: number;
    /** It runs in a folder outside the Space's: that folder, short ("~/Projects/other"). */
    folder?: string;
    /** Its own folder was gone, so it carries on in the Space's folder: where it ran before. */
    movedFrom?: string;
  };
}
