/**
 * Harness registry — constructs the adapter for a harness id. The Core resolves a selected model
 * to its harness (models.ts) and asks here for the adapter (PLAN.md §7.1).
 */
import type { AdapterId, AgentAdapter } from "@commander/types";
import { ClaudeAdapter } from "./claude.js";
import { CodexAdapter } from "./codex.js";
import { CursorAdapter } from "./cursor.js";
import { MockAdapter } from "./mock.js";
import { OpenCodeAdapter } from "./opencode.js";

/** Build the adapter for a harness ("claude" | "codex" | "cursor" | "opencode" | "mock"). */
export function createAdapter(harness: AdapterId): AgentAdapter {
  switch (harness) {
    case "claude":
      return new ClaudeAdapter();
    case "codex":
      return new CodexAdapter();
    case "cursor":
      return new CursorAdapter();
    case "opencode":
      return new OpenCodeAdapter();
    case "mock":
      return new MockAdapter();
    default:
      throw new Error(`unknown harness: ${harness}`);
  }
}
