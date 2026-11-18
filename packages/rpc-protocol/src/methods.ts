/**
 * The typed RPC method contract (view → Core intents that return a result).
 * One source of truth shared by the Core server and the typed client (PLAN.md §2.3).
 *
 * Naming: "<module>.<method>". Each entry declares its params and result.
 */
import type {
  ActivitySnapshot,
  AgentEvent,
  AgentRequest,
  AgentRun,
  AgentRunId,
  Backlink,
  FsEntry,
  GitBranch,
  GitCommitInfo,
  GitFileDiff,
  GitPullRequest,
  GitStatus,
  GitWorktree,
  LspCapabilities,
  McpServerInfo,
  ModelInfo,
  NativeSessionInfo,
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
  TaskStatus,
  TerminalSession,
} from "@melon/types";
import type {
  ConnectStatus,
  DeviceInfo,
  EnvironmentSummary,
  GrantPairing,
  RouteConfig,
  ServiceStatus,
  SpaceConnection,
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
  "fs.read": { params: { spaceId: SpaceId; path: string }; result: { content: string } };
  "fs.readBase64": { params: { spaceId: SpaceId; path: string }; result: { dataBase64: string } };
  // Archive a folder (recursively) and return it base64-encoded, for "Download" of a whole directory.
  // Local spaces produce a .zip; remote (SSH) spaces produce a .tar.gz (universally available on the host).
  // `filename` carries the right extension so the caller just saves it.
  "fs.archiveBase64": { params: { spaceId: SpaceId; path: string }; result: { dataBase64: string; filename: string } };
  "fs.write": { params: { spaceId: SpaceId; path: string; content: string }; result: void };
  "fs.mkdir": { params: { spaceId: SpaceId; path: string }; result: void };
  "fs.rename": { params: { spaceId: SpaceId; from: string; to: string }; result: void };
  "fs.delete": { params: { spaceId: SpaceId; path: string }; result: void };
  "fs.copy": { params: { spaceId: SpaceId; from: string; to: string }; result: void };
  "fs.upload": { params: { spaceId: SpaceId; path: string; dataBase64: string }; result: void };
  "fs.reveal": { params: { spaceId: SpaceId; path: string }; result: { ok: boolean; remote?: boolean } };
  /** Metadata for one path, local or remote. A missing path resolves `exists: false` rather than rejecting. */
  "fs.stat": {
    params: { spaceId: SpaceId; path: string };
    result: { exists: boolean; kind?: "file" | "dir"; size?: number; mtime?: number; writable?: boolean };
  };

  // ── git (assumes the Space's folder IS the repo — PLAN.md §9.4) ──────────────
  "git.status": { params: { spaceId: SpaceId }; result: GitStatus };
  "git.diff": {
    params: { spaceId: SpaceId; path?: string; staged?: boolean };
    result: GitFileDiff[];
  };
  /**
   * The Git app's diff: like git.diff but keeps binary, rename-only and mode-only files, and also covers an
   * untracked file (`untracked`) or a whole commit (`commit`, against its first parent).
   */
  "git.diffDetail": {
    params: { spaceId: SpaceId; path?: string; staged?: boolean; untracked?: boolean; commit?: string };
    result: GitFileDiff[];
  };
  "git.stage": { params: { spaceId: SpaceId; paths: string[] }; result: void };
  "git.unstage": { params: { spaceId: SpaceId; paths: string[] }; result: void };
  /** Discard working-tree changes for the given paths (revert tracked to HEAD, remove untracked). */
  "git.discard": { params: { spaceId: SpaceId; paths: string[] }; result: void };
  /** `paths` commits exactly those files (staging them first) and leaves anything else staged alone. */
  "git.commit": { params: { spaceId: SpaceId; message: string; paths?: string[]; /** Refuse if HEAD moved to another branch since the UI looked (T3 fixed commits landing on a switched branch). */ expectBranch?: string }; result: GitCommitInfo };
  "git.branches": { params: { spaceId: SpaceId }; result: GitBranch[] };
  "git.checkout": { params: { spaceId: SpaceId; branch: string; create?: boolean }; result: void };
  "git.log": { params: { spaceId: SpaceId; limit?: number }; result: GitCommitInfo[] };
  "git.push": { params: { spaceId: SpaceId }; result: void };
  "git.pull": { params: { spaceId: SpaceId }; result: void };
  // Worktrees (PLAN.md §12) — list/add/remove/prune; each mutation returns the fresh list.
  "git.worktrees": { params: { spaceId: SpaceId }; result: GitWorktree[] };
  "git.worktreeAdd": {
    params: { spaceId: SpaceId; path?: string; branch?: string; commitish?: string; force?: boolean };
    result: GitWorktree[];
  };
  "git.worktreeRemove": { params: { spaceId: SpaceId; path: string; force?: boolean }; result: GitWorktree[] };
  "git.worktreePrune": { params: { spaceId: SpaceId }; result: GitWorktree[] };
  /** Which of the given Space-relative paths are git-ignored (for explorer dimming). */
  "git.ignored": { params: { spaceId: SpaceId; paths: string[] }; result: string[] };
  // GitHub PRs via `gh` (PLAN.md §12)
  "git.prList": { params: { spaceId: SpaceId }; result: GitPullRequest[] };
  "git.prCreate": {
    params: { spaceId: SpaceId; title: string; body?: string; base?: string; draft?: boolean };
    result: GitPullRequest;
  };

  // ── pty (I/O flows over streams; these are control ops) ─────────────────────
  "pty.create": {
    params: { spaceId: SpaceId; cwd?: string; cols: number; rows: number; shell?: string; sid?: string };
    /** `scrollback` (when present) is the prior session's output to replay before the fresh shell. */
    result: TerminalSession & { scrollback?: string };
  };
  /** Re-attach a client to a live, Core-owned terminal: returns its bounded scrollback; output keeps streaming. */
  "pty.attach": {
    params: { id: string; cols?: number; rows?: number };
    result: TerminalSession & { scrollback: string };
  };
  "pty.resize": { params: { id: string; cols: number; rows: number }; result: void };
  "pty.kill": { params: { id: string }; result: void };
  "pty.list": { params: { spaceId: SpaceId }; result: TerminalSession[] };

  // ── ssh (remote spaces) ───────────────────────────────────────────────────
  "ssh.hosts": { params: Record<string, never>; result: SshHost[] };
  "ssh.check": { params: { host: string }; result: SshCheckResult };
  "ssh.resolve": { params: { host: string }; result: SshResolved | null };
  "ssh.hostKeys": { params: { host: string }; result: { type: string; fingerprint: string }[] };
  "ssh.trust": { params: { host: string }; result: SshCheckResult };
  "ssh.setupKey": { params: { host: string; password: string }; result: SshCheckResult & { createdKey?: string } };
  "ssh.listDir": { params: { host: string; path: string }; result: { path: string; dirs: string[] } };
  /** Keep a password for the host in memory (this session only) and connect with it. */
  "ssh.signIn": { params: { host: string; password: string }; result: SshCheckResult };
  "ssh.signOut": { params: { host: string }; result: { ok: boolean } };
  /** Password requests still waiting for an answer (shown again by an app that reconnected). */
  "ssh.pendingPasswords": { params: Record<string, never>; result: { requestId: string; host: string; attempt: number }[] };
  /** The app's answer to an `ssh.passwordRequest` event; null = cancelled. */
  "ssh.answerPassword": { params: { requestId: string; password: string | null }; result: { ok: boolean } };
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

  // ── agents (integration + normalized status — PLAN.md §7) ────────────────────
  // The UI picks a MODEL; the Core routes it to the right harness (Claude Code / Codex / Cursor).
  "agents.models": { params: Record<string, never>; result: ModelInfo[] };
  "agents.platforms": { /** `spaceId` routes to the environment that owns the Space: providers belong to the machine they run on. */
    params: { force?: boolean; spaceId?: SpaceId }; result: PlatformInfo[] };
  // Dynamic per-platform detection: the models the user actually has access to, AFTER auth (queries the
  // provider's REST model list when an API key is set, else the curated default list).
  // A cheap installed / signed-in check, polled while the setup card waits for a sign-in to finish in a terminal.
  // `signedIn` is null when the platform can't tell cheaply (or the Space runs on an SSH host).
  "agents.authStatus": { params: { platform: string; spaceId?: SpaceId }; result: { installed: boolean; signedIn: boolean | null } };
  // Claude Code / Codex sessions started outside Melon whose folder is this Space's, newest first (T3's import).
  "agents.nativeSessions": { params: { spaceId: SpaceId }; result: NativeSessionInfo[] };
  // Pick one up: a Melon session linked to the native one, with its history, that resumes it on the next message.
  // Picking up a session that's already linked returns that session.
  "agents.importSession": { params: { spaceId: SpaceId; provider: "claude" | "codex"; sessionId: string }; result: { runId: AgentRunId } };
  "agents.detectModels": { params: { platform: string; spaceId?: SpaceId }; result: ModelInfo[] };
  "agents.start": {
    params: { spaceId: SpaceId; model: string; request: AgentRequest };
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
  "agents.interrupt": { params: { runId: AgentRunId }; result: void };
  /** Free up context: Claude's /compact, Codex's thread/compact/start. */
  "agents.compact": { params: { runId: AgentRunId }; result: void };
  /** A follow-up turn. While a turn is running, `queue` (default) holds it until the turn ends (listed on
   *  `AgentRun.queued`); `steer` delivers it into the running turn now (Claude `priority: "now"`, Codex `turn/steer`). */
  "agents.sendMessage": { params: { runId: AgentRunId; text: string; mode?: "queue" | "steer" }; result: void };
  /** Drop a queued follow-up, or send it into the running turn right away. */
  "agents.queued": { params: { runId: AgentRunId; id: string; action: "remove" | "steer" }; result: void };
  "agents.setModel": { params: { runId: AgentRunId; model: string }; result: void };
  "agents.setPermission": { params: { runId: AgentRunId; mode: string }; result: void };
  "agents.setEffort": { params: { runId: AgentRunId; effort: string }; result: void };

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
  "search.reindex": { params: { spaceId: SpaceId }; result: void };

  // ── notes ────────────────────────────────────────────────────────────────────
  "notes.list": { params: { spaceId: SpaceId }; result: Note[] };
  "notes.backlinks": { params: { spaceId: SpaceId; path: string }; result: Backlink[] };
  "notes.read": { params: { spaceId: SpaceId; path: string }; result: { content: string } };
  "notes.write": { params: { spaceId: SpaceId; path: string; content: string }; result: void };

  // ── tasks ──────────────────────────────────────────────────────────────────
  "tasks.list": { params: { spaceId: SpaceId }; result: Task[] };
  "tasks.create": { params: { spaceId: SpaceId; title: string }; result: Task };
  "tasks.update": {
    params: { spaceId: SpaceId; id: string; patch: { title?: string; status?: TaskStatus } };
    result: Task;
  };

  // ── mcp ──────────────────────────────────────────────────────────────────────
  "mcp.list": { params: { spaceId: SpaceId }; result: McpServerInfo[] };
  /** Connect to a configured MCP server and return it with its tool list. */
  "mcp.connect": { params: { spaceId: SpaceId; name: string }; result: McpServerInfo };
  "mcp.disconnect": { params: { spaceId: SpaceId; name: string }; result: void };

  // ── activity (cross-Space status — PLAN.md §13) ──────────────────────────────
  "activity.snapshot": { params: Record<string, never>; result: ActivitySnapshot };

  // ── lsp (Monaco language intelligence; server in the Core, local or ssh — PLAN.md §9.1) ───────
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

  // ── secrets (encrypted store; master key in the macOS Keychain — PLAN.md §2.5, §7.4) ─────────
  /** Stored secret NAMES only (never values). */
  "secrets.list": { params: Record<string, never>; result: { names: string[] } };
  "secrets.get": { params: { name: string }; result: { value: string | null } };
  "secrets.set": { params: { name: string; value: string }; result: void };
  "secrets.delete": { params: { name: string }; result: void };

  // ── remote (Melon Remote — environments, routes, pairing, services, Melon Connect). Shell-only: the
  // workspace tools' capability allowlists don't include `remote.*`. ───────────────────────────────────
  "remote.environments": { params: Record<string, never>; result: EnvironmentSummary[] };
  /** Bootstrap (reuse or install) a Core on an SSH host, tunnel to it and pair. */
  "remote.addSsh": { params: { host: string; install?: boolean; service?: boolean }; result: EnvironmentSummary };
  /** Add an environment from a pairing URL (`melon-pair://…` or https) — LAN / VPN / relay. */
  "remote.pair": { params: { url: string; name?: string }; result: EnvironmentSummary };
  "remote.connect": { params: { environmentId: string }; result: EnvironmentSummary };
  /** Connection state of every remote Space (also pushed as the `remote.status` event). */
  "remote.spaceStatus": { params: Record<string, never>; result: SpaceConnection[] };
  /** Bring a remote Space online now (switching to it): connect its environment, bootstrapping one on first use. */
  "remote.connectSpace": { params: { spaceId: string }; result: SpaceConnection[] };
  /** Take a remote Space offline until connected again (its environment keeps running on the host). */
  "remote.disconnectSpace": { params: { spaceId: string }; result: SpaceConnection[] };
  "remote.disconnect": { params: { environmentId: string }; result: EnvironmentSummary };
  "remote.remove": { params: { environmentId: string }; result: void };
  "remote.setRoutes": { params: { environmentId: string; routes: RouteConfig[] }; result: EnvironmentSummary };
  "remote.diagnostics": { params: { environmentId: string }; result: { at: number; level: string; message: string }[] };
  /** Install / manage the background service on the environment's host (or this machine when omitted). */
  "remote.service": {
    params: { environmentId?: string; action: "install" | "uninstall" | "start" | "stop" | "restart" | "status" };
    result: ServiceStatus;
  };
  /** This Core as an environment: mint a one-time pairing URL (+ QR SVG) for another device. */
  "remote.pairingCreate": {
    params: { ttlSec?: number; scopes?: string[] };
    result: { url: string; token: string; expiresAt: number; qrSvg: string };
  };
  /** Allow/stop direct LAN/VPN access to THIS Core (binds beyond loopback only when enabled). */
  "remote.exposure": {
    params: { enable?: boolean; host?: string; port?: number };
    result: { enabled: boolean; host: string; port: number; urls: string[]; tlsFingerprint?: string };
  };
  "remote.devices": { params: Record<string, never>; result: DeviceInfo[] };
  "remote.revokeDevice": { params: { deviceId: string }; result: void };
  "remote.rotateKeys": { params: Record<string, never>; result: { fingerprint: string } };
  /** Melon Mobile (local shell only): give the device holding `devicePublicKey` access to ONE Space of this
   *  environment. A device already paired with that key just gets the Space added; otherwise a one-time pairing
   *  bound to the key and restricted to the Space is minted (with every route this Core can be reached on). */
  "remote.grantSpaceAccess": {
    params: { spaceId: string; devicePublicKey: string; deviceName: string };
    result: { paired: true; deviceId: string } | { pairing: GrantPairing };
  };
  /** Remove a Space from the given devices (every Space-restricted device when omitted). A device left with no
   *  Space is revoked; affected sockets close at once. */
  "remote.revokeSpaceAccess": { params: { spaceId: string; deviceIds?: string[] }; result: { revoked: string[] } };
  /** Local shell only: hand the shell's Melon Cloud session to this Core's in-app relay host (idempotent). */
  "remote.cloudCredentials": {
    params: { url: string; accessToken: string; version: string; buildKey?: string };
    result: { registered: boolean; state: string; environmentId: string; dialUrl?: string; error?: string };
  };
  // Melon Connect (optional cloud control plane)
  "remote.connectStatus": { params: Record<string, never>; result: ConnectStatus };
  "remote.connectSignIn": { params: Record<string, never>; result: ConnectStatus };
  "remote.connectSignOut": { params: Record<string, never>; result: ConnectStatus };
  "remote.connectRegister": { params: Record<string, never>; result: ConnectStatus };
  "remote.connectEnvironments": {
    params: Record<string, never>;
    result: { environmentId: string; name: string; online: boolean; hostname: string }[];
  };
  /** Pair this device to one of the account's environments through its Melon Connect tunnel. */
  "remote.connectAdd": { params: { environmentId: string }; result: EnvironmentSummary };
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
