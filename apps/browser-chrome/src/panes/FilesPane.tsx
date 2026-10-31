/**
 * Files pane — a full file explorer over the Space folder (PLAN.md §9.3), local OR remote (everything
 * goes through the Core's remote-aware fs.*). Breadcrumb navigation, list/grid views, RECURSIVE fuzzy
 * search (ripgrep/find — VS Code "Go to File" style), right-click context menu (open · run · rename ·
 * duplicate · move · delete), drag-and-drop upload, and inline (rename-mode) file/folder creation.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type MouseEvent as ReactMouseEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import type { IDockviewPanelProps } from "dockview";
import { useClient, useCoreEvent } from "@melon/client";
import type { FsEntry, GitFileState, GitStatus, SpaceId } from "@melon/types";
import { paneParams } from "./util.js";
import { toolURL } from "../toolUrl.js";
import { nativeMenu, type MenuItem } from "../nativeMenu.js";

// Git status → single-letter badge (VS Code's explorer decorations, PLAN.md §9.3). The class drives
// the color (see CSS); ignored files are dimmed instead of badged.
const GIT_BADGE: Partial<Record<GitFileState, string>> = {
  modified: "M",
  added: "A",
  deleted: "D",
  renamed: "R",
  untracked: "U",
  conflicted: "!",
  staged: "M",
};

const sh = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
function runCommandFor(name: string): string | null {
  const ext = name.split(".").pop()?.toLowerCase();
  switch (ext) {
    case "sh":
    case "bash":
      return `bash ${sh(name)}`;
    case "js":
    case "mjs":
    case "cjs":
      return `node ${sh(name)}`;
    case "ts":
      return `npx -y tsx ${sh(name)}`;
    case "py":
      return `python3 ${sh(name)}`;
    case "rb":
      return `ruby ${sh(name)}`;
    case "go":
      return `go run ${sh(name)}`;
    case "php":
      return `php ${sh(name)}`;
    default:
      return null;
  }
}

const IMG = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "heic", "bmp", "ico"]);
function iconKind(e: { name: string; kind: string }): string {
  if (e.kind === "dir") return "dir";
  const ext = e.name.split(".").pop()?.toLowerCase() ?? "";
  if (IMG.has(ext)) return "img";
  if (["ts", "tsx", "js", "jsx", "py", "rs", "go", "c", "cpp", "h", "mm", "java", "rb", "php", "swift"].includes(ext))
    return "code";
  if (["md", "txt", "rtf"].includes(ext)) return "doc";
  if (["json", "yaml", "yml", "toml", "xml", "lock"].includes(ext)) return "data";
  if (["mp4", "mov", "webm", "mp3", "wav"].includes(ext)) return "media";
  if (["zip", "tar", "gz", "tgz"].includes(ext)) return "arch";
  return "file";
}
const PATHS: Record<string, string> = {
  dir: '<path d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  file: '<path d="M6 3h8l4 4v14H6z" fill="none" stroke="currentColor" stroke-width="1.6"/>',
  code: '<path d="M9 8l-4 4 4 4M15 8l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  doc: '<path d="M6 3h8l4 4v14H6z" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8 12h8M8 16h6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>',
  data: '<path d="M9 5c-2 0-2 3-2 4s0 2-2 2c2 0 2 1 2 2s0 4 2 4M15 5c2 0 2 3 2 4s0 2 2 2c-2 0-2 1-2 2s0 4-2 4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>',
  img: '<rect x="4" y="5" width="16" height="14" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="9" cy="10" r="1.5" fill="currentColor"/><path d="M5 17l4-4 3 3 3-3 4 4" fill="none" stroke="currentColor" stroke-width="1.5"/>',
  media:
    '<rect x="4" y="5" width="16" height="14" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M10 9l5 3-5 3z" fill="currentColor"/>',
  arch: '<rect x="5" y="4" width="14" height="16" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M12 4v3M12 9v2M12 13v2" stroke="currentColor" stroke-width="1.4"/>',
};
function FileIcon({ kind }: { kind: string }): ReactNode {
  return (
    <span
      className={`fx-icon ${kind}`}
      dangerouslySetInnerHTML={{
        __html: `<svg viewBox="0 0 24 24" width="100%" height="100%">${PATHS[kind] ?? PATHS.file}</svg>`,
      }}
    />
  );
}
// Toolbar glyphs (no emojis).
const T: Record<string, string> = {
  up: '<path d="M12 19V6M6 11l6-6 6 6"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01" stroke-width="1.8"/>',
  grid: '<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><rect x="14" y="14" width="6" height="6" rx="1"/>',
  newfile: '<path d="M7 3h7l4 4v14H7z"/><path d="M12 11v6M9 14h6" stroke-linecap="round"/>',
  newfolder:
    '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M12 11v5M9.5 13.5h5" stroke-linecap="round"/>',
  upload: '<path d="M12 16V4M7 9l5-5 5 5M5 20h14" stroke-linecap="round"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-3-6.7M21 4v5h-5" stroke-linecap="round"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3" stroke-linecap="round"/>',
};
function Tool({ g, on }: { g: string; on?: boolean }): ReactNode {
  return (
    <span
      className={`fx-tico ${on ? "on" : ""}`}
      dangerouslySetInnerHTML={{
        __html: `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round">${T[g] ?? ""}</svg>`,
      }}
    />
  );
}

function readBase64(file: File): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(",")[1] ?? "");
    r.onerror = () => rej(new Error("read"));
    r.readAsDataURL(file);
  });
}

// Grid thumbnails for images (lazy, cached, size-capped). Falls back to the icon for non-images / big files.
const THUMB_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "svg"]);
const thumbCache = new Map<string, string>();
function Thumb({ spaceId, e }: { spaceId?: SpaceId; e: FsEntry }): ReactNode {
  const client = useClient();
  const ext = e.name.split(".").pop()?.toLowerCase() ?? "";
  const isImg = e.kind === "file" && THUMB_EXT.has(ext) && (e.size ?? 0) < 3_000_000;
  const key = spaceId ? `${spaceId}:${e.path}` : e.path;
  const [url, setUrl] = useState<string | null>(() => thumbCache.get(key) ?? null);
  useEffect(() => {
    if (!isImg || !spaceId || url) return;
    let alive = true;
    client
      .call("fs.readBase64", { spaceId, path: e.path })
      .then((r) => {
        const mime =
          ext === "svg" ? "image/svg+xml" : ext === "ico" ? "image/x-icon" : `image/${ext === "jpg" ? "jpeg" : ext}`;
        const u = `data:${mime};base64,${r.dataBase64}`;
        thumbCache.set(key, u);
        if (alive) setUrl(u);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [isImg, spaceId, e.path, url, client, ext, key]);
  if (isImg && url)
    return (
      <span className="fx-thumb">
        <img src={url} alt="" loading="lazy" />
      </span>
    );
  return <FileIcon kind={iconKind(e)} />;
}

// Inline rename field: auto-focuses and selects the BASENAME (not the extension), like VS Code/Finder;
// ⌘A selects all; Enter commits, Escape cancels. Stops propagation so the explorer's handlers don't fire.
function RenameInput({
  name,
  onCommit,
  onCancel,
}: {
  name: string;
  onCommit: (v: string) => void;
  onCancel: () => void;
}): ReactNode {
  const [val, setVal] = useState(name);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    const dot = name.lastIndexOf(".");
    el.setSelectionRange(0, dot > 0 ? dot : name.length);
  }, [name]);
  return (
    <input
      ref={ref}
      className="fx-rename"
      value={val}
      spellCheck={false}
      autoComplete="off"
      onChange={(ev) => setVal(ev.target.value)}
      onClick={(ev) => ev.stopPropagation()}
      onDoubleClick={(ev) => ev.stopPropagation()}
      onBlur={() => onCommit(val)}
      onKeyDown={(ev) => {
        ev.stopPropagation();
        if (ev.key === "Enter") {
          ev.preventDefault();
          onCommit(val);
        } else if (ev.key === "Escape") {
          ev.preventDefault();
          onCancel();
        } else if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "a") {
          ev.preventDefault();
          ev.currentTarget.select();
        }
      }}
    />
  );
}

export function FilesPane(props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { spaceId, dir: initialDir } = paneParams(props);
  const [dir, setDir] = useState(initialDir || ".");
  // Multi-selection (VS Code/Finder): `sel` = the selected paths, `cursor` = the keyboard-focused row,
  // `anchor` = the shift-range pivot.
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [cursor, setCursor] = useState<string | null>(null);
  const anchorRef = useRef<string | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [entries, setEntries] = useState<FsEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<"list" | "grid">("list");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<string[] | null>(null); // recursive search hits (null = browse)
  const [searchBusy, setSearchBusy] = useState(false); // a debounced search is in flight
  const [renaming, setRenaming] = useState<string | null>(null);
  const [creating, setCreating] = useState<null | "file" | "dir">(null);
  const [draftName, setDraftName] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [git, setGit] = useState<GitStatus | null>(null);
  const [ignored, setIgnored] = useState<Set<string>>(new Set());
  const [remote, setRemote] = useState(false); // SSH-backed space → Download instead of Reveal in Finder
  const [downloading, setDownloading] = useState<Set<string>>(new Set()); // paths with a download in flight
  useEffect(() => {
    if (!spaceId) return;
    client
      .call("spaces.get", { id: spaceId })
      .then((s) => setRemote(!!s?.folder?.ssh))
      .catch(() => {});
  }, [client, spaceId]);
  const fileInput = useRef<HTMLInputElement>(null);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const join = (d: string, name: string) => (d === "." ? name : `${d}/${name}`);
  const crumbs = dir === "." ? [] : dir.split("/");

  // ── Git-aware decorations (PLAN.md §9.3): repo-wide status (paths are repo-root-relative = Space-root
  // relative since the folder IS the repo), refreshed live; works local + remote via the Core's git layer.
  useEffect(() => {
    if (!spaceId) return setGit(null);
    client
      .call("git.status", { spaceId })
      .then(setGit)
      .catch(() => setGit(null));
  }, [spaceId, client]);
  useCoreEvent("git.changed", (p) => {
    if (p.spaceId === spaceId) setGit(p.status);
  });

  // Ignored files for the *current* directory only — lazy + batched (one `git check-ignore`), like VS Code.
  useEffect(() => {
    if (!spaceId || entries.length === 0) return setIgnored(new Set());
    client
      .call("git.ignored", { spaceId, paths: entries.map((e) => e.path) })
      .then((ig) => setIgnored(new Set(ig)))
      .catch(() => setIgnored(new Set()));
  }, [entries, spaceId, client]);

  // path → effective state (prefer the working-tree change, else the staged one).
  const gitMap = useMemo(() => {
    const m = new Map<string, GitFileState>();
    for (const f of git?.files ?? []) {
      const st = f.worktree !== "clean" ? f.worktree : f.index;
      if (st !== "clean") m.set(f.path, st);
    }
    return m;
  }, [git]);
  const changedPaths = useMemo(() => (git?.files ?? []).map((f) => f.path), [git]);
  // A folder "propagates" if any changed file lives under it (VS Code's FileDecoration.propagate).
  const deco = useCallback(
    (e: { path: string; kind: string }): { badge?: string; cls: string; dim: boolean } => {
      const dim = ignored.has(e.path);
      if (e.kind === "dir") {
        const has = changedPaths.some((p) => p.startsWith(e.path + "/"));
        return { cls: has ? "git-folder" : "", dim };
      }
      const st = gitMap.get(e.path);
      if (!st) return { cls: "", dim };
      return { badge: GIT_BADGE[st], cls: `git-${st}`, dim };
    },
    [gitMap, changedPaths, ignored],
  );

  const load = useCallback(
    (d: string) => {
      if (!spaceId) return;
      setLoading(true);
      setDir(d);
      setEntries([]);
      setCreating(null);
      setSel(new Set());
      setCursor(null);
      anchorRef.current = null;
      client
        .call("fs.tree", { spaceId, dir: d })
        .then((t) => {
          setEntries(t);
          setError(null);
        })
        .catch((e) => setError(String(e)))
        .finally(() => setLoading(false));
    },
    [client, spaceId],
  );

  useEffect(() => {
    load(initialDir || ".");
  }, [load, initialDir]);
  useCoreEvent("fs.changed", (p) => {
    if (p.spaceId !== spaceId || results !== null) return;
    const ed = (p.event as { path?: string }).path ?? "";
    const parent = ed.includes("/") ? ed.slice(0, ed.lastIndexOf("/")) : ".";
    if (parent === dir) load(dir);
  });

  // Recursive fuzzy search (VS Code "Go to File"): debounced ripgrep/find via the Core.
  useEffect(() => {
    if (searchTimer.current) clearTimeout(searchTimer.current);
    const q = query.trim();
    if (!q || !spaceId) {
      setResults(null);
      setSearchBusy(false);
      return;
    }
    setSearchBusy(true);
    searchTimer.current = setTimeout(() => {
      client
        .call("search.files", { spaceId, query: q, limit: 200 })
        .then((r) => setResults(r as string[]))
        .catch(() => setResults([]))
        .finally(() => setSearchBusy(false));
    }, 170);
  }, [query, spaceId, client]);

  const openEditor = (path: string) => window.open(toolURL("editor", spaceId ? { spaceId, path } : { path }), "_blank");
  const run = (e: FsEntry) => {
    const cmd = runCommandFor(e.name);
    if (cmd) window.open(toolURL("terminal", spaceId ? { spaceId, command: cmd } : { command: cmd }), "_blank");
  };
  const activate = (e: FsEntry) => {
    if (e.kind === "dir") load(e.path);
    else openEditor(e.path);
  };

  const mutate = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      setError(String(e));
    }
    load(dir);
  };
  const del = (e: FsEntry) => {
    if (window.confirm(`Delete “${e.name}”?${e.kind === "dir" ? " This folder and its contents." : ""}`))
      void mutate(() => client.call("fs.delete", { spaceId: spaceId!, path: e.path }));
  };
  const duplicate = (e: FsEntry) => {
    const dot = e.name.lastIndexOf(".");
    const copy = dot > 0 ? `${e.name.slice(0, dot)} copy${e.name.slice(dot)}` : `${e.name} copy`;
    void mutate(() => client.call("fs.copy", { spaceId: spaceId!, from: e.path, to: join(dir, copy) }));
  };
  const move = (e: FsEntry) => {
    const to = window.prompt(`Move “${e.name}” to (path relative to root):`, e.path);
    if (to && to !== e.path) void mutate(() => client.call("fs.rename", { spaceId: spaceId!, from: e.path, to }));
  };
  const reveal = (e: FsEntry) => {
    void client.call("fs.reveal", { spaceId: spaceId!, path: e.path });
  };
  // Save base64 bytes to the user's machine via a transient blob URL + click.
  const saveBase64 = (dataBase64: string, name: string) => {
    const bytes = Uint8Array.from(atob(dataBase64), (c) => c.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes]));
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  };
  // Download a file OR a whole folder to the user's local machine (works for both local AND remote SSH
  // spaces — the Core reads/archives the bytes, the browser saves them). Folders come back as an archive
  // (.zip local / .tar.gz remote) with the right filename from the Core.
  const download = async (e: FsEntry) => {
    // Archiving a folder (remote: tar|base64 over SSH) can take a while; show a per-row spinner so it's
    // clearly working rather than appearing frozen.
    setDownloading((s) => new Set(s).add(e.path));
    try {
      if (e.kind === "dir") {
        const r = await client.call("fs.archiveBase64", { spaceId: spaceId!, path: e.path });
        saveBase64(r.dataBase64, r.filename);
      } else {
        const r = await client.call("fs.readBase64", { spaceId: spaceId!, path: e.path });
        saveBase64(r.dataBase64, e.name);
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setDownloading((s) => {
        const n = new Set(s);
        n.delete(e.path);
        return n;
      });
    }
  };
  // Drag-to-move WITHIN the explorer: move `fromPath` into `destDir`. Guards against moving onto itself or
  // into its own subtree.
  const moveInto = (fromPath: string, destDir: string) => {
    const base = fromPath.split("/").pop()!;
    const to = destDir === "." || destDir === "" ? base : join(destDir, base);
    if (to === fromPath || to.startsWith(fromPath + "/")) return;
    void mutate(() => client.call("fs.rename", { spaceId: spaceId!, from: fromPath, to }));
  };

  // Right-click → a NATIVE macOS context menu (the engine shows it; we run the picked action). Shared
  // helper, so every web tool gets real NSMenus instead of fake HTML menus. Reveal-in-Finder only makes
  // sense for LOCAL spaces; a remote (SSH) space offers Download instead.
  const showContextMenu = async (e: FsEntry, x: number, y: number) => {
    const isFile = e.kind === "file";
    const multi = sel.size > 1 && sel.has(e.path);
    const items: MenuItem[] = [
      { id: "open", label: isFile ? "Open in Editor" : "Open" },
      ...(isFile && runCommandFor(e.name) ? [{ id: "run", label: "Run" } as MenuItem] : []),
      { id: "rename", label: "Rename" },
      { id: "duplicate", label: "Duplicate" },
      { id: "move", label: "Move…" },
      ...(remote
        ? [{ id: "download", label: isFile ? "Download…" : "Download as Archive…" } as MenuItem]
        : [{ id: "reveal", label: "Reveal in Finder" } as MenuItem]),
      { type: "separator" },
      { id: "delete", label: multi ? `Delete ${sel.size} items` : "Delete" },
    ];
    switch (await nativeMenu(items, x, y)) {
      case "open":
        activate(e);
        break;
      case "run":
        run(e);
        break;
      case "rename":
        startRename(e);
        break;
      case "duplicate":
        duplicate(e);
        break;
      case "move":
        move(e);
        break;
      case "download":
        void download(e);
        break;
      case "reveal":
        reveal(e);
        break;
      case "delete":
        if (multi) deleteSelection();
        else del(e);
        break;
    }
  };
  const startRename = (e: FsEntry) => {
    setRenaming(e.path);
  };
  const commitRename = (e: FsEntry, raw: string) => {
    const nm = raw.trim();
    setRenaming(null);
    if (nm && nm !== e.name)
      void mutate(() => client.call("fs.rename", { spaceId: spaceId!, from: e.path, to: join(dir, nm) }));
  };

  // Inline (rename-mode) create — a draft row with a focused input; Enter commits, Escape cancels.
  const beginCreate = (kind: "file" | "dir") => {
    setCreating(kind);
    setDraftName("");
  };
  const commitCreate = async () => {
    const nm = draftName.trim();
    const kind = creating;
    setCreating(null);
    if (!nm || !spaceId || !kind) return;
    const path = join(dir, nm);
    try {
      if (kind === "dir") await client.call("fs.mkdir", { spaceId, path });
      else {
        await client.call("fs.write", { spaceId, path, content: "" });
        openEditor(path);
      }
    } catch (e) {
      setError(String(e));
    }
    load(dir);
  };

  const upload = async (files: FileList | File[]) => {
    for (const file of Array.from(files)) {
      try {
        await client.call("fs.upload", {
          spaceId: spaceId!,
          path: join(dir, file.name),
          dataBase64: await readBase64(file),
        });
      } catch (e) {
        setError(String(e));
      }
    }
    load(dir);
  };

  const sorted = useMemo(
    () => [...entries].sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1)),
    [entries],
  );

  // ── Selection: one-click selects; Cmd-click toggles; Shift-click extends a range (VS Code/Finder) ──
  const onRowClick = (e: FsEntry, ev: ReactMouseEvent) => {
    setCursor(e.path);
    if (ev.metaKey || ev.ctrlKey) {
      setSel((s) => {
        const n = new Set(s);
        if (n.has(e.path)) n.delete(e.path);
        else n.add(e.path);
        return n;
      });
      anchorRef.current = e.path;
    } else if (ev.shiftKey && anchorRef.current) {
      const paths = sorted.map((x) => x.path);
      const a = paths.indexOf(anchorRef.current),
        b = paths.indexOf(e.path);
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a < b ? [a, b] : [b, a];
        setSel(new Set(paths.slice(lo, hi + 1)));
      }
    } else {
      setSel(new Set([e.path]));
      anchorRef.current = e.path;
    }
  };

  /// Delete the whole selection (one or many), with a single confirm.
  const deleteSelection = (override?: string[]) => {
    const paths = override ?? [...sel];
    if (paths.length === 0 || !spaceId) return;
    const label = paths.length === 1 ? `“${paths[0]!.split("/").pop()}”` : `${paths.length} items`;
    if (!window.confirm(`Delete ${label}?`)) return;
    void (async () => {
      for (const p of paths) {
        try {
          await client.call("fs.delete", { spaceId, path: p });
        } catch (e) {
          setError(String(e));
        }
      }
      load(dir);
    })();
  };

  // ── Keyboard navigation: ↑/↓ move, Enter opens, ⌫ up a dir, ⌘A select-all, Delete, F2 rename, Esc ──
  const onBodyKeyDown = (ev: ReactKeyboardEvent) => {
    if (renaming || creating || searching) return; // an inline input / the search box owns keys
    const paths = sorted.map((x) => x.path);
    const idx = cursor ? paths.indexOf(cursor) : -1;
    const focusAt = (i: number) => {
      const p = paths[Math.max(0, Math.min(paths.length - 1, i))];
      if (!p) return;
      setCursor(p);
      if (ev.shiftKey && anchorRef.current) {
        const a = paths.indexOf(anchorRef.current),
          b = paths.indexOf(p);
        const [lo, hi] = a < b ? [a, b] : [b, a];
        setSel(new Set(paths.slice(lo, hi + 1)));
      } else {
        setSel(new Set([p]));
        anchorRef.current = p;
      }
      bodyRef.current?.querySelector(`[data-path="${window.CSS.escape(p)}"]`)?.scrollIntoView({ block: "nearest" });
    };
    switch (ev.key) {
      case "ArrowDown":
        ev.preventDefault();
        focusAt(idx < 0 ? 0 : idx + 1);
        break;
      case "ArrowUp":
        ev.preventDefault();
        focusAt(idx < 0 ? 0 : idx - 1);
        break;
      case "Enter": {
        ev.preventDefault();
        const e = sorted.find((x) => x.path === cursor);
        if (e) activate(e);
        break;
      }
      case "Backspace":
        if (!ev.metaKey && dir !== ".") {
          ev.preventDefault();
          const p = crumbs.slice(0, -1);
          load(p.length ? p.join("/") : ".");
        }
        break;
      case "Delete":
        ev.preventDefault();
        deleteSelection();
        break;
      case "F2": {
        ev.preventDefault();
        const e = sorted.find((x) => x.path === cursor);
        if (e) startRename(e);
        break;
      }
      case "Escape":
        setSel(new Set());
        setCursor(null);
        break;
      case "a":
        if (ev.metaKey || ev.ctrlKey) {
          ev.preventDefault();
          setSel(new Set(paths));
        }
        break;
    }
  };

  if (!spaceId)
    return (
      <div className="pane">
        <div className="muted" style={{ padding: 12 }}>
          This Space has no project directory.
        </div>
      </div>
    );
  // Search mode is active whenever there's a query — so the spinner shows during the first (debounced) run.
  const searching = query.trim().length > 0;

  return (
    <div
      className={`fx ${dragOver ? "drag" : ""}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        const from = e.dataTransfer.getData("application/x-melon-path");
        if (from) {
          moveInto(from, dir);
          return;
        } // internal drag → move to the current folder
        if (e.dataTransfer.files.length) void upload(e.dataTransfer.files); // external files → upload
      }}
    >
      <style>{CSS}</style>
      <div className="fx-bar">
        <button
          className="fx-ico"
          title="Up"
          disabled={dir === "." || searching}
          onClick={() => {
            const p = crumbs.slice(0, -1);
            load(p.length ? p.join("/") : ".");
          }}
        >
          <Tool g="up" />
        </button>
        <div className="fx-crumbs">
          <button onClick={() => load(".")}>Project</button>
          {crumbs.map((c, i) => (
            <span key={i}>
              <span className="fx-sep">/</span>
              <button onClick={() => load(crumbs.slice(0, i + 1).join("/"))}>{c}</button>
            </span>
          ))}
        </div>
        <span style={{ flex: 1 }} />
        <div className="fx-searchbox">
          <Tool g="search" />
          <input
            className="fx-search"
            placeholder="Search files…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button className="fx-clear" onClick={() => setQuery("")}>
              ×
            </button>
          )}
        </div>
        <div className="fx-seg">
          <button className={view === "list" ? "on" : ""} title="List" onClick={() => setView("list")}>
            <Tool g="list" />
          </button>
          <button className={view === "grid" ? "on" : ""} title="Grid" onClick={() => setView("grid")}>
            <Tool g="grid" />
          </button>
        </div>
        <button className="fx-ico" title="New file" disabled={searching} onClick={() => beginCreate("file")}>
          <Tool g="newfile" />
        </button>
        <button className="fx-ico" title="New folder" disabled={searching} onClick={() => beginCreate("dir")}>
          <Tool g="newfolder" />
        </button>
        <button className="fx-ico" title="Upload files" disabled={searching} onClick={() => fileInput.current?.click()}>
          <Tool g="upload" />
        </button>
        <button className="fx-ico" title="Refresh" onClick={() => load(dir)}>
          <Tool g="refresh" />
        </button>
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files) void upload(e.target.files);
            e.currentTarget.value = "";
          }}
        />
      </div>

      {error && <div className="fx-err">{error}</div>}

      <div ref={bodyRef} className={`fx-body mln-scroll ${view}`} tabIndex={0} onKeyDown={onBodyKeyDown}>
        {searching ? (
          searchBusy && !results ? (
            <div className="fx-empty">
              <span className="fx-spin" /> Searching…
            </div>
          ) : !results || results.length === 0 ? (
            <div className="fx-empty">No files match “{query}”</div>
          ) : (
            results.map((p) => {
              const d = deco({ path: p, kind: "file" });
              return (
                <div
                  key={p}
                  className={`fx-row ${view} ${d.cls} ${d.dim ? "git-dim" : ""}`}
                  onClick={() => openEditor(p)}
                  title={p}
                  onContextMenu={(ev) => {
                    ev.preventDefault();
                    void showContextMenu(
                      { path: p, name: p.split("/").pop() || p, kind: "file" },
                      ev.clientX,
                      ev.clientY,
                    );
                  }}
                >
                  <FileIcon kind={iconKind({ name: p, kind: "file" })} />
                  <span className="fx-name">{p.split("/").pop()}</span>
                  {d.badge && <span className="fx-badge">{d.badge}</span>}
                  <span className="fx-resultdir">{p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ""}</span>
                </div>
              );
            })
          )
        ) : (
          <>
            {creating && (
              <div className={`fx-row ${view} creating`}>
                <FileIcon kind={creating === "dir" ? "dir" : "file"} />
                <input
                  className="fx-rename"
                  autoFocus
                  value={draftName}
                  placeholder={creating === "dir" ? "Folder name" : "File name"}
                  onChange={(e) => setDraftName(e.target.value)}
                  onBlur={() => void commitCreate()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void commitCreate();
                    if (e.key === "Escape") setCreating(null);
                  }}
                />
              </div>
            )}
            {loading ? (
              <div className="fx-empty">
                <span className="fx-spin" /> Loading…
              </div>
            ) : sorted.length === 0 && !creating ? (
              <div className="fx-empty">Empty folder — drag files here to upload</div>
            ) : (
              sorted.map((e) => {
                const d = deco(e);
                return (
                  <div
                    key={e.path}
                    data-path={e.path}
                    className={`fx-row ${view} ${d.cls} ${d.dim ? "git-dim" : ""} ${sel.has(e.path) ? "sel" : ""} ${cursor === e.path ? "cursor" : ""}`}
                    draggable
                    onDragStart={(ev) => {
                      ev.dataTransfer.setData("application/x-melon-path", e.path);
                      ev.dataTransfer.effectAllowed = "move";
                    }}
                    onDragOver={
                      e.kind === "dir"
                        ? (ev) => {
                            if (ev.dataTransfer.types.includes("application/x-melon-path")) {
                              ev.preventDefault();
                              ev.dataTransfer.dropEffect = "move";
                            }
                          }
                        : undefined
                    }
                    onDrop={
                      e.kind === "dir"
                        ? (ev) => {
                            const from = ev.dataTransfer.getData("application/x-melon-path");
                            if (from) {
                              ev.preventDefault();
                              ev.stopPropagation();
                              moveInto(from, e.path);
                            }
                          }
                        : undefined
                    }
                    onDoubleClick={() => activate(e)}
                    onClick={(ev) => onRowClick(e, ev)}
                    onContextMenu={(ev) => {
                      ev.preventDefault();
                      if (!sel.has(e.path)) {
                        setSel(new Set([e.path]));
                        setCursor(e.path);
                        anchorRef.current = e.path;
                      }
                      void showContextMenu(e, ev.clientX, ev.clientY);
                    }}
                    title={e.name}
                  >
                    {downloading.has(e.path) ? (
                      <span className="fx-spin" title="Downloading…" />
                    ) : view === "grid" ? (
                      <Thumb spaceId={spaceId} e={e} />
                    ) : (
                      <FileIcon kind={iconKind(e)} />
                    )}
                    {renaming === e.path ? (
                      <RenameInput
                        name={e.name}
                        onCommit={(v) => commitRename(e, v)}
                        onCancel={() => setRenaming(null)}
                      />
                    ) : (
                      <span className="fx-name">{e.name}</span>
                    )}
                    {d.badge && <span className="fx-badge">{d.badge}</span>}
                  </div>
                );
              })
            )}
          </>
        )}
      </div>

      {dragOver && <div className="fx-droplay">Drop to upload to {dir === "." ? "the project root" : dir}</div>}
    </div>
  );
}

const CSS = `
.fx{position:absolute;inset:0;display:flex;flex-direction:column;background:var(--bg,#191a1d);color:var(--text,#e6e7ea);font-size:13px}
.fx.drag{outline:2px dashed #4f8ff7;outline-offset:-6px}
.fx-bar{display:flex;align-items:center;gap:6px;padding:8px 10px;border-bottom:1px solid var(--border-subtle,#26272b)}
.fx-ico{display:inline-flex;align-items:center;justify-content:center;width:28px;height:26px;border:1px solid var(--border,#34353a);background:var(--bg-raised,#202126);color:var(--text-muted,#b3b4b9);border-radius:7px;cursor:pointer}
.fx-ico:hover:not(:disabled){border-color:#4f8ff7;color:var(--text)}
.fx-ico:disabled{opacity:.35;cursor:default}
.fx-tico{display:inline-flex;color:inherit}.fx-tico.on{color:#cfe3ff}
.fx-crumbs{display:flex;align-items:center;gap:1px;overflow:hidden}
.fx-crumbs button{border:0;background:transparent;color:var(--text-muted,#b3b4b9);font:inherit;font-size:12.5px;padding:2px 5px;border-radius:5px;cursor:pointer;white-space:nowrap}
.fx-crumbs button:hover{background:var(--bg-raised,#202126);color:var(--text)}
.fx-sep{color:var(--text-faint,#6c6c75)}
.fx-searchbox{display:flex;align-items:center;gap:6px;background:var(--bg-raised,#202126);border:1px solid var(--border,#34353a);border-radius:8px;padding:0 8px;color:var(--text-faint,#8a8b90)}
.fx-searchbox:focus-within{border-color:#4f8ff7}
.fx-search{width:150px;background:transparent;border:0;color:var(--text);font:inherit;font-size:12.5px;padding:5px 0;outline:none}
.fx-clear{border:0;background:transparent;color:var(--text-faint,#8a8b90);cursor:pointer;font-size:14px;line-height:1}
.fx-seg{display:inline-flex;border:1px solid var(--border,#34353a);border-radius:7px;overflow:hidden}
.fx-seg button{display:inline-flex;align-items:center;border:0;background:transparent;color:var(--text-muted,#9a9b9f);padding:4px 8px;cursor:pointer}
.fx-seg button.on{background:#3a6fb5;color:#fff}
.fx-err{padding:6px 12px;font-size:12px;color:#ff8a8a;background:rgba(255,80,80,.08)}
.fx-body{flex:1;overflow:auto;padding:6px}
.fx-body.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(96px,1fr));gap:6px;align-content:start}
.fx-empty{display:flex;align-items:center;justify-content:center;gap:8px;height:120px;color:var(--text-faint,#8a8b90);font-size:12.5px;grid-column:1/-1}
.fx-spin{width:15px;height:15px;border-radius:50%;border:2px solid rgba(255,255,255,.18);border-top-color:rgba(255,255,255,.85);animation:fx-spin .7s linear infinite}
@keyframes fx-spin{to{transform:rotate(360deg)}}
.fx-row{display:flex;align-items:center;gap:9px;padding:6px 8px;border-radius:8px;cursor:default;user-select:none}
.fx-row.list:hover,.fx-row.grid:hover{background:var(--bg-raised,#202126)}
.fx-row.grid{flex-direction:column;gap:6px;text-align:center;padding:12px 6px}
.fx-row.creating{background:#1e2430}
.fx-icon{width:18px;height:18px;flex:0 0 auto;color:#9aa0a6}
.fx-row.grid .fx-icon{width:40px;height:40px}
.fx-icon.dir{color:#7fb0ff}.fx-icon.dir svg path{fill:#7fb0ff}
.fx-icon.code{color:#9b8cff}.fx-icon.img{color:#5ec9a7}.fx-icon.media{color:#ff9f6b}.fx-icon.data{color:#e0c060}.fx-icon.doc{color:#bcd}
.fx-name{font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fx-resultdir{margin-left:auto;font-size:11px;color:var(--text-faint,#73747a);font-family:var(--font-mono,monospace);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:45%}
.fx-row.grid .fx-name{font-size:12px;max-width:100%;word-break:break-word;white-space:normal;line-height:1.2;max-height:2.4em;overflow:hidden}
.fx-rename{flex:1;background:#15161a;border:1px solid #4f8ff7;border-radius:5px;color:var(--text);font:inherit;font-size:13px;padding:2px 5px;outline:none}
.fx-menu{position:fixed;z-index:50;min-width:160px;background:var(--bg-raised,#202126);border:1px solid var(--border,#34353a);border-radius:10px;box-shadow:0 14px 34px rgba(0,0,0,.5);padding:5px}
.fx-menu button{display:block;width:100%;text-align:left;border:0;background:transparent;color:var(--text);font:inherit;font-size:12.5px;padding:7px 9px;border-radius:6px;cursor:pointer}
.fx-menu button:hover{background:#2f5b97;color:#fff}
.fx-menu button.danger{color:#ff8a8a}.fx-menu button.danger:hover{background:#7a2020;color:#fff}
.fx-menu-sep{height:1px;background:var(--border,#34353a);margin:4px 2px}
.fx-droplay{position:absolute;inset:8px;border-radius:12px;background:rgba(79,143,247,.12);display:flex;align-items:center;justify-content:center;font-size:14px;font-weight:600;color:#bcd6ff;pointer-events:none}
/* Git decorations (VS Code's gitDecoration palette): the name is tinted, a letter badge sits at the right. */
.fx-badge{margin-left:auto;font-family:var(--font-mono,monospace);font-size:11px;font-weight:700;width:14px;text-align:center;flex:0 0 auto}
.fx-row.list .fx-resultdir{margin-left:8px}
.fx-row.git-modified .fx-name,.fx-row.git-modified .fx-badge,.fx-row.git-staged .fx-name,.fx-row.git-staged .fx-badge{color:#e2c08d}
.fx-row.git-added .fx-name,.fx-row.git-added .fx-badge,.fx-row.git-untracked .fx-name,.fx-row.git-untracked .fx-badge{color:#73c991}
.fx-row.git-deleted .fx-name,.fx-row.git-deleted .fx-badge{color:#c74e39}
.fx-row.git-renamed .fx-name,.fx-row.git-renamed .fx-badge{color:#6cb6ff}
.fx-row.git-conflicted .fx-name,.fx-row.git-conflicted .fx-badge{color:#e4676b}
.fx-row.git-folder .fx-name{color:#c9a978}
.fx-row.git-dim{opacity:.5}
/* selection (one click) vs open (double click); cursor = keyboard focus */
.fx-body:focus{outline:none}
.fx-row.sel{background:#26323f}
.fx-row.list.sel,.fx-row.grid.sel{background:#26323f;box-shadow:inset 0 0 0 1px #3a6fb5}
.fx-row.cursor{box-shadow:inset 0 0 0 1px #4f8ff7}
.fx-row.sel.cursor{box-shadow:inset 0 0 0 1px #6ca8ff}
/* grid image thumbnails */
.fx-thumb{width:46px;height:46px;flex:0 0 auto;display:flex;align-items:center;justify-content:center;border-radius:7px;overflow:hidden;background:var(--bg-sunken,#15161a);border:1px solid var(--border-subtle,#26272b)}
.fx-thumb img{max-width:100%;max-height:100%;object-fit:contain}
/* rename field sizing per view (grid was oversized + unusable) */
.fx-row.grid .fx-rename{flex:0 0 auto;width:92%;max-width:100%;text-align:center;font-size:11px;padding:2px 4px}
`;
