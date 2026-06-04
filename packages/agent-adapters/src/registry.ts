/**
 * Adapter registry — constructs adapters by id and reports which are actually available
 * (their CLI is installed). The Core's `agents` module uses this to populate
 * `agents.adapters` (PLAN.md §7.1).
 */
import type { AdapterId, AgentAdapter } from "@commander/types";
import { ClaudeAdapter } from "./claude.js";
import { CodexAdapter } from "./codex.js";
import { MockAdapter } from "./mock.js";
import { OpenCodeAdapter } from "./opencode.js";
import { which } from "./util.js";

export function createAdapter(id: AdapterId): AgentAdapter {
  switch (id) {
    case "claude":
      return new ClaudeAdapter();
    case "codex":
      return new CodexAdapter();
    case "opencode":
      return new OpenCodeAdapter();
    case "mock":
      return new MockAdapter();
    default:
      throw new Error(`unknown agent adapter: ${id}`);
  }
}

/** The binary each adapter shells out to (mock has none). */
const ADAPTER_BINS: Record<string, string | null> = {
  claude: "claude",
  codex: "codex",
  opencode: "opencode",
  mock: null,
};

/** Returns the ids whose CLI is installed; `mock` is always available. */
export async function availableAdapters(): Promise<AdapterId[]> {
  const ids: AdapterId[] = [];
  for (const [id, bin] of Object.entries(ADAPTER_BINS)) {
    if (bin === null || (await which(bin)) !== null) ids.push(id as AdapterId);
  }
  return ids;
}
