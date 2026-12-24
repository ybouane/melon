/**
 * Core → view push events (state patches/events). The Core never re-pushes
 * whole-app state; it emits incremental events the view applies to its local store.
 */
import type { DiscoveryStatusInfo, PairingRequest, PortMappingInfo, SignedServerEndpoint, SpaceConnection, TunnelStatusInfo } from "./remote.js";
import type {
  ActivitySnapshot,
  AgentDefaults,
  AgentEvent,
  AgentRun,
  CommandOutputChunk,
  ThreadEvent,
  ThreadLiveFrame,
  ThreadSummary,
  FsWatchEvent,
  GitStatus,
  LspDiagnostic,
  McpPairingRequest,
  Space,
  Task,
} from "@melon/types";

export type ConnState = "connecting" | "reconnecting" | "connected" | "failed";
export interface ConnError {
  code: string;
  message: string;
  retryable: boolean;
}
export interface PtyStatusEvent {
  spaceId: string;
  id: string;
  sid?: string;
  state: ConnState;
  /** Reconnect attempt number (0 until the first retry). */
  attempt: number;
  maxAttempts: number;
  /** Backoff before the next attempt (reconnecting only). */
  delayMs?: number;
  error?: ConnError;
}
export interface LspStatusEvent {
  spaceId: string;
  /** Language-server binary (e.g. typescript-language-server). */
  server: string;
  state: ConnState;
  attempt: number;
  maxAttempts: number;
  delayMs?: number;
  error?: ConnError;
}

export interface CoreEvents {
  "space.updated": { space: Space };
  "space.removed": { id: string };
  "fs.changed": { spaceId: string; event: FsWatchEvent };
  "git.changed": { spaceId: string; status: GitStatus; /** Set when it is another repository than the Space folder's. */ repo?: string };
  /** Server-pushed diagnostics for an open document (path is Space-relative). */
  "lsp.diagnostics": { spaceId: string; path: string; diagnostics: LspDiagnostic[] };
  /** Remote (ssh) terminal connection lifecycle; `id` is the terminal/stream id. */
  "pty.status": PtyStatusEvent;
  /** A terminal's process ended; sent just before its stream closes. `exitCode` is what the shell (or ssh) returned. */
  "pty.exited": { spaceId: string; id: string; sid?: string; exitCode: number };
  /** A client (the desktop, a phone) sized the shared terminal to itself; the others reclaim their size when used. */
  "pty.resized": { spaceId: string; id: string; sid?: string; cols: number; rows: number };
  /** Remote (ssh) language-server connection lifecycle. */
  "lsp.status": LspStatusEvent;
  "agent.event": {
    runId: string;
    event: AgentEvent;
    /** Durable per-run sequence number (SQLite event log). */ seq?: number;
  };
  "agent.updated": { run: AgentRun };
  /** A committed thread event (docs/AGENT-SESSIONS.md §10.1): only to downlinks subscribed to the thread. */
  "agent.thread": { threadId: string; seq: number; event: ThreadEvent };
  /** A live-only frame (streamed text, the live phase, tool progress): only to the thread's subscribers. */
  "agent.live": { threadId: string; frame: ThreadLiveFrame };
  /** Command output: only to `agents.commandOutput` subscribers of that item. */
  "agent.commandOutput": { threadId: string; chunk: CommandOutputChunk };
  /** A thread summary changed (the shell stream): only to `agents.subscribeSpace` subscribers of its Space. */
  "agent.shell": { summary: ThreadSummary; movedFrom?: string };
  /** A thread's shared composer draft changed (`text: ""` = cleared): only to the thread's subscribers. */
  "agent.draft": { threadId: string; text: string; rev: number; deviceId: string; updatedAt: number };
  /** The new-thread defaults (last model/effort per provider) changed: the whole map. */
  "agent.defaults": { defaults: AgentDefaults };
  /** The subscription fell too far behind and was dropped: resubscribe (a snapshot follows). */
  "agent.resync": { threadId: string; reason: "resync_required" };
  /** The provider folders changed (a session started, grew or was renamed outside Melon): re-ask "Earlier sessions"
   *  (`agents.searchSessions`). Debounced; sent while a client listed sessions in the last 10 minutes. */
  "agent.sessionsChanged": { at: number };
  "task.updated": { spaceId: string; task: Task };
  /** v1: a note file changed; v2: the Space's notes tree changed (a node added, renamed, moved, removed). */
  "notes.changed": { spaceId: string };
  /** v2: an update was applied to a note (`clientId` of the editor that pushed it, or "cloud"): open editors apply it. */
  "notes.update": { id: string; update: string; clientId: string };
  "activity.updated": { snapshot: ActivitySnapshot };
  /** A connection to `host` needs its password: the app asks and answers with `ssh.answerPassword`. */
  "ssh.passwordRequest": { requestId: string; host: string; attempt: number };
  /** That request has its answer (from the dialog, the Space editor, or a timeout): close its dialog. */
  "ssh.passwordSettled": { requestId: string };
  /** A device used a valid invitation and waits for an authorized device to approve it. */
  "pairing.request": PairingRequest;
  "pairing.resolved": { requestId: string; approved: boolean; deviceId?: string };
  /** An MCP bridge (`melon-mcp`) asks to manage Melon's agents: the shell asks the user which access to give it. */
  "agentMcp.pairing": McpPairingRequest;
  "agentMcp.pairingResolved": { pairingId: string; approved: boolean };
  /** MCP clients were added, paired or revoked (Settings refreshes its list). */
  "agentMcp.clientsChanged": Record<string, never>;
  /** This Core as a Melon Server: tunnel state or a new signed endpoint. */
  "remote.server": { tunnel?: TunnelStatusInfo; endpoint?: SignedServerEndpoint; discovery?: DiscoveryStatusInfo; portMapping?: PortMappingInfo };
  /** Every remote Space's connection state, re-sent whenever one changes. */
  "remote.status": { spaces: SpaceConnection[] };
  /** macOS refused a device's request on this Mac (a protected folder it hasn't allowed Melon, TCC). Never leaves the
   * machine: the shell notifies the person and shows it in Settings ▸ Remote Access. Throttled per location. */
  "privacy.denied": {
    location: "desktop" | "documents" | "downloads" | "icloud" | "volume" | "fullDisk";
    label: string;
    path?: string;
    method: string;
    device: string;
    /** Who macOS refused: the app's own Core, or the background service (a separate program for macOS). */
    app: "app" | "service";
    at: number;
  };
  /** Generic toast/notification surfaced by the shell. */
  notify: {
    level: "info" | "warn" | "error";
    title: string;
    body?: string;
    spaceId?: string;
    /** What another device must be allowed to see to get it, when that is more than the Space itself. */
    scope?: "tasks";
  };
}

export type CoreEventName = keyof CoreEvents;
export type CoreEventPayload<E extends CoreEventName> = CoreEvents[E];
