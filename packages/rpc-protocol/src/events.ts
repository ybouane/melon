/**
 * Core → view push events (state patches/events — PLAN.md §2.3). The Core never re-pushes
 * whole-app state; it emits incremental events the view applies to its local store.
 */
import type {
  ActivitySnapshot,
  AgentEvent,
  AgentRun,
  FsWatchEvent,
  GitStatus,
  LspDiagnostic,
  Space,
  Task,
} from "@melon/types";

export interface CoreEvents {
  "space.updated": { space: Space };
  "space.removed": { id: string };
  "fs.changed": { spaceId: string; event: FsWatchEvent };
  "git.changed": { spaceId: string; status: GitStatus };
  /** Server-pushed diagnostics for an open document (path is Space-relative). */
  "lsp.diagnostics": { spaceId: string; path: string; diagnostics: LspDiagnostic[] };
  "agent.event": { runId: string; event: AgentEvent; /** Durable per-run sequence number (SQLite event log). */ seq?: number };
  "agent.updated": { run: AgentRun };
  "task.updated": { spaceId: string; task: Task };
  "notes.changed": { spaceId: string };
  "activity.updated": { snapshot: ActivitySnapshot };
  /** Generic toast/notification surfaced by the shell (PLAN.md §13.3). */
  "notify": { level: "info" | "warn" | "error"; title: string; body?: string; spaceId?: string };
}

export type CoreEventName = keyof CoreEvents;
export type CoreEventPayload<E extends CoreEventName> = CoreEvents[E];
