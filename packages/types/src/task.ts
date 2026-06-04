/**
 * Lightweight task list (PLAN.md §1.1, §13). Markdown- or tasks.json-backed, linkable
 * to agents/commits.
 */
import type { AgentRunId, TaskId } from "./ids.js";

export type TaskStatus = "todo" | "doing" | "done";

export interface Task {
  id: TaskId;
  title: string;
  status: TaskStatus;
  /** Optional link to an agent run that is working this task. */
  agentRunId?: AgentRunId;
  /** Optional link to a commit hash this task produced. */
  commit?: string;
  createdAt: number;
  updatedAt: number;
}
