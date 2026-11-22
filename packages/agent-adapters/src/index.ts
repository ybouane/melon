/**
 * @melon/agent-adapters — provider-agnostic harnesses normalized to one AgentEvent stream
 * (PLAN.md §7.1). Models are selected in the UI; the Core routes each to its harness:
 *   Claude → @anthropic-ai/claude-agent-sdk · GPT → @openai/codex-sdk · Cursor → cursor-agent · OpenCode → CLI.
 * Plus a deterministic mock for dev/CI/golden tests.
 */
export { BaseCliAdapter, type CommandSpec } from "./base.js";
export { ClaudeAdapter, ClaudePlanTracker, claudePlanLimits, mapClaudeMessage, localWhere, type ClaudeMapState } from "./claude.js";
export { classifyFailure, describeFailure, failureMessage } from "./failure.js";
export { RemoteClaudeAdapter } from "./remote-claude.js";
export { RemoteCodexAdapter } from "./remote-codex.js";
export { remoteCd, remoteExitReason, sshLaunch, type SshAuth } from "./remote-ssh.js";
export { CodexAdapter, mapCodexItem, codexPolicyFor } from "./codex.js";
export { CursorAdapter } from "./cursor.js";
export { OpenCodeAdapter } from "./opencode.js";
export { MockAdapter } from "./mock.js";
export { imageMime } from "./util.js";
export { createAdapter } from "./registry.js";
export { MODELS, resolveModel, availableModels, harnessBinary, availablePlatforms, detectModels, type ModelSpec } from "./models.js";
export { AsyncQueue, which, lineSplitter, spawnLines, type SpawnedProc } from "./util.js";
export { quickAuth, type QuickAuth, probeProvider, probeClaude, probeCodex, probeCursor, probeOpenCode, findClaudeBinary, findCodexBinary, findCursorBinary, findOpenCodeBinary, parseVersion } from "./detect.js";
export { CodexRpcClient, CodexRpcError } from "./codexRpc.js";
export { redactSecrets } from "./redact.js";
export { scanNativeSessions, findNativeSessions, matchesQuery, decodeClaudeSlug, shortenHome, inRoots, readNativeHistory, sourceLabel, cleanUserText, claudeSlug, within, type FindOptions, type FindResult, type NativeSession, type NativeMessage, type NativeProvider, type ParsedSession } from "./sessions.js";
