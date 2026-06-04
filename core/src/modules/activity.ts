/**
 * Activity module — the read-only cross-Space status surface (PLAN.md §13.1). Not an
 * orchestration console; it just reports what's running/waiting/done across every Space and
 * rolls per-Space ambient status up for the sidebar badges (§13.3).
 */
import type { ActivitySnapshot, AgentRun, AmbientStatus } from "@commander/types";
import type { CoreContext } from "../ctx.js";
import type { CoreModule, ModuleFactory } from "./module.js";

export function stateToAmbient(state: AgentRun["state"]): AmbientStatus {
  switch (state) {
    case "running":
    case "thinking":
      return "running";
    case "waiting":
    case "error":
      return "needs-you";
    case "done":
      return "done-unseen";
    default:
      return "idle";
  }
}

/** Build the cross-Space snapshot from live runtime state. */
export function computeSnapshot(ctx: CoreContext): ActivitySnapshot {
  const agents = [...ctx.runtime.agentRuns.values()];
  const terminals = ctx.runtime.listTerminals();
  const spaceStatus: Record<string, AmbientStatus> = {};
  for (const run of agents) {
    const a = stateToAmbient(run.state);
    const prev = spaceStatus[run.spaceId];
    // Priority: needs-you > running > done-unseen.
    if (a === "needs-you" || (a === "running" && prev !== "needs-you") || !prev) {
      spaceStatus[run.spaceId] = a;
    }
  }
  return { agents, terminals, spaceStatus };
}

export const activityModule: ModuleFactory = (ctx: CoreContext): CoreModule => ({
  name: "activity",
  handlers: {
    "activity.snapshot": () => computeSnapshot(ctx),
  },
});
