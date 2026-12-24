/** The fields under a task: when it's due, a reminder, its website and its note. Each saves as it's changed. */
import { useEffect, useState, type ReactNode } from "react";
import { useClient } from "@melon/client";
import type { NoteNode, SpaceId, Task, TaskDetails as Details } from "@melon/types";
import { fromPicker, toPicker, websiteURL } from "./taskModel.js";

export function TaskDetails(props: {
  task: Task;
  spaceId: SpaceId;
  onChange: (d: Details) => void;
  onDelete: () => void;
  onClose: () => void;
}): ReactNode {
  const { task } = props;
  const client = useClient();
  const [url, setUrl] = useState(task.url ?? "");
  const [notes, setNotes] = useState<NoteNode[]>([]);
  useEffect(() => setUrl(task.url ?? ""), [task.url]);
  useEffect(() => {
    let live = true;
    client
      .call("notes.tree", { spaceId: props.spaceId })
      .then((r) => live && setNotes(r.nodes.filter((n) => n.kind === "note").sort((a, b) => b.updatedAt - a.updatedAt)))
      .catch(() => {}); // notes may be unavailable: the task's own note is still listed
    return () => {
      live = false;
    };
  }, [client, props.spaceId]);

  const saveUrl = () => {
    const text = url.trim();
    if (!text) {
      if (task.url) props.onChange({ url: null });
      return;
    }
    const clean = websiteURL(text);
    if (!clean) setUrl(task.url ?? "");
    else if (clean !== task.url) props.onChange({ url: clean });
  };
  const time = (field: "due" | "remindAt", label: string) => (
    <label className="tk-field">
      <span>{label}</span>
      <PickerField value={task[field]} label={label} onChange={(ms) => props.onChange({ [field]: ms })} />
    </label>
  );
  return (
    <div
      className="tk-details"
      role="group"
      aria-label={`Details of ${task.title}`}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        props.onClose();
      }}
    >
      {time("due", "Due")}
      {time("remindAt", "Remind me")}
      <label className="tk-field">
        <span>Website</span>
        <input
          className="sp-input"
          value={url}
          placeholder="example.com"
          spellCheck={false}
          aria-invalid={!!url.trim() && !websiteURL(url)}
          onChange={(e) => setUrl(e.target.value)}
          onBlur={saveUrl}
          onKeyDown={(e) => e.key === "Enter" && saveUrl()}
        />
      </label>
      <label className="tk-field">
        <span>Note</span>
        <select
          className="sp-input"
          value={task.noteId ?? ""}
          onChange={(e) => props.onChange({ noteId: e.target.value || null })}
        >
          <option value="">None</option>
          {task.noteId && !notes.some((n) => n.id === task.noteId) && <option value={task.noteId}>Linked note</option>}
          {notes.map((n) => (
            <option key={n.id} value={n.id}>
              {`${n.icon ? `${n.icon} ` : ""}${n.title.trim() || "Untitled"}`}
            </option>
          ))}
        </select>
      </label>
      <div className="tk-details__acts">
        <button className="mln-btn tk-delete" onClick={props.onDelete}>
          Delete Task
        </button>
        <button className="mln-btn" onClick={props.onClose}>
          Done
        </button>
      </div>
    </div>
  );
}

/** A date and time, saved when it's whole: half typed, the picker has no value, and that must not clear the saved one. */
function PickerField(props: {
  value: number | undefined;
  label: string;
  onChange: (ms: number | null) => void;
}): ReactNode {
  const saved = toPicker(props.value);
  const [value, setValue] = useState(saved);
  useEffect(() => setValue(saved), [saved]);
  const save = () => {
    const ms = fromPicker(value);
    if (ms && value !== saved) props.onChange(ms);
    else if (!ms) setValue(saved);
  };
  return (
    <>
      <input
        className="sp-input"
        type="datetime-local"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => e.key === "Enter" && save()}
      />
      {props.value !== undefined && (
        <button
          type="button"
          className="sp-link"
          aria-label={`Clear ${props.label.toLowerCase()}`}
          onClick={() => props.onChange(null)}
        >
          Clear
        </button>
      )}
    </>
  );
}

export const DETAILS_CSS = `
.tk-details{display:grid;gap:8px;margin:2px 4px 8px 32px;padding:12px;border:1px solid var(--border-subtle);border-radius:10px;background:var(--bg-panel)}
.tk-field{display:flex;align-items:center;gap:10px;font-size:12.5px;color:var(--text-muted)}
.tk-field>span{flex:none;width:78px}
.tk-field .sp-input{flex:1;min-width:0;height:28px}
[data-theme=dark] .tk-field .sp-input{color-scheme:dark}
.tk-field [aria-invalid=true]{border-color:var(--warning)}
.tk-details__acts{display:flex;justify-content:space-between;gap:8px;margin-top:2px}
.tk-delete{color:var(--danger)}
`;
