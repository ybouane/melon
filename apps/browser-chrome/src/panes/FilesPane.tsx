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
import type { RpcResult } from "@melon/rpc-protocol";
import { FILE_MANAGER, REVEAL_LABEL } from "./keyHints.js";
import { paneParams } from "./util.js";
import { openTerminalRunning, keepInUrl, openToolPage, toolURL, urlParam, type OpenModifiers } from "../toolUrl.js";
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
  saveBlob,
  absolutePath,
  isAbsolutePath,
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
  resolveTyped,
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
import { CONTENT_CSS, ContentSearch, type ContentSearchHandle } from "./filesContent.js";
import { classifyByExt } from "./filePreview.js";
import { fileStore } from "./fileStore.js";
import { locale, t as tr, tn } from "@melon/i18n";

const DRAG_ONE = "application/x-melon-path";
const DRAG_MANY = "application/x-melon-paths";
const SPRING_MS = 650; // hovering a drag over a closed folder opens it
const COLLAPSE_MS = 130; // keep in step with the fx-row-out animation
const TYPE_AHEAD_MS = 700;
const SKELETON_WIDTHS = [38, 52, 30, 46, 60, 34, 42, 28];

const SORT_LABELS: Record<SortKey, string> = {
  name: tr("Name"),
  git: tr("Git status"),
  modified: tr("Date modified"),
  size: tr("Size"),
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
  /** False: a file that is there is left, and the call fails with "already exists". */
  overwrite: boolean,
): Promise<void> {
  if (file.size === 0) {
    await call("fs.upload", { spaceId, path, dataBase64: "", overwrite });
    return;
  }
  for (let offset = 0; offset < file.size; offset += UPLOAD_CHUNK) {
    const piece = file.slice(offset, offset + UPLOAD_CHUNK);
    const dataBase64 = await readBase64(piece);
    try {
      await call("fs.uploadChunk", { spaceId, path, dataBase64, offset, final: offset + piece.size >= file.size, overwrite });
    } catch (e) {
      if (offset === 0 && file.size <= UPLOAD_CHUNK && /unknown method|not found|unsupported/i.test(String((e as Error)?.message))) {
        await call("fs.upload", { spaceId, path, dataBase64, overwrite });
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

type Upload = { file: File; rel: string };
type Sheet =
  | { t: "delete"; paths: string[] }
  | { t: "move"; path: string }
  | { t: "moveMany"; paths: string[] }
  | { t: "replace"; items: Upload[]; dest: string };
type Creating = { kind: "file" | "dir"; parent: string };

const percent = (done: number, total: number): number | null => (total > 0 ? Math.min(100, Math.floor((done / total) * 100)) : null);

/** Files whose opening previews them instead of opening the Editor. */
const PREVIEWED = new Set<string>(["image", "video", "audio", "pdf", "markdown", "svg"]);

const SEARCH_LIMIT = 200;
type Found = RpcResult<"search.find"> & { query: string };

function searchSummary(f: Found): string {
  const matches = `${f.total.toLocaleString(locale())} ${f.total === 1 ? "match" : "matches"}`;
  const shown = f.total > f.hits.length ? tr("Best {count} of {matches}", { count: f.hits.length, matches }) : matches;
  if (!f.done) return tr("{shown} · still searching… {value} items so far", { shown, value: f.scanned.toLocaleString(locale()) });
  if (f.error) return `${shown} · ${f.error}`;
  return f.truncated ? tr("{shown} · too many files to search them all", { shown }) : shown;
}

/** The path bar while a destination is being typed: starts as the folder shown, selected, so typing replaces it. */
function GoToField({
  from,
  go,
  onClose,
}: {
  from: string;
  go: (text: string) => Promise<boolean>;
  onClose: (refocus: boolean) => void;
}): ReactNode {
  const [text, setText] = useState(from);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => ref.current?.select(), []);
  return (
    <form
      className={`fx-goto ${error ? "is-bad" : ""}`}
      onSubmit={(e) => {
        e.preventDefault();
        go(text)
          .then((found) => (found ? onClose(true) : setError(tr("Nothing at that path"))))
          .catch((err) => setError(errorText(err)));
      }}
    >
      <input
        ref={ref}
        autoFocus
        value={text}
        aria-label={tr("Go to folder")}
        aria-invalid={!!error}
        placeholder={tr("Full path, ~, or relative to this folder")}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        onChange={(e) => {
          setText(e.target.value);
          setError(null);
        }}
        onKeyDown={(e) => {
          e.stopPropagation(); // the list's own keys (arrows, ⌫, type-ahead) stay out of the field
          if (e.key === "Escape") onClose(true);
        }}
        onBlur={() => onClose(false)}
      />
      <span className="fx-goto__hint" role="status">
        {error ?? tr("↵ to go")}
      </span>
    </form>
  );
}

export function FilesPane(props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { spaceId, dir: initialDir } = paneParams(props);

  // ── Where we are ──
  const [nav, setNav] = useState<NavHistory>(() => navInit(initialDir || "."));
  const dir = navCurrent(nav);
  const [rootLabel, setRootLabel] = useState(tr("Project"));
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
  // Names, or the text inside files. Both stay in the tab's URL: Back from the Editor finds the search again.
  const [inFiles, setInFiles] = useState(() => urlParam("in") === "files");
  const [query, setQuery] = useState(() => urlParam("find") ?? "");
  const contentRef = useRef<ContentSearchHandle>(null);
  useEffect(() => keepInUrl({ in: inFiles ? "files" : null, find: query || null }), [inFiles, query]);
  const [found, setFound] = useState<Found | null>(null); // fills in while the search still runs
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchRun, setSearchRun] = useState(0); // bumped to walk the folder afresh (something was renamed or deleted)
  const searchId = useRef("");
  const searching = !inFiles && query.trim().length > 0;
  const [goingTo, setGoingTo] = useState(false); // the path bar is a field for a typed destination

  // ── Editing and transient state ──
  const [renaming, setRenaming] = useState<string | null>(null);
  const [creating, setCreating] = useState<Creating | null>(null);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [banner, setBanner] = useState<{ text: string; retry?: () => void; save?: () => void; info?: boolean } | null>(null);
  // Paths being downloaded, with how far along (percent; null while that isn't known, as for an archive).
  const [downloading, setDownloading] = useState<Map<string, number | null>>(new Map());
  const downloadingRef = useRef(new Set<string>()); // one download of a path at a time, however many clicks
  const [deleting, setDeleting] = useState<Set<string>>(new Set());
  const deletingRef = useRef(deleting);
  deletingRef.current = deleting;
  /** Being deleted right now, itself or with a folder above it. */
  const isGoing = (p: string) => deletingRef.current.size > 0 && [...deletingRef.current].some((d) => p === d || isInside(p, d));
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
        setRootLabel(base && base !== "~" && base !== "/" ? base : tr("Home"));
        // Opened on an absolute folder inside the Space (the editor's breadcrumb for a file opened by its full path):
        // browse it relative to the Space, so the path bar starts at the Space's folder.
        const root = s?.folder?.path?.replace(/\/+$/, "") || null;
        rootPathRef.current = root;
        setRootPath(root);
        const start = initialDirRef.current;
        // Only a folder inside the Space's: toSpacePath leaves any other one absolute.
        const inside = root && start ? toSpacePath(start, root) : start;
        if (inside && inside !== start && !isAbsolutePath(inside)) setNav(navInit(inside));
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
      setGoingTo(false);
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

  // A Space on a Windows host writes its folder with "\".
  const windowsPaths = /^([A-Za-z]:|\\\\)/.test(rootPath ?? "");
  /** Go to what was typed into the path bar: a folder, or a file (shown in its folder). False: nothing is there. */
  const goToTyped = async (text: string): Promise<boolean> => {
    const path = resolveTyped(text, dir, windowsPaths);
    if (!path || !spaceId) return true;
    const to = await client.call("fs.resolve", { spaceId, path });
    if (!to) return false;
    if (to.kind === "dir") goTo(to.path);
    else goTo(parentOf(to.path), to.path);
    return true;
  };

  // The remote Space came (back) online, or was just shared with this device: open the folder it couldn't.
  useCoreEvent("remote.status", (p) => {
    if (rootError && p?.spaces?.some((x) => x.spaceId === spaceId && x.state === "connected")) void fetchDir(dir);
  });

  // Live refresh (local Spaces have a watcher). Bursts during builds coalesce into one reload per folder.
  const changedDirs = useRef(new Set<string>());
  const changedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cursorRef = useRef(cursor);
  cursorRef.current = cursor;
  useCoreEvent("fs.changed", (p) => {
    if (p.spaceId !== spaceId) return;
    const { t, path: changed = "" } = p.event as { t?: string; path?: string };
    changedDirs.current.add(parentOf(changed));
    // A folder that went away takes the ones shown inside it with it.
    if (t === "unlink") {
      fileStore(client).invalidate(spaceId!, changed);
      for (const d of [navRef.current, ...expandedRef.current]) if (d === changed || isInside(d, changed)) changedDirs.current.add(d);
    }
    // ("<folder>/.": many things in that folder changed at once.)
    if (changed === cursorRef.current || changed === `${parentOf(cursorRef.current ?? "")}/.`) setQlReload((n) => n + 1);
    // Not restarted by each event: a long run of changes still refreshes a few times a second.
    changedTimer.current ??= setTimeout(() => {
      changedTimer.current = null;
      const dirs = [...changedDirs.current];
      changedDirs.current.clear();
      reloadDirs(dirs);
    }, 250);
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
      return (found?.hits ?? []).map((h) => ({
        t: "entry" as const,
        key: h.path,
        depth: 0,
        entry: { path: h.path, name: baseName(h.path), kind: h.kind },
      }));
    }
    return flattenTree(dir, tree, isGrid ? new Set<string>() : expanded, order);
  }, [searching, found, dir, tree, isGrid, expanded, order]);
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

  // ── Search: names anywhere below the folder shown. The Core walks it; results are asked for until it's done. ──
  // One walk per folder searched (letters typed later only re-rank it), stopped when the search is closed.
  useEffect(() => {
    if (!searching || !spaceId) return;
    const id = `files-${Math.random().toString(36).slice(2)}`;
    searchId.current = id;
    return () => void client.call("search.find", { spaceId, dir, query: "", id, cancel: true }).catch(() => {});
  }, [searching, spaceId, dir, client, searchRun]);
  useEffect(() => {
    const q = query.trim();
    if (!q || !spaceId || inFiles) {
      setFound(null);
      setSearchBusy(false);
      return;
    }
    let alive = true;
    const id = searchId.current;
    setSearchBusy(true);
    const t = setTimeout(async () => {
      try {
        for (let done = false; alive && !done; ) {
          const r = await client.call("search.find", { spaceId, dir, query: q, id, limit: SEARCH_LIMIT });
          if (!alive) return;
          setFound({ ...r, query: q });
          done = r.done;
        }
      } catch (e) {
        if (alive) setFound({ hits: [], total: 0, scanned: 0, done: true, truncated: false, error: errorText(e), query: q });
      }
      if (alive) setSearchBusy(false);
    }, 120);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [query, spaceId, dir, client, searchRun, inFiles]);
  // A new query starts from no selection; results arriving keep what's selected.
  useEffect(() => {
    if (!query.trim()) return;
    setSel(new Set());
    setCursor(null);
  }, [query]);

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
      if (isGoing(e.path)) return;
      if (e.kind === "dir") goTo(e.path);
      else if (!ev?.metaKey && !ev?.ctrlKey && !ev?.altKey && PREVIEWED.has(classifyByExt(e.path))) openPreview(e);
      else openEditor(e.path, ev);
    },
    [goTo, openEditor, openPreview],
  );
  const run = (e: FsEntry) => {
    const cmd = runCommandFor(e.path);
    if (cmd) void openTerminalRunning(client, cmd, spaceId);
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
  const markDownload = useCallback((paths: string[], pct: number | null) => {
    setDownloading((m) => {
      if (paths.every((p) => m.get(p) === pct)) return m;
      const n = new Map(m);
      for (const p of paths) n.set(p, pct);
      return n;
    });
  }, []);
  const unmarkDownload = useCallback((paths: string[]) => {
    setDownloading((m) => {
      const n = new Map(m);
      for (const p of paths) n.delete(p);
      return n;
    });
  }, []);
  /** An archive's pieces, each kept as a Blob at once so the page never holds the whole thing. */
  const readArchive = async (a: { id: string; size: number }, paths: string[]): Promise<Blob[]> => {
    const parts: Blob[] = [];
    for (let off = 0; off < a.size; ) {
      const r = await client.call("fs.archiveRange", { spaceId: spaceId!, id: a.id, offset: off, length: READ_CHUNK });
      const bytes = fromBase64(r.dataBase64);
      if (!bytes.length) break;
      parts.push(new Blob([bytes]));
      off += bytes.length;
      markDownload(paths, percent(off, a.size));
    }
    return parts;
  };
  /** Save a finished read. A long read outlives the click that asked for it, and the browser drops a download with no
   *  recent click behind it (silently, here): then the file is held ready and one more click saves it. */
  const deliver = useCallback((blob: Blob, name: string) => {
    if (navigator.userActivation && !navigator.userActivation.isActive) setBanner({ text: tr("{name} is ready to save.", { name }), save: () => saveBlob(blob, name) });
    else saveBlob(blob, name);
  }, []);
  const download = useCallback(
    async (e: FsEntry) => {
      if (!spaceId || downloadingRef.current.has(e.path)) return;
      downloadingRef.current.add(e.path);
      markDownload([e.path], null);
      try {
        if (e.kind === "dir") {
          // Archived into a file on its machine, then read in pieces: any size of folder (one message has a limit).
          const a = await client.call("fs.archiveStart", { spaceId, path: e.path });
          try {
            const parts = await readArchive(a, [e.path]);
            // The Core names the archive after the path, which is just "." at the root.
            const name = e.path === "." ? `${rootLabel}${a.filename.endsWith(".tar.gz") ? ".tar.gz" : ".zip"}` : a.filename;
            deliver(new Blob(parts, { type: a.filename.endsWith(".zip") ? "application/zip" : "application/gzip" }), name);
          } finally {
            void client.call("fs.archiveDone", { spaceId, id: a.id }).catch(() => {});
          }
        } else {
          // An ordinary browser download from the Core's own link: a big video never passes through the page, and
          // Chromium saves it under the person's download settings (asking where, when they chose that) and lists it
          // with the other downloads. (An older Core: it copies into Downloads itself, or the page saves the bytes.)
          try {
            const l = await client.call("fs.downloadLink", { spaceId, path: e.path });
            const a = document.createElement("a");
            a.href = l.url;
            a.download = l.name;
            a.click();
            setBanner({ text: tr("Downloading {name}…", { name: l.name }), info: true });
          } catch (err) {
            if (!/unknown method|not implemented|no such method/i.test(errorText(err))) throw err;
            try {
              const r = await client.call("fs.saveToFolder", { spaceId, path: e.path, dest: "downloads" });
              setBanner({ text: tr("Saved {name} to Downloads.", { name: r.name }), info: true });
              return;
            } catch (err2) {
              if (!/unknown method|not implemented|no such method/i.test(errorText(err2))) throw err2;
            }
            const r = await fileStore(client).get(spaceId, e.path, { onProgress: (done, total) => markDownload([e.path], percent(done, total)) });
            deliver(r.blob, e.name);
          }
        }
      } catch (err) {
        setBanner({ text: `Couldn't download ${e.name}: ${errorText(err)}`, retry: () => void download(e) });
      } finally {
        downloadingRef.current.delete(e.path);
        unmarkDownload([e.path]);
      }
    },
    [client, spaceId, rootLabel, deliver],
  );

  /** Several items, one download each (folders as archives), one after the other. */
  const downloadMany = async (paths: string[]) => {
    for (const [i, p] of paths.entries()) {
      if (i > 0) await new Promise((r) => setTimeout(r, 700)); // downloads started back to back get dropped as a flood
      await download(entryFor(p));
    }
  };
  const entryFor = (p: string): FsEntry =>
    (byPathRef.current.get(p)?.entry ?? { path: p, name: p === "." ? rootLabel : baseName(p), kind: "file" }) as FsEntry;

  /** Items (files and whole folders, as they are) into one folder. The system's folder dialog is asked once (by the
   *  Core); it then writes every item there under a free name, so nothing is overwritten and nothing asks again. Where
   *  the Core can't show a dialog, the page's own folder picker is tried, and failing that each item downloads alone. */
  const downloadToFolder = async (entries: FsEntry[]) => {
    if (!spaceId || !entries.length) return;
    let dest: string | null;
    try {
      dest = (await client.call("fs.pickFolder", { title: entries.length === 1 ? tr("Save {name} to…", { name: entries[0]!.name }) : tr("Save {count} items to…", { count: entries.length }) })).path;
    } catch {
      return downloadToFolderInPage(entries);
    }
    if (!dest) return; // cancelled
    const paths = entries.map((e) => e.path);
    markDownload(paths, null);
    const saved: string[] = [];
    try {
      for (const e of entries) {
        saved.push((await client.call("fs.saveToFolder", { spaceId, path: e.path, dest })).name);
      }
      const where = baseName(dest) || dest;
      setBanner({ text: saved.length === 1 ? tr("Saved {value} to {where}.", { value: saved[0] ?? "", where: where ?? "" }) : tr("Saved {count} items to {where}.", { count: saved.length ?? "", where: where ?? "" }), info: true });
    } catch (err) {
      setBanner({
        text: `${tr("Couldn't save to {folder}: {error}", { folder: baseName(dest) || dest, error: errorText(err) })}${saved.length ? ` ${tr("({saved} of {total} saved)", { saved: saved.length, total: entries.length })}` : ""}`,
        retry: () => void downloadToFolder(entries.slice(saved.length)),
      });
    } finally {
      unmarkDownload(paths);
    }
  };

  /** Items (files and whole folders, as they are) into a folder picked on this Mac. Without a folder picker, each one
   *  downloads on its own as before. */
  const downloadToFolderInPage = async (entries: FsEntry[]) => {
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
    // A name not taken in `into` yet: "report.pdf" → "report (1).pdf" → "report (2).pdf", so nothing is overwritten.
    const exists = async (into: DirHandle, name: string): Promise<boolean> => {
      for (const probe of [() => into.getFileHandle(name), () => into.getDirectoryHandle(name)]) {
        try {
          await probe();
          return true;
        } catch {
          /* not that kind, or not there */
        }
      }
      return false;
    };
    const freeName = async (into: DirHandle, name: string): Promise<string> => {
      if (!(await exists(into, name))) return name;
      const dot = name.lastIndexOf(".");
      const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
      for (let n = 1; ; n++) {
        const candidate = `${stem} (${n})${ext}`;
        if (!(await exists(into, candidate))) return candidate;
      }
    };
    const write = async (into: DirHandle, e: FsEntry): Promise<void> => {
      if (e.kind === "dir") {
        const sub = await into.getDirectoryHandle(await freeName(into, e.path === "." ? rootLabel : e.name), { create: true });
        const kids = await client.call("fs.tree", { spaceId, dir: e.path });
        for (const k of kids) await write(sub, k);
        return;
      }
      const r = await fileStore(client).get(spaceId, e.path);
      const fh = await into.getFileHandle(await freeName(into, e.name), { create: true });
      const w = await fh.createWritable();
      await w.write(r.blob);
      await w.close();
    };
    markDownload(entries.map((e) => e.path), null);
    try {
      for (const e of entries) await write(dest, e);
    } catch (err) {
      setBanner({ text: tr("Couldn't download to {name}: {value}", { name: dest.name, value: errorText(err) }), retry: () => void downloadToFolderInPage(entries) });
    } finally {
      unmarkDownload(entries.map((e) => e.path));
    }
  };

  /** Items (files and folders) as one archive: .zip from this Mac, .tar.gz from a server over SSH. */
  const downloadArchive = async (entries: FsEntry[]) => {
    if (!spaceId || !entries.length) return;
    if (entries.length === 1 && entries[0]!.kind === "dir") return download(entries[0]!);
    const paths = entries.map((e) => e.path);
    markDownload(paths, null);
    try {
      const a = await client.call("fs.archiveStart", { spaceId, paths, name: entries.length === 1 ? entries[0]!.name : rootLabelOf(dir) });
      try {
        const parts = await readArchive(a, paths);
        deliver(new Blob(parts, { type: a.filename.endsWith(".zip") ? "application/zip" : "application/gzip" }), a.filename);
      } finally {
        void client.call("fs.archiveDone", { spaceId, id: a.id }).catch(() => {});
      }
    } catch (err) {
      setBanner({ text: tr("Couldn't make the archive: {value}", { value: errorText(err) }), retry: () => void downloadArchive(entries) });
    } finally {
      unmarkDownload(paths);
    }
  };
  /** A folder's name for an archive of things in it ("." is the Space's folder). */
  const rootLabelOf = (d: string): string => (d === "." || !d ? rootLabel : baseName(d));
  // Right-click on a preview (the Quick Look panel or the preview window).
  const showPreviewMenu = async (e: FsEntry, x: number, y: number, image: Blob | null) => {
    const items: MenuItem[] = [
      { id: "open", label: tr("Open in Editor") },
      { id: "download", label: tr("Download…") },
      ...(image ? [{ id: "copyImage", label: tr("Copy Image") } as MenuItem] : []),
      { type: "separator" },
      { id: "copyPath", label: tr("Copy Path") },
      { id: "copyRel", label: tr("Copy Relative Path") },
      ...(remote ? [] : [{ type: "separator" } as MenuItem, { id: "reveal", label: REVEAL_LABEL } as MenuItem]),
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
        if (image) void copyImageBlob(image).catch((err) => setBanner({ text: tr("Couldn't copy the image: {value}", { value: errorText(err) }) }));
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
      setBanner({ text: tr("“{name}” already exists in {folder}.", { name: baseName(to), folder: destDir === "." ? rootLabel : baseName(destDir) }) });
      return;
    }
    try {
      await client.call("fs.rename", { spaceId, from, to });
      followMove(from, to);
    } catch (e) {
      setBanner({ text: `Couldn't move ${baseName(from)}: ${errorText(e)}` });
    }
    if (searching) setSearchRun((n) => n + 1);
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
              ? tr("“{name}” already exists in {folder}.", { name: baseName(clashes[0]!), folder: dest === "." ? rootLabel : baseName(dest) })
              : tr("{count} items already exist in {folder}.", { count: clashes.length, folder: dest === "." ? rootLabel : baseName(dest) }),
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
        await client.call("fs.write", { spaceId, path, content: "", exclusive: true });
        openEditor(path);
      }
      selectOnly(path);
    } catch (e) {
      setBanner({ text: `Couldn't create ${nm}: ${errorText(e)}` });
    }
    reloadDirs([c.parent, parentOf(path)]);
  };

  // Files that are there already are not replaced: they are asked about once the rest are up.
  const uploadFiles = useCallback(
    async (items: Upload[], dest: string, replace = false) => {
      if (!spaceId || items.length === 0) return;
      setUploading({ done: 0, total: items.length });
      const failed: string[] = [];
      const clashes: Upload[] = [];
      // (The listings too: a server not yet updated replaces without being asked.)
      const listed = new Map<string, Promise<Set<string> | null>>();
      const isThere = async (path: string) => {
        const parent = parentOf(path);
        if (!listed.has(parent)) listed.set(parent, namesIn(parent).catch(() => null));
        return !!(await listed.get(parent))?.has(baseName(path));
      };
      for (const [i, item] of items.entries()) {
        const { file, rel } = item;
        const path = joinPath(dest, rel);
        try {
          if (!replace && (await isThere(path))) clashes.push(item);
          else
            await uploadOne(client.call.bind(client) as UploadCall, spaceId, path, file, (sent) =>
              setUploading({ done: i, total: items.length, sent, size: file.size }),
              replace,
            );
        } catch (e) {
          if (!replace && /already exists/.test(errorText(e))) clashes.push(item);
          else failed.push(`${file.name}: ${errorText(e)}`);
        }
        setUploading({ done: i + 1, total: items.length });
      }
      setUploading(null);
      if (failed.length) {
        setBanner({
          text: failed.length === 1 ? `Couldn't upload ${failed[0]}` : `Couldn't upload ${failed.length} files.`,
          retry: () => void uploadFiles(items, dest, replace),
        });
      }
      if (clashes.length) setSheet({ t: "replace", items: clashes, dest });
      reloadDirs([dest]);
    },
    [client, spaceId, reloadDirs, namesIn],
  );

  /** Keep both: each under a free name beside the one that is there. */
  const uploadBeside = async (items: Upload[], dest: string) => {
    const names = new Map<string, Set<string>>();
    const renamed: Upload[] = [];
    for (const { file, rel } of items) {
      const parent = parentOf(joinPath(dest, rel));
      const taken = names.get(parent) ?? new Set((await namesIn(parent)) ?? []);
      names.set(parent, taken);
      const name = duplicateName(baseName(rel), taken);
      taken.add(name);
      renamed.push({ file, rel: `${rel.slice(0, rel.length - baseName(rel).length)}${name}` });
    }
    await uploadFiles(renamed, dest);
  };

  const confirmDelete = async (list: string[]) => {
    if (!spaceId) return;
    setSheet(null);
    focusBody();
    // Land on the row after the deleted block, so the keyboard flow carries on.
    const gone = new Set(list);
    const lastAt = Math.max(...list.map((p) => paths.indexOf(p)));
    const next = paths.slice(lastAt + 1).find((p) => !gone.has(p) && !list.some((d) => isInside(p, d)));
    const targets = topLevelPaths(list);
    const touched = new Set<string>(targets.map(parentOf));
    // A big folder takes a while: its rows stay, dimmed and spinning, and the rest of the list works as usual.
    setDeleting((s) => new Set([...s, ...targets]));
    if (next) selectOnly(next);
    else clearSelection();
    const failed: { path: string; error: string }[] = [];
    for (const p of targets) {
      try {
        await client.call("fs.delete", { spaceId, path: p });
        fileStore(client).invalidate(spaceId, p);
        // Nothing under it is open or listed any more.
        const under = (d: string) => d === p || isInside(d, p);
        setExpanded((s) => new Set([...s].filter((d) => !under(d))));
        setTree((t) => Object.fromEntries(Object.entries(t).filter(([d]) => !under(d))));
        if (under(navRef.current)) goTo(parentOf(p));
      } catch (e) {
        failed.push({ path: p, error: errorText(e) });
      }
      // Listed again before the dimming ends, so a deleted row doesn't flash back.
      // (The parent even when it isn't the folder shown: its kept listing would show the row again on the way back.)
      await Promise.all([...new Set([parentOf(p), navRef.current])].map(fetchDir));
      setDeleting((s) => {
        const n = new Set(s);
        n.delete(p);
        return n;
      });
    }
    if (failed.length) {
      const f = failed[0]!;
      setBanner({
        text:
          failed.length === 1
            ? `Couldn't delete ${baseName(f.path)}: ${f.error}`
            : `Couldn't delete ${failed.length} items. ${baseName(f.path)}: ${f.error}`,
        retry: () => void confirmDelete(failed.map((x) => x.path)),
      });
    }
    if (searching) {
      const removed = targets.filter((p) => !failed.some((f) => f.path === p));
      setFound((f) => f && { ...f, hits: f.hits.filter((h) => !removed.some((d) => h.path === d || isInside(h.path, d))) });
      setSearchRun((n) => n + 1);
    }
    reloadDirs(touched);
  };
  const askDelete = (list: string[]) => {
    const wanted = list.filter((p) => !isGoing(p));
    if (wanted.length) setSheet({ t: "delete", paths: wanted });
  };

  // ── Context menus: real NSMenus through the engine ──
  const showContextMenu = async (e: FsEntry, x: number, y: number) => {
    if (isGoing(e.path)) return; // nothing to do with a thing that is on its way out
    const isFile = e.kind === "file";
    const multi = sel.size > 1 && sel.has(e.path);
    const items: MenuItem[] = [
      { id: "open", label: isFile ? tr("Open in Editor") : tr("Open") },
      ...(isFile
        ? ([
            { id: "openTab", label: tr("Open in New Tab") },
            { id: "openSplit", label: tr("Open in Split") },
          ] as MenuItem[])
        : []),
      ...(isFile && runCommandFor(e.path) ? [{ id: "run", label: tr("Run") } as MenuItem] : []),
      ...(!isFile
        ? ([
            { id: "newFile", label: tr("New File Inside") },
            { id: "newFolder", label: tr("New Folder Inside") },
          ] as MenuItem[])
        : []),
      ...(spaceId && repoState.root && !multi && (gitMap.has(e.path) || !isFile)
        ? [{ id: "git", label: isFile ? tr("Show Changes") : tr("Open in Source Control") } as MenuItem]
        : []),
      { type: "separator" },
      { id: "rename", label: tr("Rename"), enabled: !multi },
      { id: "duplicate", label: tr("Duplicate"), enabled: !multi },
      { id: "move", label: multi ? tr("Move {size} Items…", { size: sel.size }) : tr("Move…") },
      ...(remote ? [] : [{ id: "reveal", label: REVEAL_LABEL } as MenuItem]),
      ...(isFile && !multi
        ? [{ id: "download", label: tr("Download…") } as MenuItem]
        : [
            { id: "downloadTo", label: multi ? tr("Download {size} Items to Folder…", { size: sel.size }) : tr("Download to Folder…") } as MenuItem,
            { id: "downloadZip", label: multi ? tr("Download {size} Items as Archive", { size: sel.size }) : tr("Download as Archive") } as MenuItem,
          ]),
      ...(isFile && !multi ? [{ id: "preview", label: tr("Quick Look") } as MenuItem] : []),
      { type: "separator" },
      { id: "copyPath", label: multi ? tr("Copy {size} Paths", { size: sel.size }) : tr("Copy Path") },
      { id: "copyRel", label: multi ? tr("Copy {size} Relative Paths", { size: sel.size }) : tr("Copy Relative Path") },
      { type: "separator" },
      { id: "delete", label: multi ? tr("Delete {size} Items", { size: sel.size }) : tr("Delete") },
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
        else openSourceControl(spaceId, e.path === "." ? repoState.repo : absolutePath(e.path, rootPath));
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
      { id: "newFile", label: tr("New File") },
      { id: "newFolder", label: tr("New Folder") },
      { id: "upload", label: tr("Upload Files…") },
      { type: "separator" },
      { id: "goTo", label: tr("Go to Folder…") },
      { id: "refresh", label: tr("Refresh") },
      ...(repoState.root ? [{ id: "git", label: tr("Open in Source Control") } as MenuItem] : []),
      ...(remote ? [] : [{ id: "reveal", label: REVEAL_LABEL } as MenuItem]),
      { id: "downloadTo", label: tr("Download to Folder…") },
      { id: "download", label: tr("Download as Archive") },
      { type: "separator" },
      { id: "copyPath", label: tr("Copy Path") },
      { id: "copyRel", label: tr("Copy Relative Path") },
    ];
    switch (await nativeMenu(items, x, y)) {
      case "goTo":
        setGoingTo(true);
        break;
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
      { id: "copyPath", label: tr("Copy Path") },
      { id: "copyRel", label: tr("Copy Relative Path") },
      { type: "separator" },
      { id: "goTo", label: tr("Go to Folder…") },
      ...(remote ? [] : [{ type: "separator" } as MenuItem, { id: "reveal", label: REVEAL_LABEL } as MenuItem]),
    ];
    const picked = await nativeMenu(items, x, y);
    if (picked === "goTo") setGoingTo(true);
    else if (picked === "copyPath") copyPaths([absolutePath(p, rootPath)]);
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
    if (ev.shiftKey && ev.key.toLowerCase() === "g") {
      ev.preventDefault();
      setGoingTo(true);
    } else if (ev.key.toLowerCase() === "f") {
      // ⌘F searches names, ⇧⌘F inside files.
      ev.preventDefault();
      setInFiles(ev.shiftKey);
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
          .catch((e) => setBanner({ text: tr("Couldn't read what was dropped: {value}", { value: errorText(e) }) }));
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
            <div className="mln-empty__title">{tr("No folder here")}</div>
            <div className="mln-empty__hint">{tr("This Space isn't linked to a project folder. Link one in the Space settings to browse its files.")}</div>
          </div>
        )}
      </div>
    );
  }

  // ── Row rendering ──
  const gitCell = (e: FsEntry) => {
    if (ignored.has(e.path)) return null;
    if (e.kind === "dir") return gitDirs.has(e.path) ? <span className="fx-gitdot" title={tr("Contains changes")} /> : null;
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
            placeholder={creating.kind === "dir" ? tr("Folder name") : tr("File name")}
            onCommit={(v) => void commitCreate(v)}
            onCancel={() => {
              setCreating(null);
              focusBody();
            }}
          />
        </div>
      </div>
    );

  const busyTitle = (p: string) => (downloading.get(p) != null ? tr("Downloading {value}%", { value: downloading.get(p) ?? "" }) : tr("Downloading"));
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
    // Where a result is, from the folder searched.
    const inside = parentOf(e.path);
    const parent = !searching || inside === dir ? "." : dir !== "." && inside.startsWith(`${dir}/`) ? inside.slice(dir.length + 1) : inside;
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
          ignored.has(e.path) || isGoing(e.path) ? "is-dim" : "",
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
                aria-label={isOpen(e.path) ? tr("Collapse") : tr("Expand")}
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
          {isGoing(e.path) ? (
            <span className="fx-spin" title={tr("Deleting")} />
          ) : downloading.has(e.path) ? (
            <span className="fx-spin" title={busyTitle(e.path)} />
          ) : (
            <FileTypeIcon entry={e} />
          )}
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
        <div className="fx-c fx-c-mod" title={e.mtime ? new Date(e.mtime).toLocaleString(locale()) : undefined}>
          {formatModified(e.mtime)}
        </div>
        <div className="fx-c fx-c-size">
          {downloading.get(e.path) != null ? `${downloading.get(e.path)}%` : isDir ? "" : formatBytes(e.size)}
        </div>
        <div className="fx-c fx-c-act">
          <button
            className="fx-act fx-act-wide"
            tabIndex={-1}
            title={isDir ? tr("Open folder") : tr("Open in Editor")}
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
            title={remote ? (isDir ? tr("Download as archive") : tr("Download")) : REVEAL_LABEL}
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
            title={tr("More")}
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
          ignored.has(e.path) || isGoing(e.path) ? "is-dim" : "",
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
          {isGoing(e.path) || downloading.has(e.path) ? (
            <span className="fx-thumb">
              <span className="fx-spin" title={isGoing(e.path) ? tr("Deleting") : busyTitle(e.path)} />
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
        title={tr("Sort by {value}", { value: SORT_LABELS[key].toLowerCase() })}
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
      <div className="mln-empty__title">{tr("This folder is empty")}</div>
      <div className="mln-empty__hint">{tr("Create a file here, or drag files in from {FILE_MANAGER} to upload them.", { FILE_MANAGER })}</div>
      <button className="mln-btn" onClick={() => beginCreate("file")}>
        <Ico name="newFile" />{tr("New File")}</button>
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
      <style>{FILES_UI_CSS + FILES_CSS + PREVIEW_CSS + CONTENT_CSS}</style>

      <div className="mln-bar fx-bar">
        <span className="fx-nav">
          <button className="mln-icon-btn" title={tr("Back")} disabled={!canGoBack(nav)} onClick={goBack}>
            <Ico name="back" />
          </button>
          <button className="mln-icon-btn" title={tr("Forward")} disabled={!canGoForward(nav)} onClick={goForward}>
            <Ico name="forward" />
          </button>
          <button className="mln-icon-btn" title={tr("Up one level")} disabled={dir === "." ? !aboveRoot(rootPath) : parentOf(dir) === dir} onClick={goUp}>
            <Ico name="up" />
          </button>
        </span>
        {goingTo ? (
          <GoToField
            from={absolutePath(dir, rootPath)}
            go={goToTyped}
            onClose={(refocus) => {
              setGoingTo(false);
              if (refocus) focusBody();
            }}
          />
        ) : (
          <PathBar
            crumbs={crumbs}
            onSelect={(c) => (c.path === dir && !searching ? setGoingTo(true) : goTo(c.path))}
            onEdit={() => setGoingTo(true)}
            dropProps={(c) => dropHandlers(c.path)}
            dropTarget={drop?.dir === dir ? null : drop?.dir}
            onMenu={(c, ev) => void showCrumbMenu(c.path, ev.clientX, ev.clientY)}
          />
        )}
        <label className={`fx-search ${inFiles ? "is-content" : ""}`}>
          {searchBusy ? <span className="fx-spin" /> : <Ico name="search" size={15} />}
          <input
            ref={searchRef}
            value={query}
            placeholder={inFiles ? tr("Search inside files") : tr("Search {value}", { value: crumbs[crumbs.length - 1]?.label ?? tr("files") })}
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                if (inFiles && !query) setInFiles(false);
                setQuery("");
                if (!inFiles) focusBody();
              } else if (inFiles) {
                if (contentRef.current?.key(e)) e.preventDefault();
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
              title={tr("Clear search")}
              onClick={(e) => {
                e.preventDefault();
                setQuery("");
                searchRef.current?.focus();
              }}
            >
              <Ico name="close" size={13} />
            </button>
          )}
          <button
            className={`fx-infiles ${inFiles ? "is-on" : ""}`}
            title={tr("Search inside files (⇧⌘F)")}
            aria-pressed={inFiles}
            onClick={(e) => {
              e.preventDefault();
              setInFiles((v) => !v);
              searchRef.current?.focus();
            }}
          >{tr("In files")}</button>
        </label>
        <div className="mln-segmented" role="group" aria-label={tr("View")}>
          <button
            className={prefs.view === "list" ? "is-on" : ""}
            title={tr("List view")}
            aria-pressed={prefs.view === "list"}
            onClick={() => updatePrefs({ view: "list" })}
          >
            <Ico name="list" size={15} />
          </button>
          <button
            className={prefs.view === "grid" ? "is-on" : ""}
            title={tr("Grid view")}
            aria-pressed={prefs.view === "grid"}
            onClick={() => updatePrefs({ view: "grid" })}
          >
            <Ico name="grid" size={15} />
          </button>
        </div>
        <button
          className={`mln-icon-btn ${sortAnchor ? "is-open" : ""}`}
          title={tr("Sort: {value}", { value: SORT_LABELS[prefs.sort.key] })}
          aria-haspopup="menu"
          onClick={(e) => setSortAnchor(sortAnchor ? null : e.currentTarget)}
        >
          <Ico name="sort" />
        </button>
        <button
          className={`mln-icon-btn ${prefs.quickLook ? "is-open" : ""}`}
          title={tr("Quick Look (Space)")}
          aria-pressed={prefs.quickLook}
          onClick={() => updatePrefs({ quickLook: !prefs.quickLook })}
        >
          <Ico name="panel" />
        </button>
        {remote && (
          <button className="mln-icon-btn" title={tr("Refresh")} onClick={reloadVisible}>
            <Ico name="refresh" />
          </button>
        )}
        <button
          className={`mln-icon-btn ${plusAnchor ? "is-open" : ""}`}
          title={tr("New")}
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
        <Popover anchor={sortAnchor} align="end" label={tr("Sort")} onClose={() => setSortAnchor(null)}>
          <div className="mln-pop__label">{tr("Sort by")}</div>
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
            label={tr("Ascending")}
            checked={prefs.sort.dir === "asc"}
            onSelect={() => {
              updatePrefs({ sort: { ...prefs.sort, dir: "asc" } });
              setSortAnchor(null);
            }}
          />
          <PopItem
            label={tr("Descending")}
            checked={prefs.sort.dir === "desc"}
            onSelect={() => {
              updatePrefs({ sort: { ...prefs.sort, dir: "desc" } });
              setSortAnchor(null);
            }}
          />
        </Popover>
      )}
      {plusAnchor && (
        <Popover anchor={plusAnchor} align="end" label={tr("New")} onClose={() => setPlusAnchor(null)}>
          <PopItem
            icon={<Ico name="newFile" />}
            label={tr("New File")}
            onSelect={() => {
              setPlusAnchor(null);
              beginCreate("file");
            }}
          />
          <PopItem
            icon={<Ico name="newFolder" />}
            label={tr("New Folder")}
            onSelect={() => {
              setPlusAnchor(null);
              beginCreate("dir");
            }}
          />
          <div className="fx-pop-sep" />
          <PopItem
            icon={<Ico name="upload" />}
            label={tr("Upload Files…")}
            onSelect={() => {
              setPlusAnchor(null);
              pickUpload(dir);
            }}
          />
        </Popover>
      )}

      {banner && (
        <Banner
          tone={banner.save || banner.info ? "info" : "danger"}
          icon={banner.save || banner.info ? "download" : "error"}
          actions={
            banner.save ? (
              <button
                className="fx-banner-btn"
                onClick={() => {
                  const save = banner.save;
                  setBanner(null);
                  save?.();
                }}
              >{tr("Save")}</button>
            ) : (
              banner.retry && (
              <button
                className="fx-banner-btn"
                onClick={() => {
                  const retry = banner.retry;
                  setBanner(null);
                  retry?.();
                }}
              >{tr("Retry")}</button>
              )
            )
          }
          onDismiss={() => setBanner(null)}
        >
          <span title={banner.text}>{banner.text}</span>
        </Banner>
      )}

      {inFiles && spaceId && (
        <ContentSearch
          ref={contentRef}
          spaceId={spaceId}
          dir={dir}
          folderName={crumbs[crumbs.length - 1]?.label ?? "this folder"}
          query={query}
          onOpen={(path, line, ev) => openToolPage(toolURL("editor", { spaceId, path, line }), ev)}
        />
      )}
      {/* Kept while searching inside files: the folder's selection, open folders and scroll stay as they were. */}
      <div className="fx-split" hidden={inFiles}>
        <div className="fx-main" {...dropHandlers(dir)}>
          <div
            ref={bodyRef}
            className={`fx-body mln-scroll ${kbd ? "is-kbd" : ""}`}
            tabIndex={0}
            role="tree"
            aria-multiselectable="true"
            aria-label={tr("Files")}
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
                {!found || (found.hits.length === 0 && !found.done) ? (
                  <>
                    {found && <div className="fx-count">{tr("Searching… {value} items so far", { value: found.scanned.toLocaleString(locale()) })}</div>}
                    <SkeletonRows />
                  </>
                ) : found.hits.length === 0 ? (
                  <div className="mln-empty">
                    <div className="mln-empty__icon">
                      <Ico name={found.error ? "error" : "search"} size={22} />
                    </div>
                    <div className="mln-empty__title">{found.error ? tr("Couldn't search") : tr("Nothing matches “{query}”", { query: found.query })}</div>
                    <div className="mln-empty__hint">{found.error ?? tr("Check the spelling, or search for part of the name.")}</div>
                    <button className="mln-btn mln-btn--primary" onClick={() => setInFiles(true)}>{tr("Search inside files")}</button>
                    <button className="mln-btn" onClick={() => setQuery("")}>{tr("Clear search")}</button>
                  </div>
                ) : (
                  <>
                    <div className="fx-count">{searchSummary(found)}</div>
                    <div className="fx-rows">{rows.map(renderRow)}</div>
                  </>
                )}
              </div>
            ) : rootError && !loadedHere ? (
              <div className="mln-empty">
                <div className="mln-empty__icon">
                  <Ico name="error" size={22} />
                </div>
                <div className="mln-empty__title">{tr("Couldn't open this folder")}</div>
                <div className="mln-empty__hint">{rootError}</div>
                {folderSuggest && folderSuggest.length > 0 && (
                  <div className="fx-suggest">
                    <div className="fx-suggest__title">{tr("Did you mean")}</div>
                    {folderSuggest.map((p) => (
                      <button key={p} className="fx-suggest__row" title={p} onClick={() => goTo(p)}>
                        <Ico name="folder" size={15} />
                        <span className="fx-suggest__name">{baseName(p)}</span>
                        <span className="fx-suggest__dir">{p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : rootLabel}</span>
                      </button>
                    ))}
                  </div>
                )}
                <button className="mln-btn" onClick={() => void fetchDir(dir)}>{tr("Try again")}</button>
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
                      placeholder={creating.kind === "dir" ? tr("Folder name") : tr("File name")}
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
                  {sortHeader("name", tr("Name"))}
                  {sortHeader("git", "Git", "is-center")}
                  {sortHeader("modified", tr("Date Modified"))}
                  {sortHeader("size", tr("Size"), "is-right")}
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
                {drop.external ? tr("Drop to upload to") : tr("Move to")} {dropLabel(drop.dir)}
              </span>
            </div>
          )}
          {deleting.size > 0 && !uploading && (
            <div className="mln-toast" role="status">
              <span className="fx-spin" />{tr("Deleting {what}…", { what: deleting.size === 1 ? `“${baseName([...deleting][0]!)}”` : tn(deleting.size, "{count} item", "{count} items") })}
            </div>
          )}
          {uploading && (
            <div className="mln-toast">
              <span className="fx-spin" />{tr("Uploading {index} of {total}", { index: Math.min(uploading.done + 1, uploading.total), total: uploading.total })}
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
            downloadPercent={qlEntry ? downloading.get(qlEntry.path) : undefined}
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
            downloadPercent={downloading.get(previewAt.files[previewAt.index]?.path ?? "")}
            onContextMenu={(e, x, y, img) => void showPreviewMenu(e, x, y, img)}
          />
        )}
      </div>

      {sheet?.t === "delete" && (
        <ConfirmSheet
          title={
            sheet.paths.length === 1 ? tr("Delete “{value}”?", { value: baseName(sheet.paths[0]!) }) : tr("Delete {count} items?", { count: sheet.paths.length })
          }
          detail={tr("This permanently removes them from disk, and can't be undone.")}
          confirmLabel={tr("Delete")}
          danger
          onConfirm={() => void confirmDelete(sheet.paths)}
          onCancel={() => {
            setSheet(null);
            focusBody();
          }}
        />
      )}
      {sheet?.t === "replace" && (
        <ConfirmSheet
          title={
            sheet.items.length === 1 ? tr("“{value}” already exists.", { value: baseName(sheet.items[0]!.rel) }) : tr("{count} files already exist.", { count: sheet.items.length })
          }
          detail={tr("Replacing can't be undone.")}
          confirmLabel={tr("Replace")}
          danger
          other={{
            label: tr("Keep Both"),
            run: () => {
              setSheet(null);
              focusBody();
              void uploadBeside(sheet.items, sheet.dest);
            },
          }}
          cancelLabel={tr("Skip")}
          onConfirm={() => {
            setSheet(null);
            focusBody();
            void uploadFiles(sheet.items, sheet.dest, true);
          }}
          onCancel={() => {
            setSheet(null);
            focusBody();
          }}
        />
      )}
      {sheet?.t === "move" && (
        <PromptSheet
          title={tr("Move “{value}”", { value: baseName(sheet.path) })}
          detail={tr("New path, relative to the project root.")}
          initial={sheet.path}
          confirmLabel={tr("Move")}
          validate={(v) => (cleanRelPath(v) === "." ? tr("A path is required.") : nameProblem(cleanRelPath(v), true))}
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
          title={tr("Move {count} items", { count: sheet.paths.length })}
          detail={tr("Destination folder, relative to the project root.")}
          initial={dir === "." ? "" : dir}
          confirmLabel={tr("Move")}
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
