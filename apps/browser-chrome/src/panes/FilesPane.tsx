/**
 * Files tool: a full file explorer over the Space folder, local OR remote (everything goes through
 * the Core's remote-aware fs.*). Back/forward/up plus a breadcrumb, list view with sortable columns and in-place
 * tree disclosure, grid view with thumbnails, recursive fuzzy search, Quick Look, multi-select, type-ahead, inline
 * rename and create, drag to move, drag from Finder to upload, git decorations, and a native context menu.
 *
 * Pure logic lives in filesModel.ts (tested); shared widgets in filesUi.tsx; styles in filesCss.ts.
 */
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import type { IDockviewPanelProps } from "dockview";
import { useClient, useCoreEvent } from "@melon/client";
import type { FsEntry, GitFileState, GitStatus } from "@melon/types";
import { paneParams } from "./util.js";
import { keepInUrl, openToolPage, toolURL, urlParam, type OpenModifiers } from "../toolUrl.js";
import { nativeMenu, type MenuItem } from "../nativeMenu.js";
import { openSourceControl, pathInRepo, useRepoStatus } from "./gitShared.js";
import { PREVIEW_CSS } from "./filePreview.js";
import { FILES_CSS, FILES_UI_CSS } from "./filesCss.js";
import { FileTypeIcon, Ico } from "./filesIcons.js";
import {
  baseName,
  canGoBack,
  canGoForward,
  canMoveInto,
  cleanRelPath,
  clampQuickLook,
  aboveRoot,
  readFileBlob,
  saveBlob,
  absolutePath,
  copyPaths,
  crumbsFor,
  filesTitle,
  fromBase64,
  READ_CHUNK,
  sameNameFolders,
  relativePath,
  toSpacePath,
  dirtyFolders,
  duplicateName,
  errorText,
  flattenTree,
  formatBytes,
  formatModified,
  gitLabel,
  gitLetter,
  gridColumnCount,
  highlightParts,
  isInside,
  joinPath,
  loadPrefs,
  nameProblem,
  navBack,
  navCurrent,
  navForward,
  navInit,
  navPush,
  nextSort,
  parentOf,
  rangeBetween,
  remapPaths,
  savePrefs,
  sortEntries,
  topLevelPaths,
  typeAheadMatch,
  type FilesPrefs,
  type NavHistory,
  type SortKey,
  type TextPart,
  type TreeRow,
} from "./filesModel.js";
import { Banner, ConfirmSheet, PathBar, PopItem, Popover, PromptSheet, RenameInput, Thumb } from "./filesUi.js";
import { copyImageBlob, PreviewModal, QuickLook } from "./filesQuickLook.js";
import { classifyByExt } from "./filePreview.js";

const DRAG_ONE = "application/x-melon-path";
const DRAG_MANY = "application/x-melon-paths";
const SPRING_MS = 650; // hovering a drag over a closed folder opens it
const COLLAPSE_MS = 130; // keep in step with the fx-row-out animation
const TYPE_AHEAD_MS = 700;
const SKELETON_WIDTHS = [38, 52, 30, 46, 60, 34, 42, 28];

const SORT_LABELS: Record<SortKey, string> = {
  name: "Name",
  git: "Git status",
  modified: "Date modified",
  size: "Size",
};

const sh = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
function runCommandFor(path: string): string | null {
  const ext = path.split(".").pop()?.toLowerCase();
  switch (ext) {
    case "sh":
    case "bash":
      return `bash ${sh(path)}`;
    case "js":
    case "mjs":
    case "cjs":
      return `node ${sh(path)}`;
    case "ts":
      return `npx -y tsx ${sh(path)}`;
    case "py":
      return `python3 ${sh(path)}`;
    case "rb":
      return `ruby ${sh(path)}`;
    case "go":
      return `go run ${sh(path)}`;
    case "php":
      return `php ${sh(path)}`;
    default:
      return null;
  }
}

function readBase64(file: Blob): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(",")[1] ?? "");
    r.onerror = () => rej(new Error(`Couldn't read the file`));
    r.readAsDataURL(file);
  });
}

/** Bytes per piece of an upload: one request per file would break past the RPC body cap (a video fails as "Failed to fetch"). */
const UPLOAD_CHUNK = 2 * 1024 * 1024;

/** One file in pieces through `fs.uploadChunk`; a Core without it takes small files whole through `fs.upload`. */
type UploadCall = (method: string, params: Record<string, unknown>) => Promise<unknown>;
async function uploadOne(
  call: UploadCall,
  spaceId: string,
  path: string,
  file: File,
  onProgress: (sent: number) => void,
): Promise<void> {
  if (file.size === 0) {
    await call("fs.upload", { spaceId, path, dataBase64: "" });
    return;
  }
  for (let offset = 0; offset < file.size; offset += UPLOAD_CHUNK) {
    const piece = file.slice(offset, offset + UPLOAD_CHUNK);
    const dataBase64 = await readBase64(piece);
    try {
      await call("fs.uploadChunk", { spaceId, path, dataBase64, offset, final: offset + piece.size >= file.size });
    } catch (e) {
      if (offset === 0 && file.size <= UPLOAD_CHUNK && /unknown method|not found|unsupported/i.test(String((e as Error)?.message))) {
        await call("fs.upload", { spaceId, path, dataBase64 });
        return;
      }
      throw e;
    }
    onProgress(offset + piece.size);
  }
}

/** Everything dropped from Finder, folders walked recursively, with paths relative to the drop target. */
async function collectDropped(dt: DataTransfer): Promise<{ file: File; rel: string }[]> {
  const roots = [...dt.items]
    .filter((i) => i.kind === "file")
    .map((i) => i.webkitGetAsEntry())
    .filter((e): e is FileSystemEntry => !!e);
  if (roots.length === 0) return [...dt.files].map((file) => ({ file, rel: file.name }));
  const out: { file: File; rel: string }[] = [];
  const walk = async (entry: FileSystemEntry, prefix: string): Promise<void> => {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isFile) {
      const file = await new Promise<File>((res, rej) => (entry as FileSystemFileEntry).file(res, rej));
      out.push({ file, rel });
      return;
    }
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
      if (batch.length === 0) break;
      for (const child of batch) await walk(child, rel);
    }
  };
  for (const root of roots) await walk(root, "");
  return out;
}

function saveBase64(dataBase64: string, name: string): void {
  const bytes = Uint8Array.from(atob(dataBase64), (c) => c.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes]));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function Highlighted({ parts }: { parts: TextPart[] }): ReactNode {
  return <>{parts.map((p, i) => (p.hit ? <mark key={i}>{p.text}</mark> : <span key={i}>{p.text}</span>))}</>;
}

type Sheet = { t: "delete"; paths: string[] } | { t: "move"; path: string } | { t: "moveMany"; paths: string[] };
type Creating = { kind: "file" | "dir"; parent: string };

/** Files whose opening previews them instead of opening the Editor. */
const PREVIEWED = new Set<string>(["image", "video", "audio", "pdf", "markdown", "svg"]);

export function FilesPane(props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { spaceId, dir: initialDir } = paneParams(props);

  // ── Where we are ──
  const [nav, setNav] = useState<NavHistory>(() => navInit(initialDir || "."));
  const dir = navCurrent(nav);
  const [rootLabel, setRootLabel] = useState("Project");
  // The Space's folder (absolute): a folder inside it is named relative to it, one outside by its full path.
  const [rootPath, setRootPath] = useState<string | null>(null);
  const rootPathRef = useRef<string | null>(null);
  const [remote, setRemote] = useState(false); // a Space on another machine: Download replaces Reveal in Finder
  const [spaceGrace, setSpaceGrace] = useState(true); // the Space id can arrive just after first paint

  // ── What's loaded ──
  const [tree, setTree] = useState<Record<string, FsEntry[] | undefined>>({});
  const [rootError, setRootError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [collapsing, setCollapsing] = useState<Set<string>>(new Set());
  const fetchSeq = useRef(new Map<string, number>());

  // ── Selection: `sel` = selected paths, `cursor` = the keyboard row, `anchor` = the shift-range pivot ──
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [cursor, setCursor] = useState<string | null>(null);
  const anchorRef = useRef<string | null>(null);
  const [kbd, setKbd] = useState(false);
  const typeAhead = useRef({ buffer: "", timer: 0 as ReturnType<typeof setTimeout> | 0 });

  // ── View ──
  const [prefs, setPrefs] = useState<FilesPrefs>(loadPrefs);
  const updatePrefs = useCallback((patch: Partial<FilesPrefs>) => {
    setPrefs((p) => {
      const next = { ...p, ...patch };
      savePrefs(next);
      return next;
    });
  }, []);
  const [qlWidth, setQlWidth] = useState(prefs.quickLookWidth);
  const [qlReload, setQlReload] = useState(0);

  // ── Search ──
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<string[] | null>(null);
  const [searchBusy, setSearchBusy] = useState(false);
  const searching = query.trim().length > 0;

  // ── Editing and transient state ──
  const [renaming, setRenaming] = useState<string | null>(null);
  const [creating, setCreating] = useState<Creating | null>(null);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [banner, setBanner] = useState<{ text: string; retry?: () => void } | null>(null);
  const [downloading, setDownloading] = useState<Set<string>>(new Set());
  const [uploading, setUploading] = useState<{ done: number; total: number; sent?: number; size?: number } | null>(null);
  const [drop, setDrop] = useState<{ dir: string; external: boolean } | null>(null);
  const [plusAnchor, setPlusAnchor] = useState<HTMLElement | null>(null);
  const [sortAnchor, setSortAnchor] = useState<HTMLElement | null>(null);

  const bodyRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const uploadDest = useRef(".");
  const dragging = useRef<string[] | null>(null);
  const spring = useRef<{ path: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const focusBody = () => bodyRef.current?.focus({ preventScroll: true });

  // ── Space ──
  // A folder that isn't there (a stale link): folders with the same name elsewhere in the Space, to go to instead.
  const [folderSuggest, setFolderSuggest] = useState<string[] | null>(null);
  useEffect(() => {
    if (!rootError || !/no such file|not found|enoent|does not exist/i.test(rootError) || !spaceId || dir === ".") {
      setFolderSuggest(null);
      return;
    }
    let live = true;
    client
      .call("search.files", { spaceId, query: baseName(dir), limit: 300 })
      .then((r) => live && setFolderSuggest(sameNameFolders(dir, r as string[])))
      .catch(() => live && setFolderSuggest([]));
    return () => {
      live = false;
    };
  }, [rootError, spaceId, dir, client]);
  // The tab is named after the folder shown (the native tab reads document.title).
  useEffect(() => {
    document.title = filesTitle(dir, rootLabel);
  }, [dir, rootLabel]);
  useEffect(() => {
    const t = setTimeout(() => setSpaceGrace(false), 800);
    return () => clearTimeout(t);
  }, []);
  useEffect(() => {
    if (!spaceId) return;
    client
      .call("spaces.get", { id: spaceId })
      .then((s) => {
        // On another machine (an SSH host or a Melon Server): nothing to reveal in this Mac’s Finder.
        setRemote(!!(s?.folder?.ssh || s?.folder?.environmentId));
        const base = s?.folder?.path ? baseName(s.folder.path) : "";
        // A folder-less Space browses the home directory, which is what its root is.
        setRootLabel(base && base !== "~" && base !== "/" ? base : "Home");
        // Opened on an absolute folder inside the Space (the editor's breadcrumb for a file opened by its full path):
        // browse it relative to the Space, so the path bar starts at the Space's folder.
        const root = s?.folder?.path?.replace(/\/+$/, "") || null;
        rootPathRef.current = root;
        setRootPath(root);
        const start = initialDirRef.current;
        if (root && start?.startsWith("/") && (start === root || start.startsWith(root + "/"))) {
          setNav(navInit(toSpacePath(start, root)));
        }
      })
      .catch(() => {});
  }, [client, spaceId]);

  // ── Loading ──
  const fetchDir = useCallback(
    async (d: string): Promise<FsEntry[] | null> => {
      if (!spaceId) return null;
      const seq = (fetchSeq.current.get(d) ?? 0) + 1;
      fetchSeq.current.set(d, seq);
      try {
        const list = await client.call("fs.tree", { spaceId, dir: d });
        if (fetchSeq.current.get(d) === seq) {
          setTree((t) => ({ ...t, [d]: list }));
          setRootError((err) => (d === navRef.current ? null : err));
        }
        return list;
      } catch (e) {
        if (fetchSeq.current.get(d) === seq) {
          if (d === navRef.current) setRootError(errorText(e));
          else {
            setExpanded((s) => {
              const n = new Set(s);
              n.delete(d);
              return n;
            });
            setBanner({ text: `Couldn't open ${baseName(d)}: ${errorText(e)}` });
          }
        }
        return null;
      }
    },
    [client, spaceId],
  );
  const navRef = useRef(dir);
  navRef.current = dir;
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;

  const reloadDirs = useCallback(
    (dirs: Iterable<string>) => {
      for (const d of new Set(dirs)) {
        if (d === navRef.current || expandedRef.current.has(d)) void fetchDir(d);
      }
    },
    [fetchDir],
  );
  const reloadVisible = useCallback(() => reloadDirs([navRef.current, ...expandedRef.current]), [reloadDirs]);

  useEffect(() => {
    setRootError(null);
    void fetchDir(dir);
  }, [dir, fetchDir]);
  // The folder (and the item picked in it) stay in the tab's URL: a restart reopens them.
  useEffect(() => keepInUrl({ dir: dir === "." ? null : dir }), [dir]);
  const restoredSel = useRef(urlParam("sel"));
  useEffect(() => {
    if (restoredSel.current) return; // not yet put back
    keepInUrl({ sel: cursor && sel.size === 1 && sel.has(cursor) ? cursor : null });
  }, [cursor, sel]);
  // A dev-host panel can be pointed at another folder after mount.
  const initialDirRef = useRef(initialDir);
  useEffect(() => {
    if (initialDirRef.current === initialDir) return;
    initialDirRef.current = initialDir;
    setNav((h) => navPush(h, initialDir || "."));
  }, [initialDir]);

  const clearSelection = useCallback(() => {
    setSel(new Set());
    setCursor(null);
    anchorRef.current = null;
  }, []);
  const selectOnly = useCallback((path: string) => {
    setSel(new Set([path]));
    setCursor(path);
    anchorRef.current = path;
  }, []);

  // The item picked before a restart is selected again once its folder is listed (gone: nothing is).
  useEffect(() => {
    const want = restoredSel.current;
    const list = tree[dir];
    if (!want || !list) return;
    restoredSel.current = null;
    if (list.some((e) => e.path === want)) selectOnly(want);
    else keepInUrl({ sel: null });
  }, [tree, dir, selectOnly]);

  /** Go to a folder. Moving up keeps the folder you came from selected, like Finder. */
  const goTo = useCallback(
    (to: string, select?: string) => {
      const d = toSpacePath(to, rootPathRef.current);
      setNav((h) => navPush(h, d));
      setCreating(null);
      setRenaming(null);
      setQuery("");
      if (select) selectOnly(select);
      else clearSelection();
    },
    [clearSelection, selectOnly],
  );
  const goUp = () => {
    // Above the Space's folder too: its parent, then on up to the top of the disk.
    const up = dir === "." ? aboveRoot(rootPath) : parentOf(dir);
    if (up && up !== dir) goTo(up, dir);
  };
  const goBack = () => {
    setNav(navBack);
    clearSelection();
    setQuery("");
  };
  const goForward = () => {
    setNav(navForward);
    clearSelection();
    setQuery("");
  };

  // Live refresh (local Spaces have a watcher). Bursts during builds coalesce into one reload per folder.
  const changedDirs = useRef(new Set<string>());
  const changedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cursorRef = useRef(cursor);
  cursorRef.current = cursor;
  useCoreEvent("fs.changed", (p) => {
    if (p.spaceId !== spaceId) return;
    const changed = (p.event as { path?: string }).path ?? "";
    changedDirs.current.add(parentOf(changed));
    if (changed === cursorRef.current) setQlReload((n) => n + 1);
    if (changedTimer.current) clearTimeout(changedTimer.current);
    changedTimer.current = setTimeout(() => {
      const dirs = [...changedDirs.current];
      changedDirs.current.clear();
      reloadDirs(dirs);
    }, 150);
  });

  // ── Git decorations: the status of the repository this folder is in (the Space folder's, one nested
  // in it, or one outside it), live; local + remote. Shared with the editor (gitShared.ts).
  const [ignored, setIgnored] = useState<Set<string>>(new Set());
  const repoState = useRepoStatus(spaceId, dir, rootPath);
  const git = repoState.status;
  const gitMap = repoState.states;
  const gitDirs = useMemo(() => dirtyFolders(gitMap.keys()), [gitMap]);

  // ── Rows ──
  const order = useCallback(
    (list: FsEntry[]) => sortEntries(list, prefs.sort, (p) => gitMap.get(p)),
    [prefs.sort, gitMap],
  );
  const isGrid = prefs.view === "grid" && !searching;
  const rows: TreeRow[] = useMemo(() => {
    if (searching) {
      return (results ?? []).map((p) => ({
        t: "entry" as const,
        key: p,
        depth: 0,
        entry: { path: p, name: baseName(p), kind: "file" as const },
      }));
    }
    return flattenTree(dir, tree, isGrid ? new Set<string>() : expanded, order);
  }, [searching, results, dir, tree, isGrid, expanded, order]);
  const entryRows = useMemo(() => rows.filter((r): r is Extract<TreeRow, { t: "entry" }> => r.t === "entry"), [rows]);
  // The files the preview window steps through: those shown, in their order.
  const filesHereRef = useRef<FsEntry[]>([]);
  filesHereRef.current = entryRows.map((r) => r.entry).filter((e) => e.kind === "file");
  const isLeaving = useCallback(
    (path: string) => {
      for (const c of collapsing) if (path.startsWith(`${c}/`)) return true;
      return false;
    },
    [collapsing],
  );
  const navigable = useMemo(() => entryRows.filter((r) => !isLeaving(r.entry.path)), [entryRows, isLeaving]);
  const paths = useMemo(() => navigable.map((r) => r.entry.path), [navigable]);
  const byPath = useMemo(() => new Map(entryRows.map((r) => [r.entry.path, r])), [entryRows]);
  const byPathRef = useRef(byPath);
  byPathRef.current = byPath;

  const loadedHere = tree[dir] !== undefined;
  const hasMeta = !remote || entryRows.some((r) => r.entry.mtime !== undefined || r.entry.size !== undefined);

  // Which visible paths are ignored: one batched `git check-ignore`, only for what's on screen.
  const pathsKey = useMemo(() => entryRows.map((r) => r.entry.path).join("\n"), [entryRows]);
  useEffect(() => {
    // (In the Space folder's own repository: its paths are the ones shown.)
    if (!spaceId || !git || !pathsKey || repoState.repo) return setIgnored(new Set());
    let alive = true;
    const t = setTimeout(() => {
      client
        .call("git.ignored", { spaceId, paths: pathsKey.split("\n") })
        .then((ig) => alive && setIgnored(new Set(ig)))
        .catch(() => alive && setIgnored(new Set()));
    }, 160);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [pathsKey, spaceId, client, !!git]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Recursive fuzzy search (VS Code "Go to File"): debounced ripgrep/find via the Core ──
  useEffect(() => {
    const q = query.trim();
    if (!q || !spaceId) {
      setResults(null);
      setSearchBusy(false);
      return;
    }
    let alive = true;
    setSearchBusy(true);
    const t = setTimeout(() => {
      client
        .call("search.files", { spaceId, query: q, limit: 200 })
        .then((r) => {
          if (!alive) return;
          setResults(r as string[]);
          setSel(new Set());
          setCursor(null);
        })
        .catch(() => alive && setResults([]))
        .finally(() => alive && setSearchBusy(false));
    }, 170);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [query, spaceId, client]);

  // ── Disclosure ──
  const collapsingRef = useRef(collapsing);
  collapsingRef.current = collapsing;
  const expand = useCallback(
    (path: string) => {
      setCollapsing((s) => {
        if (!s.has(path)) return s;
        const n = new Set(s);
        n.delete(path);
        return n;
      });
      setExpanded((s) => new Set(s).add(path));
      void fetchDir(path);
    },
    [fetchDir],
  );
  const collapse = useCallback(
    (path: string) => {
      setCollapsing((s) => new Set(s).add(path));
      const cur = cursorRef.current;
      if (cur && cur.startsWith(`${path}/`)) selectOnly(path);
      setTimeout(() => {
        if (!collapsingRef.current.has(path)) return; // re-expanded meanwhile
        const without = (s: Set<string>) => {
          const n = new Set(s);
          n.delete(path);
          return n;
        };
        setCollapsing(without);
        setExpanded(without);
      }, COLLAPSE_MS);
    },
    [selectOnly],
  );
  const isOpen = (path: string) => expanded.has(path) && !collapsing.has(path);
  const toggle = (path: string) => (isOpen(path) ? collapse(path) : expand(path));

  // ── Actions ──
  // The editor lives in this same tab: a file opens here; modified clicks open it as a link would (see openTarget).
  const openEditor = useCallback(
    (path: string, ev?: OpenModifiers) => openToolPage(toolURL("editor", spaceId ? { spaceId, path } : { path }), ev),
    [spaceId],
  );
  // Opening a picture, a video, a PDF or a document previews it in a window over the list (← → step through the
  // folder's files); code and text open in the Editor. A modifier-click still opens it as a link would.
  const [previewAt, setPreviewAt] = useState<{ files: FsEntry[]; index: number } | null>(null);
  const openPreview = useCallback((e: FsEntry) => {
    const all = filesHereRef.current;
    const i = all.findIndex((f) => f.path === e.path);
    setPreviewAt(i < 0 ? { files: [e], index: 0 } : { files: all, index: i });
  }, []);
  const activate = useCallback(
    (e: FsEntry, ev?: OpenModifiers) => {
      if (e.kind === "dir") goTo(e.path);
      else if (!ev?.metaKey && !ev?.ctrlKey && !ev?.altKey && PREVIEWED.has(classifyByExt(e.path))) openPreview(e);
      else openEditor(e.path, ev);
    },
    [goTo, openEditor, openPreview],
  );
  const run = (e: FsEntry) => {
    const cmd = runCommandFor(e.path);
    if (cmd) window.open(toolURL("terminal", spaceId ? { spaceId, command: cmd } : { command: cmd }), "_blank");
  };
  const reveal = useCallback(
    (e: FsEntry) => {
      if (!spaceId) return;
      client
        .call("fs.reveal", { spaceId, path: e.path })
        .catch((err) => setBanner({ text: `Couldn't reveal ${e.name}: ${errorText(err)}` }));
    },
    [client, spaceId],
  );
  // Download a file OR a whole folder to this machine, local or remote: the Core reads or archives the bytes and
  // the browser saves them. Folders come back as .zip (local) or .tar.gz (remote), named by the Core. Archiving
  // can take a while over SSH, hence the per-row spinner.
  const download = useCallback(
    async (e: FsEntry) => {
      if (!spaceId) return;
      setDownloading((s) => new Set(s).add(e.path));
      try {
        if (e.kind === "dir") {
          // Archived into a file on its machine, then read in pieces: any size of folder (one message has a limit).
          const a = await client.call("fs.archiveStart", { spaceId, path: e.path });
          try {
            const parts: Uint8Array<ArrayBuffer>[] = [];
            for (let off = 0; off < a.size; ) {
              const r = await client.call("fs.archiveRange", { spaceId, id: a.id, offset: off, length: READ_CHUNK });
              const bytes = fromBase64(r.dataBase64);
              if (!bytes.length) break;
              parts.push(bytes);
              off += bytes.length;
            }
            // The Core names the archive after the path, which is just "." at the root.
            const name = e.path === "." ? `${rootLabel}${a.filename.endsWith(".tar.gz") ? ".tar.gz" : ".zip"}` : a.filename;
            saveBlob(new Blob(parts, { type: a.filename.endsWith(".zip") ? "application/zip" : "application/gzip" }), name);
          } finally {
            void client.call("fs.archiveDone", { spaceId, id: a.id }).catch(() => {});
          }
        } else {
          // In pieces: any size, from a Space on this Mac or on a server.
          const r = await readFileBlob(client, spaceId, e.path);
          saveBlob(r.blob, e.name);
        }
      } catch (err) {
        setBanner({ text: `Couldn't download ${e.name}: ${errorText(err)}`, retry: () => void download(e) });
      } finally {
        setDownloading((s) => {
          const n = new Set(s);
          n.delete(e.path);
          return n;
        });
      }
    },
    [client, spaceId, rootLabel],
  );

  /** Several items, one download each (folders as archives), one after the other. */
  const downloadMany = async (paths: string[]) => {
    for (const p of paths) await download(entryFor(p));
  };
  const entryFor = (p: string): FsEntry =>
    (byPathRef.current.get(p)?.entry ?? { path: p, name: p === "." ? rootLabel : baseName(p), kind: "file" }) as FsEntry;

  /** Items (files and whole folders, as they are) into a folder picked on this Mac. Without a folder picker, each one
   *  downloads on its own as before. */
  const downloadToFolder = async (entries: FsEntry[]) => {
    if (!spaceId || !entries.length) return;
    const picker = (window as unknown as { showDirectoryPicker?: (o: object) => Promise<DirHandle> }).showDirectoryPicker;
    if (!picker) return downloadMany(entries.map((e) => e.path));
    let dest: DirHandle;
    try {
      dest = await picker({ id: "melon-files-download", mode: "readwrite", startIn: "downloads" });
    } catch (err) {
      if ((err as DOMException)?.name === "AbortError") return; // cancelled
      return downloadMany(entries.map((e) => e.path));
    }
    const write = async (into: DirHandle, e: FsEntry): Promise<void> => {
      if (e.kind === "dir") {
        const sub = await into.getDirectoryHandle(e.path === "." ? rootLabel : e.name, { create: true });
        const kids = await client.call("fs.tree", { spaceId, dir: e.path });
        for (const k of kids) await write(sub, k);
        return;
      }
      const r = await readFileBlob(client, spaceId, e.path);
      const fh = await into.getFileHandle(e.name, { create: true });
      const w = await fh.createWritable();
      await w.write(r.blob);
      await w.close();
    };
    setDownloading((s) => new Set([...s, ...entries.map((e) => e.path)]));
    try {
      for (const e of entries) await write(dest, e);
    } catch (err) {
      setBanner({ text: `Couldn't download to ${dest.name}: ${errorText(err)}`, retry: () => void downloadToFolder(entries) });
    } finally {
      setDownloading((s) => {
        const n = new Set(s);
        for (const e of entries) n.delete(e.path);
        return n;
      });
    }
  };

  /** Items (files and folders) as one archive: .zip from this Mac, .tar.gz from a server over SSH. */
  const downloadArchive = async (entries: FsEntry[]) => {
    if (!spaceId || !entries.length) return;
    if (entries.length === 1 && entries[0]!.kind === "dir") return download(entries[0]!);
    const paths = entries.map((e) => e.path);
    setDownloading((s) => new Set([...s, ...paths]));
    try {
      const a = await client.call("fs.archiveStart", { spaceId, paths, name: entries.length === 1 ? entries[0]!.name : rootLabelOf(dir) });
      try {
        const parts: Uint8Array<ArrayBuffer>[] = [];
        for (let off = 0; off < a.size; ) {
          const r = await client.call("fs.archiveRange", { spaceId, id: a.id, offset: off, length: READ_CHUNK });
          const bytes = fromBase64(r.dataBase64);
          if (!bytes.length) break;
          parts.push(bytes);
          off += bytes.length;
        }
        saveBlob(new Blob(parts, { type: a.filename.endsWith(".zip") ? "application/zip" : "application/gzip" }), a.filename);
      } finally {
        void client.call("fs.archiveDone", { spaceId, id: a.id }).catch(() => {});
      }
    } catch (err) {
      setBanner({ text: `Couldn't make the archive: ${errorText(err)}`, retry: () => void downloadArchive(entries) });
    } finally {
      setDownloading((s) => {
        const n = new Set(s);
        for (const p of paths) n.delete(p);
        return n;
      });
    }
  };
  /** A folder's name for an archive of things in it ("." is the Space's folder). */
  const rootLabelOf = (d: string): string => (d === "." || !d ? rootLabel : baseName(d));
  // Right-click on a preview (the Quick Look panel or the preview window).
  const showPreviewMenu = async (e: FsEntry, x: number, y: number, image: Blob | null) => {
    const items: MenuItem[] = [
      { id: "open", label: "Open in Editor" },
      { id: "download", label: "Download…" },
      ...(image ? [{ id: "copyImage", label: "Copy Image" } as MenuItem] : []),
      { type: "separator" },
      { id: "copyPath", label: "Copy Path" },
      { id: "copyRel", label: "Copy Relative Path" },
      ...(remote ? [] : [{ type: "separator" } as MenuItem, { id: "reveal", label: "Reveal in Finder" } as MenuItem]),
    ];
    switch (await nativeMenu(items, x, y)) {
      case "open":
        setPreviewAt(null);
        openEditor(e.path);
        break;
      case "download":
        void download(e);
        break;
      case "copyImage":
        if (image) void copyImageBlob(image).catch((err) => setBanner({ text: `Couldn't copy the image: ${errorText(err)}` }));
        break;
      case "copyPath":
        copyPaths([absolutePath(e.path, rootPath)]);
        break;
      case "copyRel":
        copyPaths([relativePath(e.path, rootPath)]);
        break;
      case "reveal":
        reveal(e);
        break;
    }
  };

  /** Names already in a folder, from the cache or a fresh listing (null if it can't be read). */
  const namesIn = useCallback(
    async (d: string): Promise<Set<string> | null> => {
      const list = (await fetchDir(d)) ?? tree[d];
      return list ? new Set(list.map((e) => e.name)) : null;
    },
    [fetchDir, tree],
  );

  const followMove = (from: string, to: string) => {
    setExpanded((s) => remapPaths(s, from, to));
    setSel((s) => remapPaths(s, from, to));
    setCursor((c) => (c === null ? c : ([...remapPaths([c], from, to)][0] ?? c)));
    if (anchorRef.current) anchorRef.current = [...remapPaths([anchorRef.current], from, to)][0] ?? null;
  };

  const renameTo = async (from: string, to: string) => {
    if (!spaceId || from === to) return;
    const destDir = parentOf(to);
    const taken = await namesIn(destDir);
    if (taken?.has(baseName(to))) {
      setBanner({ text: `“${baseName(to)}” already exists in ${destDir === "." ? rootLabel : baseName(destDir)}.` });
      return;
    }
    try {
      await client.call("fs.rename", { spaceId, from, to });
      followMove(from, to);
    } catch (e) {
      setBanner({ text: `Couldn't move ${baseName(from)}: ${errorText(e)}` });
    }
    reloadDirs([parentOf(from), destDir]);
  };

  const moveMany = useCallback(
    async (list: string[], dest: string) => {
      if (!spaceId) return;
      const movable = topLevelPaths(list).filter((p) => canMoveInto(p, dest));
      if (movable.length === 0) return;
      const taken = await namesIn(dest);
      const clashes = movable.filter((p) => taken?.has(baseName(p)));
      if (clashes.length) {
        setBanner({
          text:
            clashes.length === 1
              ? `“${baseName(clashes[0]!)}” already exists in ${dest === "." ? rootLabel : baseName(dest)}.`
              : `${clashes.length} items already exist in ${dest === "." ? rootLabel : baseName(dest)}.`,
        });
        return;
      }
      const touched = new Set<string>([dest]);
      for (const from of movable) {
        const to = joinPath(dest, baseName(from));
        touched.add(parentOf(from));
        try {
          await client.call("fs.rename", { spaceId, from, to });
          followMove(from, to);
        } catch (e) {
          setBanner({ text: `Couldn't move ${baseName(from)}: ${errorText(e)}` });
        }
      }
      reloadDirs(touched);
    },
    [client, spaceId, namesIn, rootLabel, reloadDirs],
  );

  const duplicate = async (e: FsEntry) => {
    if (!spaceId) return;
    const parent = parentOf(e.path);
    const taken = (await namesIn(parent)) ?? new Set<string>();
    const to = joinPath(parent, duplicateName(e.name, taken));
    try {
      await client.call("fs.copy", { spaceId, from: e.path, to });
      selectOnly(to);
    } catch (err) {
      setBanner({ text: `Couldn't duplicate ${e.name}: ${errorText(err)}` });
    }
    reloadDirs([parent]);
  };

  const commitRename = (e: FsEntry, raw: string) => {
    const nm = raw.trim();
    setRenaming(null);
    focusBody();
    if (!nm || nm === e.name) return;
    const problem = nameProblem(nm);
    if (problem) return setBanner({ text: problem });
    void renameTo(e.path, joinPath(parentOf(e.path), nm));
  };

  const beginCreate = (kind: "file" | "dir", parent: string = dir) => {
    if (searching) setQuery("");
    // The grid has no tree to open in place, so a folder's "New File Inside" goes into the folder first.
    if (parent !== dir && isGrid) goTo(parent);
    else if (parent !== dir) expand(parent);
    setCreating({ kind, parent });
  };
  const commitCreate = async (raw: string) => {
    const c = creating;
    const nm = raw.trim();
    setCreating(null);
    focusBody();
    if (!c || !nm || !spaceId) return;
    const problem = nameProblem(nm, true);
    if (problem) return setBanner({ text: problem });
    const path = joinPath(c.parent, nm);
    const taken = await namesIn(parentOf(path));
    if (taken?.has(baseName(path))) return setBanner({ text: `“${baseName(path)}” already exists.` });
    try {
      if (c.kind === "dir") await client.call("fs.mkdir", { spaceId, path });
      else {
        await client.call("fs.write", { spaceId, path, content: "" });
        openEditor(path);
      }
      selectOnly(path);
    } catch (e) {
      setBanner({ text: `Couldn't create ${nm}: ${errorText(e)}` });
    }
    reloadDirs([c.parent, parentOf(path)]);
  };

  const uploadFiles = useCallback(
    async (items: { file: File; rel: string }[], dest: string) => {
      if (!spaceId || items.length === 0) return;
      setUploading({ done: 0, total: items.length });
      const failed: string[] = [];
      for (const [i, { file, rel }] of items.entries()) {
        try {
          await uploadOne(client.call.bind(client) as UploadCall, spaceId, joinPath(dest, rel), file, (sent) =>
            setUploading({ done: i, total: items.length, sent, size: file.size }),
          );
        } catch (e) {
          failed.push(`${file.name}: ${errorText(e)}`);
        }
        setUploading({ done: i + 1, total: items.length });
      }
      setUploading(null);
      if (failed.length) {
        setBanner({
          text: failed.length === 1 ? `Couldn't upload ${failed[0]}` : `Couldn't upload ${failed.length} files.`,
          retry: () => void uploadFiles(items, dest),
        });
      }
      reloadDirs([dest]);
    },
    [client, spaceId, reloadDirs],
  );

  const confirmDelete = async (list: string[]) => {
    if (!spaceId) return;
    setSheet(null);
    focusBody();
    // Land on the row after the deleted block, so the keyboard flow carries on.
    const gone = new Set(list);
    const lastAt = Math.max(...list.map((p) => paths.indexOf(p)));
    const next = paths.slice(lastAt + 1).find((p) => !gone.has(p) && !list.some((d) => isInside(p, d)));
    const touched = new Set<string>();
    for (const p of topLevelPaths(list)) {
      touched.add(parentOf(p));
      try {
        await client.call("fs.delete", { spaceId, path: p });
      } catch (e) {
        setBanner({ text: `Couldn't delete ${baseName(p)}: ${errorText(e)}` });
      }
    }
    if (next) selectOnly(next);
    else clearSelection();
    if (searching) setResults((r) => r?.filter((p) => !gone.has(p)) ?? r);
    reloadDirs(touched);
  };
  const askDelete = (list: string[]) => {
    if (list.length) setSheet({ t: "delete", paths: list });
  };

  // ── Context menus: real NSMenus through the engine ──
  const showContextMenu = async (e: FsEntry, x: number, y: number) => {
    const isFile = e.kind === "file";
    const multi = sel.size > 1 && sel.has(e.path);
    const items: MenuItem[] = [
      { id: "open", label: isFile ? "Open in Editor" : "Open" },
      ...(isFile
        ? ([
            { id: "openTab", label: "Open in New Tab" },
            { id: "openSplit", label: "Open in Split" },
          ] as MenuItem[])
        : []),
      ...(isFile && runCommandFor(e.path) ? [{ id: "run", label: "Run" } as MenuItem] : []),
      ...(!isFile
        ? ([
            { id: "newFile", label: "New File Inside" },
            { id: "newFolder", label: "New Folder Inside" },
          ] as MenuItem[])
        : []),
      ...(spaceId && repoState.root && !multi && (gitMap.has(e.path) || !isFile)
        ? [{ id: "git", label: isFile ? "Show Changes" : "Open in Source Control" } as MenuItem]
        : []),
      { type: "separator" },
      { id: "rename", label: "Rename", enabled: !multi },
      { id: "duplicate", label: "Duplicate", enabled: !multi },
      { id: "move", label: multi ? `Move ${sel.size} Items…` : "Move…" },
      ...(remote ? [] : [{ id: "reveal", label: "Reveal in Finder" } as MenuItem]),
      ...(isFile && !multi
        ? [{ id: "download", label: "Download…" } as MenuItem]
        : [
            { id: "downloadTo", label: multi ? `Download ${sel.size} Items to Folder…` : "Download to Folder…" } as MenuItem,
            { id: "downloadZip", label: multi ? `Download ${sel.size} Items as Archive` : "Download as Archive" } as MenuItem,
          ]),
      ...(isFile && !multi ? [{ id: "preview", label: "Quick Look" } as MenuItem] : []),
      { type: "separator" },
      { id: "copyPath", label: multi ? `Copy ${sel.size} Paths` : "Copy Path" },
      { id: "copyRel", label: multi ? `Copy ${sel.size} Relative Paths` : "Copy Relative Path" },
      { type: "separator" },
      { id: "delete", label: multi ? `Delete ${sel.size} Items` : "Delete" },
    ];
    switch (await nativeMenu(items, x, y)) {
      case "open":
        activate(e);
        break;
      case "openTab":
        openEditor(e.path, { metaKey: true, shiftKey: true });
        break;
      case "openSplit":
        openEditor(e.path, { altKey: true });
        break;
      case "run":
        run(e);
        break;
      case "git":
        if (!spaceId || !repoState.root) break;
        // A file: its diff in its repository. A folder: Source Control on the repository it's in (or is).
        if (isFile) openSourceControl(spaceId, repoState.repo, pathInRepo(e.path, repoState.root, rootPath));
        else openSourceControl(spaceId, e.path === "." ? repoState.repo : e.path.startsWith("/") ? e.path : rootPath ? `${rootPath}/${e.path}` : e.path);
        break;
      case "newFile":
        beginCreate("file", e.path);
        break;
      case "newFolder":
        beginCreate("dir", e.path);
        break;
      case "rename":
        setRenaming(e.path);
        break;
      case "duplicate":
        void duplicate(e);
        break;
      case "move":
        setSheet(multi ? { t: "moveMany", paths: [...sel] } : { t: "move", path: e.path });
        break;
      case "download":
        void download(e);
        break;
      case "downloadTo":
        void downloadToFolder(multi ? [...sel].map(entryFor) : [e]);
        break;
      case "downloadZip":
        void downloadArchive(multi ? [...sel].map(entryFor) : [e]);
        break;
      case "preview":
        openPreview(e);
        break;
      case "reveal":
        reveal(e);
        break;
      case "copyPath":
        copyPaths((multi ? [...sel] : [e.path]).map((p) => absolutePath(p, rootPath)));
        break;
      case "copyRel":
        copyPaths((multi ? [...sel] : [e.path]).map((p) => relativePath(p, rootPath)));
        break;
      case "delete":
        askDelete(multi ? [...sel] : [e.path]);
        break;
    }
  };
  const showBackgroundMenu = async (x: number, y: number) => {
    const here = { path: dir, name: baseName(dir), kind: "dir" as const };
    const items: MenuItem[] = [
      { id: "newFile", label: "New File" },
      { id: "newFolder", label: "New Folder" },
      { id: "upload", label: "Upload Files…" },
      { type: "separator" },
      { id: "refresh", label: "Refresh" },
      ...(repoState.root ? [{ id: "git", label: "Open in Source Control" } as MenuItem] : []),
      ...(remote ? [] : [{ id: "reveal", label: "Reveal in Finder" } as MenuItem]),
      { id: "downloadTo", label: "Download to Folder…" },
      { id: "download", label: "Download as Archive" },
      { type: "separator" },
      { id: "copyPath", label: "Copy Path" },
      { id: "copyRel", label: "Copy Relative Path" },
    ];
    switch (await nativeMenu(items, x, y)) {
      case "copyPath":
        copyPaths([absolutePath(dir, rootPath)]);
        break;
      case "copyRel":
        copyPaths([relativePath(dir, rootPath)]);
        break;
      case "newFile":
        beginCreate("file");
        break;
      case "newFolder":
        beginCreate("dir");
        break;
      case "upload":
        pickUpload(dir);
        break;
      case "refresh":
        reloadVisible();
        break;
      case "git":
        if (spaceId) openSourceControl(spaceId, repoState.repo);
        break;
      case "reveal":
        reveal(here);
        break;
      case "download":
        void download(here);
        break;
      case "downloadTo":
        void downloadToFolder([here]);
        break;
    }
  };
  // A breadcrumb folder: its path, or show it in Finder.
  const showCrumbMenu = async (p: string, x: number, y: number) => {
    const items: MenuItem[] = [
      { id: "copyPath", label: "Copy Path" },
      { id: "copyRel", label: "Copy Relative Path" },
      ...(remote ? [] : [{ type: "separator" } as MenuItem, { id: "reveal", label: "Reveal in Finder" } as MenuItem]),
    ];
    const picked = await nativeMenu(items, x, y);
    if (picked === "copyPath") copyPaths([absolutePath(p, rootPath)]);
    else if (picked === "copyRel") copyPaths([relativePath(p, rootPath)]);
    else if (picked === "reveal") reveal({ path: p, name: baseName(p), kind: "dir" });
  };
  const pickUpload = (dest: string) => {
    uploadDest.current = dest;
    fileInput.current?.click();
  };

  // ── Selection by mouse: click selects, Command toggles, Shift extends ──
  const onRowClick = (path: string, ev: ReactMouseEvent) => {
    setKbd(false);
    if (ev.metaKey || ev.ctrlKey) {
      setCursor(path);
      setSel((s) => {
        const n = new Set(s);
        if (n.has(path)) n.delete(path);
        else n.add(path);
        return n;
      });
      anchorRef.current = path;
    } else if (ev.shiftKey && anchorRef.current) {
      setCursor(path);
      setSel(new Set(rangeBetween(paths, anchorRef.current, path)));
    } else {
      selectOnly(path);
    }
  };
  const onRowContextMenu = (e: FsEntry, ev: ReactMouseEvent) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (!sel.has(e.path)) selectOnly(e.path);
    void showContextMenu(e, ev.clientX, ev.clientY);
  };

  // ── Keyboard ──
  const moveTo = (path: string, extend: boolean) => {
    setCursor(path);
    if (extend && anchorRef.current) setSel(new Set(rangeBetween(paths, anchorRef.current, path)));
    else {
      setSel(new Set([path]));
      anchorRef.current = path;
    }
    bodyRef.current?.querySelector(`[data-path="${window.CSS.escape(path)}"]`)?.scrollIntoView({ block: "nearest" });
  };

  const onBodyKeyDown = (ev: ReactKeyboardEvent) => {
    if (renaming || creating || sheet) return; // an inline input or sheet owns the keys
    if ((ev.target as HTMLElement).tagName === "INPUT") return;
    const mod = ev.metaKey || ev.ctrlKey;
    const idx = cursor ? paths.indexOf(cursor) : -1;
    const row = cursor ? byPath.get(cursor) : undefined;
    const step = (delta: number) => {
      setKbd(true);
      ev.preventDefault();
      const i = idx < 0 ? 0 : Math.max(0, Math.min(paths.length - 1, idx + delta));
      const p = paths[i];
      if (p) moveTo(p, ev.shiftKey);
    };
    const cols = () => {
      const g = bodyRef.current?.querySelector(".fx-grid");
      return g ? gridColumnCount(getComputedStyle(g).gridTemplateColumns) : 1;
    };

    // Type-ahead. A space only means Quick Look when nothing is being typed.
    if (ev.key.length === 1 && !mod && !ev.altKey) {
      const ta = typeAhead.current;
      if (ev.key === " " && !ta.buffer) {
        ev.preventDefault();
        updatePrefs({ quickLook: !prefs.quickLook });
        return;
      }
      ev.preventDefault();
      ta.buffer += ev.key;
      if (ta.timer) clearTimeout(ta.timer);
      ta.timer = setTimeout(() => (ta.buffer = ""), TYPE_AHEAD_MS);
      const hit = typeAheadMatch(
        navigable.map((r) => ({ path: r.entry.path, name: r.entry.name })),
        ta.buffer,
        cursor,
      );
      if (hit) {
        setKbd(true);
        moveTo(hit, false);
      }
      return;
    }

    switch (ev.key) {
      case "ArrowDown":
        if (mod) {
          ev.preventDefault();
          if (row) activate(row.entry);
        } else step(isGrid ? cols() : 1);
        break;
      case "ArrowUp":
        if (mod) {
          ev.preventDefault();
          goUp();
        } else step(isGrid ? -cols() : -1);
        break;
      case "ArrowRight":
        if (isGrid) step(1);
        else if (row?.entry.kind === "dir" && !searching) {
          ev.preventDefault();
          setKbd(true);
          if (!isOpen(row.entry.path)) expand(row.entry.path);
          else {
            const firstChild = paths[idx + 1];
            if (firstChild?.startsWith(`${row.entry.path}/`)) moveTo(firstChild, false);
          }
        }
        break;
      case "ArrowLeft":
        if (isGrid) step(-1);
        else if (row && !searching) {
          ev.preventDefault();
          setKbd(true);
          if (row.entry.kind === "dir" && isOpen(row.entry.path)) collapse(row.entry.path);
          else if (row.depth > 0) moveTo(parentOf(row.entry.path), false);
        }
        break;
      case "Enter":
        ev.preventDefault();
        if (row) activate(row.entry, ev);
        break;
      case "Backspace":
      case "Delete":
        // On a Mac keyboard the delete key sends Backspace. With a selection it deletes (behind a confirm);
        // with nothing selected it keeps its old meaning of going up a level.
        ev.preventDefault();
        if (sel.size > 0) askDelete([...sel]);
        else if (ev.key === "Backspace") goUp();
        break;
      case "F2":
        ev.preventDefault();
        if (row) setRenaming(row.entry.path);
        break;
      case "Escape":
        if (searching) {
          setQuery("");
        } else {
          clearSelection();
        }
        break;
      case "ContextMenu":
        if (row) {
          ev.preventDefault();
          const r = bodyRef.current
            ?.querySelector(`[data-path="${window.CSS.escape(row.entry.path)}"]`)
            ?.getBoundingClientRect();
          void showContextMenu(row.entry, r?.left ?? 0, r?.bottom ?? 0);
        }
        break;
      case "a":
        if (mod) {
          ev.preventDefault();
          setSel(new Set(paths));
        }
        break;
    }
  };

  // Shortcuts that work from anywhere in the pane, including the search box.
  const onRootKeyDown = (ev: ReactKeyboardEvent) => {
    if (!(ev.metaKey || ev.ctrlKey)) return;
    if (ev.key === "f") {
      ev.preventDefault();
      searchRef.current?.focus();
      searchRef.current?.select();
    } else if (ev.key === "[") {
      ev.preventDefault();
      goBack();
    } else if (ev.key === "]") {
      ev.preventDefault();
      goForward();
    }
  };

  useEffect(focusBody, [spaceId]);

  // ── Drag and drop ──
  const validInternal = useCallback((dest: string): boolean => {
    const list = dragging.current;
    return !list || list.some((p) => canMoveInto(p, dest)); // no list: dragged from another Files tab
  }, []);
  const clearSpring = () => {
    if (spring.current) clearTimeout(spring.current.timer);
    spring.current = null;
  };
  const dropHandlers = useCallback(
    (dest: string) => ({
      onDragOver: (ev: ReactDragEvent) => {
        const types = ev.dataTransfer.types;
        const internal = types.includes(DRAG_ONE);
        if (!internal && !types.includes("Files")) return;
        if (searching) return;
        if (internal && !validInternal(dest)) {
          ev.stopPropagation();
          setDrop(null);
          return;
        }
        ev.preventDefault();
        ev.stopPropagation();
        ev.dataTransfer.dropEffect = internal ? "move" : "copy";
        setDrop((d) => (d?.dir === dest && d.external === !internal ? d : { dir: dest, external: !internal }));
        // Spring-loaded folders: hover a closed one and it opens.
        const closed = dest !== navRef.current && isInside(dest, navRef.current) && !expandedRef.current.has(dest);
        if (closed && !isGrid) {
          if (spring.current?.path !== dest) {
            clearSpring();
            spring.current = {
              path: dest,
              timer: setTimeout(() => {
                spring.current = null;
                expand(dest);
              }, SPRING_MS),
            };
          }
        } else clearSpring();
      },
      onDrop: (ev: ReactDragEvent) => {
        ev.preventDefault();
        ev.stopPropagation();
        setDrop(null);
        clearSpring();
        const many = ev.dataTransfer.getData(DRAG_MANY);
        const one = ev.dataTransfer.getData(DRAG_ONE);
        if (many || one) {
          let list: string[] = one ? [one] : [];
          try {
            if (many) list = JSON.parse(many) as string[];
          } catch {
            /* the single path stands */
          }
          dragging.current = null;
          void moveMany(list, dest);
          return;
        }
        void collectDropped(ev.dataTransfer)
          .then((items) => uploadFiles(items, dest))
          .catch((e) => setBanner({ text: `Couldn't read what was dropped: ${errorText(e)}` }));
      },
    }),
    [searching, isGrid, validInternal, expand, moveMany, uploadFiles],
  );
  const startDrag = (e: FsEntry, ev: ReactDragEvent) => {
    const list = sel.has(e.path) ? [...sel] : [e.path];
    if (!sel.has(e.path)) selectOnly(e.path);
    dragging.current = list;
    ev.dataTransfer.setData(DRAG_ONE, list[0]!);
    ev.dataTransfer.setData(DRAG_MANY, JSON.stringify(list));
    ev.dataTransfer.effectAllowed = "move";
    if (list.length > 1) {
      const pill = document.createElement("div");
      pill.className = "fx-dragimg";
      pill.textContent = `${list.length} items`;
      document.body.append(pill);
      ev.dataTransfer.setDragImage(pill, 12, 12);
      setTimeout(() => pill.remove(), 0);
    }
  };
  const endDrag = () => {
    dragging.current = null;
    setDrop(null);
    clearSpring();
  };

  // ── Quick Look target ──
  const qlEntry = useMemo(() => {
    const path = cursor && sel.has(cursor) ? cursor : ([...sel][0] ?? null);
    return path ? (byPath.get(path)?.entry ?? null) : null;
  }, [cursor, sel, byPath]);
  const selSize = useMemo(() => {
    let total = 0;
    for (const p of sel) total += byPath.get(p)?.entry.size ?? 0;
    return total;
  }, [sel, byPath]);

  const crumbs = useMemo(() => crumbsFor(dir, rootLabel), [dir, rootLabel]);
  const dropLabel = (d: string) => (d === "." ? rootLabel : baseName(d));

  // ── States that replace everything ──
  if (!spaceId) {
    return (
      <div className="fx">
        <style>{FILES_UI_CSS + FILES_CSS}</style>
        {spaceGrace ? (
          <SkeletonRows />
        ) : (
          <div className="mln-empty">
            <div className="mln-empty__icon">
              <Ico name="folder" size={22} />
            </div>
            <div className="mln-empty__title">No folder here</div>
            <div className="mln-empty__hint">
              This Space isn't linked to a project folder. Link one in the Space settings to browse its files.
            </div>
          </div>
        )}
      </div>
    );
  }

  // ── Row rendering ──
  const gitCell = (e: FsEntry) => {
    if (ignored.has(e.path)) return null;
    if (e.kind === "dir") return gitDirs.has(e.path) ? <span className="fx-gitdot" title="Contains changes" /> : null;
    const st = gitMap.get(e.path);
    const letter = gitLetter(st);
    return letter ? (
      <span className={`fx-git-${st}`} title={gitLabel(st)}>
        {letter}
      </span>
    ) : null;
  };

  const stop = {
    onClick: (ev: ReactMouseEvent) => ev.stopPropagation(),
    onDoubleClick: (ev: ReactMouseEvent) => ev.stopPropagation(),
    onMouseDown: (ev: ReactMouseEvent) => ev.preventDefault(), // keep keyboard focus on the list
  };

  const renderDraft = (depth: number) =>
    creating && (
      <div className="mln-listrow fx-row" key="\0draft" style={{ "--depth": depth } as CSSProperties}>
        <div className="fx-c fx-c-name">
          <span className="fx-disc-gap" />
          <FileTypeIcon entry={{ name: "", kind: creating.kind }} />
          <RenameInput
            name=""
            placeholder={creating.kind === "dir" ? "Folder name" : "File name"}
            onCommit={(v) => void commitCreate(v)}
            onCancel={() => {
              setCreating(null);
              focusBody();
            }}
          />
        </div>
      </div>
    );

  const renderRow = (row: TreeRow): ReactNode => {
    if (row.t === "loading") {
      return (
        <div key={row.key} className="fx-skel is-nested is-child" style={{ "--depth": row.depth } as CSSProperties}>
          <span className="mln-skeleton fx-skel-ico" />
          <span className="mln-skeleton" style={{ width: "28%" }} />
        </div>
      );
    }
    const e = row.entry;
    const isDir = e.kind === "dir";
    const on = sel.has(e.path);
    const dest = isDir ? e.path : parentOf(e.path);
    const parts = searching ? highlightParts(e.name, query) : null;
    const parent = searching ? parentOf(e.path) : ".";
    return (
      <div
        key={row.key}
        data-path={e.path}
        role="treeitem"
        aria-level={row.depth + 1}
        aria-expanded={isDir && !searching ? isOpen(e.path) : undefined}
        aria-selected={on}
        className={[
          "mln-listrow fx-row",
          on ? "is-on" : "",
          cursor === e.path ? "is-cursor" : "",
          ignored.has(e.path) ? "is-dim" : "",
          row.depth > 0 ? "is-child" : "",
          isLeaving(e.path) ? "is-leaving" : "",
          drop?.dir === e.path ? "is-drop" : "",
        ].join(" ")}
        style={{ "--depth": row.depth } as CSSProperties}
        draggable={renaming !== e.path && !searching}
        onDragStart={(ev) => startDrag(e, ev)}
        onDragEnd={endDrag}
        {...dropHandlers(dest)}
        onClick={(ev) => onRowClick(e.path, ev)}
        onDoubleClick={(ev) => activate(e, ev)}
        onContextMenu={(ev) => onRowContextMenu(e, ev)}
      >
        <div className="fx-c fx-c-name">
          {!searching &&
            (isDir ? (
              <button
                className={`fx-disc ${isOpen(e.path) ? "is-open" : ""}`}
                tabIndex={-1}
                aria-label={isOpen(e.path) ? "Collapse" : "Expand"}
                {...stop}
                onClick={(ev) => {
                  ev.stopPropagation();
                  toggle(e.path);
                }}
              >
                <Ico name="chevron" size={12} />
              </button>
            ) : (
              <span className="fx-disc-gap" />
            ))}
          {downloading.has(e.path) ? <span className="fx-spin" title="Downloading" /> : <FileTypeIcon entry={e} />}
          {renaming === e.path ? (
            <RenameInput
              name={e.name}
              onCommit={(v) => commitRename(e, v)}
              onCancel={() => {
                setRenaming(null);
                focusBody();
              }}
            />
          ) : parts ? (
            <>
              <span className="fx-name" title={e.path}>
                <Highlighted parts={parts} />
              </span>
              {parent !== "." && (
                <span className="fx-rdir">
                  <Highlighted parts={highlightParts(parent, query, false)} />
                </span>
              )}
            </>
          ) : (
            <span className="fx-name" title={e.name}>
              {e.name}
            </span>
          )}
        </div>
        <div className="fx-c fx-c-git">{gitCell(e)}</div>
        <div className="fx-c fx-c-mod" title={e.mtime ? new Date(e.mtime).toLocaleString() : undefined}>
          {formatModified(e.mtime)}
        </div>
        <div className="fx-c fx-c-size">{isDir ? "" : formatBytes(e.size)}</div>
        <div className="fx-c fx-c-act">
          <button
            className="fx-act fx-act-wide"
            tabIndex={-1}
            title={isDir ? "Open folder" : "Open in Editor"}
            {...stop}
            onClick={(ev) => {
              ev.stopPropagation();
              activate(e, ev);
            }}
          >
            <Ico name="open" />
          </button>
          <button
            className="fx-act fx-act-wide"
            tabIndex={-1}
            title={remote ? (isDir ? "Download as archive" : "Download") : "Reveal in Finder"}
            {...stop}
            onClick={(ev) => {
              ev.stopPropagation();
              if (remote) void download(e);
              else reveal(e);
            }}
          >
            <Ico name={remote ? "download" : "reveal"} />
          </button>
          <button
            className="fx-act"
            tabIndex={-1}
            title="More"
            {...stop}
            onClick={(ev) => {
              ev.stopPropagation();
              if (!sel.has(e.path)) selectOnly(e.path);
              const r = ev.currentTarget.getBoundingClientRect();
              void showContextMenu(e, r.left, r.bottom + 2);
            }}
          >
            <Ico name="more" />
          </button>
        </div>
      </div>
    );
  };

  const renderTile = (row: Extract<TreeRow, { t: "entry" }>): ReactNode => {
    const e = row.entry;
    const st = gitMap.get(e.path);
    const letter = gitLetter(st);
    return (
      <div
        key={row.key}
        data-path={e.path}
        role="gridcell"
        aria-selected={sel.has(e.path)}
        className={[
          "fx-tile",
          sel.has(e.path) ? "is-on" : "",
          cursor === e.path ? "is-cursor" : "",
          ignored.has(e.path) ? "is-dim" : "",
          drop?.dir === e.path ? "is-drop" : "",
        ].join(" ")}
        title={e.name}
        draggable={renaming !== e.path}
        onDragStart={(ev) => startDrag(e, ev)}
        onDragEnd={endDrag}
        {...dropHandlers(e.kind === "dir" ? e.path : dir)}
        onClick={(ev) => onRowClick(e.path, ev)}
        onDoubleClick={(ev) => activate(e, ev)}
        onContextMenu={(ev) => onRowContextMenu(e, ev)}
      >
        <span className="fx-tile-pic">
          {downloading.has(e.path) ? (
            <span className="fx-thumb">
              <span className="fx-spin" title="Downloading" />
            </span>
          ) : (
            <Thumb spaceId={spaceId} entry={e} />
          )}
          {letter && !ignored.has(e.path) && (
            <span className={`fx-tile-git fx-git-${st}`} title={gitLabel(st)}>
              {letter}
            </span>
          )}
        </span>
        {renaming === e.path ? (
          <RenameInput
            name={e.name}
            onCommit={(v) => commitRename(e, v)}
            onCancel={() => {
              setRenaming(null);
              focusBody();
            }}
          />
        ) : (
          <span className="fx-tile-name">{e.name}</span>
        )}
      </div>
    );
  };

  const sortHeader = (key: SortKey, label: string, cls = "") => {
    const on = prefs.sort.key === key;
    return (
      <button
        className={`fx-hbtn ${on ? "is-on" : ""} ${cls}`}
        aria-sort={on ? (prefs.sort.dir === "asc" ? "ascending" : "descending") : "none"}
        title={`Sort by ${SORT_LABELS[key].toLowerCase()}`}
        onClick={() => updatePrefs({ sort: nextSort(prefs.sort, key) })}
      >
        {label}
        {on && <Ico name={prefs.sort.dir === "asc" ? "sortAsc" : "sortDesc"} size={12} />}
      </button>
    );
  };

  const emptyFolder = (
    <div className="mln-empty">
      <div className="mln-empty__icon">
        <Ico name="folder" size={22} />
      </div>
      <div className="mln-empty__title">This folder is empty</div>
      <div className="mln-empty__hint">Create a file here, or drag files in from Finder to upload them.</div>
      <button className="mln-btn" onClick={() => beginCreate("file")}>
        <Ico name="newFile" />
        New File
      </button>
    </div>
  );

  const listClass = `fx-list ${git ? "" : "no-git"} ${hasMeta && !searching ? "" : "no-meta"}`;
  const q = query.trim();

  return (
    <div
      className="fx"
      onKeyDown={onRootKeyDown}
      onDragLeave={(ev) => {
        const to = ev.relatedTarget as Node | null;
        if (!to || !ev.currentTarget.contains(to)) {
          setDrop(null);
          clearSpring();
        }
      }}
    >
      <style>{FILES_UI_CSS + FILES_CSS + PREVIEW_CSS}</style>

      <div className="mln-bar fx-bar">
        <span className="fx-nav">
          <button className="mln-icon-btn" title="Back" disabled={!canGoBack(nav)} onClick={goBack}>
            <Ico name="back" />
          </button>
          <button className="mln-icon-btn" title="Forward" disabled={!canGoForward(nav)} onClick={goForward}>
            <Ico name="forward" />
          </button>
          <button className="mln-icon-btn" title="Up one level" disabled={dir === "." ? !aboveRoot(rootPath) : parentOf(dir) === dir} onClick={goUp}>
            <Ico name="up" />
          </button>
        </span>
        <PathBar
          crumbs={crumbs}
          onSelect={(c) => (c.path === dir && !searching ? undefined : goTo(c.path))}
          dropProps={(c) => dropHandlers(c.path)}
          dropTarget={drop?.dir === dir ? null : drop?.dir}
          onMenu={(c, ev) => void showCrumbMenu(c.path, ev.clientX, ev.clientY)}
        />
        <label className="fx-search">
          {searchBusy ? <span className="fx-spin" /> : <Ico name="search" size={15} />}
          <input
            ref={searchRef}
            value={query}
            placeholder="Search files"
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setQuery("");
                focusBody();
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                focusBody();
                const first = paths[0];
                if (first) {
                  setKbd(true);
                  moveTo(first, false);
                }
              } else if (e.key === "Enter") {
                e.preventDefault();
                const target = (cursor && byPath.get(cursor)?.entry) || entryRows[0]?.entry;
                if (target) activate(target, e);
              }
            }}
          />
          {query && (
            <button
              className="fx-search-x"
              title="Clear search"
              onClick={(e) => {
                e.preventDefault();
                setQuery("");
                searchRef.current?.focus();
              }}
            >
              <Ico name="close" size={13} />
            </button>
          )}
        </label>
        <div className="mln-segmented" role="group" aria-label="View">
          <button
            className={prefs.view === "list" ? "is-on" : ""}
            title="List view"
            aria-pressed={prefs.view === "list"}
            onClick={() => updatePrefs({ view: "list" })}
          >
            <Ico name="list" size={15} />
          </button>
          <button
            className={prefs.view === "grid" ? "is-on" : ""}
            title="Grid view"
            aria-pressed={prefs.view === "grid"}
            onClick={() => updatePrefs({ view: "grid" })}
          >
            <Ico name="grid" size={15} />
          </button>
        </div>
        <button
          className={`mln-icon-btn ${sortAnchor ? "is-open" : ""}`}
          title={`Sort: ${SORT_LABELS[prefs.sort.key]}`}
          aria-haspopup="menu"
          onClick={(e) => setSortAnchor(sortAnchor ? null : e.currentTarget)}
        >
          <Ico name="sort" />
        </button>
        <button
          className={`mln-icon-btn ${prefs.quickLook ? "is-open" : ""}`}
          title="Quick Look (Space)"
          aria-pressed={prefs.quickLook}
          onClick={() => updatePrefs({ quickLook: !prefs.quickLook })}
        >
          <Ico name="panel" />
        </button>
        {remote && (
          <button className="mln-icon-btn" title="Refresh" onClick={reloadVisible}>
            <Ico name="refresh" />
          </button>
        )}
        <button
          className={`mln-icon-btn ${plusAnchor ? "is-open" : ""}`}
          title="New"
          aria-haspopup="menu"
          onClick={(e) => setPlusAnchor(plusAnchor ? null : e.currentTarget)}
        >
          <Ico name="plus" />
        </button>
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            const files = [...(e.target.files ?? [])];
            e.currentTarget.value = "";
            void uploadFiles(
              files.map((file) => ({ file, rel: file.name })),
              uploadDest.current,
            );
          }}
        />
      </div>

      {sortAnchor && (
        <Popover anchor={sortAnchor} align="end" label="Sort" onClose={() => setSortAnchor(null)}>
          <div className="mln-pop__label">Sort by</div>
          {(["name", "modified", "size", "git"] as SortKey[])
            .filter((k) => (k === "modified" || k === "size" ? hasMeta : k === "git" ? !!git : true))
            .map((k) => (
              <PopItem
                key={k}
                label={SORT_LABELS[k]}
                checked={prefs.sort.key === k}
                onSelect={() => {
                  updatePrefs({ sort: prefs.sort.key === k ? prefs.sort : nextSort(prefs.sort, k) });
                  setSortAnchor(null);
                }}
              />
            ))}
          <div className="fx-pop-sep" />
          <PopItem
            label="Ascending"
            checked={prefs.sort.dir === "asc"}
            onSelect={() => {
              updatePrefs({ sort: { ...prefs.sort, dir: "asc" } });
              setSortAnchor(null);
            }}
          />
          <PopItem
            label="Descending"
            checked={prefs.sort.dir === "desc"}
            onSelect={() => {
              updatePrefs({ sort: { ...prefs.sort, dir: "desc" } });
              setSortAnchor(null);
            }}
          />
        </Popover>
      )}
      {plusAnchor && (
        <Popover anchor={plusAnchor} align="end" label="New" onClose={() => setPlusAnchor(null)}>
          <PopItem
            icon={<Ico name="newFile" />}
            label="New File"
            onSelect={() => {
              setPlusAnchor(null);
              beginCreate("file");
            }}
          />
          <PopItem
            icon={<Ico name="newFolder" />}
            label="New Folder"
            onSelect={() => {
              setPlusAnchor(null);
              beginCreate("dir");
            }}
          />
          <div className="fx-pop-sep" />
          <PopItem
            icon={<Ico name="upload" />}
            label="Upload Files…"
            onSelect={() => {
              setPlusAnchor(null);
              pickUpload(dir);
            }}
          />
        </Popover>
      )}

      {banner && (
        <Banner
          actions={
            banner.retry && (
              <button
                className="fx-banner-btn"
                onClick={() => {
                  const retry = banner.retry;
                  setBanner(null);
                  retry?.();
                }}
              >
                Retry
              </button>
            )
          }
          onDismiss={() => setBanner(null)}
        >
          <span title={banner.text}>{banner.text}</span>
        </Banner>
      )}

      <div className="fx-split">
        <div className="fx-main" {...dropHandlers(dir)}>
          <div
            ref={bodyRef}
            className={`fx-body mln-scroll ${kbd ? "is-kbd" : ""}`}
            tabIndex={0}
            role="tree"
            aria-multiselectable="true"
            aria-label="Files"
            onKeyDown={onBodyKeyDown}
            onMouseDown={() => setKbd(false)}
            onClick={(ev) => {
              const t = ev.target as HTMLElement;
              if (t === ev.currentTarget || t.matches(".fx-rows, .fx-list, .fx-grid")) clearSelection();
            }}
            onContextMenu={(ev) => {
              ev.preventDefault();
              void showBackgroundMenu(ev.clientX, ev.clientY);
            }}
          >
            {searching ? (
              <div className={listClass}>
                {results === null ? (
                  <SkeletonRows />
                ) : results.length === 0 ? (
                  <div className="mln-empty">
                    <div className="mln-empty__icon">
                      <Ico name="search" size={22} />
                    </div>
                    <div className="mln-empty__title">No files match “{q}”</div>
                    <div className="mln-empty__hint">Check the spelling, or search for part of the name.</div>
                    <button className="mln-btn" onClick={() => setQuery("")}>
                      Clear search
                    </button>
                  </div>
                ) : (
                  <>
                    <div className="fx-count">
                      {results.length >= 200
                        ? "Showing the first 200 matches"
                        : `${results.length} ${results.length === 1 ? "match" : "matches"}`}
                    </div>
                    <div className="fx-rows">{rows.map(renderRow)}</div>
                  </>
                )}
              </div>
            ) : rootError && !loadedHere ? (
              <div className="mln-empty">
                <div className="mln-empty__icon">
                  <Ico name="error" size={22} />
                </div>
                <div className="mln-empty__title">Couldn't open this folder</div>
                <div className="mln-empty__hint">{rootError}</div>
                {folderSuggest && folderSuggest.length > 0 && (
                  <div className="fx-suggest">
                    <div className="fx-suggest__title">Did you mean</div>
                    {folderSuggest.map((p) => (
                      <button key={p} className="fx-suggest__row" title={p} onClick={() => goTo(p)}>
                        <Ico name="folder" size={15} />
                        <span className="fx-suggest__name">{baseName(p)}</span>
                        <span className="fx-suggest__dir">{p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : rootLabel}</span>
                      </button>
                    ))}
                  </div>
                )}
                <button className="mln-btn" onClick={() => void fetchDir(dir)}>
                  Try again
                </button>
              </div>
            ) : !loadedHere ? (
              <SkeletonRows />
            ) : entryRows.length === 0 && !creating ? (
              emptyFolder
            ) : isGrid ? (
              <div className="fx-grid" role="grid">
                {creating && creating.parent === dir && (
                  <div className="fx-tile">
                    <span className="fx-tile-pic">
                      <span className="fx-thumb">
                        <FileTypeIcon entry={{ name: "", kind: creating.kind }} size={30} />
                      </span>
                    </span>
                    <RenameInput
                      name=""
                      placeholder={creating.kind === "dir" ? "Folder name" : "File name"}
                      onCommit={(v) => void commitCreate(v)}
                      onCancel={() => {
                        setCreating(null);
                        focusBody();
                      }}
                    />
                  </div>
                )}
                {entryRows.map(renderTile)}
              </div>
            ) : (
              <div className={listClass}>
                <div className="fx-head" role="row">
                  {sortHeader("name", "Name")}
                  {sortHeader("git", "Git", "is-center")}
                  {sortHeader("modified", "Modified")}
                  {sortHeader("size", "Size", "is-right")}
                  <span />
                </div>
                <div className="fx-rows">
                  {creating?.parent === dir && renderDraft(0)}
                  {rows.map((row) => (
                    <Fragment key={row.key}>
                      {renderRow(row)}
                      {row.t === "entry" &&
                        creating?.parent === row.entry.path &&
                        tree[row.entry.path] &&
                        renderDraft(row.depth + 1)}
                    </Fragment>
                  ))}
                </div>
              </div>
            )}
          </div>

          {drop && (drop.external || drop.dir === dir) && (
            <div className="fx-dropzone">
              <span className="fx-dropzone-label">
                <Ico name={drop.external ? "upload" : "reveal"} />
                {drop.external ? "Drop to upload to" : "Move to"} {dropLabel(drop.dir)}
              </span>
            </div>
          )}
          {uploading && (
            <div className="mln-toast">
              <span className="fx-spin" />
              Uploading {Math.min(uploading.done + 1, uploading.total)} of {uploading.total}
              {uploading.size && uploading.sent !== undefined ? ` · ${Math.round((uploading.sent / uploading.size) * 100)}%` : ""}
            </div>
          )}
        </div>

        {prefs.quickLook && (
          <QuickLook
            spaceId={spaceId}
            entry={qlEntry}
            selectionCount={sel.size}
            selectionSize={selSize}
            gitLabel={qlEntry ? gitLabel(gitMap.get(qlEntry.path)) : undefined}
            ignored={qlEntry ? ignored.has(qlEntry.path) : false}
            remote={remote}
            width={qlWidth}
            reloadKey={qlReload}
            onResize={setQlWidth}
            onResizeEnd={(w) => {
              const next = clampQuickLook(w);
              setQlWidth(next);
              updatePrefs({ quickLookWidth: next });
            }}
            onOpen={(e, ev) => (e.kind === "dir" ? goTo(e.path) : openEditor(e.path, ev))}
            onReveal={reveal}
            onDownload={(e) => void download(e)}
            onContextMenu={(e, x, y, img) => void showPreviewMenu(e, x, y, img)}
          />
        )}
        {previewAt && spaceId && (
          <PreviewModal
            spaceId={spaceId}
            files={previewAt.files}
            index={previewAt.index}
            onIndex={(i) => {
              setPreviewAt((pv) => (pv ? { ...pv, index: i } : pv));
              const f = previewAt.files[i];
              if (f) selectOnly(f.path);
            }}
            onClose={() => {
              setPreviewAt(null);
              focusBody();
            }}
            onOpen={(e) => {
              setPreviewAt(null);
              openEditor(e.path);
            }}
            onDownload={(e) => void download(e)}
            onContextMenu={(e, x, y, img) => void showPreviewMenu(e, x, y, img)}
          />
        )}
      </div>

      {sheet?.t === "delete" && (
        <ConfirmSheet
          title={
            sheet.paths.length === 1 ? `Delete “${baseName(sheet.paths[0]!)}”?` : `Delete ${sheet.paths.length} items?`
          }
          detail="This permanently removes them from disk, and can't be undone."
          confirmLabel="Delete"
          danger
          onConfirm={() => void confirmDelete(sheet.paths)}
          onCancel={() => {
            setSheet(null);
            focusBody();
          }}
        />
      )}
      {sheet?.t === "move" && (
        <PromptSheet
          title={`Move “${baseName(sheet.path)}”`}
          detail="New path, relative to the project root."
          initial={sheet.path}
          confirmLabel="Move"
          validate={(v) => (cleanRelPath(v) === "." ? "A path is required." : nameProblem(cleanRelPath(v), true))}
          onConfirm={(v) => {
            setSheet(null);
            focusBody();
            const to = cleanRelPath(v);
            if (to !== sheet.path && !to.startsWith(`${sheet.path}/`)) void renameTo(sheet.path, to);
          }}
          onCancel={() => {
            setSheet(null);
            focusBody();
          }}
        />
      )}
      {sheet?.t === "moveMany" && (
        <PromptSheet
          title={`Move ${sheet.paths.length} items`}
          detail="Destination folder, relative to the project root."
          initial={dir === "." ? "" : dir}
          confirmLabel="Move"
          onConfirm={(v) => {
            setSheet(null);
            focusBody();
            void moveMany(sheet.paths, cleanRelPath(v));
          }}
          onCancel={() => {
            setSheet(null);
            focusBody();
          }}
        />
      )}
    </div>
  );
}

function SkeletonRows(): ReactNode {
  return (
    <div className="fx-rows" style={{ padding: "10px 6px" }} aria-busy="true">
      {SKELETON_WIDTHS.map((w, i) => (
        <div className="fx-skel" key={i}>
          <span className="mln-skeleton fx-skel-ico" />
          <span className="mln-skeleton" style={{ width: `${w}%` }} />
        </div>
      ))}
    </div>
  );
}

/** The File System Access directory handle, as much of it as a download into a folder needs. */
interface DirHandle {
  name: string;
  getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<DirHandle>;
  getFileHandle(name: string, o?: { create?: boolean }): Promise<{ createWritable(): Promise<{ write(b: Blob): Promise<void>; close(): Promise<void> }> }>;
}
