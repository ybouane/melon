/**
 * Files pane — the Core-backed file tree rooted at the Space folder (PLAN.md §9.3). Clicking a
 * file opens it as an editor tab (files open like web pages, §17).
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { useClient } from "@commander/client";
import { PANE } from "@commander/layout";
import type { FsEntry, SpaceId } from "@commander/types";
import { useApp } from "../store.js";
import { paneParams } from "./util.js";

function TreeNode(props: { spaceId: SpaceId; entry: FsEntry; depth: number; onOpenFile: (path: string) => void }): ReactNode {
  const client = useClient();
  const [open, setOpen] = useState(false);
  const [children, setChildren] = useState<FsEntry[] | null>(null);

  const toggle = async () => {
    if (props.entry.kind === "file") return props.onOpenFile(props.entry.path);
    const next = !open;
    setOpen(next);
    if (next && !children) {
      const tree = await client.call("fs.tree", { spaceId: props.spaceId, dir: props.entry.path });
      setChildren(tree);
    }
  };

  return (
    <>
      <div className="list-row" style={{ paddingLeft: 8 + props.depth * 12 }} onClick={toggle}>
        <span>{props.entry.kind === "dir" ? (open ? "▾" : "▸") : "📄"}</span>
        <span>{props.entry.name}</span>
      </div>
      {open &&
        children?.map((c) => (
          <TreeNode key={c.path} spaceId={props.spaceId} entry={c} depth={props.depth + 1} onOpenFile={props.onOpenFile} />
        ))}
    </>
  );
}

export function FilesPane(props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { openTab } = useApp();
  const { spaceId } = paneParams(props);
  const [root, setRoot] = useState<FsEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    if (!spaceId) return;
    client.call("fs.tree", { spaceId, dir: "." }).then(setRoot).catch((e) => setError(String(e)));
  }, [client, spaceId]);

  useEffect(load, [load]);

  const openFile = (path: string) =>
    openTab({ id: `file:${path}`, component: PANE.editor, title: path.split("/").pop() ?? path, params: { path } });

  if (!spaceId) return <div className="pane"><div className="muted" style={{ padding: 12 }}>This Space has no folder.</div></div>;
  return (
    <div className="pane">
      <div className="pane-body">
        {error && <div className="muted" style={{ padding: 12 }}>{error}</div>}
        {root?.map((e) => <TreeNode key={e.path} spaceId={spaceId} entry={e} depth={0} onOpenFile={openFile} />)}
      </div>
    </div>
  );
}
