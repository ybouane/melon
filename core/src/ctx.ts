/**
 * CoreContext — the shared, privileged handle each app module receives.
 * Modules are independent (no orchestrator); this is just their common host: config, the
 * event bus, the Space store, an outbound stream channel, and Space/path helpers.
 */
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { isInside, wirePath } from "./platform.js";
import type { StreamFrame } from "@melon/rpc-protocol";
import type { AgentRun, Space, SpaceId, TerminalSession } from "@melon/types";
import type { Config } from "./config.js";
import type { EventBus } from "./bus.js";
import type { SpaceStore } from "./store/spaceStore.js";
import { openDb, type Db } from "./remote/db.js";
import { AgentSubscriptions } from "./agents/subscriptions.js";
import type { McpHub } from "./agents/mcp/server.js";
import type { NotesCloudSession } from "./notes/sync.js";

/**
 * Shared live state for cross-module reads (kept minimal — modules stay independent, the
 * Activity surface in §13 just needs to *observe* what's running). Producers write; the
 * activity module reads.
 */
export interface CoreRuntime {
  /** Agent runs, keyed by run id. Written by the agents module. */
  agentRuns: Map<string, AgentRun>;
  /** Agents whose turn ended but whose background work (commands, subagents) still runs in their process (set by the
   *  agents module). A restart would stop that work: updates wait for it as for running turns. */
  backgroundAgents?: () => number;
  /** Snapshot of live terminals. Set by the pty module. */
  listTerminals: () => TerminalSession[];
  /** Terminal (stream) id → owning Space id, for local terminals and ones on environments reached through this
   *  Core. Used to authorize Space-restricted devices and to route PTY stream frames only to them. */
  ptySpaces: Map<string, string>;
  /** Agent run id → Space id for runs not in `agentRuns` (runs on environments reached through this Core). */
  runSpaces: Map<string, string>;
  /** Which downlink wants which agent thread's frames (transports consult it; docs/AGENT-SESSIONS.md §11.1). */
  agentSubs: AgentSubscriptions;
  /** True when this Core's own thread store has the thread (set by the agents module): calls about it stay local
   *  instead of asking every remote server first. */
  localThread?: (threadId: string) => boolean;
  /** Melon's MCP server (core/src/agents/mcp/server.ts), set by its module. */
  mcp?: McpHub;
  /** Notes v2 cloud sync (set by the notes module, fed by `remote.cloudSession`); null = signed out. */
  notesCloud?: (session: NotesCloudSession | null) => void;
}

export interface CoreContext {
  config: Config;
  bus: EventBus;
  store: SpaceStore;
  runtime: CoreRuntime;
  /** The environment's SQLite state (devices, sessions, durable agent sessions/events); null if unavailable. */
  getDb(): Db | null;
  /** Why the durable state couldn't be opened, when it couldn't. */
  dbError?: string | null;
  /** Push a raw stream frame to connected views (terminal bytes, etc.). Wired by the server. */
  streamOut(frame: StreamFrame): void;
  /** Get a Space or throw. */
  requireSpace(id: SpaceId): Promise<Space>;
  /** The Space's folder root, or throw if it's a folder-less browse Space. */
  spaceRoot(space: Space): string;
  /** Resolve a path against the Space's folder (absolute and `~` paths stand as they are). */
  resolveInSpace(space: Space, rel: string): string;
  /** How a path is named to the tools: relative inside the Space's folder, absolute outside it. */
  spacePath(space: Space, abs: string): string;
}

export function createContext(config: Config, bus: EventBus, store: SpaceStore): CoreContext {
  let db: Db | null | undefined;
  const ctx: CoreContext = {
    config,
    getDb() {
      if (db === undefined) {
        try {
          db = openDb(config.home);
        } catch (e) {
          console.error(`[melon-service] durable state unavailable: ${(e as Error).message}`);
          ctx.dbError = (e as Error).message;
          db = null;
        }
      }
      return db;
    },
    bus,
    store,
    runtime: { agentRuns: new Map(), listTerminals: () => [], ptySpaces: new Map(), runSpaces: new Map(), agentSubs: new AgentSubscriptions() },
    streamOut: () => {},
    async requireSpace(id: SpaceId): Promise<Space> {
      const space = await store.getSpace(id);
      if (!space) throw new Error(`space not found: ${id}`);
      return space;
    },
    spaceRoot(space: Space): string {
      // A Space with no bound folder (a browse-only / un-configured project) defaults to the user's
      // home directory, so the terminal, file tree, editor and agents all have a sensible cwd instead
      // of failing. A real folder binding (local or remote) always wins.
      return space.folder?.path ?? homedir();
    },
    resolveInSpace(space: Space, rel: string): string {
      const root = ctx.spaceRoot(space);
      // `~/…` is the home directory (an agent's link), not a folder named `~` inside the Space.
      const expanded = rel === "~" ? homedir() : rel.startsWith("~/") ? join(homedir(), rel.slice(2)) : rel;
      // Relative to the Space's folder; an absolute or `~` path stands as it is, inside the folder or not (the owner's
      // own tools may open any file, as a terminal could). A device granted only some Spaces is confined to their
      // folders before it gets here (remote/spaceScope.ts).
      return resolve(root, expanded);
    },
    spacePath(space: Space, abs: string): string {
      const root = resolve(ctx.spaceRoot(space));
      if (abs === root) return ".";
      return isInside(root, abs) ? wirePath(relative(root, abs)) : abs;
    },
  };
  return ctx;
}
