/**
 * @commander/agent-adapters — provider-agnostic adapters that normalize Claude / Codex /
 * OpenCode into one AgentEvent stream (PLAN.md §7.1). Plus a deterministic mock for
 * dev/CI/golden tests.
 */
export { BaseCliAdapter, type CommandSpec } from "./base.js";
export { ClaudeAdapter } from "./claude.js";
export { CodexAdapter } from "./codex.js";
export { OpenCodeAdapter } from "./opencode.js";
export { MockAdapter } from "./mock.js";
export { createAdapter, availableAdapters } from "./registry.js";
export { AsyncQueue, which, lineSplitter, spawnLines, type SpawnedProc } from "./util.js";
