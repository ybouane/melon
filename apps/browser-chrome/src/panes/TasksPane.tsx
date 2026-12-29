/**
 * Tasks pane. Lightweight per-Space task list backed by tasks.json: quick-add at the top, then
 * In progress, To do and a collapsible Done group. Fully keyboard-driven (arrows, Space, Return, Escape, S).
 */
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { useClient, useCoreEvent } from "@melon/client";
import type { Task, TaskStatus } from "@melon/types";
import { nativeMenu } from "../nativeMenu.js";
import { paneParams } from "./util.js";
import {
  errorText,
  InlineError,
  LineIcon,
  PaneEmpty,
  PaneError,
  relTime,
  RowSkeleton,
  SMALL_PANE_CSS,
} from "./WebPanes.js";
import { locale, t as tr } from "@melon/i18n";

const DONE_OPEN_KEY = "melon.tasks.doneOpen";
/** A checked task stays in place this long, so the check animation reads before it moves to Done. */
const SETTLE_MS = 560;

const GROUP_LABEL: Record<TaskStatus, string> = { doing: tr("In progress"), todo: "To do", done: tr("Done") };

function readDoneOpen(): boolean {
  try {
    return localStorage.getItem(DONE_OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

function writeDoneOpen(open: boolean): void {
  try {
    localStorage.setItem(DONE_OPEN_KEY, open ? "1" : "0");
  } catch {
    /* only a convenience: it just won't be remembered */
  }
}

export function TasksPane(props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { spaceId } = paneParams(props);
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [title, setTitle] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; value: string } | null>(null);
  const [doneOpen, setDoneOpen] = useState(readDoneOpen);
  // Tasks just checked or unchecked, with the group they stay in until the animation has played.
  const [settling, setSettling] = useState<ReadonlyMap<string, TaskStatus>>(new Map());
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const addInput = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const keyboard = useRef(false);

  const refresh = useCallback(() => {
    if (!spaceId) return;
    client
      .call("tasks.list", { spaceId })
      .then((t) => {
        setTasks(t);
        setLoadError(null);
      })
      .catch((e) => setLoadError(errorText(e)));
  }, [client, spaceId]);
  useEffect(refresh, [refresh]);
  useCoreEvent("task.updated", (p) => {
    if (p.spaceId === spaceId) refresh();
  });

  const all = tasks ?? [];
  const groupOf = (t: Task): TaskStatus => settling.get(t.id) ?? t.status;
  const groups: Record<TaskStatus, Task[]> = {
    doing: all.filter((t) => groupOf(t) === "doing").sort((a, b) => b.updatedAt - a.updatedAt),
    // Newest first, so a task just added lands right under the quick-add field.
    todo: all.filter((t) => groupOf(t) === "todo").sort((a, b) => b.createdAt - a.createdAt),
    done: all.filter((t) => groupOf(t) === "done").sort((a, b) => b.updatedAt - a.updatedAt),
  };
  const visible = [...groups.doing, ...groups.todo, ...(doneOpen ? groups.done : [])];
  const openCount = all.filter((t) => t.status !== "done").length;

  const focusRow = (id: string) => list.current?.querySelector<HTMLElement>(`[data-task="${id}"]`)?.focus();
  // A row that changes group remounts and loses focus; keep keyboard users on it.
  useEffect(() => {
    if (keyboard.current && cursor && !editing && document.activeElement === document.body) focusRow(cursor);
  });

  const add = async () => {
    const text = title.trim();
    if (!spaceId || !text) return;
    setTitle("");
    try {
      const task = await client.call("tasks.create", { spaceId, title: text });
      setTasks((cur) => (cur?.some((t) => t.id === task.id) ? cur : [...(cur ?? []), task]));
      setActionError(null);
    } catch (e) {
      setTitle((cur) => cur || text);
      setActionError(tr("Couldn't add the task. {value}", { value: errorText(e) }));
    }
  };

  const patch = (t: Task, change: { title?: string; status?: TaskStatus }) => {
    if (!spaceId) return;
    setTasks((cur) => cur?.map((x) => (x.id === t.id ? { ...x, ...change, updatedAt: Date.now() } : x)) ?? cur);
    client.call("tasks.update", { spaceId, id: t.id, patch: change }).catch((e) => {
      setActionError(tr("Couldn't update the task. {value}", { value: errorText(e) }));
      refresh();
    });
  };

  const setStatus = (t: Task, status: TaskStatus) => {
    if (status === t.status) return;
    setSettling((m) => new Map(m).set(t.id, t.status));
    window.setTimeout(() => {
      setSettling((m) => {
        const next = new Map(m);
        next.delete(t.id);
        return next;
      });
    }, SETTLE_MS);
    patch(t, { status });
  };

  const toggleDone = (t: Task) => setStatus(t, t.status === "done" ? "todo" : "done");
  const toggleDoing = (t: Task) => setStatus(t, t.status === "doing" ? "todo" : "doing");

  const beginEdit = (t: Task) => {
    setCursor(t.id);
    setEditing({ id: t.id, value: t.title });
  };
  const commitEdit = (refocus: boolean) => {
    const e = editingRef.current;
    if (!e) return;
    editingRef.current = null;
    setEditing(null);
    const t = all.find((x) => x.id === e.id);
    const value = e.value.trim();
    if (t && value && value !== t.title) patch(t, { title: value });
    if (refocus) requestAnimationFrame(() => focusRow(e.id));
  };
  const cancelEdit = () => {
    const e = editingRef.current;
    editingRef.current = null;
    setEditing(null);
    if (e) requestAnimationFrame(() => focusRow(e.id));
  };

  const moveTo = (t: Task | undefined) => {
    if (!t) return;
    keyboard.current = true;
    setCursor(t.id);
    focusRow(t.id);
  };

  const onRowKey = (e: KeyboardEvent, t: Task) => {
    if (e.target !== e.currentTarget) return;
    const i = visible.findIndex((x) => x.id === t.id);
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        moveTo(visible[i + 1]);
        break;
      case "ArrowUp":
        e.preventDefault();
        if (i === 0) addInput.current?.focus();
        else moveTo(visible[i - 1]);
        break;
      case "Home":
        e.preventDefault();
        moveTo(visible[0]);
        break;
      case "End":
        e.preventDefault();
        moveTo(visible[visible.length - 1]);
        break;
      case " ":
        e.preventDefault();
        keyboard.current = true;
        // Checking a task off moves on to the next one, so a run of them goes quickly.
        if (t.status !== "done") moveTo(visible[i + 1] ?? visible[i - 1]);
        toggleDone(t);
        break;
      case "Enter":
        e.preventDefault();
        beginEdit(t);
        break;
      case "s":
      case "S":
        if (e.metaKey || e.ctrlKey || e.altKey) break;
        e.preventDefault();
        keyboard.current = true;
        toggleDoing(t);
        break;
      case "Escape":
        e.preventDefault();
        addInput.current?.focus();
        break;
    }
  };

  const onRowMenu = async (e: React.MouseEvent, t: Task) => {
    e.preventDefault();
    setCursor(t.id);
    const picked = await nativeMenu(
      [
        { id: "todo", label: tr("Mark as to do"), enabled: t.status !== "todo" },
        { id: "doing", label: tr("Mark as in progress"), enabled: t.status !== "doing" },
        { id: "done", label: tr("Mark as done"), enabled: t.status !== "done" },
        { type: "separator" },
        { id: "edit", label: tr("Edit") },
        { id: "copy", label: tr("Copy text") },
      ],
      e.clientX,
      e.clientY,
    );
    if (picked === "edit") beginEdit(t);
    else if (picked === "copy") void navigator.clipboard.writeText(t.title).catch(() => {});
    else if (picked === "todo" || picked === "doing" || picked === "done") setStatus(t, picked);
  };

  const renderRow = (t: Task, tabbable: boolean) => {
    const isEditing = editing?.id === t.id;
    return (
      <div
        key={t.id}
        data-task={t.id}
        role="listitem"
        tabIndex={isEditing ? -1 : tabbable ? 0 : -1}
        className={`mln-listrow tk-row tk-row--${t.status}${cursor === t.id ? " is-on" : ""}`}
        onClick={() => setCursor(t.id)}
        onDoubleClick={() => !isEditing && beginEdit(t)}
        onFocus={() => setCursor(t.id)}
        onKeyDown={(e) => onRowKey(e, t)}
        onContextMenu={(e) => void onRowMenu(e, t)}
      >
        <button
          className="tk-check"
          tabIndex={-1}
          role="checkbox"
          aria-checked={t.status === "done" ? true : t.status === "doing" ? "mixed" : false}
          aria-label={t.status === "done" ? tr("Mark “{title}” as to do", { title: t.title }) : tr("Mark “{title}” as done", { title: t.title })}
          title={t.status === "done" ? tr("Mark as to do") : tr("Mark as done")}
          onClick={(e) => {
            e.stopPropagation();
            toggleDone(t);
          }}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
            <circle className="tk-check__ring" cx="8" cy="8" r="6.2" />
            <path className="tk-check__half" d="M8 3.8a4.2 4.2 0 0 1 0 8.4z" />
            <path className="tk-check__tick" pathLength={1} d="M5 8.3l2.1 2.1L11 6" />
          </svg>
        </button>
        {isEditing ? (
          <input
            className="tk-edit"
            autoFocus
            value={editing.value}
            aria-label={tr("Edit task")}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setEditing({ id: t.id, value: e.target.value })}
            onBlur={() => commitEdit(false)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") commitEdit(true);
              if (e.key === "Escape") cancelEdit();
            }}
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
          />
        ) : (
          <span className="tk-title" title={t.title}>
            {t.title}
          </span>
        )}
        {t.commit && (
          <span className="mln-chip tk-commit" title={tr("Commit {commit}", { commit: t.commit })}>
            {t.commit.slice(0, 7)}
          </span>
        )}
        {t.status === "done" && (
          <span className="tk-time" title={new Date(t.updatedAt).toLocaleString(locale())}>
            {relTime(t.updatedAt)}
          </span>
        )}
        <span className="tk-actions">
          {t.status !== "done" && (
            <button
              className="tk-action"
              tabIndex={-1}
              title={t.status === "doing" ? tr("Move back to to do (S)") : tr("Start (S)")}
              aria-label={t.status === "doing" ? tr("Move back to to do") : tr("Start")}
              onClick={(e) => {
                e.stopPropagation();
                toggleDoing(t);
              }}
              onDoubleClick={(e) => e.stopPropagation()}
            >
              <LineIcon name={t.status === "doing" ? "pause" : "play"} size={14} />
            </button>
          )}
          <button
            className="tk-action"
            tabIndex={-1}
            title={tr("Edit (Return)")}
            aria-label={tr("Edit")}
            onClick={(e) => {
              e.stopPropagation();
              beginEdit(t);
            }}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            <LineIcon name="pencil" size={14} />
          </button>
        </span>
      </div>
    );
  };

  const tabbableId = cursor && visible.some((t) => t.id === cursor) ? cursor : visible[0]?.id;
  const renderGroup = (status: TaskStatus) =>
    groups[status].length > 0 && (
      <div key={status}>
        <div className="sp-section">
          {GROUP_LABEL[status]} <span className="sp-section__n">{groups[status].length}</span>
        </div>
        {groups[status].map((t) => renderRow(t, t.id === tabbableId))}
      </div>
    );

  if (!spaceId)
    return (
      <div className="pane">
        <style>{SMALL_PANE_CSS}</style>
        <PaneEmpty icon="tasks" title={tr("Open a Space to see its tasks")} />
      </div>
    );
  return (
    <div className="pane">
      <style>{SMALL_PANE_CSS + CSS}</style>
      <div className="mln-bar">
        <span className="tk-addicon">
          <LineIcon name="plus" />
        </span>
        <input
          ref={addInput}
          className="tk-add"
          autoFocus
          value={title}
          aria-label={tr("New task")}
          placeholder={tr("New task…")}
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void add();
            else if (e.key === "Escape") setTitle("");
            else if (e.key === "ArrowDown") {
              e.preventDefault();
              moveTo(visible.find((t) => t.id === tabbableId));
            }
          }}
        />
        {title.trim() ? (
          <button className="mln-btn mln-btn--primary tk-addbtn" onClick={() => void add()}>{tr("Add")}</button>
        ) : (
          tasks !== null &&
          all.length > 0 && <span className="tk-count">{openCount === 0 ? tr("All done") : tr("{openCount} open", { openCount })}</span>
        )}
      </div>
      {actionError && <InlineError message={actionError} onDismiss={() => setActionError(null)} />}
      {tasks === null ? (
        loadError ? (
          <PaneError title={tr("Couldn't load tasks")} message={loadError} onRetry={refresh} />
        ) : (
          <RowSkeleton rows={5} />
        )
      ) : all.length === 0 ? (
        <PaneEmpty
          icon="tasks"
          title={tr("No tasks yet")}
          hint={tr("Keep track of what this Space still needs.")}
          action={
            <button className="mln-btn" onClick={() => addInput.current?.focus()}>
              <LineIcon name="plus" size={14} />{tr("Add a task")}</button>
          }
        />
      ) : (
        <div ref={list} className="pane-body sp-rows" role="list" style={{ display: "block" }}>
          {renderGroup("doing")}
          {renderGroup("todo")}
          {groups.done.length > 0 && (
            <div>
              <button
                className={`mln-listrow tk-donehead${doneOpen ? " is-open" : ""}`}
                aria-expanded={doneOpen}
                onClick={() => {
                  setDoneOpen((v) => {
                    writeDoneOpen(!v);
                    return !v;
                  });
                }}
              >
                <LineIcon name="chevron" size={14} className="tk-chev" />{tr("Done")}{" "}<span className="sp-section__n">{groups.done.length}</span>
              </button>
              {doneOpen && groups.done.map((t) => renderRow(t, t.id === tabbableId))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const CSS = `
.tk-addicon{display:grid;place-items:center;width:26px;color:var(--text-faint)}
.tk-add{flex:1;min-width:0;height:30px;padding:0;border:0;background:transparent;color:var(--text);font:13px/1 var(--font-ui)}
.tk-add:focus{outline:none}
.tk-add::placeholder{color:var(--text-faint)}
.mln-bar:focus-within .tk-addicon{color:var(--accent-text)}
.tk-addbtn{height:26px;padding:0 10px;border-radius:8px}
.tk-count{padding-inline-end:4px;color:var(--text-faint);font-size:12px}
.tk-row{min-height:32px;gap:6px;padding:0 4px;animation:tk-in .16s var(--ease)}
@keyframes tk-in{from{opacity:0;transform:translateY(-2px)}}
.tk-title{flex:1;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;transition:color .16s var(--ease)}
.tk-row--done .tk-title{color:var(--text-faint);text-decoration:line-through;text-decoration-color:var(--border-strong)}
.tk-edit{flex:1;min-width:0;height:26px;margin:0 -4px;padding:0 4px;border:0;border-radius:6px;background:var(--bg-sunken);box-shadow:0 0 0 1px var(--accent);color:var(--text);font:13px/1 var(--font-ui)}
.tk-edit:focus{outline:none}
.tk-time{flex:none;color:var(--text-faint);font-size:12px}
.tk-commit{flex:none;height:18px;font-family:var(--font-mono);font-size:11px}
.tk-actions{display:flex;flex:none;gap:2px;width:54px;justify-content:flex-end;opacity:0;transition:opacity .12s var(--ease)}
.tk-row:hover .tk-actions,.tk-row.is-on .tk-actions{opacity:1}
.tk-action{display:grid;place-items:center;width:26px;height:26px;border:0;border-radius:7px;background:transparent;color:var(--text-muted);transition:background .14s var(--ease),color .14s var(--ease)}
.tk-action:hover{background:var(--bg-active);color:var(--text)}
.tk-action:active{transform:scale(.94)}
.tk-check{display:grid;flex:none;place-items:center;width:26px;height:26px;padding:0;border:0;border-radius:7px;background:transparent}
.tk-check:focus-visible{outline:none;box-shadow:var(--ring)}
.tk-check svg{overflow:visible;transition:transform .16s var(--ease)}
.tk-check:hover svg{transform:scale(1.08)}
.tk-check:active svg{transform:scale(.88)}
.tk-check__ring{fill:transparent;stroke:var(--border-strong);stroke-width:1.6;transition:fill .16s var(--ease),stroke .16s var(--ease)}
.tk-check:hover .tk-check__ring{stroke:var(--accent)}
.tk-check__half{fill:var(--accent);opacity:0;transition:opacity .14s var(--ease)}
.tk-check__tick{fill:none;stroke:var(--on-accent);stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;stroke-dasharray:1;stroke-dashoffset:1;transition:stroke-dashoffset .16s var(--ease)}
.tk-row--doing .tk-check__ring{stroke:var(--accent)}
.tk-row--doing .tk-check__half{opacity:1}
.tk-row--done .tk-check__ring{fill:var(--accent);stroke:var(--accent)}
.tk-row--done .tk-check__tick{stroke-dashoffset:0}
.tk-row--done .tk-check svg{animation:tk-pop .28s var(--ease)}
@keyframes tk-pop{40%{transform:scale(1.16)}}
.tk-donehead{min-height:30px;margin-top:6px;gap:6px;color:var(--text-muted);font:600 12px/1 var(--font-ui)}
.tk-donehead:hover{color:var(--text)}
.tk-chev{transition:transform .14s var(--ease)}
.tk-donehead.is-open .tk-chev{transform:rotate(90deg)}
`;
