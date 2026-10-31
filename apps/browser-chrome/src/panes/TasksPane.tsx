/**
 * Tasks pane (PLAN.md §13). Lightweight per-Space task list backed by tasks.json.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { useClient, useCoreEvent } from "@melon/client";
import { Button, Toolbar } from "@melon/ui";
import type { Task, TaskStatus } from "@melon/types";
import { paneParams } from "./util.js";

const NEXT: Record<TaskStatus, TaskStatus> = { todo: "doing", doing: "done", done: "todo" };
const MARK: Record<TaskStatus, string> = { todo: "☐", doing: "◐", done: "☑" };

export function TasksPane(props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { spaceId } = paneParams(props);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [title, setTitle] = useState("");

  const refresh = useCallback(() => {
    if (spaceId)
      client
        .call("tasks.list", { spaceId })
        .then(setTasks)
        .catch(() => {});
  }, [client, spaceId]);
  useEffect(refresh, [refresh]);
  useCoreEvent("task.updated", (p) => {
    if (p.spaceId === spaceId) refresh();
  });

  const add = async () => {
    if (spaceId && title.trim()) {
      await client.call("tasks.create", { spaceId, title });
      setTitle("");
    }
  };
  const cycle = (t: Task) =>
    spaceId && client.call("tasks.update", { spaceId, id: t.id, patch: { status: NEXT[t.status] } });

  if (!spaceId)
    return (
      <div className="pane">
        <div className="muted" style={{ padding: 12 }}>
          Open a Space.
        </div>
      </div>
    );
  return (
    <div className="pane">
      <Toolbar>
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && add()}
          placeholder="New task…"
          style={{
            flex: 1,
            background: "var(--bg)",
            color: "var(--text)",
            border: "1px solid var(--border)",
            borderRadius: 4,
            padding: "5px 8px",
            font: "inherit",
            fontSize: 12,
          }}
        />
        <Button variant="primary" onClick={add} disabled={!title.trim()}>
          Add
        </Button>
      </Toolbar>
      <div className="pane-body">
        {tasks.map((t) => (
          <div key={t.id} className="list-row" onClick={() => cycle(t)}>
            <span>{MARK[t.status]}</span>
            <span
              style={{
                textDecoration: t.status === "done" ? "line-through" : undefined,
                color: t.status === "done" ? "var(--text-faint)" : undefined,
              }}
            >
              {t.title}
            </span>
          </div>
        ))}
        {tasks.length === 0 && (
          <div className="muted" style={{ padding: 12, fontSize: 12 }}>
            No tasks.
          </div>
        )}
      </div>
    </div>
  );
}
