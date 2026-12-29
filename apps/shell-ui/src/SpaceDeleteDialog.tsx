/**
 * "Delete “Work”?" (SpaceDeleteDialog.swift): what goes with the Space, named before anything happens. Its tabs close and,
 * when it has notes, every note is listed (they live in the Space, so they're deleted with it, on every device that syncs
 * them). Files in the Space's folder are never touched. Enter doesn't delete: the person picks the button.
 */
import type { Host } from "@melon/bridge";
import { forwardRef, useEffect, useState } from "react";
import { callCore } from "./core.js";
import { Line } from "./settingsKit.js";
import type { Space } from "./spaces.js";
import "./remote-approvals.css";
import { t, tn } from "@melon/i18n";

interface NoteNode {
  id: string;
  parentId?: string | null;
  kind: string;
  title: string;
  icon?: string | null;
  order: number;
}
interface NoteLine {
  id: string;
  title: string;
  icon?: string | null;
  path: string;
}

/** Every note of the tree, in tree order, with the folders above it (a node whose parent isn't a folder shows at the root). */
export function noteLines(nodes: NoteNode[]): NoteLine[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const kids = new Map<string | null, NoteNode[]>();
  for (const n of nodes) {
    const p = n.parentId && byId.get(n.parentId)?.kind === "folder" ? n.parentId : null;
    kids.set(p, [...(kids.get(p) ?? []), n]);
  }
  const out: NoteLine[] = [];
  const seen = new Set<string>();
  const walk = (parent: string | null, path: string[]) => {
    const list = [...(kids.get(parent) ?? [])].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    for (const n of list) {
      if (seen.has(n.id)) continue;
      seen.add(n.id);
      const title = n.title || t("Untitled");
      if (n.kind === "folder") walk(n.id, [...path, title]);
      else out.push({ id: n.id, title, icon: n.icon, path: path.join(" › ") });
    }
  };
  walk(null, []);
  return out;
}

const folderName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;

export const SpaceDeleteDialog = forwardRef<HTMLDivElement, { host: Host; space: Space; tabCount: number; done(deleted: boolean): void; remove(id: string): Promise<void> }>(
  function SpaceDeleteDialog({ host, space, tabCount, done, remove }, ref) {
    const [nodes, setNodes] = useState<NoteNode[] | null>(null);
    const [synced, setSynced] = useState(false);
    const [busy, setBusy] = useState(false);
    useEffect(() => {
      void callCore<{ nodes: NoteNode[] }>(host, "spaces.noteTree", { spaceId: space.id }, 6000).then(
        (r) => setNodes(r.nodes ?? []),
        () => setNodes([]),
      );
      void callCore<{ signedIn?: boolean }>(host, "cloud.status", {}, 4000).then(
        (s) => setSynced(!!s?.signedIn && space.sync?.enabled !== false),
        () => {},
      );
    }, [host, space.id, space.sync?.enabled]);
    useEffect(() => {
      const key = (e: KeyboardEvent) => e.key === "Escape" && done(false);
      window.addEventListener("keydown", key);
      return () => window.removeEventListener("keydown", key);
    }, [done]);
    const notes = noteLines(nodes ?? []);
    const local = space.folder?.path && !space.folder.ssh && !space.folder.environmentId ? space.folder.path : undefined;
    const confirm = async () => {
      setBusy(true);
      try {
        if (nodes?.length) await callCore(host, "spaces.removeNotes", { spaceId: space.id }, 15_000).catch(() => undefined);
        await remove(space.id);
        done(true);
      } catch {
        setBusy(false);
      }
    };
    return (
      <div ref={ref} className="ssh-alert sdd" role="alertdialog" aria-label={t("Delete “{name}”?", { name: space.name })}>
        <span className="ssh-alert-icon">
          <Line name="trash" size={30} weight="light" />
        </span>
        <strong>{t("Delete “{name}”?", { name: space.name })}</strong>
        <p>{notes.length ? t("Its notes are deleted with it. This can't be undone.") : t("This can't be undone.")}</p>
        <div className="sdd-facts">
          <Fact glyph="square.stack.3d.up.fill" text={tabCount === 0 ? t("No open tabs") : tn(tabCount, "{count} tab closes", "{count} tabs close")} />
          {notes.length > 0 && <Fact glyph="note.text" text={tn(notes.length, "{count} note deleted", "{count} notes deleted")} strong />}
          {local && <Fact glyph="folder" text={t("Files in {value} stay on this PC", { value: folderName(local) })} />}
          {synced && <Fact glyph="arrow.triangle.2.circlepath" text={t("Removed from your other devices too")} />}
        </div>
        {notes.length > 0 && (
          <div className="sdd-notes" aria-label={t("Notes that will be deleted")}>
            {notes.map((n) => (
              <div key={n.id} className="sdd-note">
                <span className="sdd-note-icon">{n.icon ? n.icon : <Line name="doc.text" size={11} />}</span>
                <span className="sdd-note-text">
                  <span>{n.title}</span>
                  {n.path && <small>{n.path}</small>}
                </span>
              </div>
            ))}
          </div>
        )}
        <div className="ssh-alert-buttons">
          <button onClick={() => done(false)}>{t("Cancel")}</button>
          <button className="destructive" disabled={busy || nodes === null} onClick={() => void confirm()}>
            {notes.length ? t("Delete Space and Notes") : t("Delete Space")}
          </button>
        </div>
      </div>
    );
  },
);

const Fact = ({ glyph, text, strong }: { glyph: Parameters<typeof Line>[0]["name"]; text: string; strong?: boolean }) => (
  <div className={strong ? "sdd-fact strong" : "sdd-fact"}>
    <Line name={glyph} size={11.5} weight="medium" />
    <span>{text}</span>
  </div>
);
