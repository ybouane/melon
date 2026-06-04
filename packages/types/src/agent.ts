/**
 * Provider-agnostic agent integration (PLAN.md §7.1). Commander does NOT build or
 * orchestrate agents; it integrates existing tools (Claude Code, Codex, OpenCode) and
 * normalizes their status into one event stream so the badges/Activity work uniformly.
 */
import type { AgentRunId, SpaceId } from "./ids.js";

export type AdapterId = "claude" | "codex" | "opencode" | (string & {});

/** Normalized lifecycle state, drives the ambient badges (PLAN.md §13.3). */
export type AgentState = "thinking" | "running" | "waiting" | "done" | "error";

export interface AgentRequest {
  /** Working directory — pre-set to the Space's folder (PLAN.md §7.2). */
  cwd: string;
  /** The user prompt / task. */
  prompt: string;
  /** Optional model override; otherwise the tool's default. */
  model?: string;
  /** Resume a previous session id if the adapter supports it. */
  resumeSessionId?: string;
  /** Files/notes to inject as context (convenience; the tool owns its real context). */
  contextFiles?: string[];
  /** Extra adapter-specific options, passed through untouched. */
  extra?: Record<string, unknown>;
}

export type PermissionDecision =
  | { decision: "allow"; remember?: boolean }
  | { decision: "deny"; reason?: string };

/** Normalized event stream every adapter emits (PLAN.md §7.1). */
export type AgentEvent =
  | { t: "message"; role: "user" | "assistant" | "system"; text: string }
  | { t: "tool_call"; tool: string; args: unknown; id: string }
  | { t: "tool_result"; id: string; result: unknown; isError?: boolean }
  | { t: "permission_request"; id: string; tool: string; args: unknown; scope?: string }
  | { t: "usage"; inputTokens: number; outputTokens: number; costUsd?: number }
  | { t: "file_changed"; path: string; kind: "create" | "modify" | "delete" }
  | { t: "status"; state: AgentState }
  | { t: "session"; sessionId: string };

export interface AdapterCaps {
  mcp: boolean;
  subagents: boolean;
  streaming: boolean;
  permissions: boolean;
  resume: boolean;
}

/**
 * The adapter interface implemented per provider (PLAN.md §7.1). Lives in
 * @commander/agent-adapters; the Core's `agents` module owns instances.
 */
export interface AgentAdapter {
  readonly id: AdapterId;
  start(req: AgentRequest): AsyncIterable<AgentEvent>;
  respondToPermission(id: string, decision: PermissionDecision): void;
  interrupt(): void;
  capabilities(): AdapterCaps;
}

/** A long-lived agent run as the Core tracks it (a resource, independent of tabs). */
export interface AgentRun {
  id: AgentRunId;
  /** The Space (project) this run belongs to. */
  spaceId: SpaceId;
  adapter: AdapterId;
  cwd: string;
  state: AgentState;
  title: string;
  startedAt: number;
  endedAt?: number;
  /** Rolling totals surfaced where the tool exposes them. */
  usage?: { inputTokens: number; outputTokens: number; costUsd?: number };
  /** Path to the persisted transcript (agents/<run>/transcript.jsonl). */
  transcriptPath: string;
}
