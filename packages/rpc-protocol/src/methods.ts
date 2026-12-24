/**
 * The typed RPC method contract (view → Core intents that return a result).
 * One source of truth shared by the Core server and the typed client.
 *
 * Naming: "<module>.<method>". Each entry declares its params and result.
 */
import type {
  ActivitySnapshot,
  AgentDefaults,
  AgentDraft,
  AgentEvent,
  AgentRequest,
  AgentRun,
  AgentRunId,
  AvailabilityState,
  Backlink,
  NoteNode,
  NoteSearchHit,
  CommandOutputChunk,
  CommandResult,
  DispatchParams,
  Item,
  QueueAction,
  Thread,
  ThreadHistoryPage,
  ThreadId,
  SetDraftResult,
  ThreadSubscribeResult,
  ThreadSummary,
  WaitResult,
  WaitUntil,
  FsEntry,
  GitBranch,
  GitCommitInfo,
  GitFileDiff,
  GitPullRequest,
  GitStatus,
  GitWorktree,
  LspCapabilities,
  McpAccess,
  McpClientInfo,
  McpConnectInfo,
  McpPairingRequest,
  McpServerInfo,
  ModelInfo,
  NativeSessionInfo,
  NativeSessionPage,
  Note,
  PermissionDecision,
  PlatformInfo,
  Profile,
  SearchHit,
  Space,
  SpaceId,
  SshHost,
  SshCheckResult,
  SshResolved,
  SpaceSync,
  Task,
  TaskDetails,
  TaskStatus,
  TerminalSession,
} from "@melon/types";
import type {
  AccountAccessInfo,
  DeviceBasis,
  DeviceInfo,
  EnvironmentSummary,
  Invitation,
  PairingRequest,
  RemoteSettingsInfo,
  RouteConfig,
  ServiceStatus,
  SignedServerEndpoint,
  SpaceConnection,
  TunnelStatusInfo,
  DiscoveryStatusInfo,
} from "./remote.js";

export interface RpcMethods {
  // ── spaces ────────────────────────────────────────────────────────────────
  "spaces.list": { params: Record<string, never>; result: Space[] };
  "spaces.get": { params: { id: SpaceId }; result: Space | null };
  "spaces.create": {
    params: {
      /** A specific id (a Space synced from another device keeps its id); ignored if invalid or taken. */
      id?: string;
      name: string;
      folder?: { path?: string; remote?: string; ssh?: string; environmentId?: string; remoteSpaceId?: string };
      profileId?: string;
      icon?: string;
      accent?: string;
      accent2?: string;
      background?: string;
      sync?: SpaceSync;
    };
    result: Space;
  };
  "spaces.update": { params: { id: SpaceId; patch: Partial<Space> }; result: Space };
  "spaces.delete": { params: { id: SpaceId }; result: void };
  "spaces.reorder": { params: { order: string[] }; result: boolean };
  "ssh.disconnect": { params: { spaceId: string }; result: { killed: number } };
  "spaces.open": { params: { id: SpaceId }; result: void };
  "spaces.close": { params: { id: SpaceId }; result: void };
  "spaces.saveLayout": { params: { id: SpaceId; name: string; tree: unknown }; result: void };

  // ── profiles ──────────────────────────────────────────────────────────────
  "profiles.list": { params: Record<string, never>; result: Profile[] };
  "profiles.create": { params: { name: string }; result: Profile };
  "profiles.delete": { params: { id: string }; result: boolean };

  // ── fs ────────────────────────────────────────────────────────────────────
  "fs.tree": { params: { spaceId: SpaceId; dir: string }; result: FsEntry[] };
  /** `forPage`: read for a preview of that HTML file, which isn't trusted: only what its page may use (core/src/modules/page-assets.ts). */
  "fs.read": { params: { spaceId: SpaceId; path: string; forPage?: string }; result: { content: string; /** Names these contents, for `fs.write`'s `base`. */ version?: string } };
  "fs.readBase64": { params: { spaceId: SpaceId; path: string; forPage?: string }; result: { dataBase64: string } };
  // Part of a file (at most 4 MB per call) and the file's size: downloads too big for one message.
  "fs.readRange": { params: { spaceId: SpaceId; path: string; offset: number; length: number }; result: { dataBase64: string; size: number } };
  // Archive a folder (recursively) and return it base64-encoded, for "Download" of a whole directory.
  // Local spaces produce a .zip; remote (SSH) spaces produce a .tar.gz (universally available on the host).
  // `filename` carries the right extension so the caller just saves it.
  "fs.archiveBase64": { params: { spaceId: SpaceId; path: string }; result: { dataBase64: string; filename: string } };
  /** Archive a folder into a temp file for download; read it with fs.archiveRange, then fs.archiveDone. */
  /** Archive a folder (`path`) or a selection (`paths`, each under its own name) into one file to read in pieces;
   *  `name` names it (without the extension). */
  "fs.archiveStart": {
    params: { spaceId: SpaceId; path?: string; paths?: string[]; name?: string };
    result: { id: string; filename: string; size: number };
  };
  /** The system's folder dialog on the machine the Core runs on; `path` is null when cancelled. Rejects when there is no dialog. */
  "fs.pickFolder": { params: { title?: string }; result: { path: string | null } };
  /** One file or folder of a Space saved into a folder chosen with fs.pickFolder, or `dest: "downloads"` for the Downloads folder (never overwriting); the name it got. */
  "fs.downloadLink": { params: { spaceId: SpaceId; path: string }; result: { url: string; name: string; size: number } };
  "fs.saveToFolder": { params: { spaceId: SpaceId; path: string; dest: string }; result: { name: string; folder: string } };
  "fs.archiveRange": { params: { spaceId: SpaceId; id: string; offset: number; length: number }; result: { dataBase64: string; size: number } };
  "fs.archiveDone": { params: { spaceId: SpaceId; id: string }; result: { ok: boolean } };
  /** Saved in the encoding the file has. With `base` (the `version` it was read at), a file that changed since is left alone: `conflict`. */
  "fs.write": { params: { spaceId: SpaceId; path: string; content: string; base?: string }; result: { version?: string } };
  "fs.mkdir": { params: { spaceId: SpaceId; path: string }; result: void };
  "fs.rename": { params: { spaceId: SpaceId; from: string; to: string }; result: void };
  "fs.delete": { params: { spaceId: SpaceId; path: string }; result: void };
  "fs.copy": { params: { spaceId: SpaceId; from: string; to: string }; result: void };
  "fs.upload": { params: { spaceId: SpaceId; path: string; dataBase64: string }; result: void };
  "fs.uploadChunk": {
    params: { spaceId: SpaceId; path: string; dataBase64: string; offset: number; final?: boolean };
    result: { bytes: number };
  };
  "fs.reveal": { params: { spaceId: SpaceId; path: string }; result: { ok: boolean; remote?: boolean } };
  /** Metadata for one path, local or remote. A missing path resolves `exists: false` rather than rejecting. */
  /** Where a typed path leads (relative to the Space's folder, absolute or `~`), as listings name it; null: nowhere. */
  "fs.resolve": { params: { spaceId: SpaceId; path: string }; result: { path: string; kind: "file" | "dir" } | null };
  "fs.stat": {
    params: { spaceId: SpaceId; path: string };
    result: { exists: boolean; kind?: "file" | "dir"; size?: number; mtime?: number; writable?: boolean };
  };

  // ── git (assumes the Space's folder IS the repo) ──────────────
  /** The repository a path is in: its top folder (absolute), or null when it isn't in one. */
  "git.repoOf": { params: { spaceId: SpaceId; path: string }; result: { root: string | null } };
  "git.status": { params: { spaceId: SpaceId; /** Another repository than the Space folder's (a path in or outside it). */ repo?: string }; result: GitStatus };
  "git.diff": {
    params: { spaceId: SpaceId; /** Another repository than the Space folder's (a path in or outside it). */ repo?: string; path?: string; staged?: boolean };
    result: GitFileDiff[];
  };
  /**
   * The Git app's diff: like git.diff but keeps binary, rename-only and mode-only files, and also covers an
   * untracked file (`untracked`) or a whole commit (`commit`, against its first parent).
   */
  "git.diffDetail": {
    params: { spaceId: SpaceId; /** Another repository than the Space folder's (a path in or outside it). */ repo?: string; path?: string; staged?: boolean; untracked?: boolean; commit?: string };
    result: GitFileDiff[];
  };
  "git.stage": { params: { spaceId: SpaceId; /** Another repository than the Space folder's (a path in or outside it). */ repo?: string; paths: string[] }; result: void };
  "git.unstage": { params: { spaceId: SpaceId; /** Another repository than the Space folder's (a path in or outside it). */ repo?: string; paths: string[] }; result: void };
  /** Discard working-tree changes for the given paths (revert tracked to HEAD, remove untracked). */
  "git.discard": { params: { spaceId: SpaceId; /** Another repository than the Space folder's (a path in or outside it). */ repo?: string; paths: string[] }; result: void };
  /** `paths` commits exactly those files (staging them first) and leaves anything else staged alone. */
  "git.commit": { params: { spaceId: SpaceId; /** Another repository than the Space folder's (a path in or outside it). */ repo?: string; message: string; paths?: string[]; /** Refuse if HEAD moved to another branch since the UI looked (T3 fixed commits landing on a switched branch). */ expectBranch?: string }; result: GitCommitInfo };
  "git.branches": { params: { spaceId: SpaceId; /** Another repository than the Space folder's (a path in or outside it). */ repo?: string }; result: GitBranch[] };
  "git.checkout": { params: { spaceId: SpaceId; /** Another repository than the Space folder's (a path in or outside it). */ repo?: string; branch: string; create?: boolean }; result: void };
  "git.log": { params: { spaceId: SpaceId; /** Another repository than the Space folder's (a path in or outside it). */ repo?: string; limit?: number }; result: GitCommitInfo[] };
  "git.push": { params: { spaceId: SpaceId; /** Another repository than the Space folder's (a path in or outside it). */ repo?: string }; result: void };
  "git.pull": { params: { spaceId: SpaceId; /** Another repository than the Space folder's (a path in or outside it). */ repo?: string }; result: void };
  // Worktrees — list/add/remove/prune; each mutation returns the fresh list.
  "git.worktrees": { params: { spaceId: SpaceId; /** Another repository than the Space folder's (a path in or outside it). */ repo?: string }; result: GitWorktree[] };
  "git.worktreeAdd": {
    params: { spaceId: SpaceId; /** Another repository than the Space folder's (a path in or outside it). */ repo?: string; path?: string; branch?: string; commitish?: string; force?: boolean };
    result: GitWorktree[];
  };
  "git.worktreeRemove": { params: { spaceId: SpaceId; /** Another repository than the Space folder's (a path in or outside it). */ repo?: string; path: string; force?: boolean }; result: GitWorktree[] };
  "git.worktreePrune": { params: { spaceId: SpaceId; /** Another repository than the Space folder's (a path in or outside it). */ repo?: string }; result: GitWorktree[] };
  /** Which of the given Space-relative paths are git-ignored (for explorer dimming). */
  "git.ignored": { params: { spaceId: SpaceId; /** Another repository than the Space folder's (a path in or outside it). */ repo?: string; paths: string[] }; result: string[] };
  // GitHub PRs via `gh`
  "git.prList": { params: { spaceId: SpaceId; /** Another repository than the Space folder's (a path in or outside it). */ repo?: string }; result: GitPullRequest[] };
  "git.prCreate": {
    params: { spaceId: SpaceId; /** Another repository than the Space folder's (a path in or outside it). */ repo?: string; title: string; body?: string; base?: string; draft?: boolean };
    result: GitPullRequest;
  };

  // ── pty (I/O flows over streams; these are control ops) ─────────────────────
  "pty.create": {
    /** `warm`: this client shows `warmOutput`, so it may take a shell already started in the Space's folder. */
    params: { spaceId: SpaceId; cwd?: string; cols: number; rows: number; shell?: string; sid?: string; warm?: boolean; /** The caller's downlink (`MelonClient.subscriberId`): the output goes there, not to every page. */ sub?: string };
    /** `scrollback` (when present) is the prior session's output to replay before the fresh shell. `warmOutput`: what a
     *  shell that was already waiting printed (its prompt), to show as live output. */
    result: TerminalSession & { scrollback?: string; warmOutput?: string };
  };
  /** Start a shell in a local Space's folder ahead of its first terminal (one per Space; the next terminal takes it). */
  "pty.prewarm": { params: { spaceId: SpaceId }; result: { warming: boolean } };
  "pty.prewarmDrop": { params: { spaceId: SpaceId }; result: Record<string, never> };
  /** Re-attach a client to a live, Core-owned terminal: returns its bounded scrollback; output keeps streaming. */
  "pty.attach": {
    params: { id: string; cols?: number; rows?: number; /** As in `pty.create`. */ sub?: string };
    result: TerminalSession & { scrollback: string };
  };
  "pty.resize": { params: { id: string; cols: number; rows: number }; result: void };
  "pty.kill": { params: { id: string }; result: void };
  "pty.list": { params: { spaceId: SpaceId }; result: TerminalSession[] };

  // ── terminal launch (a tool's button starting a command in a new terminal; core/src/modules/terminalLaunch.ts) ──
  /** Leave `command` for the terminal about to open; it takes it once, by the ticket. Always this computer's Core. */
  "terminal.stageCommand": { params: { command: string; spaceId?: SpaceId }; result: { ticket: string } };
  /** `null`: no such ticket (used, expired, made up) or it was for another Space. */
  "terminal.takeCommand": { params: { ticket: string; spaceId?: SpaceId }; result: { command: string | null } };

  // ── ssh (remote spaces) ───────────────────────────────────────────────────
  "ssh.hosts": { params: Record<string, never>; result: SshHost[] };
  "ssh.check": { params: { host: string }; result: SshCheckResult };
  "ssh.resolve": { params: { host: string }; result: SshResolved | null };
  "ssh.hostKeys": { params: { host: string }; result: { type: string; fingerprint: string }[] };
  "ssh.trust": { params: { host: string }; result: SshCheckResult };
  "ssh.setupKey": { params: { host: string; password: string }; result: SshCheckResult & { createdKey?: string } };
  "ssh.listDir": { params: { host: string; path: string }; result: { path: string; dirs: string[] } };
  /** This computer's folders, for the Space editor's folder browser. `path` empty or `~` is the home folder. */
  "local.listDir": {
    params: { path?: string };
    result: { path: string; dirs: string[]; home: string; places: { title: string; path: string; kind: "home" | "folder" | "disk" | "drive" }[] };
  };
  /** Keep a password for the host in memory (this session only) and connect with it. */
  "ssh.signIn": { params: { host: string; password: string }; result: SshCheckResult };
  "ssh.signOut": { params: { host: string }; result: { ok: boolean } };
  /** Password requests still waiting for an answer (shown again by an app that reconnected). */
  "ssh.pendingPasswords": { params: Record<string, never>; result: { requestId: string; host: string; attempt: number }[] };
  /** The app's answer to an `ssh.passwordRequest` event; null = cancelled. */
  "ssh.answerPassword": { params: { requestId: string; password: string | null }; result: { ok: boolean } };
  /** This computer's public SSH key (id_ed25519, id_ecdsa or id_rsa), or null. */
  /** Arc's sidebar (Spaces, pinned tabs and folders, open tabs, Favorites) for the import; `found: false` without Arc. */
  "spaces.importArc": {
    params: { dark?: boolean };
    result: { found: boolean; error?: string; spaces?: unknown[]; favorites?: unknown[]; otherFavorites?: Record<string, unknown[]> };
  };
  "ssh.publicKey": { params: Record<string, never>; result: { key: string | null } };
  /** Facts about the environment this Core runs on (used to expand `~` for remote Spaces). */
  "remote.info": {
    params: Record<string, never>;
    result: {
      home: string;
      hostname: string;
      platform: string;
      arch: string;
      version: string;
      /** This Core's environment id + key fingerprint (absent when Melon Remote state is unavailable). */
      environmentId?: string;
      fingerprint?: string;
    };
  };

  // ── agents (integration + normalized status) ────────────────────
  // The UI picks a MODEL; the Core routes it to the right harness (Claude Code / Codex / Cursor).
  "agents.models": { params: Record<string, never>; result: ModelInfo[] };
  "agents.platforms": { /** `spaceId` routes to the environment that owns the Space: providers belong to the machine they run on. */
    params: {
      force?: boolean;
      spaceId?: SpaceId;
      /** Ask the providers for the plan's usage now (the usage popover's refresh) instead of only the last reported. */
      refreshUsage?: boolean;
    };
    result: PlatformInfo[] };
  // Dynamic per-platform detection: the models the user actually has access to, AFTER auth (queries the
  // provider's REST model list when an API key is set, else the curated default list).
  // A cheap installed / signed-in check, polled while the setup card waits for a sign-in to finish in a terminal.
  // `signedIn` is null when the platform can't tell cheaply (or the Space runs on an SSH host).
  "agents.authStatus": { params: { platform: string; spaceId?: SpaceId }; result: { installed: boolean; signedIn: boolean | null } };
  // Claude Code / Codex sessions started outside Melon whose folder is this Space's, newest first (T3's import).
  "agents.nativeSessions": { params: { spaceId: SpaceId }; result: NativeSessionInfo[] };
  // Pick one up: a Melon session linked to the native one, with its history, that resumes it on the next message.
  // Picking up a session that's already linked returns that session.
  // The same, a page at a time and searchable, from this Space's folder or every folder on the Space's machine. A row
  // outside the Space's folder names its folder; one already open in another Space says which.
  "agents.searchSessions": {
    params: { spaceId: SpaceId; scope?: "space" | "all"; query?: string; offset?: number; limit?: number };
    result: NativeSessionPage;
  };
  // `scope: "all"` finds it in any folder (it then runs in its own folder). `inSpaceFolder`: its folder is gone, carry on
  // in the Space's folder instead — only where the provider can (Codex; Claude Code resumes only in the folder it ran in).
  "agents.importSession": {
    params: { spaceId: SpaceId; provider: "claude" | "codex"; sessionId: string; scope?: "space" | "all"; inSpaceFolder?: boolean; /** Open in another Space: bring it to this one. */ moveHere?: boolean };
    result: { runId: AgentRunId };
  };
  "agents.detectModels": { params: { platform: string; spaceId?: SpaceId }; result: ModelInfo[] };
  /** Sign-in and install steps Melon runs itself (Grok Build's browser sign-in, Antigravity's download). "signIn"
   *  returns the page to open and finishes in the background: poll `agents.authStatus`. */
  "agents.providerAction": {
    params: { platform: string; action: "signIn" | "signOut" | "cancel" | "install"; spaceId?: SpaceId };
    result: { url?: string };
  };
  "agents.start": {
    /** `parentThreadId`: the thread that launched it over MCP (recorded only for MCP callers). */
    params: { spaceId: SpaceId; model: string; request: AgentRequest; parentThreadId?: ThreadId };
    result: AgentRun;
  };
  "agents.list": { params: { spaceId?: SpaceId }; result: AgentRun[] };
  "agents.history": { params: { runId: AgentRunId }; result: AgentEvent[] };
  /** Sequenced event log for a run (durable, SQLite-backed): fetch everything after `afterSeq` to resync after a
   *  reconnect or Core restart. `headSeq` is the newest sequence number for the run. */
  "agents.events": {
    params: { runId: AgentRunId; afterSeq?: number };
    result: { events: { seq: number; ts: number; event: AgentEvent }[]; headSeq: number };
  };
  /** An image a tool returned (`AgentImage.ref`), as a data URL. */
  "agents.media": { params: { runId: AgentRunId; ref: string }; result: { dataUrl: string } };
  /** An image file the run's agent referred to (anywhere on this machine, image types only), as a data URL. */
  "agents.readImage": { params: { runId: AgentRunId; path: string }; result: { dataUrl: string } };
  "agents.permission": {
    params: { runId: AgentRunId; requestId: string; decision: PermissionDecision };
    result: void;
  };
  "agents.revert": { params: { runId: AgentRunId; checkpoint: string }; result: { paths: string[] } };
  /** Stop a turn (§12.4): a queued one is cancelled, one not yet handed to the provider ends at once, a running one is
   *  interrupted (closed after 10 s without an answer). `runId` (old clients) = `threadId`; no `turnId` = the active
   *  turn. An accepted interrupt never ends the turn as completed. */
  "agents.interrupt": {
    params: { runId?: AgentRunId; threadId?: ThreadId; turnId?: string; commandId?: string };
    result: CommandResult | void;
  };
  /** Free up context: Claude's /compact, Codex's thread/compact/start. */
  "agents.compact": { params: { runId: AgentRunId; commandId?: string }; result: void };
  /** A follow-up turn. While a turn is running, `queue` (default) holds it until the turn ends (listed on
   *  `AgentRun.queued`); `steer` delivers it into the running turn now (Claude `priority: "now"`, Codex `turn/steer`). */
  "agents.sendMessage": { params: { runId: AgentRunId; text: string; mode?: "queue" | "steer" }; result: void };
  /** Drop a queued follow-up, or send it into the running turn right away. */
  "agents.queued": { params: { runId: AgentRunId; id: string; action: "remove" | "steer" }; result: void };
  "agents.setModel": { params: { runId: AgentRunId; model: string }; result: void };
  "agents.setPermission": { params: { runId: AgentRunId; mode: string }; result: void };
  "agents.getMelonMcp": { params: { runId: AgentRunId }; result: { enabled: boolean } };
  "agents.setMelonMcp": { params: { runId: AgentRunId; enabled: boolean }; result: void };
  "agents.setEffort": { params: { runId: AgentRunId; effort: string }; result: void };

  // ── agent threads (docs/AGENT-SESSIONS.md; a thread's id is its run id) ─────────────────────────────────────
  // Every mutating call takes a client-generated `commandId` (a retry returns the first result) and fails with a typed
  // RpcError code: busy | native_session_busy | unavailable | not_found | conflict | invalid_params | forbidden.
  //
  // Streaming (§11): `subscriberId` names the event downlink that should receive the thread's frames — the id passed as
  // `GET /__melon/events?sub=<id>` (a remote session's own id is used instead, whatever it sends). After subscribing,
  // `agent.thread` / `agent.live` events for the thread reach that downlink only. Dedupe by seq; resubscribe with
  // `afterSeq` after a reconnect.
  /** `snapshot`: a smaller first snapshot (each bound at most the default); a phone opens with the turns it shows. */
  "agents.subscribe": { params: { threadId: ThreadId; afterSeq?: number; subscriberId?: string; snapshot?: { turns?: number; items?: number; bytes?: number } }; result: ThreadSubscribeResult };
  "agents.unsubscribe": { params: { threadId: ThreadId; subscriberId?: string }; result: void };
  /**
   * This device is working in the session now (its tab is in view and the person moved the pointer or touched the screen in
   * the last 5 minutes): sent every 30 s while that holds, `active: false` when it stops. The session counts as read, and no
   * other device raises a notification for it while a heartbeat is fresh.
   */
  "agents.present": { params: { threadId: ThreadId; active?: boolean }; result: void };
  /** The shell stream: thread summaries of a Space (or every Space), then `agent.shell` events as they change. */
  "agents.subscribeSpace": {
    params: { spaceId?: SpaceId; subscriberId?: string };
    /** `defaults`: the new-thread defaults (= `agents.defaults`), absent from older Cores. */
    result: { threads: ThreadSummary[]; defaults?: AgentDefaults };
  };
  "agents.unsubscribeSpace": { params: { spaceId?: SpaceId; subscriberId?: string }; result: void };
  "agents.thread": { params: { threadId: ThreadId }; result: Thread };
  /** The Space's sessions that wait for an answer, by name only (the Tasks page's day). */
  "agents.waiting": { params: { spaceId: SpaceId }; result: { threadId: ThreadId; title: string }[] };
  "agents.threads": { params: { spaceId?: SpaceId; includeArchived?: boolean }; result: Thread[] };
  /** Older history (T3 paging): at most `maxTurns` turns (default 10, max 50), ~200 items and ~512 KB per page; a
   *  bigger turn comes in parts. `before` = the snapshot's `historyCursor` or the last page's `cursor` (opaque). */
  "agents.historyPage": { params: { threadId: ThreadId; before?: string; maxTurns?: number }; result: ThreadHistoryPage };
  /** The thread's shared composer draft; null when there is none. */
  "agents.draft": { params: { threadId: ThreadId }; result: AgentDraft | null };
  /** Save the draft, compare-and-set: written only when `baseRev` is the current rev (or 0 and there is no draft text);
   *  otherwise `{conflict, current}` and nothing changes. Empty text clears it. Then `agent.draft` to the thread's
   *  subscribers. A sent prompt (`agents.dispatch`, `agents.sendMessage`) clears the draft (rev + 1). */
  "agents.setDraft": { params: { threadId: ThreadId; text: string; baseRev: number; deviceId: string }; result: SetDraftResult };
  /** The last model/effort used per provider (updated on configure and dispatch): the default for new threads. */
  "agents.defaults": { params: Record<string, never>; result: AgentDefaults };
  /** All items of one turn (or a subagent's children), or just `itemIds` of it (a stream gap refetch). */
  "agents.items": { params: { threadId: ThreadId; turnId: string; parentItemId?: string; itemIds?: string[] }; result: Item[] };
  /** Send a message (§12.1): auto | start | queue | steer | restart | defer. */
  "agents.dispatch": { params: DispatchParams; result: CommandResult };
  /** Queued turns (§12.2): list | edit | cancel | reorder | promote_to_steer | send_now | resume (a held queue). */
  "agents.queue": {
    params: { commandId?: string; threadId: ThreadId; action: QueueAction; turnId?: string; text?: string; beforeTurnId?: string | null };
    result: CommandResult;
  };
  /** Wait for a turn to settle or need input (§12.5), at most 45 s; returns at once when it already holds. */
  "agents.wait": { params: { threadId: ThreadId; turnId?: string; until?: WaitUntil; timeoutMs?: number }; result: WaitResult };
  /** Answer an approval, a question or a plan review. The first answer wins; a later one gets `conflict`. */
  "agents.respond": { params: { commandId: string; threadId: ThreadId; requestId: string; decision: PermissionDecision }; result: CommandResult };
  /** Name the conversation (its tab was renamed): a title the provider generates later doesn't replace it. */
  "agents.rename": { params: { commandId: string; threadId: ThreadId; title: string }; result: CommandResult };
  /** The conversation goes to another Space on its computer (its tab was moved there), working or not. */
  "agents.move": { params: { commandId: string; threadId: ThreadId; spaceId: SpaceId }; result: CommandResult };
  /** Model / effort / permission mode: live when the runtime supports it, else from the next start. */
  "agents.configure": {
    params: { commandId: string; threadId: ThreadId; model?: string; effort?: string; permissionMode?: string };
    result: CommandResult;
  };
  /** Hand the session to its CLI (§8): Melon closes its process; `resumeCommand` says how to carry on. While a turn runs
   *  it is refused with `busy` unless `interrupt` (interrupt, then release when it settles). */
  "agents.release": { params: { commandId: string; threadId: ThreadId; interrupt?: boolean }; result: CommandResult };
  /** "Take over when it closes" (arm) or disarm it. On an idle or released thread it takes the session now. */
  "agents.takeOver": { params: { commandId: string; threadId: ThreadId; arm: boolean }; result: CommandResult };
  /** Follow an external session live (read-only): a subscription, with the holder rechecked now. */
  "agents.follow": { params: { threadId: ThreadId; afterSeq?: number; subscriberId?: string; snapshot?: { turns?: number; items?: number; bytes?: number } }; result: ThreadSubscribeResult };
  /** Stop following (= `agents.unsubscribe`). */
  "agents.unfollow": { params: { threadId: ThreadId; subscriberId?: string }; result: void };
  /** Continue an interrupted turn (D8): sends the continuation prompt. */
  "agents.continue": { params: { commandId: string; threadId: ThreadId; turnId?: string }; result: CommandResult };
  /** A new thread from this one's native session (Claude forkSession, Codex thread/fork). It starts on its first message. */
  "agents.fork": { params: { commandId: string; threadId: ThreadId; atItemId?: string; title?: string }; result: CommandResult };
  /** Stop a subagent or background task from its row (Claude stopTask). */
  "agents.stopTask": { params: { commandId: string; threadId: ThreadId; itemId: string }; result: CommandResult };
  /** A command's output so far (ring buffer: 256 KB, last 32 commands per thread), then `agent.commandOutput` events to
   *  `subscriberId` until it completes. */
  "agents.commandOutput": {
    params: { threadId: ThreadId; itemId: string; fromSeq?: number; subscriberId?: string };
    result: { chunks: CommandOutputChunk[]; done: boolean };
  };
  /** Who holds the native session now (`refresh` re-checks at once). */
  "agents.availability": { params: { threadId: ThreadId; refresh?: boolean }; result: AvailabilityState };

  // ── search ──────────────────────────────────────────────────────────────────
  "search.query": {
    params: {
      spaceId: SpaceId;
      query: string;
      kinds?: ("note" | "code" | "transcript")[];
      regex?: boolean;
      caseSensitive?: boolean;
    };
    result: SearchHit[];
  };
  /** Fuzzy file finder (VS Code quick-open style): ripgrep --files + fuzzy match. */
  "search.files": { params: { spaceId: SpaceId; query: string; limit?: number }; result: string[] };
  /**
   * The file explorer's search: names of files and folders below `dir`, while the walk is still running. `id` is the
   * caller's own name for one search: ask again with it until `done` (a new `query` re-ranks what was found), and send
   * `cancel` when it is no longer wanted.
   */
  "search.find": {
    params: { spaceId: SpaceId; dir: string; query: string; id: string; limit?: number; cancel?: boolean };
    result: {
      hits: { path: string; kind: "file" | "dir" }[];
      total: number;
      scanned: number;
      done: boolean;
      truncated: boolean;
      error?: string;
    };
  };
  "search.reindex": { params: { spaceId: SpaceId }; result: void };

  // ── notes ────────────────────────────────────────────────────────────────────
  "notes.list": { params: { spaceId: SpaceId }; result: Note[] };
  "notes.backlinks": { params: { spaceId: SpaceId; path: string }; result: Backlink[] };
  "notes.read": { params: { spaceId: SpaceId; path: string }; result: { content: string } };
  "notes.write": { params: { spaceId: SpaceId; path: string; content: string }; result: void };
  // Notes v2 (docs/NOTES.md §4). `update`/`state` are base64 Yjs updates; `clientId` names the editor that sent it.
  "notes.tree": { params: { spaceId: SpaceId }; result: { nodes: NoteNode[] } };
  "notes.create": {
    params: {
      spaceId: SpaceId;
      parentId: string | null;
      kind: "folder" | "note";
      title?: string;
      icon?: string | null;
      /** The website it's about. */
      url?: string | null;
      /** Put it right after this sibling (default: last). */
      afterId?: string;
      /** Seeds a new note's document (import): the first editor that opens it loads this Markdown. */
      markdown?: string;
    };
    result: { node: NoteNode };
  };
  "notes.updateNode": {
    params: { id: string; title?: string; icon?: string | null; url?: string | null; parentId?: string | null; order?: number };
    result: { node: NoteNode };
  };
  /** The notes about a page: those linked to it, then those linked to its site's front page. */
  "notes.forUrl": { params: { spaceId: SpaceId; url: string }; result: { nodes: NoteNode[] } };
  "notes.remove": { params: { id: string }; result: Record<string, never> };
  "notes.removeSpace": { params: { spaceId: string }; result: { removed: number } };
  /** `notes.tree` / `notes.removeSpace` for the shell's Delete Space dialog. */
  "spaces.noteTree": { params: { spaceId: SpaceId }; result: { nodes: NoteNode[] } };
  "spaces.removeNotes": { params: { spaceId: string }; result: { removed: number } };
  "notes.open": { params: { id: string; clientId: string }; result: { state: string; seed?: string } };
  "notes.push": { params: { id: string; update: string; markdown?: string; clientId: string }; result: Record<string, never> };
  "notes.close": { params: { id: string; clientId: string }; result: Record<string, never> };
  "notes.markdown": { params: { id: string }; result: { markdown: string } };
  "notes.search": { params: { spaceId: SpaceId; q: string }; result: { hits: NoteSearchHit[] } };

  // ── tasks ──────────────────────────────────────────────────────────────────
  "tasks.list": { params: { spaceId: SpaceId }; result: Task[] };
  "tasks.create": { params: { spaceId: SpaceId; title: string } & TaskDetails; result: Task };
  "tasks.update": {
    params: { spaceId: SpaceId; id: string; patch: { title?: string; status?: TaskStatus } & TaskDetails };
    result: Task;
  };
  "tasks.remove": { params: { spaceId: SpaceId; id: string }; result: void };

  // ── mcp ──────────────────────────────────────────────────────────────────────
  /**
   * Agent browser control (docs/BROWSER-MCP.md): the shell's long poll for the next command the Core wants done in a tab
   * (null after `wait` ms with none), and its answer. Local shell only; never offered to a remote device or a tool page.
   */
  "browser.next": { params: { /** ms to hold the poll open (at most 25 000) */ wait?: number }; result: { id: string; op: string; args: Record<string, unknown> } | null };
  /** Speech / text recognition files (downloaded on first use). */
  "models.status": { params: { id: string }; result: ModelStatusInfo };
  "models.ensure": { params: { id: string }; result: ModelStatusInfo };
  "models.cancel": { params: { id: string }; result: void };
  "models.remove": { params: { id: string }; result: void };
  /** Report a broken page (the person's own command): reload the tab and note what goes wrong on it from then on. */
  "browser.watchPage": { params: { tabId: string }; result: { watching: true } };
  /** What was found, passwords and tokens taken out, as a note's title and Markdown. `id`: for `browser.savedReport`. */
  "browser.reportPage": { params: { tabId: string }; result: { id: string; title: string; markdown: string; url?: string; watched: boolean } };
  /** One of the last reports made since Melon started, fenced as page data, for a new agent session's draft. */
  "browser.savedReport": { params: { id: string }; result: { title: string; text: string } };
  "browser.respond": { params: { id: string; ok: boolean; result?: unknown; error?: string }; result: void };
  "mcp.list": { params: { spaceId: SpaceId }; result: McpServerInfo[] };
  /** Connect to a configured MCP server and return it with its tool list. */
  "mcp.connect": { params: { spaceId: SpaceId; name: string }; result: McpServerInfo };
  "mcp.disconnect": { params: { spaceId: SpaceId; name: string }; result: void };

  // ── Melon's own MCP server (docs/AGENT-SESSIONS.md §14): its clients, pairing, how to connect ──────────────────
  // Trusted callers only (the shell's Settings): no web tool may mint or revoke MCP tokens.
  "agentMcp.clients": { params: { includeRevoked?: boolean }; result: McpClientInfo[] };
  /** Add an external client: the token is in the result only, once. */
  "agentMcp.addClient": { params: { label: string; access: McpAccess }; result: { client: McpClientInfo; token: string } };
  "agentMcp.revoke": { params: { clientId: string }; result: void };
  /** Bridges waiting for the user to allow them (also pushed as `agentMcp.pairing`). */
  "agentMcp.pairings": { params: Record<string, never>; result: McpPairingRequest[] };
  /** Allow (with an access level) or deny a pairing. Allowing writes the token file the bridge reads. */
  "agentMcp.answerPairing": { params: { pairingId: string; approve: boolean; access?: McpAccess }; result: { client?: McpClientInfo } };
  "agentMcp.connectInfo": { params: Record<string, never>; result: McpConnectInfo };

  // ── activity (cross-Space status) ──────────────────────────────
  "activity.snapshot": { params: Record<string, never>; result: ActivitySnapshot };

  // ── lsp (Monaco language intelligence; server in the Core, local or ssh) ───────
  /** Open a document: ensures a server for the language; returns its summarized capabilities (or ok:false). */
  "lsp.open": {
    params: { spaceId: SpaceId; path: string; languageId: string; text: string };
    result: { ok: boolean; capabilities: LspCapabilities | null };
  };
  "lsp.change": {
    params: { spaceId: SpaceId; path: string; languageId: string; version: number; text: string };
    result: void;
  };
  "lsp.close": { params: { spaceId: SpaceId; path: string; languageId: string }; result: void };
  /** Generic LSP feature request (completion/hover/definition/…). `params` carries position/options/etc.;
   *  the Core fills in the canonical document URI. Returns the raw LSP result (mapped to Monaco in the view). */
  "lsp.request": {
    params: { spaceId: SpaceId; path: string; languageId: string; method: string; params?: Record<string, unknown> };
    result: unknown;
  };

  // ── secrets (encrypted store; master key in the macOS Keychain, §7.4) ─────────
  /** Stored secret NAMES only (never values). */
  "secrets.list": { params: Record<string, never>; result: { names: string[] } };
  "secrets.get": { params: { name: string }; result: { value: string | null } };
  "secrets.set": { params: { name: string; value: string }; result: void };
  "secrets.delete": { params: { name: string }; result: void };

  // ── remote (Melon Remote — environments, routes, pairing, services, Melon Connect). Shell-only: the
  // workspace tools' capability allowlists don't include `remote.*`. ───────────────────────────────────
  "remote.environments": { params: Record<string, never>; result: EnvironmentSummary[] };
  /** The account's servers from Melon Cloud (other devices' own servers among them), with a coarse online flag. */
  "remote.accountServers": { params: Record<string, never>; result: { serverId: string; name: string; online: boolean; seenAt: number | null }[] };
  /** Bootstrap (reuse or install) a Core on an SSH host, tunnel to it and pair. */
  "remote.addSsh": { params: { host: string; install?: boolean; service?: boolean }; result: EnvironmentSummary };
  /** Add an environment from a pairing URL (`melon-pair://…` or https) — LAN / VPN / relay. */
  "remote.pair": { params: { url: string; name?: string }; result: EnvironmentSummary };
  "remote.connect": { params: { environmentId: string }; result: EnvironmentSummary };
  /** Connection state of every remote Space (also pushed as the `remote.status` event). */
  "remote.spaceStatus": { params: Record<string, never>; result: SpaceConnection[] };
  /** Bring a remote Space online now (switching to it): connect its environment, bootstrapping one on first use. */
  /** `auto`: the Space was only opened; one disconnected here stays so. */
  "remote.connectSpace": { params: { spaceId: string; auto?: boolean }; result: SpaceConnection[] };
  /** Take a remote Space offline until connected again (its environment keeps running on the host). */
  "remote.disconnectSpace": { params: { spaceId: string }; result: SpaceConnection[] };
  "remote.disconnect": { params: { environmentId: string }; result: EnvironmentSummary };
  "remote.remove": { params: { environmentId: string }; result: void };
  "remote.setRoutes": { params: { environmentId: string; routes: RouteConfig[] }; result: EnvironmentSummary };
  "remote.diagnostics": { params: { environmentId: string }; result: { at: number; level: string; message: string }[] };
  /** The person asked to update a server's Melon Server (the "Update…" offered in its connection details): over the
   *  session when the server can update itself, else over SSH — which may ask for the SSH password. */
  "remote.updateEnvironment": { params: { environmentId: string }; result: EnvironmentSummary };
  /** Install / manage the background service on the environment's host (or this machine when omitted). */
  "remote.service": {
    params: { environmentId?: string; action: "install" | "uninstall" | "start" | "stop" | "restart" | "status" };
    result: ServiceStatus;
  };
  /** Re-point a paired server at a new address without re-pairing (a `melon://pair` link, a signed lease or a URL):
   *  the identity stays pinned; only the transport changes. */
  "remote.updateAddress": { params: { environmentId: string; link: string }; result: EnvironmentSummary };
  /** The person verified (out of band) that a server's new identity key is legitimate: pin it. Never automatic. */
  "remote.acceptIdentity": { params: { environmentId: string; edPub: string }; result: EnvironmentSummary };

  /** Local shell only: the app's Melon Cloud session (official builds). Enables cloud discovery of servers and, while a
   *  synced Space uses them, registering and publishing their addresses. `null` = signed out / sync off. */
  "remote.cloudSession": {
    params:
      | {
          url: string;
          accessToken: string;
          version: string;
          buildKey?: string;
          publishLocal: boolean;
          discoveryKey?: string;
          /** Account access (docs/ACCOUNT-ACCESS.md): the account access key SEED (32 bytes, b64u) of each server this
           *  device may need, at the keyring's current epoch. Never the keyring itself. */
          accountAccess?: { epoch: number; keys: Record<string, string> };
          /** Notes sync (docs/NOTES.md §4): the notes key of every epoch the keyring holds, `{"<epoch>": b64u(NK)}`,
           *  and the Spaces this Mac syncs. Never the keyring itself. */
          notesKeys?: Record<string, string>;
          notesSpaces?: string[];
          /** This device's id at Melon Cloud (HLC suffix for the records the Core pushes). */
          deviceId?: string;
        }
      | { signedOut: true };
    result: { discovery: boolean; publishing: string[] };
  };

  /** Approve a device's access request for a synced Space: authorize it on the server running the Space, then seal a
   *  signed grant to its X25519 key. The shell uploads `sealed` to Melon Cloud (`POST /v1/grants/:id/issue`). */
  "remote.issueGrant": {
    params: { spaceId: string; request: { edPub: string; encPub: string; clientId?: string; name: string; platform?: string } };
    result: { sealed: string; serverId: string };
  };
  /** Revoke on the server (not just in the cloud). `pending:true` = server unreachable; applied on the next connect. */
  "remote.revokeGrant": { params: { spaceId: string; edPub?: string }; result: { revoked: string[]; pending: boolean } };
  /** Vault (SYNC-E2E): open the keyring sealed to this device / sign an envelope statement as this device. Local shell only. */
  "vault.openEnvelope": { params: { sealed: string; accountId: string; deviceId: string; epoch: number }; result: { keyring: unknown | null } };
  "vault.signEnvelope": { params: { accountId: string; deviceId: string; epoch: number; sealed: string; issuer: string }; result: { sig: string } };
  /** Vault (SYNC-E2E §3a): open a new device's name/platform sealed to this device in its key request. Local shell only. */
  "vault.openJoinProfile": { params: { sealed: string; accountId: string; from: string; to: string }; result: { profile: { name: string; platform: string } | null } };
  /** This installation's device identity (public parts): what the shell registers with Melon Cloud. */
  "remote.deviceIdentity": { params: Record<string, never>; result: { clientId: string; publicKey: string; /** The three words a device approving this one shows. */ words: string; encPublicKey: string; name: string; regenerated?: { previousPublicKey: string; at: number } } };
  /** A device was removed from the account (vault rotation): revoke its key on every server this device can manage,
   *  queued for servers that can't be reached now. Local shell only. */
  "remote.accountDeviceRemoved": { params: { edPub: string }; result: { revoked: string[]; pending: string[] } };
  "remote.pendingRevocations": {
    params: Record<string, never>;
    result: { environmentId: string; name: string; spaceId: string; edPub?: string; at: number }[];
  };

  // ── this Core as a Melon Server (shell only) ─────────────────────────────────────────────────────────
  /** Remote access to this machine: Cloudflare Quick Tunnel and/or direct LAN listening (persisted). */
  "remote.access": {
    /** `repairTunnel`: a client reached this server over SSH because its tunnel didn't answer — restart / retry it now
     *  if it's on (never turns it on) and re-publish the lease. */
    params: { tunnel?: boolean; direct?: boolean; directPort?: number; repairTunnel?: boolean };
    result: {
      settings: RemoteSettingsInfo;
      tunnel: TunnelStatusInfo;
      endpoint: SignedServerEndpoint;
      listening: boolean;
      repair?: "off" | "started" | "retried" | "starting" | "restarted" | "healthy";
    };
  };
  /** Update this Melon Server to a signed release and restart onto it (a client asks over its session instead of SSH).
   *  The release signature is verified against this server's own release key. Servers advertise `service.update`. */
  "remote.selfUpdate": {
    params: { version: string; feed?: string };
    result: { state: "current" | "restarting" | "deferred" | "manual"; version: string; running: string; busy?: number };
  };
  /** This server's current signed endpoint lease (also answered to paired devices: peer discovery). */
  "remote.endpoint": { params: Record<string, never>; result: SignedServerEndpoint };
  /** A statement signed by this server for registering it with a Melon Cloud account. */
  "remote.attest": { params: { accountId: string }; result: { serverId: string; edPub: string; issuedAt: number; signature: string } };
  /** Publish this server's leases to Melon Cloud with a server-scoped credential, or stop (`cloud: null`). */
  "remote.discovery": {
    params: { cloud: { url: string; serverToken: string; leaseKey?: string; account?: string } | null };
    result: { publishing: string[] };
  };
  /** Whether (and how well) this server publishes its leases to Melon Cloud: what a linking device checks first. */
  "remote.discoveryStatus": { params: Record<string, never>; result: DiscoveryStatusInfo };
  /** Remove a Space from the given devices (every Space-restricted device when omitted). A device left with no
   *  Space is revoked; affected sessions close at once. */
  "remote.revokeSpaceAccess": { params: { spaceId: string; deviceIds?: string[] }; result: { revoked: string[] } };

  // ── account access (docs/ACCOUNT-ACCESS.md): any device may read; credential holders set, others only narrow ──
  "account.access.get": { params: Record<string, never>; result: { access: AccountAccessInfo | null; caller: { basis: DeviceBasis; credential: boolean } } };
  "account.access.set": { params: { epoch: number; accessPub: string; spaces: string[] }; result: { access: AccountAccessInfo | null } };
  /** Narrowing that can't widen by construction: take these Spaces out (the last one out turns it off). Any device. */
  "account.access.remove": { params: { spaces: string[] }; result: { access: AccountAccessInfo | null } };
  "account.access.clear": { params: Record<string, never>; result: { access: null } };

  // ── device authorization (the server is the only authority; needs the `devices` permission) ──────────
  "devices.list": { params: Record<string, never>; result: DeviceInfo[] };
  "devices.rename": { params: { deviceId: string; name: string }; result: void };
  "devices.setPermissions": { params: { deviceId: string; scopes: string[]; spaces?: string[] | null }; result: void };
  "devices.revoke": { params: { deviceId: string }; result: void };
  /** Authorize a device by its keys before it connects (approving an access request that arrived through Melon Cloud). */
  "devices.preauthorize": {
    params: { edPub: string; clientId?: string; encPub?: string; name: string; platform?: string; scopes?: string[]; spaces?: string[] };
    result: DeviceInfo;
  };
  /** A single-use pairing invitation (QR + `melon://pair` link). The new device always waits for approval. */
  "pairing.invite": {
    params: { ttlSec?: number; scopes?: string[]; spaces?: string[]; label?: string };
    result: Invitation & { qrSvg: string };
  };
  "pairing.pending": { params: Record<string, never>; result: PairingRequest[] };
  "pairing.approve": { params: { requestId: string; scopes?: string[]; spaces?: string[] }; result: DeviceInfo };
  "pairing.deny": { params: { requestId: string }; result: void };
  "pairing.revokeInvitations": { params: Record<string, never>; result: number };
  /** Forward a remote environment port to a local loopback port (for previewing remote dev servers). */
  "remote.forwardPort": {
    params: { spaceId: string; remotePort: number; localPort?: number };
    result: { localPort: number; url: string };
  };
  "remote.unforwardPort": { params: { spaceId: string; localPort: number }; result: void };
}

export type RpcMethodName = keyof RpcMethods;
export type RpcParams<M extends RpcMethodName> = RpcMethods[M]["params"];
export type RpcResult<M extends RpcMethodName> = RpcMethods[M]["result"];

export interface ModelStatusInfo {
  id: string;
  title: string;
  state: "missing" | "downloading" | "ready" | "error";
  /** Bytes fetched so far, and in all. */
  received: number;
  total: number;
  error?: string;
}
