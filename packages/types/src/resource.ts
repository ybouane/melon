/**
 * Long-lived resources — independent of tabs (PLAN.md §1.3). Agents, terminals, and the
 * repo are Core-owned and Space-scoped; a tab merely references/displays them. Closing a
 * tab detaches the view — it never kills the resource.
 */
import type { AgentRun } from "./agent.js";
import type { SpaceId } from "./ids.js";
import type { TerminalSession } from "./terminal.js";

export type ResourceKind = "agent" | "terminal" | "repo";

/** Ambient status that drives Space-icon badges and the Activity view (PLAN.md §13.3). */
export type AmbientStatus =
  | "idle"
  | "running" // spinner
  | "needs-you" // orange — input/permission/error
  | "done-unseen"; // green bubble

export interface ResourceRef {
  kind: ResourceKind;
  spaceId: SpaceId;
  /** AgentRunId | TerminalId | repo path, depending on kind. */
  id: string;
  title: string;
  status: AmbientStatus;
}

/** Snapshot of everything running across all Spaces — the Activity surface (PLAN.md §13.1). */
export interface ActivitySnapshot {
  agents: AgentRun[];
  terminals: TerminalSession[];
  /** Derived per-Space rollup for the sidebar badges. */
  spaceStatus: Record<string, AmbientStatus>;
}
