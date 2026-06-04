/**
 * Notes pane (PLAN.md §9.5). Lists notes across the Space's attached vault folders and shows
 * backlinks. Files are the source of truth; wikilinks/backlinks resolved by the Core.
 */
import { useEffect, useState, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { useClient } from "@commander/client";
import type { Backlink, Note } from "@commander/types";
import { paneParams } from "./util.js";

export function NotesPane(props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { spaceId } = paneParams(props);
  const [notes, setNotes] = useState<Note[]>([]);
  const [selected, setSelected] = useState<Note | null>(null);
  const [backlinks, setBacklinks] = useState<Backlink[]>([]);

  useEffect(() => {
    if (spaceId) client.call("notes.list", { spaceId }).then(setNotes).catch(() => {});
  }, [client, spaceId]);

  const select = async (n: Note) => {
    setSelected(n);
    if (spaceId) setBacklinks(await client.call("notes.backlinks", { spaceId, path: n.path }));
  };

  if (!spaceId) return <div className="pane"><div className="muted" style={{ padding: 12 }}>Open a Space.</div></div>;
  return (
    <div className="pane">
      <div className="pane-body" style={{ display: "grid", gridTemplateColumns: "1fr 1fr" }}>
        <div style={{ borderRight: "1px solid var(--border-subtle)", overflow: "auto" }}>
          {notes.length === 0 && <div className="muted" style={{ padding: 12, fontSize: 12 }}>No notes. Attach a vault folder to this Space.</div>}
          {notes.map((n) => (
            <div key={n.id} className={`list-row ${selected?.id === n.id ? "active" : ""}`} onClick={() => select(n)}>
              ◳ {n.title} {n.links.length > 0 && <span className="muted">({n.links.length} links)</span>}
            </div>
          ))}
        </div>
        <div style={{ overflow: "auto", padding: 10 }}>
          {selected ? (
            <>
              <div style={{ fontWeight: 600, marginBottom: 8 }}>{selected.title}</div>
              <div className="muted" style={{ fontSize: 11, marginBottom: 8 }}>{selected.path}</div>
              <div className="muted" style={{ fontSize: 11, marginBottom: 4 }}>BACKLINKS</div>
              {backlinks.length === 0 ? <div className="muted" style={{ fontSize: 12 }}>None.</div> : backlinks.map((b, i) => (
                <div key={i} className="list-row">← {b.fromTitle}: <span className="muted">{b.context}</span></div>
              ))}
            </>
          ) : <div className="muted" style={{ fontSize: 12 }}>Select a note.</div>}
        </div>
      </div>
    </div>
  );
}
