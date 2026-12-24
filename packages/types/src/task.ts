/**
 * Lightweight task list. Markdown- or tasks.json-backed, linkable
 * to agents/commits.
 */
import type { AgentRunId, TaskId } from "./ids.js";

export type TaskStatus = "todo" | "doing" | "done";

/** What a task links to and when it matters: given when it's made, or changed later (null takes it off). */
export interface TaskDetails {
  due?: number | null;
  remindAt?: number | null;
  url?: string | null;
  noteId?: string | null;
  agentRunId?: AgentRunId | null;
}

export interface Task {
  id: TaskId;
  title: string;
  status: TaskStatus;
  /** When it should be done (ms). */
  due?: number;
  /** When to remind the person (ms). */
  remindAt?: number;
  /** When that reminder was given; a new `remindAt` clears it. */
  remindedAt?: number;
  /** The website it's about (http or https). */
  url?: string;
  /** The note it goes with (`n_…`). */
  noteId?: string;
  /** Optional link to an agent run that is working this task. */
  agentRunId?: AgentRunId;
  /** Optional link to a commit hash this task produced. */
  commit?: string;
  createdAt: number;
  updatedAt: number;
}
