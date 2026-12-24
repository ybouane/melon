/**
 * Notes (v2, docs/NOTES.md §5): a Notion-like tool per Space. Left: the Space's tree of folders and notes (from the
 * Core's `notes.tree`, rebuilt by the tree rules of §1), with drag to move, inline rename, a native context menu and a
 * search over titles and content. Right: the open note as a page: a large icon, the title, and the shared Milkdown
 * editor (`notes/NoteEditor`) bound to the note's Yjs document through the Core (`notes/coreHost`).
 *
 * `melon://notes/?spaceId=…[&note=<id>]`. The note open last is remembered per Space, and so are open folders.
 */
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import type { IDockviewPanelProps } from "dockview";
import { useClient, useCoreEvent } from "@melon/client";
import type { NoteNode, NoteSearchHit } from "@melon/types";
import { nativeMenu, type MenuItem } from "../nativeMenu.js";
import { getTheme, type Theme } from "../theme.js";
import { createCoreNoteHost } from "../notes/coreHost.js";
import { EMOJI_CSS, EmojiPicker } from "../notes/EmojiPicker.js";
import { NIcon } from "../notes/icons.js";
import { baseName, fileNameFor, splitTitle, withTitle } from "../notes/md.js";
import type { NoteEditorHandle } from "../notes/NoteEditor.js";
import type { SaveStatus } from "../notes/session.js";
import {
  ancestors,
  buildTree,
  childrenOf,
  computeMove,
  descendantIds,
  parentOfIn,
  visibleRows,
  type DropPosition,
  type TreeRow,
} from "../notes/tree.js";
import { findV1Notes, markV1Imported, v1Imported, type V1Note } from "../notes/v1import.js";
import { paneParams } from "./util.js";
import { shortURL, websiteURL } from "./taskModel.js";
import { errorText, InlineError, LineIcon, PaneEmpty, PaneError, RowSkeleton, SMALL_PANE_CSS } from "./WebPanes.js";

type Client = ReturnType<typeof useClient>;

// The editor (Milkdown, CodeMirror languages, Yjs) is a chunk of its own: the other tools don't load it.
const NoteEditor = lazy(() => import("../notes/NoteEditor.js").then((m) => ({ default: m.NoteEditor })));

const UNTITLED = "Untitled";
const lastKey = (spaceId: string) => `melon.notes.last.${spaceId}`;
const expandedKey = (spaceId: string) => `melon.notes.expanded.${spaceId}`;

function load(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function save(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* a convenience only */
  }
}

const currentTheme = (): Theme => (document.documentElement.dataset.theme as Theme | undefined) ?? getTheme();

function useTheme(): Theme {
  const [theme, setTheme] = useState<Theme>(currentTheme);
  useEffect(() => {
    const on = () => setTheme(currentTheme());
    window.addEventListener("melon-theme", on);
    return () => window.removeEventListener("melon-theme", on);
  }, []);
  return theme;
}

const titleOf = (n: { title: string }) => n.title.trim() || UNTITLED;

/** Keep the tab's URL on the open note, so a reload or a restored tab opens it again. */
function syncUrl(noteId: string | null): void {
  try {
    const u = new URL(window.location.href);
    if (noteId) u.searchParams.set("note", noteId);
    else u.searchParams.delete("note");
    if (u.href !== window.location.href) history.replaceState(history.state, "", u.href);
  } catch {
    /* not worth failing over */
  }
}

function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function NotesPane(props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { spaceId, note: requestedNote } = paneParams(props);
  const theme = useTheme();

  const [nodes, setNodes] = useState<NoteNode[] | null>(null);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<NoteSearchHit[] | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<NoteNode | null>(null);
  const [picker, setPicker] = useState<{ id: string; anchor: DOMRect } | null>(null);
  const [drop, setDrop] = useState<{ id: string | null; pos: DropPosition } | null>(null);
  const [v1, setV1] = useState<V1Note[]>([]);
  const [importing, setImporting] = useState<string | null>(null);
  const [focusTitleOf, setFocusTitleOf] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimer = useRef<number | undefined>(undefined);

  const editorRef = useRef<NoteEditorHandle>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const treeEl = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const importTarget = useRef<string | null>(null);
  const dragId = useRef<string | null>(null);
  const restored = useRef(false);
  const nodesRef = useRef<NoteNode[]>([]);
  nodesRef.current = nodes ?? [];

  const tree = useMemo(() => buildTree(nodes ?? [], spaceId), [nodes, spaceId]);
  const rows = useMemo(() => visibleRows(tree, expanded), [tree, expanded]);
  const byId = useMemo(() => new Map((nodes ?? []).map((n) => [n.id, n])), [nodes]);
  const openNode = openId ? (byId.get(openId) ?? null) : null;

  // ── data ──────────────────────────────────────────────────────────────────────────────────────────
  const refresh = useCallback(async () => {
    if (!spaceId) return;
    try {
      const { nodes: list } = await client.call("notes.tree", { spaceId });
      setNodes(list.filter((n) => n.spaceId === spaceId));
      setTreeError(null);
    } catch (e) {
      setTreeError(errorText(e));
    }
  }, [client, spaceId]);

  useEffect(() => {
    if (!spaceId) return;
    restored.current = false;
    setNodes(null);
    try {
      const raw = load(expandedKey(spaceId));
      setExpanded(new Set(raw ? (JSON.parse(raw) as string[]) : []));
    } catch {
      setExpanded(new Set());
    }
    void refresh();
  }, [spaceId, refresh]);

  const refreshTimer = useRef<number | undefined>(undefined);
  useCoreEvent("notes.changed", (p) => {
    if (p.spaceId !== spaceId) return;
    window.clearTimeout(refreshTimer.current);
    refreshTimer.current = window.setTimeout(() => void refresh(), 80);
  });

  // First load: open what the URL asks for, else the note open last time.
  useEffect(() => {
    if (!nodes || !spaceId || restored.current) return;
    restored.current = true;
    const want = [requestedNote, load(lastKey(spaceId))].find((id) => id && byId.get(id)?.kind === "note");
    if (want) {
      revealNode(want);
      setOpenId(want);
      setSelectedId(want);
    }
  }, [nodes]); // eslint-disable-line react-hooks/exhaustive-deps

  // The open note was deleted (here or elsewhere): close it.
  useEffect(() => {
    if (nodes && openId && !byId.has(openId)) setOpenId(null);
  }, [nodes, openId, byId]);

  useEffect(() => {
    if (!spaceId || !restored.current) return;
    save(lastKey(spaceId), openId);
    syncUrl(openId);
  }, [openId, spaceId]);

  // v1 notes to import, offered once per Space.
  useEffect(() => {
    if (!spaceId || v1Imported(spaceId)) return;
    let live = true;
    findV1Notes(client, spaceId)
      .then((list) => live && setV1(list))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [client, spaceId]);

  // Search over titles and content.
  useEffect(() => {
    const q = query.trim();
    if (!q || !spaceId) {
      setHits(null);
      setSearchError(null);
      return;
    }
    let live = true;
    const t = window.setTimeout(() => {
      client
        .call("notes.search", { spaceId, q })
        .then((r) => {
          if (!live) return;
          setHits(r.hits);
          setSearchError(null);
        })
        .catch((e) => live && setSearchError(errorText(e)));
    }, 140);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [query, spaceId, client]);

  // ── helpers ───────────────────────────────────────────────────────────────────────────────────────
  const setExpandedSaved = (next: Set<string>) => {
    setExpanded(next);
    if (spaceId) save(expandedKey(spaceId), JSON.stringify([...next]));
  };
  const toggle = (id: string, open?: boolean) => {
    const next = new Set(expanded);
    if (open ?? !next.has(id)) next.add(id);
    else next.delete(id);
    setExpandedSaved(next);
  };
  /** Open every folder above a node so its row shows. */
  function revealNode(id: string) {
    const chain = ancestors(nodesRef.current, id, spaceId);
    if (!chain.length) return;
    setExpanded((prev) => {
      const next = new Set(prev);
      for (const f of chain) next.add(f.id);
      if (spaceId) save(expandedKey(spaceId), JSON.stringify([...next]));
      return next;
    });
  }
  const merge = (n: NoteNode) => setNodes((list) => (list ? [...list.filter((x) => x.id !== n.id), n] : [n]));

  const fail = (e: unknown) => setActionError(errorText(e));

  const update = async (
    id: string,
    patch: { title?: string; icon?: string | null; url?: string | null; parentId?: string | null; order?: number },
  ) => {
    const before = byId.get(id);
    const { url, ...rest } = patch;
    if (before) merge({ ...before, ...rest, ...(url !== undefined ? { url: url ?? undefined } : {}), updatedAt: Date.now() });
    try {
      const { node } = await client.call("notes.updateNode", { id, ...patch });
      merge(node);
    } catch (e) {
      if (before) merge(before);
      fail(e);
    }
  };

  /** Where a new node goes: into the folder `ref` is, or beside the note `ref` is (root without one). */
  const parentFor = (ref: string | null): string | null => {
    if (!ref) return null;
    const n = byId.get(ref);
    if (!n) return null;
    return n.kind === "folder" ? n.id : parentOfIn(tree, n.id);
  };

  const create = async (kind: "note" | "folder", parentId: string | null) => {
    if (!spaceId) return;
    try {
      const { node } = await client.call("notes.create", {
        spaceId,
        parentId,
        kind,
        title: kind === "folder" ? "New folder" : "",
      });
      merge(node);
      if (parentId) toggle(parentId, true);
      setQuery("");
      setSelectedId(node.id);
      if (kind === "note") {
        setOpenId(node.id);
        setFocusTitleOf(node.id);
      } else setRenamingId(node.id);
    } catch (e) {
      fail(e);
    }
  };

  const makeTask = async (n: NoteNode) => {
    if (!spaceId) return;
    try {
      await client.call("tasks.create", { spaceId, title: titleOf(n), noteId: n.id, ...(n.url ? { url: n.url } : {}) });
      setNotice("Added to Tasks");
      window.clearTimeout(noticeTimer.current);
      noticeTimer.current = window.setTimeout(() => setNotice(null), 2500);
    } catch (e) {
      fail(e);
    }
  };

  const markdownOf = async (id: string): Promise<string> => {
    if (id === openId) {
      await editorRef.current?.flush();
      const live = editorRef.current?.getMarkdown();
      if (live != null) return live;
    }
    return (await client.call("notes.markdown", { id })).markdown;
  };

  const copyMarkdown = async (n: NoteNode) => {
    try {
      await navigator.clipboard.writeText(withTitle(n.title, await markdownOf(n.id)));
    } catch (e) {
      fail(e);
    }
  };
  const exportMarkdown = async (n: NoteNode) => {
    try {
      download(fileNameFor(titleOf(n)), withTitle(n.title, await markdownOf(n.id)));
    } catch (e) {
      fail(e);
    }
  };

  const importFiles = async (files: { name: string; text: () => Promise<string> }[], parentId: string | null) => {
    if (!spaceId || !files.length) return;
    let first: NoteNode | null = null;
    try {
      for (const [i, f] of files.entries()) {
        setImporting(files.length > 1 ? `Importing ${i + 1} of ${files.length}` : "Importing");
        const { title, body } = splitTitle(await f.text(), baseName(f.name));
        const { node } = await client.call("notes.create", { spaceId, parentId, kind: "note", title, markdown: body });
        merge(node);
        first ??= node;
      }
      if (parentId) toggle(parentId, true);
      if (first) {
        setSelectedId(first.id);
        setOpenId(first.id);
      }
    } catch (e) {
      fail(e);
    } finally {
      setImporting(null);
    }
  };

  const importV1 = async () => {
    if (!spaceId) return;
    const list = v1;
    let folder: NoteNode | null = null;
    try {
      ({ node: folder } = await client.call("notes.create", {
        spaceId,
        parentId: null,
        kind: "folder",
        title: "Imported notes",
      }));
      merge(folder);
    } catch (e) {
      fail(e);
      return;
    }
    await importFiles(
      list.map((n) => ({ name: n.path, text: n.read })),
      folder.id,
    );
    markV1Imported(spaceId);
    setV1([]);
  };

  const pickImport = (parentId: string | null) => {
    importTarget.current = parentId;
    fileInput.current?.click();
  };

  const remove = async (n: NoteNode) => {
    setConfirm(null);
    const gone = new Set([n.id, ...descendantIds(tree, n.id)]);
    const before = nodes;
    setNodes((list) => list?.filter((x) => !gone.has(x.id)) ?? null);
    if (openId && gone.has(openId)) setOpenId(null);
    try {
      await client.call("notes.remove", { id: n.id });
    } catch (e) {
      setNodes(before);
      fail(e);
    }
  };

  // ── menus ─────────────────────────────────────────────────────────────────────────────────────────
  const onRowMenu = async (n: NoteNode, x: number, y: number, anchor?: DOMRect) => {
    setSelectedId(n.id);
    const items: MenuItem[] = [
      { id: "new-note", label: n.kind === "folder" ? "New Note in Folder" : "New Note" },
      { id: "new-folder", label: n.kind === "folder" ? "New Folder Inside" : "New Folder" },
      { type: "separator" },
      { id: "rename", label: "Rename" },
      { id: "icon", label: "Change Icon…" },
      { type: "separator" },
      ...(n.kind === "note"
        ? ([
            { id: "task", label: "Make a Task" },
            { id: "copy", label: "Copy as Markdown" },
            { id: "export", label: "Export Markdown…" },
          ] as MenuItem[])
        : []),
      { id: "import", label: "Import Markdown…" },
      { type: "separator" },
      { id: "delete", label: n.kind === "folder" ? "Delete Folder…" : "Delete…" },
    ];
    const picked = await nativeMenu(items, x, y);
    const target = parentFor(n.id);
    if (picked === "new-note") void create("note", target);
    else if (picked === "new-folder") void create("folder", target);
    else if (picked === "rename") setRenamingId(n.id);
    else if (picked === "icon") {
      const el = anchor ?? treeEl.current?.querySelector(`[data-id="${n.id}"] .nt-ico`)?.getBoundingClientRect();
      if (el) setPicker({ id: n.id, anchor: el });
    } else if (picked === "task") void makeTask(n);
    else if (picked === "copy") void copyMarkdown(n);
    else if (picked === "export") void exportMarkdown(n);
    else if (picked === "import") pickImport(target);
    else if (picked === "delete") setConfirm(n);
  };

  const onBackgroundMenu = async (e: MouseEvent) => {
    if ((e.target as HTMLElement).closest("[data-id]")) return;
    e.preventDefault();
    const picked = await nativeMenu(
      [
        { id: "new-note", label: "New Note" },
        { id: "new-folder", label: "New Folder" },
        { type: "separator" },
        { id: "import", label: "Import Markdown…" },
      ],
      e.clientX,
      e.clientY,
    );
    if (picked === "new-note") void create("note", null);
    else if (picked === "new-folder") void create("folder", null);
    else if (picked === "import") pickImport(null);
  };

  // ── tree interaction ──────────────────────────────────────────────────────────────────────────────
  const focusRow = (id: string) => treeEl.current?.querySelector<HTMLElement>(`[data-id="${id}"]`)?.focus();

  const activate = (n: NoteNode, focusEditor = false) => {
    setSelectedId(n.id);
    if (n.kind === "folder") toggle(n.id);
    else {
      setOpenId(n.id);
      if (focusEditor) setTimeout(() => editorRef.current?.focus(), 60);
    }
  };

  const onRowKey = (e: KeyboardEvent, row: TreeRow) => {
    if (renamingId) return;
    const n = row.item.node;
    const i = rows.indexOf(row);
    const go = (r: TreeRow | undefined) => {
      e.preventDefault();
      if (!r) return;
      setSelectedId(r.item.node.id);
      focusRow(r.item.node.id);
    };
    if (e.key === "ArrowDown") go(rows[i + 1]);
    else if (e.key === "ArrowUp") {
      if (i === 0) {
        e.preventDefault();
        searchInput.current?.focus();
      } else go(rows[i - 1]);
    } else if (e.key === "ArrowRight" && n.kind === "folder") {
      e.preventDefault();
      if (!expanded.has(n.id)) toggle(n.id, true);
      else if (row.item.children[0]) go(rows[i + 1]);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      if (n.kind === "folder" && expanded.has(n.id)) toggle(n.id, false);
      else if (row.parentId) go(rows.find((r) => r.item.node.id === row.parentId));
    } else if (e.key === "Enter") {
      e.preventDefault();
      activate(n, true);
    } else if (e.key === "F2") {
      e.preventDefault();
      setRenamingId(n.id);
    } else if ((e.key === "Backspace" || e.key === "Delete") && e.metaKey) {
      e.preventDefault();
      setConfirm(n);
    } else if (e.key === "Escape") {
      e.preventDefault();
      searchInput.current?.focus();
    } else if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
      e.preventDefault();
      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
      void onRowMenu(n, r.left + 24, r.bottom);
    }
  };

  const dropPos = (e: DragEvent, n: NoteNode): DropPosition => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const f = (e.clientY - r.top) / r.height;
    if (n.kind === "folder") return f < 0.28 ? "before" : f > 0.72 ? "after" : "inside";
    return f < 0.5 ? "before" : "after";
  };
  const hasFiles = (e: DragEvent) => [...e.dataTransfer.types].includes("Files");

  const onRowDragOver = (e: DragEvent, n: NoteNode) => {
    if (hasFiles(e)) {
      e.preventDefault();
      e.stopPropagation();
      setDrop({ id: n.kind === "folder" ? n.id : null, pos: "inside" });
      return;
    }
    const from = dragId.current;
    if (!from) return;
    const pos = dropPos(e, n);
    if (!computeMove(tree, from, n.id, pos)) {
      setDrop(null);
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "move";
    if (drop?.id !== n.id || drop.pos !== pos) setDrop({ id: n.id, pos });
  };

  const onRowDrop = (e: DragEvent, n: NoteNode) => {
    e.preventDefault();
    e.stopPropagation();
    setDrop(null);
    if (hasFiles(e)) {
      void importFiles(mdFiles(e), n.kind === "folder" ? n.id : parentOfIn(tree, n.id));
      return;
    }
    const from = dragId.current;
    dragId.current = null;
    if (!from) return;
    const move = computeMove(tree, from, n.id, dropPos(e, n));
    if (!move) return;
    if (move.parentId) toggle(move.parentId, true);
    void update(from, move);
  };

  const onListDragOver = (e: DragEvent) => {
    if (!hasFiles(e) && !dragId.current) return;
    e.preventDefault();
    setDrop({ id: null, pos: "inside" });
  };
  const onListDrop = (e: DragEvent) => {
    e.preventDefault();
    setDrop(null);
    if (hasFiles(e)) {
      void importFiles(mdFiles(e), null);
      return;
    }
    const from = dragId.current;
    dragId.current = null;
    if (!from) return;
    const roots = childrenOf(tree, null).filter((c) => c.node.id !== from);
    const last = roots.at(-1)?.node;
    if (parentOfIn(tree, from) === null && tree.at(-1)?.node.id === from) return;
    void update(from, { parentId: null, order: (last?.order ?? 0) + 1 });
  };

  // ── render ────────────────────────────────────────────────────────────────────────────────────────
  if (!spaceId)
    return (
      <div className="pane">
        <style>{SMALL_PANE_CSS}</style>
        <PaneEmpty icon="note" title="Open a Space to see its notes" />
      </div>
    );

  const css = <style>{SMALL_PANE_CSS + CSS + EMOJI_CSS}</style>;

  if (nodes === null)
    return (
      <div className="pane">
        {css}
        {treeError ? (
          <PaneError title="Couldn't load notes" message={treeError} onRetry={() => void refresh()} />
        ) : (
          <div className="nt-grid">
            <div className="nt-side">
              <div className="mln-bar" />
              <RowSkeleton rows={7} />
            </div>
            <div className="nt-main">
              <div className="mln-bar" />
              <PageSkeleton />
            </div>
          </div>
        )}
      </div>
    );

  const fileInputEl = (
    <input
      ref={fileInput}
      type="file"
      accept=".md,.markdown,.mdown,.txt,text/markdown,text/plain"
      multiple
      hidden
      onChange={(e) => {
        const files = [...(e.target.files ?? [])];
        e.target.value = "";
        void importFiles(files, importTarget.current);
      }}
    />
  );

  if (nodes.length === 0 && !importing)
    return (
      <div className="pane" onDragOver={onListDragOver} onDrop={onListDrop}>
        {css}
        {fileInputEl}
        {actionError && <InlineError message={actionError} onDismiss={() => setActionError(null)} />}
        <PaneEmpty
          icon="note"
          title="No notes in this Space yet"
          hint="Write pages, lists and docs here. They stay with this Space, and sync to your devices if you turn sync on."
          action={
            <div className="nt-emptyacts">
              <button className="mln-btn mln-btn--primary" onClick={() => void create("note", null)}>
                <NIcon name="plus" size={14} />
                New note
              </button>
              <button className="mln-btn" onClick={() => pickImport(null)}>
                <NIcon name="importFile" size={14} />
                Import Markdown
              </button>
              {v1.length > 0 && (
                <button className="sp-link" onClick={() => void importV1()}>
                  Import {v1.length === 1 ? "1 note" : `${v1.length} notes`} from this Space's folder
                </button>
              )}
            </div>
          }
        />
      </div>
    );

  const pickerNode = picker ? byId.get(picker.id) : null;

  return (
    <div className="pane">
      {css}
      {fileInputEl}
      <div className={`nt-grid${openNode ? " has-doc" : ""}`}>
        <aside className="nt-side" aria-label="Notes">
          <div className="mln-bar">
            <div className="nt-search">
              <NIcon name="search" size={14} className="nt-search__icon" />
              <input
                ref={searchInput}
                className="sp-input nt-search__input"
                value={query}
                aria-label="Search notes"
                placeholder="Search"
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setQuery("");
                  else if (e.key === "Enter" && hits?.[0]) {
                    const n = byId.get(hits[0].id);
                    if (n) activate(n, true);
                  } else if (e.key === "ArrowDown") {
                    e.preventDefault();
                    const first = treeEl.current?.querySelector<HTMLElement>("[data-id]");
                    first?.focus();
                    if (first?.dataset.id) setSelectedId(first.dataset.id);
                  }
                }}
              />
            </div>
            <button
              className="mln-icon-btn nt-barbtn"
              title="New folder"
              aria-label="New folder"
              onClick={() => void create("folder", parentFor(selectedId))}
            >
              <NIcon name="folderPlus" />
            </button>
            <button
              className="mln-icon-btn nt-barbtn"
              title="New note"
              aria-label="New note"
              onClick={() => void create("note", parentFor(selectedId))}
            >
              <NIcon name="plus" />
            </button>
          </div>
          {actionError && <InlineError message={actionError} onDismiss={() => setActionError(null)} />}
          {treeError && (
            <InlineError message={treeError} onRetry={() => void refresh()} onDismiss={() => setTreeError(null)} />
          )}
          {query.trim() ? (
            <div className="pane-body sp-rows" ref={treeEl} role="listbox" aria-label="Search results">
              {searchError ? (
                <div className="nt-nomatch">Search failed: {searchError}</div>
              ) : hits === null ? (
                <RowSkeleton rows={3} twoLine />
              ) : hits.length === 0 ? (
                <div className="nt-nomatch">
                  <div>No notes match “{query.trim()}”.</div>
                </div>
              ) : (
                hits.map((h, i) => (
                  <button
                    key={h.id}
                    data-id={h.id}
                    role="option"
                    aria-selected={h.id === openId}
                    className={`mln-listrow nt-hit${h.id === openId ? " is-on" : ""}`}
                    onClick={() => {
                      const n = byId.get(h.id);
                      if (n) {
                        revealNode(n.id);
                        activate(n);
                      }
                    }}
                    onKeyDown={(e) => {
                      const sib = (d: number) =>
                        treeEl.current?.querySelectorAll<HTMLElement>("[data-id]")[i + d]?.focus();
                      if (e.key === "ArrowDown") {
                        e.preventDefault();
                        sib(1);
                      } else if (e.key === "ArrowUp") {
                        e.preventDefault();
                        if (i === 0) searchInput.current?.focus();
                        else sib(-1);
                      } else if (e.key === "Escape") {
                        setQuery("");
                        searchInput.current?.focus();
                      }
                    }}
                  >
                    <span className="nt-ico">{h.icon ?? <NIcon name="note" size={15} />}</span>
                    <span className="nt-hit__main">
                      <span className="nt-name">{titleOf(h)}</span>
                      {h.snippet && <span className="nt-hit__snip">{h.snippet}</span>}
                    </span>
                  </button>
                ))
              )}
            </div>
          ) : (
            <div
              ref={treeEl}
              className={`pane-body nt-tree${drop && drop.id === null ? " is-drop" : ""}`}
              role="tree"
              aria-label="Notes"
              onContextMenu={(e) => void onBackgroundMenu(e)}
              onDragOver={onListDragOver}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node)) setDrop(null);
              }}
              onDrop={onListDrop}
            >
              {rows.map((row) => (
                <TreeRowView
                  key={row.item.node.id}
                  row={row}
                  selected={row.item.node.id === selectedId}
                  open={row.item.node.id === openId}
                  tabbable={row.item.node.id === (selectedId ?? rows[0]?.item.node.id)}
                  expanded={expanded.has(row.item.node.id)}
                  renaming={renamingId === row.item.node.id}
                  dropHint={drop?.id === row.item.node.id ? drop.pos : null}
                  onClick={() => activate(row.item.node)}
                  onToggle={() => toggle(row.item.node.id)}
                  onRename={(title) => {
                    setRenamingId(null);
                    if (title !== null && title !== row.item.node.title) void update(row.item.node.id, { title });
                    focusRow(row.item.node.id);
                  }}
                  onStartRename={() => setRenamingId(row.item.node.id)}
                  onMenu={(x, y) => void onRowMenu(row.item.node, x, y)}
                  onAdd={() => void create("note", row.item.node.id)}
                  onKeyDown={(e) => onRowKey(e, row)}
                  onDragStart={(e) => {
                    dragId.current = row.item.node.id;
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", titleOf(row.item.node));
                  }}
                  onDragEnd={() => {
                    dragId.current = null;
                    setDrop(null);
                  }}
                  onDragOver={(e) => onRowDragOver(e, row.item.node)}
                  onDrop={(e) => onRowDrop(e, row.item.node)}
                />
              ))}
              <div className="nt-tail" aria-hidden="true" />
            </div>
          )}
          {(v1.length > 0 || importing) && (
            <div className="nt-foot">
              {importing ? (
                <span className="nt-foot__text">{importing}</span>
              ) : (
                <>
                  <NIcon name="importFile" size={14} />
                  <button className="sp-link nt-foot__link" onClick={() => void importV1()}>
                    Import {v1.length === 1 ? "1 older note" : `${v1.length} older notes`}
                  </button>
                  <button
                    className="sp-strip__x"
                    aria-label="Dismiss"
                    title="Don't offer again"
                    onClick={() => {
                      if (spaceId) markV1Imported(spaceId);
                      setV1([]);
                    }}
                  >
                    <NIcon name="close" size={14} />
                  </button>
                </>
              )}
            </div>
          )}
        </aside>

        <main className="nt-main">
          {openNode ? (
            <NotePage
              key={openNode.id}
              client={client}
              node={openNode}
              crumbs={ancestors(nodes, openNode.id, spaceId)}
              theme={theme}
              editorRef={editorRef}
              focusTitle={focusTitleOf === openNode.id}
              onTitleFocused={() => setFocusTitleOf(null)}
              onTitle={(title) => void update(openNode.id, { title })}
              onWebsite={(url) => void update(openNode.id, { url })}
              onPickIcon={(anchor) => setPicker({ id: openNode.id, anchor })}
              onBack={() => setOpenId(null)}
              onCrumb={(id) => {
                setSelectedId(id);
                revealNode(id);
                toggle(id, true);
                focusRow(id);
              }}
              onMenu={(x, y) => void onRowMenu(openNode, x, y)}
            />
          ) : (
            <PaneEmpty
              icon="note"
              title="Pick a note to keep writing"
              hint="Or start a new page in this Space."
              action={
                <button className="mln-btn" onClick={() => void create("note", parentFor(selectedId))}>
                  <NIcon name="plus" size={14} />
                  New note
                </button>
              }
            />
          )}
        </main>
      </div>

      {notice && (
        <div className="nt-notice" role="status">
          {notice}
        </div>
      )}
      {confirm && (
        <ConfirmDelete
          node={confirm}
          count={descendantIds(tree, confirm.id).length}
          onCancel={() => setConfirm(null)}
          onConfirm={() => void remove(confirm)}
        />
      )}
      {picker && pickerNode && (
        <EmojiPicker
          anchor={picker.anchor}
          current={pickerNode.icon}
          onClose={() => setPicker(null)}
          onPick={(icon) => {
            setPicker(null);
            void update(pickerNode.id, { icon });
          }}
        />
      )}
    </div>
  );
}

function mdFiles(e: DragEvent): File[] {
  return [...e.dataTransfer.files].filter(
    (f) => /\.(md|markdown|mdown|txt)$/i.test(f.name) || f.type.startsWith("text/"),
  );
}

// ── tree row ────────────────────────────────────────────────────────────────────────────────────────

function TreeRowView(props: {
  row: TreeRow;
  selected: boolean;
  open: boolean;
  tabbable: boolean;
  expanded: boolean;
  renaming: boolean;
  dropHint: DropPosition | null;
  onClick: () => void;
  onToggle: () => void;
  onRename: (title: string | null) => void;
  onStartRename: () => void;
  onMenu: (x: number, y: number) => void;
  onAdd: () => void;
  onKeyDown: (e: KeyboardEvent) => void;
  onDragStart: (e: DragEvent) => void;
  onDragEnd: () => void;
  onDragOver: (e: DragEvent) => void;
  onDrop: (e: DragEvent) => void;
}): ReactNode {
  const n = props.row.item.node;
  const folder = n.kind === "folder";
  const hasKids = props.row.item.children.length > 0;
  const cls = [
    "mln-listrow",
    "nt-row",
    props.open || (props.selected && folder) ? "is-on" : "",
    props.selected ? "is-sel" : "",
    props.dropHint ? `drop-${props.dropHint}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div
      data-id={n.id}
      role="treeitem"
      aria-level={props.row.depth + 1}
      aria-selected={props.selected}
      aria-expanded={folder ? props.expanded : undefined}
      tabIndex={props.tabbable ? 0 : -1}
      className={cls}
      style={{ paddingLeft: 4 + props.row.depth * 16 }}
      draggable={!props.renaming}
      onClick={props.renaming ? undefined : props.onClick}
      onDoubleClick={(e) => {
        if (!(e.target as HTMLElement).closest("button")) props.onStartRename();
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        props.onMenu(e.clientX, e.clientY);
      }}
      onKeyDown={props.onKeyDown}
      onDragStart={props.onDragStart}
      onDragEnd={props.onDragEnd}
      onDragOver={props.onDragOver}
      onDrop={props.onDrop}
    >
      <span
        className={`nt-chev${folder ? "" : " is-none"}${props.expanded ? " is-open" : ""}${folder && !hasKids ? " is-empty" : ""}`}
        onClick={(e) => {
          if (!folder) return;
          e.stopPropagation();
          props.onToggle();
        }}
      >
        {folder && <NIcon name="chevron" size={12} />}
      </span>
      <span className="nt-ico">{n.icon ?? <NIcon name={folder ? "folder" : "note"} size={15} />}</span>
      {props.renaming ? (
        <RenameInput initial={n.title} onDone={props.onRename} />
      ) : (
        <span className={`nt-name${n.title.trim() ? "" : " is-untitled"}`}>{titleOf(n)}</span>
      )}
      {!props.renaming && (
        <span className="nt-acts">
          <button
            className="nt-act"
            tabIndex={-1}
            title="More"
            aria-label="More"
            onClick={(e) => {
              e.stopPropagation();
              const r = e.currentTarget.getBoundingClientRect();
              props.onMenu(r.left, r.bottom + 2);
            }}
          >
            <NIcon name="more" size={14} />
          </button>
          {folder && (
            <button
              className="nt-act"
              tabIndex={-1}
              title="New note in this folder"
              aria-label="New note in this folder"
              onClick={(e) => {
                e.stopPropagation();
                props.onAdd();
              }}
            >
              <NIcon name="plus" size={14} />
            </button>
          )}
        </span>
      )}
    </div>
  );
}

function RenameInput(props: { initial: string; onDone: (title: string | null) => void }): ReactNode {
  const [v, setV] = useState(props.initial);
  const done = useRef(false);
  const finish = (value: string | null) => {
    if (done.current) return;
    done.current = true;
    props.onDone(value);
  };
  return (
    <input
      className="nt-rename"
      value={v}
      autoFocus
      placeholder={UNTITLED}
      aria-label="Name"
      onFocus={(e) => e.currentTarget.select()}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => finish(v.trim())}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") finish(v.trim());
        else if (e.key === "Escape") finish(null);
      }}
    />
  );
}

// ── the open note ───────────────────────────────────────────────────────────────────────────────────

function NotePage(props: {
  client: Client;
  node: NoteNode;
  crumbs: NoteNode[];
  theme: Theme;
  editorRef: React.RefObject<NoteEditorHandle>;
  focusTitle: boolean;
  onTitleFocused: () => void;
  onTitle: (title: string) => void;
  /** The website the note is about (null: none). */
  onWebsite: (url: string | null) => void;
  onPickIcon: (anchor: DOMRect) => void;
  onBack: () => void;
  onCrumb: (id: string) => void;
  onMenu: (x: number, y: number) => void;
}): ReactNode {
  const { node } = props;
  const host = useMemo(
    () => createCoreNoteHost(props.client, { openLink: (url) => window.open(url, "_blank", "noopener") }),
    [props.client, node.id], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const [title, setTitle] = useState(node.title);
  const [phase, setPhase] = useState<{ p: "loading" | "ready" | "error"; error?: string }>({ p: "loading" });
  const [status, setStatus] = useState<SaveStatus>("saved");
  const [attempt, setAttempt] = useState(0);
  // The website field: null when it isn't being typed.
  const [site, setSite] = useState<string | null>(null);
  const saveSite = () => {
    const text = site?.trim();
    setSite(null);
    const url = text ? websiteURL(text) : null;
    if (url && url !== node.url) props.onWebsite(url);
  };
  const titleEl = useRef<HTMLTextAreaElement>(null);
  const titleFocused = useRef(false);
  const titleTimer = useRef<number | undefined>(undefined);
  const pendingTitle = useRef<string | null>(null);
  const onTitle = useRef(props.onTitle);
  onTitle.current = props.onTitle;

  // Someone else renamed it while the field isn't being edited.
  useEffect(() => {
    if (!titleFocused.current && pendingTitle.current === null) setTitle(node.title);
  }, [node.title]);

  const flushTitle = () => {
    window.clearTimeout(titleTimer.current);
    const t = pendingTitle.current;
    pendingTitle.current = null;
    if (t !== null) onTitle.current(t);
  };
  useEffect(() => () => flushTitle(), []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const el = titleEl.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${el.scrollHeight}px`;
  }, [title]);

  useEffect(() => {
    if (!props.focusTitle) return;
    titleEl.current?.focus();
    props.onTitleFocused();
  }, [props.focusTitle]); // eslint-disable-line react-hooks/exhaustive-deps

  const onTitleKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      flushTitle();
      props.editorRef.current?.focus(true);
    } else if (e.key === "ArrowDown" && el.selectionStart === el.value.length) {
      e.preventDefault();
      props.editorRef.current?.focus(true);
    } else if (e.key === "Escape") el.blur();
  };

  const addSite = !node.url && site === null && (
    <button className="nt-addicon" title="Link this note to a website" onClick={() => setSite("")}>
      <LineIcon name="link" size={14} />
      Add website
    </button>
  );
  return (
    <div className="nt-pagewrap">
      <div className="mln-bar nt-pagebar">
        <button className="mln-icon-btn nt-back" title="All notes" aria-label="All notes" onClick={props.onBack}>
          <NIcon name="back" />
        </button>
        <nav className="nt-crumbs" aria-label="Location">
          {props.crumbs.map((c) => (
            <span key={c.id} className="nt-crumb__wrap">
              <button className="nt-crumb" onClick={() => props.onCrumb(c.id)}>
                {c.icon && <span className="nt-crumb__icon">{c.icon}</span>}
                {titleOf(c)}
              </button>
              <span className="nt-crumb__sep">/</span>
            </span>
          ))}
          <span className="nt-crumb is-current">
            {node.icon && <span className="nt-crumb__icon">{node.icon}</span>}
            {title.trim() || UNTITLED}
          </span>
        </nav>
        <span className="mln-bar__spacer" />
        <span className={`nt-status nt-status--${status}`} aria-live="polite">
          {status === "error" ? "Not saved yet, retrying" : status === "saving" ? "Saving" : ""}
        </span>
        <button
          className="mln-icon-btn nt-barbtn"
          title="More"
          aria-label="More"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            props.onMenu(r.left, r.bottom + 2);
          }}
        >
          <NIcon name="more" />
        </button>
      </div>
      <div className="nt-scroll">
        <article className="nt-page">
          <header className={`nt-head${node.icon ? " has-icon" : ""}`}>
            {node.icon ? (
              <button
                className="nt-bigicon"
                title="Change icon"
                aria-label="Change icon"
                onClick={(e) => props.onPickIcon(e.currentTarget.getBoundingClientRect())}
              >
                {node.icon}
              </button>
            ) : (
              <div className="nt-headacts">
                <button
                  className="nt-addicon"
                  onClick={(e) => props.onPickIcon(e.currentTarget.getBoundingClientRect())}
                >
                  <NIcon name="smile" size={14} />
                  Add icon
                </button>
                {addSite}
              </div>
            )}
            <textarea
              ref={titleEl}
              className="nt-title"
              rows={1}
              value={title}
              placeholder={UNTITLED}
              aria-label="Title"
              spellCheck={false}
              onFocus={() => (titleFocused.current = true)}
              onBlur={() => {
                titleFocused.current = false;
                flushTitle();
              }}
              onChange={(e) => {
                const t = e.target.value.replace(/\n/g, " ");
                setTitle(t);
                pendingTitle.current = t;
                window.clearTimeout(titleTimer.current);
                titleTimer.current = window.setTimeout(flushTitle, 450);
              }}
              onKeyDown={onTitleKey}
            />
            {site !== null ? (
              <input
                className="nt-siteinput"
                autoFocus
                value={site}
                placeholder="example.com"
                aria-label="Website"
                spellCheck={false}
                aria-invalid={!!site.trim() && !websiteURL(site)}
                onFocus={(e) => e.currentTarget.select()}
                onChange={(e) => setSite(e.target.value)}
                onBlur={saveSite}
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.currentTarget.blur();
                  else if (e.key === "Escape") setSite(null);
                }}
              />
            ) : node.url ? (
              <div className="nt-site">
                <button
                  className="nt-addicon nt-site__open"
                  title={`Open ${node.url}`}
                  onClick={() => window.open(node.url, "_blank", "noopener")}
                >
                  <LineIcon name="link" size={14} />
                  <span>{shortURL(node.url)}</span>
                </button>
                <button className="nt-act" title="Change website" aria-label="Change website" onClick={() => setSite(node.url ?? "")}>
                  <LineIcon name="pencil" size={14} />
                </button>
                <button className="nt-act" title="Remove website" aria-label="Remove website" onClick={() => props.onWebsite(null)}>
                  <LineIcon name="close" size={14} />
                </button>
              </div>
            ) : (
              node.icon && <div className="nt-headacts nt-headacts--under">{addSite}</div>
            )}
          </header>
          {phase.p === "error" ? (
            <div className="nt-openerr">
              <PaneError
                title="Couldn't open this note"
                message={phase.error ?? "The Core didn't answer."}
                onRetry={() => setAttempt((a) => a + 1)}
              />
            </div>
          ) : (
            phase.p === "loading" && <PageSkeleton bodyOnly />
          )}
          <div className={phase.p === "ready" ? "" : "nt-hidden"}>
            <Suspense fallback={null}>
              <NoteEditor
                key={attempt}
                ref={props.editorRef}
                host={host}
                noteId={node.id}
                theme={props.theme}
                onStatus={setStatus}
                onPhase={(p, error) => setPhase(error === undefined ? { p } : { p, error })}
                onExitTop={() => {
                  const el = titleEl.current;
                  if (!el) return;
                  el.focus();
                  el.setSelectionRange(el.value.length, el.value.length);
                }}
              />
            </Suspense>
          </div>
        </article>
      </div>
    </div>
  );
}

function PageSkeleton(props: { bodyOnly?: boolean }): ReactNode {
  return (
    <div className={props.bodyOnly ? "nt-skel" : "nt-skel nt-skel--page"} aria-busy="true" aria-label="Loading">
      {!props.bodyOnly && <span className="mln-skeleton" style={{ width: "46%", height: 26, marginBottom: 10 }} />}
      <span className="mln-skeleton" style={{ width: "88%" }} />
      <span className="mln-skeleton" style={{ width: "74%" }} />
      <span className="mln-skeleton" style={{ width: "81%" }} />
      <span className="mln-skeleton" style={{ width: "40%" }} />
    </div>
  );
}

function ConfirmDelete(props: {
  node: NoteNode;
  count: number;
  onCancel: () => void;
  onConfirm: () => void;
}): ReactNode {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => cancel.current?.focus(), []);
  const folder = props.node.kind === "folder";
  return (
    <div
      className="nt-scrim"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) props.onCancel();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          props.onCancel();
        }
      }}
    >
      <div className="mln-pop nt-confirm" role="alertdialog" aria-modal="true" aria-labelledby="nt-confirm-title">
        <div id="nt-confirm-title" className="nt-confirm__title">
          Delete “{titleOf(props.node)}”?
        </div>
        <div className="nt-confirm__text">
          {folder && props.count > 0
            ? `The folder and the ${props.count === 1 ? "note" : `${props.count} items`} in it are deleted on all your devices.`
            : folder
              ? "The folder is deleted on all your devices."
              : "The note is deleted on all your devices."}
        </div>
        <div className="nt-confirm__acts">
          <button ref={cancel} className="mln-btn" onClick={props.onCancel}>
            Cancel
          </button>
          <button className="mln-btn nt-danger" onClick={props.onConfirm}>
            Delete
          </button>
        </div>
      </div>
    </div>
  );
}

const CSS = `
.nt-grid{display:grid;grid-template-columns:248px minmax(0,1fr);flex:1;min-height:0;container-type:inline-size}
.nt-side{display:flex;flex-direction:column;min-width:0;min-height:0;border-right:1px solid var(--border-subtle);background:var(--bg)}
.nt-main{display:flex;flex-direction:column;min-width:0;min-height:0;background:var(--bg)}
.nt-side .mln-bar{gap:2px;padding:0 6px 0 8px}
.nt-barbtn{width:28px;height:28px;flex:none}
.nt-barbtn svg{width:16px;height:16px}
.nt-search{position:relative;display:flex;flex:1;min-width:0;margin-right:4px}
.nt-search__icon{position:absolute;left:8px;top:50%;transform:translateY(-50%);color:var(--text-faint);pointer-events:none}
.nt-search__input{height:30px;padding-left:27px;border:0;box-shadow:inset 0 0 0 .5px var(--border)}
.nt-search__input:focus{box-shadow:inset 0 0 0 1px var(--accent),0 0 0 3px var(--accent-soft)}
.nt-tree{padding:4px 6px 0;outline:none}
.nt-tree.is-drop{box-shadow:inset 0 0 0 1.5px var(--accent-line);border-radius:8px}
.nt-tail{height:40px}
.nt-row{position:relative;gap:4px;min-height:28px;padding-right:4px;cursor:default;font-size:13px}
.nt-row.is-sel:not(.is-on){background:var(--bg-hover)}
.nt-row.is-on{background:var(--accent-soft)}
.nt-row.is-on .nt-name{color:var(--text);font-weight:550}
.nt-row.drop-inside{background:var(--accent-soft);box-shadow:inset 0 0 0 1.5px var(--accent-line)}
.nt-row.drop-before::before,.nt-row.drop-after::after{content:"";position:absolute;left:8px;right:4px;height:2px;border-radius:2px;background:var(--accent);pointer-events:none}
.nt-row.drop-before::before{top:-1px}
.nt-row.drop-after::after{bottom:-1px}
.nt-chev{display:grid;place-items:center;flex:none;width:18px;height:20px;border-radius:5px;color:var(--text-faint);transition:background .12s var(--ease),color .12s var(--ease)}
.nt-chev svg{transition:transform .14s var(--ease)}
.nt-chev.is-open svg{transform:rotate(90deg)}
.nt-chev.is-empty{opacity:.5}
.nt-chev:not(.is-none):hover{background:var(--bg-active);color:var(--text)}
.nt-ico{display:grid;place-items:center;flex:none;width:20px;height:20px;color:var(--text-muted);font-size:15px;line-height:1}
.nt-name{flex:1;min-width:0;overflow:hidden;color:var(--text);white-space:nowrap;text-overflow:ellipsis}
.nt-name.is-untitled{color:var(--text-faint)}
.nt-acts{display:flex;flex:none;gap:1px;opacity:0;transition:opacity .12s var(--ease)}
.nt-row:hover .nt-acts,.nt-row:focus-within .nt-acts{opacity:1}
.nt-act{display:grid;place-items:center;width:22px;height:22px;border:0;border-radius:6px;background:transparent;color:var(--text-muted);transition:background .12s var(--ease),color .12s var(--ease)}
.nt-act:hover{background:var(--bg-active);color:var(--text)}
.nt-act:active{transform:scale(.94)}
.nt-act:focus-visible{outline:none;box-shadow:var(--ring)}
.nt-rename{flex:1;min-width:0;height:22px;margin:0;padding:0 6px;border:1px solid var(--accent);border-radius:6px;background:var(--bg-panel);color:var(--text);font:13px/1 var(--font-ui);box-shadow:0 0 0 3px var(--accent-soft)}
.nt-rename:focus{outline:none}
.nt-hit{align-items:flex-start;min-height:44px;padding:6px 8px;gap:8px;cursor:default}
.nt-hit .nt-ico{margin-top:1px}
.nt-hit__main{display:flex;flex:1;flex-direction:column;gap:3px;min-width:0}
.nt-hit__snip{overflow:hidden;color:var(--text-faint);font-size:12px;line-height:1.4;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.nt-nomatch{padding:20px 12px;color:var(--text-muted);font-size:12px;text-align:center;overflow-wrap:anywhere}
.nt-foot{display:flex;align-items:center;gap:6px;flex:none;min-height:38px;padding:0 4px 0 12px;border-top:1px solid var(--border-subtle);color:var(--text-muted);font-size:12px}
.nt-foot__link{flex:1;min-width:0;padding:0 2px;overflow:hidden;text-align:left;white-space:nowrap;text-overflow:ellipsis}
.nt-foot__text{flex:1;color:var(--text-muted)}
.nt-emptyacts{display:flex;flex-direction:column;align-items:center;gap:8px;margin-top:4px}
.nt-emptyacts .mln-btn{min-width:180px}

.nt-pagewrap{display:flex;flex-direction:column;flex:1;min-height:0}
.nt-pagebar{gap:4px;padding:0 8px 0 14px}
.nt-back{display:none;width:28px;height:28px}
.nt-crumbs{display:flex;align-items:center;min-width:0;overflow:hidden;white-space:nowrap}
.nt-crumb__wrap{display:inline-flex;align-items:center;min-width:0;flex:0 1 auto}
.nt-crumb{display:inline-flex;align-items:center;gap:5px;max-width:200px;height:26px;padding:0 6px;overflow:hidden;border:0;border-radius:7px;background:transparent;color:var(--text-muted);font:13px/1 var(--font-ui);white-space:nowrap;text-overflow:ellipsis;transition:background .12s var(--ease),color .12s var(--ease)}
button.nt-crumb:hover{background:var(--bg-hover);color:var(--text)}
button.nt-crumb:active{background:var(--bg-active)}
button.nt-crumb:focus-visible{outline:none;box-shadow:var(--ring)}
.nt-crumb.is-current{display:block;min-width:0;line-height:26px;color:var(--text);text-overflow:ellipsis}
.nt-crumb__icon{font-size:13px;margin-right:5px}
.nt-crumb:not(.is-current) .nt-crumb__icon{margin-right:0}
.nt-crumb__sep{flex:none;padding:0 1px;color:var(--text-faint)}
.nt-status{flex:none;margin-right:4px;color:var(--text-faint);font-size:12px;white-space:nowrap}
.nt-status--error{color:var(--warning)}
.nt-scroll{flex:1;min-height:0;overflow:auto;scroll-padding:80px 0}
.nt-page{max-width:820px;margin:0 auto;padding:0 72px}
.nt-head{position:relative;padding:44px 0 6px}
.nt-head.has-icon{padding-top:36px}
.nt-headacts{display:flex;height:28px;margin-bottom:6px;opacity:0;transition:opacity .14s var(--ease)}
.nt-head:hover .nt-headacts,.nt-headacts:focus-within{opacity:1}
.nt-addicon{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 9px 0 7px;border:0;border-radius:7px;background:transparent;color:var(--text-faint);font:500 12.5px/1 var(--font-ui);transition:background .12s var(--ease),color .12s var(--ease)}
.nt-addicon:hover{background:var(--bg-hover);color:var(--text-muted)}
.nt-addicon:active{background:var(--bg-active)}
.nt-addicon:focus-visible{outline:none;box-shadow:var(--ring)}
.nt-bigicon{display:grid;place-items:center;width:76px;height:76px;margin:0 0 10px -6px;border:0;border-radius:14px;background:transparent;font-size:58px;line-height:1;transition:background .14s var(--ease),transform .14s var(--ease)}
.nt-bigicon:hover{background:var(--bg-hover)}
.nt-bigicon:active{transform:scale(.96)}
.nt-bigicon:focus-visible{outline:none;box-shadow:var(--ring)}
.nt-title{display:block;width:100%;margin:0;padding:0;overflow:hidden;border:0;background:transparent;color:var(--text);font:700 34px/1.2 var(--font-ui);letter-spacing:-.02em;resize:none}
.nt-title:focus{outline:none}
.nt-title::placeholder{color:var(--text-faint);opacity:.7}
.nt-page .nte-root{margin-top:14px}
.nt-headacts--under{margin:4px 0 0 -7px}
.nt-site{display:flex;align-items:center;gap:1px;margin:4px 0 0 -7px}
.nt-site .nt-act{opacity:0}
.nt-site:hover .nt-act,.nt-site:focus-within .nt-act{opacity:1}
.nt-site__open{min-width:0;color:var(--text-muted)}
.nt-site__open span{overflow:hidden;max-width:420px;white-space:nowrap;text-overflow:ellipsis}
.nt-siteinput{width:min(420px,100%);height:28px;margin-top:4px;padding:0 9px;border:0;border-radius:7px;background:var(--bg-sunken);box-shadow:0 0 0 1px var(--accent);color:var(--text);font:12.5px/1 var(--font-ui)}
.nt-siteinput:focus{outline:none}
.nt-siteinput[aria-invalid=true]{box-shadow:0 0 0 1px var(--warning)}
.nt-notice{position:fixed;left:50%;bottom:18px;z-index:60;padding:8px 14px;transform:translateX(-50%);border-radius:9px;background:var(--text);color:var(--bg);font:500 12.5px/1 var(--font-ui);animation:nt-fade .14s var(--ease)}
.nt-hidden{display:none}
.nt-skel{display:flex;flex-direction:column;gap:14px;padding:20px 0}
.nt-skel--page{max-width:820px;width:100%;margin:0 auto;padding:56px 72px}
.nt-openerr{display:flex;min-height:240px}

.nt-scrim{position:fixed;inset:0;z-index:70;display:grid;place-items:center;padding:16px;background:color-mix(in srgb,var(--bg) 45%,transparent);animation:nt-fade .12s var(--ease)}
@keyframes nt-fade{from{opacity:0}}
.nt-confirm{width:min(360px,100%);padding:18px 18px 14px}
.nt-confirm__title{overflow-wrap:anywhere;color:var(--text);font:600 14px/1.35 var(--font-ui)}
.nt-confirm__text{margin-top:6px;color:var(--text-muted);font-size:12.5px;line-height:1.5}
.nt-confirm__acts{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}
.nt-danger{border-color:transparent;background:var(--danger);color:var(--on-accent)}
.nt-danger:hover{border-color:transparent;background:var(--danger);filter:brightness(1.07)}

@container (max-width: 640px){
  .nt-page{padding:0 28px}
}
@container (max-width: 560px){
  .nt-side,.nt-main{grid-column:1/-1;grid-row:1;border-right:0}
  .nt-grid .nt-main{display:none}
  .nt-grid.has-doc .nt-main{display:flex}
  .nt-grid.has-doc .nt-side{display:none}
  .nt-back{display:inline-flex}
  .nt-pagebar{padding-left:6px}
  .nt-page{padding:0 20px}
}
`;
