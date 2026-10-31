/**
 * Notes pane (PLAN.md §9.5). Markdown vault, Obsidian-compatible. Left: note list across the
 * Space's attached folders. Right: a **CodeMirror 6** markdown editor (the plan's notes editor)
 * with save + live backlinks. Files are the source of truth.
 */
import { markdown } from "@codemirror/lang-markdown";
import CodeMirror from "@uiw/react-codemirror";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { useClient } from "@melon/client";
import { Button, Toolbar } from "@melon/ui";
import type { Backlink, Note } from "@melon/types";
import { getTheme } from "../theme.js";
import { paneParams } from "./util.js";

export function NotesPane(props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { spaceId } = paneParams(props);
  const [notes, setNotes] = useState<Note[]>([]);
  const [selected, setSelected] = useState<Note | null>(null);
  const [content, setContent] = useState("");
  const [dirty, setDirty] = useState(false);
  const [backlinks, setBacklinks] = useState<Backlink[]>([]);
  const contentRef = useRef("");
  contentRef.current = content;

  const list = () => {
    if (spaceId)
      client
        .call("notes.list", { spaceId })
        .then(setNotes)
        .catch(() => {});
  };
  useEffect(list, [client, spaceId]); // eslint-disable-line react-hooks/exhaustive-deps

  const select = async (n: Note) => {
    setSelected(n);
    if (!spaceId) return;
    const [{ content: c }, bl] = await Promise.all([
      client.call("notes.read", { spaceId, path: n.path }),
      client.call("notes.backlinks", { spaceId, path: n.path }),
    ]);
    setContent(c);
    setDirty(false);
    setBacklinks(bl);
  };

  const save = async () => {
    if (!spaceId || !selected) return;
    await client.call("notes.write", { spaceId, path: selected.path, content: contentRef.current });
    setDirty(false);
    list();
  };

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
      <div className="pane-body" style={{ display: "grid", gridTemplateColumns: "220px 1fr" }}>
        <div style={{ borderRight: "1px solid var(--border-subtle)", overflow: "auto" }}>
          {notes.length === 0 && (
            <div className="muted" style={{ padding: 12, fontSize: 12 }}>
              No notes. Attach a vault folder to this Space.
            </div>
          )}
          {notes.map((n) => (
            <div key={n.id} className={`list-row ${selected?.id === n.id ? "active" : ""}`} onClick={() => select(n)}>
              ◳ {n.title}
            </div>
          ))}
        </div>
        <div style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
          {!selected ? (
            <div className="muted" style={{ padding: 12, fontSize: 12 }}>
              Select a note to edit.
            </div>
          ) : (
            <>
              <Toolbar>
                <span className="mono" style={{ fontSize: 11 }}>
                  {selected.title}
                  {dirty ? " •" : ""}
                </span>
                <span style={{ marginLeft: "auto" }} />
                <Button variant="primary" onClick={save} disabled={!dirty}>
                  Save
                </Button>
              </Toolbar>
              <div style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
                <CodeMirror
                  value={content}
                  theme={getTheme()}
                  extensions={[markdown()]}
                  onChange={(v) => {
                    setContent(v);
                    setDirty(true);
                  }}
                  height="100%"
                  style={{ fontSize: 13 }}
                />
              </div>
              {backlinks.length > 0 && (
                <div style={{ borderTop: "1px solid var(--border-subtle)", maxHeight: 120, overflow: "auto" }}>
                  <div className="muted" style={{ fontSize: 10, padding: "4px 8px" }}>
                    BACKLINKS
                  </div>
                  {backlinks.map((b, i) => (
                    <div key={i} className="list-row" style={{ fontSize: 12 }}>
                      ← {b.fromTitle}: <span className="muted">{b.context}</span>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
