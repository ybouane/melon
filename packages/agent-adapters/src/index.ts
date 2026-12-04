/**
 * @melon/agent-adapters — provider-agnostic harnesses normalized to one AgentEvent stream
 *. Models are selected in the UI; the Core routes each to its harness:
 *   Claude → @anthropic-ai/claude-agent-sdk · GPT → @openai/codex-sdk · Cursor → cursor-agent · OpenCode → CLI.
 * Plus a deterministic mock for dev/CI/golden tests.
 */
export { BaseCliAdapter, type CommandSpec } from "./base.js";
export { ClaudeAdapter, ClaudePlanTracker, claudePlanLimits, mapClaudeMessage, localWhere, type ClaudeMapState } from "./claude.js";
export { ClaudeRuntime, toContextUsage, type ClaudeRuntimeOptions, type ClaudeDispatch, type ClaudeSdk, type ClaudeQuery } from "./claude/runtime.js";
export { ClaudeMapper, claudeToolItemType, claudeToolPayload, claudeResultText, claudeEchoedUuids, claudePromptLifecycle } from "./claude/map.js";
export { SteerTracker } from "./claude/steer.js";
export { parsePartialJson, partialFields } from "./claude/partialJson.js";
export { tailTaskOutput, claudeTaskOutputRoot } from "./claude/taskOutputTail.js";
export { classifyFailure, describeFailure, failureMessage } from "./failure.js";
export { RemoteClaudeAdapter } from "./remote-claude.js";
export { RemoteCodexAdapter, sshCodexLauncher } from "./remote-codex.js";
export { remoteCd, remoteExitReason, sshLaunch, type SshAuth } from "./remote-ssh.js";
export { CodexAdapter, mapCodexItem, codexPolicyFor, readCodexLimits } from "./codex.js";
export { CursorAdapter } from "./cursor.js";
export { OpenCodeAdapter } from "./opencode.js";
export { MockAdapter } from "./mock.js";
export { imageMime } from "./util.js";
export { createAdapter } from "./registry.js";
export { MODELS, resolveModel, availableModels, harnessBinary, availablePlatforms, detectModels, type ModelSpec } from "./models.js";
export { AsyncQueue, which, lineSplitter, spawnLines, type SpawnedProc } from "./util.js";
export { quickAuth, type QuickAuth, probeProvider, probeClaude, probeCodex, probeCursor, probeOpenCode, findClaudeBinary, findCodexBinary, findCursorBinary, findOpenCodeBinary, parseVersion } from "./detect.js";
export { CodexRpcClient, CodexRpcError, isCodexActiveWriterError } from "./codexRpc.js";
export { CodexRuntime, CodexThreadBusyError, localCodexLauncher, type CodexLauncher, type CodexRuntimeOptions, type CodexDispatchTurn } from "./codex/runtime.js";
export { CodexMapper, patchChanges, diffCounts } from "./codex/map.js";
export { redactSecrets } from "./redact.js";
export { scanNativeSessions, findNativeSessions, matchesQuery, decodeClaudeSlug, shortenHome, inRoots, readNativeHistory, sourceLabel, cleanUserText, claudeSlug, within, type FindOptions, type FindResult, type NativeSession, type NativeMessage, type NativeProvider, type ParsedSession } from "./sessions.js";
export { invalidateNativeListings, claudeHome, codexHome } from "./sessions.js";
export * as native from "./native/index.js";
