/**
 * Editor tool, the flagship editing surface. The native shell owns the title bar (icon, name, zoom,
 * Save), so this pane has only a slim breadcrumb on top and a status footer below the editing surface.
 *
 * It routes by file kind: images / PDF / audio / video / unknown-binary open in a read-only PREVIEW (Monaco never
 * sees binary bytes); markdown and SVG are text and gain Edit · Split · Preview; everything else is Monaco. Monaco
 * stays mounted across those views, so undo history, the cursor and the LSP session survive a toggle.
 *
 * On a preview (video, image, PDF, binary…) there is nothing to write back, so Save downloads a copy to this computer.
 *
 * Save is driven from the native title bar: we expose window.__melonSave and window.__melonDirty (the confirm-on-close
 * path and the peek window read them), and the tab title carries the "• " dirty prefix. ⌘S also works inside Monaco.
 */
import "../monaco-setup.js";
import Editor, { type OnMount, type Monaco } from "@monaco-editor/react";
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import type { IDockviewPanelProps } from "dockview";
import type { editor as MonacoEditor } from "monaco-editor";
import type { FsEntry, GitFileDiff } from "@melon/types";
import { useClient, useCoreEvent } from "@melon/client";
import { languageForPath, languageForContent, paneParams } from "./util.js";
import { attachLsp, type LspState } from "./lspClient.js";
import {
  classifyByExt,
  FileLoadProgress,
  imageMimeFromBase64,
  looksBinary,
  MediaPreview,
  mimeForExt,
  MEDIA_KINDS,
  PREVIEW_CSS,
  PREVIEWABLE_TEXT,
  PREVIEW_FIRST,
  TextPreview,
  type FileKind,
  type LoadProgress,
} from "./filePreview.js";
import { printPreview } from "./printPreview.js";
import { keepInUrl, openToolPage, toolURL, type OpenModifiers } from "../toolUrl.js";
import { EDITOR_CSS } from "./editorCss.js";
import { MarkdownSync } from "./mdSync.js";
import { changedBeneath, editorCrumbs, isNotFound, isPermission, selectionSummary, splitBom } from "./editorModel.js";
import { EditorStatus } from "./editorStatus.js";
import { applyMelonTheme, MELON_THEME, watchMelonTheme } from "./editorTheme.js";
import { FILES_UI_CSS } from "./filesCss.js";
import { FileTypeIcon, Ico } from "./filesIcons.js";
import { absolutePath, baseName, copyPaths, sameNameSuggestions, errorText, formatBytes, fsStat, gitLabel, parentOf, READ_CHUNK, readFileBlob, relativePath, saveBlob, sortEntries, toSpacePath, type Crumb } from "./filesModel.js";
import { nativeMenu } from "../nativeMenu.js";
import { openSourceControl, pathInRepo, useRepoStatus } from "./gitShared.js";
import { diffStats } from "./gitModel.js";
import { Banner, PathBar, PopItem, Popover } from "./filesUi.js";

type View = "code" | "preview" | "split";
const VIEWS: { id: View; label: string; icon: string }[] = [
  { id: "code", label: "Edit", icon: "edit" },
  { id: "split", label: "Split", icon: "split" },
  { id: "preview", label: "Preview", icon: "eye" },
];
type Status = "loading" | "ready" | "missing" | "error";
type Disk = { t: "changed"; content: string; bom: string; lossy: boolean } | { t: "deleted" } | null;

const DISK_CHECK_MS = 3000; // don't stat on every focus flicker
const SKELETON_WIDTHS = [34, 58, 46, 72, 28, 64, 52, 38, 66, 44, 24, 56];
const MINIMAP_KEY = "melon.editor.minimap";

function readMinimapPref(): boolean {
  try {
    return localStorage.getItem(MINIMAP_KEY) === "1";
  } catch {
    return false;
  }
}

function Skeleton(): ReactNode {
  return (
    <div className="ed-skel" aria-busy="true">
      {SKELETON_WIDTHS.map((w, i) => (
        <span key={i} className="mln-skeleton" style={{ width: `${w}%` }} />
      ))}
    </div>
  );
}

export function EditorPane(props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { spaceId, path, line } = paneParams(props);
  const filename = path ? baseName(path) : "Editor";

  // ── Document ──
  const [status, setStatus] = useState<Status>(path && spaceId ? "loading" : "ready");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [kind, setKind] = useState<FileKind>(() => (path ? classifyByExt(path) : "text"));
  const [media, setMedia] = useState<{ mime: string; blob: Blob; size?: number } | null>(null);
  /** A large file being read in pieces (FileLoadProgress). */
  const [loadProgress, setLoadProgress] = useState<LoadProgress | null>(null);
  const [value, setValue] = useState("");
  const [dirty, setDirty] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [disk, setDisk] = useState<Disk>(null);
  const diskRef = useRef(disk);
  diskRef.current = disk;
  /** The file isn't UTF-8: shown, never saved (the text read from it has lost some of it). */
  const [lossy, setLossy] = useState(false);
  const locked = readOnly || lossy;
  const bomRef = useRef(""); // the file's byte order mark, put back on save
  const [loadNonce, setLoadNonce] = useState(0);
  const valueRef = useRef(value);
  valueRef.current = value;
  const savedRef = useRef(""); // what we believe is on disk
  const writingRef = useRef<string | null>(null); // a save in flight, so its own watcher event isn't "external"
  const ignoredDiskRef = useRef<string | null>(null); // the disk version the user chose to keep their edits over
  const mtimeRef = useRef<number | undefined>(undefined);

  // ── View ──
  const isMedia = MEDIA_KINDS.includes(kind);
  const previewable = PREVIEWABLE_TEXT.includes(kind);
  // An explicit line target means "show me the code", so a Markdown link to a line opens in Edit.
  const [view, setView] = useState<View>(() =>
    path && PREVIEW_FIRST.includes(classifyByExt(path)) && !line ? "preview" : "code",
  );
  const previewText = useDeferredValue(value);
  const [minimap, setMinimap] = useState(readMinimapPref);
  const [lang, setLang] = useState(() => (path ? languageForPath(path) : "plaintext"));

  // ── Space ──
  const [rootLabel, setRootLabel] = useState("Project");
  const [rootPath, setRootPath] = useState<string | null>(null);
  const [remote, setRemote] = useState(false);
  // ── Git: this file's state in its repository (the Space folder's, a nested one, or one outside it) ──
  const repoState = useRepoStatus(spaceId, path ?? undefined, rootPath);
  const gitState = path ? repoState.states.get(toSpacePath(path, rootPath)) : undefined;
  const [gitCounts, setGitCounts] = useState<{ add: number; del: number } | null>(null);
  const gitSig = repoState.status ? JSON.stringify(repoState.status.files.find((f) => repoState.root && path && f.path === pathInRepo(path, repoState.root, rootPath)) ?? null) : "";
  useEffect(() => {
    if (!spaceId || !path || !repoState.root || !gitState || gitState === "untracked") return setGitCounts(null);
    let alive = true;
    (client as unknown as { call(m: string, p: unknown): Promise<GitFileDiff[]> })
      .call("git.diffDetail", { spaceId, ...(repoState.repo ? { repo: repoState.repo } : {}), path: pathInRepo(path, repoState.root, rootPath) })
      .then((files) => {
        if (!alive) return;
        const s = files.reduce((a, f) => { const d = diffStats(f); return { add: a.add + d.add, del: a.del + d.del }; }, { add: 0, del: 0 });
        setGitCounts(s);
      })
      .catch(() => alive && setGitCounts(null));
    return () => {
      alive = false;
    };
  }, [client, spaceId, path, repoState.root, repoState.repo, gitState, gitSig, rootPath]);

  // ── Monaco ──
  const editorRef = useRef<MonacoEditor.IStandaloneCodeEditor | null>(null);
  const monacoRef = useRef<Monaco | null>(null);
  const [editorGen, setEditorGen] = useState(0); // bumps per Monaco mount; the LSP attaches to that instance
  const [cursor, setCursor] = useState({ line: 1, col: 1 });
  // The line the cursor is on stays in the tab's URL: a restart reopens the file there.
  const cursorMoved = useRef(false);
  useEffect(() => {
    if (!path) return;
    if (!cursorMoved.current) {
      // The first position is the one the file opened at, not a move.
      cursorMoved.current = true;
      return;
    }
    const t = setTimeout(() => keepInUrl({ line: cursor.line > 1 ? cursor.line : null }), 600);
    return () => clearTimeout(t);
  }, [cursor.line, path]);
  const [selection, setSelection] = useState("");
  const [indent, setIndent] = useState({ insertSpaces: true, tabSize: 2 });
  const [eol, setEol] = useState<"LF" | "CRLF">("LF");
  const [problems, setProblems] = useState({ errors: 0, warnings: 0 });
  const [lsp, setLsp] = useState<LspState | null>(null);

  // ── Folder peek: browsing a folder's contents from the breadcrumb, without switching to Files ──
  const [peek, setPeek] = useState<{ dir: string; anchor: HTMLElement } | null>(null);
  const [peekItems, setPeekItems] = useState<FsEntry[] | null>(null);

  useEffect(() => {
    if (!spaceId) return;
    client
      .call("spaces.get", { id: spaceId })
      .then((s) => {
        const isRemote = !!(s?.folder?.ssh || s?.folder?.environmentId);
        setRemote(isRemote);
        const base = s?.folder?.path ? baseName(s.folder.path) : "";
        setRootLabel(base && base !== "~" && base !== "/" ? base : "Home");
        setRootPath(s?.folder?.path ?? null);
        // The Core starts a Space's file watcher on its first listing; an editor opened on its own needs that too.
        if (!isRemote && path) void client.call("fs.tree", { spaceId, dir: parentOf(path) }).catch(() => {});
      })
      .catch(() => {});
  }, [client, spaceId, path]);

  // ── Load: media kinds fetch bytes; text kinds read UTF-8, falling back to a preview if the bytes turn out to be
  // binary (an extension-less image named "1", say).
  useEffect(() => {
    if (!spaceId || !path) return;
    let alive = true;
    setStatus("loading");
    setLoadProgress(null);
    setLoadError(null);
    setDisk(null);
    setSaveError(null);
    const ext = classifyByExt(path);
    setKind(ext);
    setLang(languageForPath(path));
    const fail = (e: unknown) => {
      if (!alive) return;
      const msg = errorText(e);
      setLoadError(msg);
      setStatus(isNotFound(msg) ? "missing" : "error");
    };
    // Read in pieces (any size; a Space on a server can't send a big file in one message). A binary file is read
    // whole only if its start says it's an image or a PDF; otherwise its start is all the card needs.
    const asMedia = async (k: FileKind) => {
      const stop = { get aborted() { return !alive; } };
      const startedAt = Date.now();
      const onProgress = (done: number, total: number) => alive && setLoadProgress({ done, total, startedAt });
      const first = await readFileBlob(client, spaceId, path, { limit: k === "binary" ? READ_CHUNK : undefined, signal: stop, onProgress });
      if (!alive) return;
      const sniffed = imageMimeFromBase64(first.head);
      const shown: FileKind = k === "binary" && sniffed ? (sniffed === "application/pdf" ? "pdf" : "image") : k;
      const whole = shown !== "binary" && first.blob.size < first.size
        ? await readFileBlob(client, spaceId, path, { signal: stop, onProgress })
        : first;
      if (!alive) return;
      setKind(shown);
      setMedia({ mime: sniffed ?? mimeForExt(path), blob: whole.blob, size: whole.size });
      setStatus("ready");
    };
    if (MEDIA_KINDS.includes(ext)) {
      asMedia(ext).catch(fail);
    } else {
      client
        .call("fs.read", { spaceId, path })
        .then((res) => {
          if (!alive) return;
          if (looksBinary(res.content)) return asMedia("binary");
          setMedia(null);
          const { text, bom } = splitBom(res.content);
          bomRef.current = bom;
          setLossy(!!res.lossy);
          setValue(text);
          savedRef.current = text;
          ignoredDiskRef.current = null;
          setDirty(false);
          // No language from the filename (extension-less / unknown): sniff the content (shebang, markers).
          if (languageForPath(path) === "plaintext") {
            const sniffed = languageForContent(text);
            if (sniffed) setLang(sniffed);
          }
          setStatus("ready");
          return fsStat(client, spaceId, path).then((st) => {
            if (!alive || !st) return;
            mtimeRef.current = st.mtime;
            setReadOnly(st.writable === false);
          });
        })
        .catch(fail);
    }
    return () => {
      alive = false;
    };
  }, [client, spaceId, path, loadNonce]);

  // ── Save ──
  // A preview's Save: a copy in this computer's Downloads (or wherever the browser is set to put them). What is
  // already on screen is saved as it is; otherwise (a binary card, a file still loading) the Core streams it.
  const [copyNote, setCopyNote] = useState<{ text: string; again?: () => void } | null>(null);
  const copying = useRef(false);
  const saveCopy = useCallback(async () => {
    if (!spaceId || !path || copying.current) return;
    copying.current = true;
    setSaveError(null);
    try {
      let deliver: () => void;
      if (media && media.blob.size >= (media.size ?? media.blob.size)) {
        deliver = () => saveBlob(media.blob, filename);
      } else {
        const link = await client.call("fs.downloadLink", { spaceId, path });
        deliver = () => {
          const a = document.createElement("a");
          a.href = link.url;
          a.download = link.name;
          a.click();
        };
      }
      const started = () => {
        deliver();
        setCopyNote({ text: `Downloading ${filename}…` });
      };
      // The browser silently drops a download with no recent click or key press behind it: ask for one.
      if (navigator.userActivation && !navigator.userActivation.isActive) setCopyNote({ text: `${filename} is ready to save.`, again: started });
      else started();
    } catch (e) {
      setSaveError(errorText(e));
    } finally {
      copying.current = false;
    }
  }, [client, spaceId, path, media, filename]);
  useEffect(() => {
    if (!copyNote || copyNote.again) return;
    const t = setTimeout(() => setCopyNote(null), 4000);
    return () => clearTimeout(t);
  }, [copyNote]);

  const save = useCallback(async () => {
    if (MEDIA_KINDS.includes(kind)) return saveCopy();
    if (!spaceId || !path || locked) return;
    const content = valueRef.current;
    writingRef.current = content;
    try {
      // Changed on disk since it was read (an agent, another editor; an SSH Space has no watcher to say so): ask first.
      const before = await fsStat(client, spaceId, path);
      if (before?.exists && (before.mtime !== mtimeRef.current || diskRef.current?.t === "changed")) {
        const res = await client.call("fs.read", { spaceId, path });
        const there = splitBom(res.content);
        if (changedBeneath(there.text, savedRef.current, content, ignoredDiskRef.current)) {
          setDisk({ t: "changed", content: there.text, bom: there.bom, lossy: !!res.lossy });
          return;
        }
      }
      await client.call("fs.write", { spaceId, path, content: bomRef.current + content });
      savedRef.current = content;
      ignoredDiskRef.current = null;
      setSaveError(null);
      setDisk(null);
      setDirty(valueRef.current !== content); // typing during a slow remote save stays dirty
      const st = await fsStat(client, spaceId, path);
      if (st) mtimeRef.current = st.mtime;
    } catch (e) {
      const msg = errorText(e);
      setSaveError(isPermission(msg) ? "You don't have permission to write to this file." : msg);
    } finally {
      if (writingRef.current === content) writingRef.current = null;
    }
  }, [client, spaceId, path, kind, locked, saveCopy]);
  const saveRef = useRef(save);
  saveRef.current = save;

  // ⌘S / Ctrl+S outside Monaco (which handles its own): a preview, or the rendered view of a document. Windows and
  // Linux have no Save button in the title bar, so this is how a preview is saved there.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || e.shiftKey || e.altKey || !(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "s") return;
      e.preventDefault();
      void saveRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Reflect saved/dirty in the (native) tab + window title, and expose the save hook + dirty flag the native title
  // bar reads (Save button: window.__melonSave; close-confirm: window.__melonDirty).
  useEffect(() => {
    document.title = (dirty ? "• " : "") + filename;
    const w = window as unknown as { __melonDirty?: boolean; __melonSave?: () => void };
    w.__melonDirty = dirty;
    w.__melonSave = () => void saveRef.current();
    return () => {
      delete (window as unknown as { __melonSave?: () => void }).__melonSave;
    };
  }, [dirty, filename]);

  useEffect(() => {
    const h = (e: BeforeUnloadEvent) => {
      if (dirty) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [dirty]);

  // ── External changes. Local Spaces get a watcher event; remote ones (and anything the watcher skips, like
  // dist/) are caught when the tab regains focus. A clean buffer just follows the disk; a dirty one asks.
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const statusRef = useRef(status);
  statusRef.current = status;
  const checking = useRef(false);
  const recheck = useRef(false);
  const checkAgain = useRef<(force: boolean) => Promise<void>>(async () => {});
  const lastCheck = useRef(0);
  const checkDisk = useCallback(
    async (force: boolean) => {
      if (!spaceId || !path || statusRef.current !== "ready" || MEDIA_KINDS.includes(kind)) return;
      // A change reported while a check is running is looked at again after it.
      if (checking.current) {
        if (force) recheck.current = true;
        return;
      }
      if (!force && Date.now() - lastCheck.current < DISK_CHECK_MS) return;
      checking.current = true;
      lastCheck.current = Date.now();
      try {
        const st = await fsStat(client, spaceId, path);
        if (st && !st.exists) {
          setDisk({ t: "deleted" });
          return;
        }
        if (st?.writable !== undefined) setReadOnly(st.writable === false);
        if (st?.mtime !== undefined && st.mtime === mtimeRef.current) {
          setDisk((d) => (d?.t === "deleted" ? null : d));
          return;
        }
        const res = await client.call("fs.read", { spaceId, path });
        const { text: content, bom } = splitBom(res.content);
        if (st) mtimeRef.current = st.mtime;
        if (looksBinary(content)) return;
        setDisk((d) => (d?.t === "deleted" ? null : d));
        if (content === savedRef.current || content === writingRef.current || content === ignoredDiskRef.current)
          return;
        if (dirtyRef.current) {
          setDisk({ t: "changed", content, bom, lossy: !!res.lossy });
        } else {
          bomRef.current = bom;
          setLossy(!!res.lossy);
          savedRef.current = content;
          setValue(content);
          setDisk(null);
        }
      } catch (e) {
        if (isNotFound(errorText(e))) setDisk({ t: "deleted" });
      } finally {
        checking.current = false;
        if (recheck.current) {
          recheck.current = false;
          setTimeout(() => void checkAgain.current(true), 0);
        }
      }
    },
    [client, spaceId, path, kind],
  );
  checkAgain.current = checkDisk;
  useCoreEvent("fs.changed", (p) => {
    const changed = (p.event as { path?: string }).path;
    // ("<folder>/.": many things in that folder changed at once, this file maybe among them.)
    if (p.spaceId === spaceId && (changed === path || (path && changed === `${parentOf(path)}/.`))) void checkDisk(true);
  });
  useEffect(() => {
    const onFocus = () => void checkDisk(false);
    const onVisible = () => {
      if (document.visibilityState === "visible") void checkDisk(false);
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [checkDisk]);

  const reloadFromDisk = ({ content, bom, lossy }: { content: string; bom: string; lossy: boolean }) => {
    bomRef.current = bom;
    setLossy(lossy);
    savedRef.current = content;
    ignoredDiskRef.current = null;
    setValue(content);
    setDirty(false);
    setDisk(null);
  };

  // ── LSP (text only; attaches per Monaco instance and language) ──
  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (isMedia || !editor || !monaco || !spaceId || !path) return;
    let dispose = () => {};
    let cancelled = false;
    setLsp(null);
    void attachLsp(monaco, editor, client, {
      spaceId,
      path,
      languageId: lang,
      onState: (s) => {
        if (!cancelled) setLsp(s);
      },
    }).then((d) => {
      if (cancelled) d();
      else dispose = d;
    });
    return () => {
      cancelled = true;
      dispose();
    };
  }, [client, spaceId, path, lang, editorGen, isMedia]);

  // ── Markdown split: the source and its preview scroll together and show each other's selection ──
  const prevRef = useRef<HTMLDivElement>(null);
  const syncing = kind === "markdown" && view === "split" && status === "ready";
  useEffect(() => {
    const editor = editorRef.current;
    const scroller = prevRef.current;
    if (!syncing || !editor || !scroller) return;
    const sync = new MarkdownSync(editor, scroller);
    return () => sync.dispose();
  }, [syncing, editorGen]);

  // ── Monaco wiring ──
  const onMount: OnMount = (editor, monaco) => {
    editorRef.current = editor;
    monacoRef.current = monaco;
    setEditorGen((n) => n + 1);
    const stopTheme = watchMelonTheme(monaco);
    applyMelonTheme(monaco); // the accent may have arrived between beforeMount and now
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => void saveRef.current());
    const syncModel = () => {
      const m = editor.getModel();
      if (!m) return;
      const o = m.getOptions();
      setIndent({ insertSpaces: o.insertSpaces, tabSize: o.tabSize });
      setEol(m.getEOL() === "\r\n" ? "CRLF" : "LF");
    };
    const syncSelection = () => {
      const m = editor.getModel();
      setSelection(
        selectionSummary(
          (editor.getSelections() ?? []).map((s) => ({
            chars: m?.getValueLengthInRange(s) ?? 0,
            lines: s.endLineNumber - s.startLineNumber + 1,
          })),
        ),
      );
    };
    editor.onDidChangeCursorPosition((e) => setCursor({ line: e.position.lineNumber, col: e.position.column }));
    editor.onDidChangeCursorSelection(syncSelection);
    editor.onDidChangeModelOptions(syncModel);
    editor.onDidChangeModel(syncModel);
    syncModel();
    const refreshMarkers = () => {
      const m = editor.getModel();
      if (!m) return;
      const ms = monaco.editor.getModelMarkers({ resource: m.uri });
      setProblems({
        errors: ms.filter((x) => x.severity === monaco.MarkerSeverity.Error).length,
        warnings: ms.filter((x) => x.severity === monaco.MarkerSeverity.Warning).length,
      });
    };
    const markers = monaco.editor.onDidChangeMarkers(refreshMarkers);
    editor.onDidDispose(() => {
      stopTheme();
      markers.dispose();
    });
    if (line && line > 0) {
      editor.revealLineInCenter(line);
      editor.setPosition({ lineNumber: line, column: 1 });
      editor.focus();
    }
  };

  const options = useMemo<MonacoEditor.IStandaloneEditorConstructionOptions>(
    () => ({
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim() || undefined,
      fontSize: 13,
      lineHeight: 20,
      fontLigatures: false,
      padding: { top: 14, bottom: 14 },
      minimap: { enabled: minimap && view === "code" },
      automaticLayout: true,
      scrollBeyondLastLine: false,
      fixedOverflowWidgets: true,
      // Monaco's shadow-root menu sits outside the editor, where the --vscode-* colors are
      // undefined: it came out with no background, border or shadow.
      useShadowDOM: false,
      smoothScrolling: true,
      cursorSmoothCaretAnimation: "on",
      cursorBlinking: "smooth",
      cursorWidth: 2,
      renderLineHighlight: "line",
      renderLineHighlightOnlyWhenFocus: true,
      lineNumbersMinChars: 4,
      lineDecorationsWidth: 10,
      glyphMargin: false,
      showFoldingControls: "mouseover",
      stickyScroll: { enabled: false },
      bracketPairColorization: { enabled: false },
      guides: { indentation: true, highlightActiveIndentation: true, bracketPairs: false },
      overviewRulerBorder: false,
      overviewRulerLanes: 0,
      hideCursorInOverviewRuler: true,
      scrollbar: {
        useShadows: false,
        verticalScrollbarSize: 10,
        horizontalScrollbarSize: 10,
        verticalSliderSize: 6,
        horizontalSliderSize: 6,
      },
      wordWrap: kind === "markdown" ? "on" : "off",
      readOnly: locked,
      readOnlyMessage: { value: "This file is read-only." },
    }),
    [minimap, view, kind, locked],
  );

  const chooseView = (v: View) => {
    setView(v);
    if (v !== "preview") requestAnimationFrame(() => editorRef.current?.focus());
  };

  // ── Footer actions ──
  const runAction = (id: string) => {
    const ed = editorRef.current;
    if (!ed) return;
    if (view === "preview") setView("code");
    ed.focus();
    void ed.getAction(id)?.run();
  };
  const setIndentOpt = (insertSpaces: boolean, tabSize?: number) => {
    editorRef.current?.getModel()?.updateOptions({ insertSpaces, tabSize: tabSize ?? indent.tabSize });
  };
  const setEolOpt = (next: "LF" | "CRLF") => {
    editorRef.current?.getModel()?.setEOL(next === "LF" ? 0 : 1);
    setEol(next);
  };
  const toggleMinimap = (on: boolean) => {
    setMinimap(on);
    try {
      localStorage.setItem(MINIMAP_KEY, on ? "1" : "0");
    } catch {
      /* the choice lasts for this tab */
    }
  };

  // ── Breadcrumb ──
  // Files lives in this same tab: a folder opens here, as does a file from the peek; modified clicks as on a link (openTarget).
  const openFilesAt = (dir: string, ev?: OpenModifiers) =>
    openToolPage(toolURL("files", spaceId ? { spaceId, dir } : { dir }), ev);
  // A file that isn't there (a stale link, a moved file): files with the same name elsewhere in the Space, to open instead.
  const [suggest, setSuggest] = useState<string[] | null>(null);
  useEffect(() => {
    if (status !== "missing" || !spaceId || !path) {
      setSuggest(null);
      return;
    }
    let live = true;
    const name = baseName(path);
    const stem = name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : name;
    client
      .call("search.files", { spaceId, query: stem || name, limit: 300 })
      .then((r) => live && setSuggest(sameNameSuggestions(path, r as string[])))
      .catch(() => live && setSuggest([]));
    return () => {
      live = false;
    };
  }, [status, spaceId, path, client]);
  const openFileInEditor = (p: string, ev?: ReactMouseEvent) => {
    setPeek(null);
    openToolPage(toolURL("editor", spaceId ? { spaceId, path: p } : { path: p }), ev);
  };
  useEffect(() => {
    if (!peek || !spaceId) {
      setPeekItems(null);
      return;
    }
    let alive = true;
    setPeekItems(null);
    client
      .call("fs.tree", { spaceId, dir: peek.dir })
      .then((t) => alive && setPeekItems(t))
      .catch(() => alive && setPeekItems([]));
    return () => {
      alive = false;
    };
  }, [peek, spaceId, client]);

  const onCrumb = (c: Crumb, ev: ReactMouseEvent) => {
    if (path && c.path === toSpacePath(path, rootPath)) setPeek({ dir: parentOf(c.path), anchor: ev.currentTarget as HTMLElement });
    else openFilesAt(c.path, ev);
  };

  const createMissing = async () => {
    if (!spaceId || !path) return;
    try {
      // One that has come back in the meantime is opened, not emptied.
      await client.call("fs.write", { spaceId, path, content: "", exclusive: true }).catch((e) => {
        if (!/already exists/.test(errorText(e))) throw e;
      });
      setLoadNonce((n) => n + 1);
    } catch (e) {
      setLoadError(errorText(e));
      setStatus("error");
    }
  };

  if (!spaceId || !path) {
    return (
      <div className="ed-root">
        <style>{FILES_UI_CSS + EDITOR_CSS}</style>
        {path ? (
          <Skeleton /> // the Space id can arrive just after first paint
        ) : (
          <div className="mln-empty">
            <div className="mln-empty__icon">
              <Ico name="file" size={22} />
            </div>
            <div className="mln-empty__title">No file open</div>
            <div className="mln-empty__hint">Open a file from the Files tool to edit it here.</div>
            {spaceId && (
              <button className="mln-btn" onClick={(ev) => openFilesAt(".", ev)}>
                Open Files
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  const showEditorChrome = status === "ready" && !isMedia;
  const peekSorted = peekItems ? sortEntries(peekItems, { key: "name", dir: "asc" }) : null;

  return (
    <div className="ed-root">
      <style>{FILES_UI_CSS + EDITOR_CSS + PREVIEW_CSS}</style>

      <div className="ed-crumbbar">
        <PathBar
          crumbs={editorCrumbs(path, rootLabel, rootPath)}
          onSelect={onCrumb}
          onPeek={(c, el) => setPeek((p) => (p?.anchor === el ? null : { dir: c.path, anchor: el }))}
          onMenu={(c, ev) =>
            void nativeMenu(
              [
                { id: "copyPath", label: "Copy Path" },
                { id: "copyRel", label: "Copy Relative Path" },
              ],
              ev.clientX,
              ev.clientY,
            ).then((picked) => {
              if (picked === "copyPath") copyPaths([absolutePath(c.path, rootPath)]);
              else if (picked === "copyRel") copyPaths([relativePath(c.path, rootPath)]);
            })
          }
          trailing={dirty ? <span className="ed-dirty" title="Unsaved changes" /> : undefined}
        />
        {showEditorChrome && previewable && view !== "code" && (
          <button className="mln-btn mln-btn--ghost" title="Print the preview" onClick={() => prevRef.current && printPreview(prevRef.current)}>
            Print
          </button>
        )}
        {showEditorChrome && previewable && (
          <div className="mln-segmented" role="group" aria-label="View">
            {VIEWS.map((v) => (
              <button
                key={v.id}
                className={view === v.id ? "is-on" : ""}
                title={v.label}
                aria-pressed={view === v.id}
                onClick={() => chooseView(v.id)}
              >
                <Ico name={v.icon} size={14} />
                <span className="ed-seg-label">{v.label}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {peek && (
        <Popover anchor={peek.anchor} minWidth={220} label="Folder contents" onClose={() => setPeek(null)}>
          <div className="ed-peek">
            {peekSorted === null ? (
              <div className="fx-pop-empty">
                <span className="fx-spin" />
              </div>
            ) : peekSorted.length === 0 ? (
              <div className="fx-pop-empty">This folder is empty</div>
            ) : (
              peekSorted.map((it) => (
                <PopItem
                  key={it.path}
                  icon={<FileTypeIcon entry={it} />}
                  label={it.name}
                  checked={it.path === path ? true : undefined}
                  onSelect={(ev) =>
                    it.kind === "dir" ? setPeek((p) => (p ? { ...p, dir: it.path } : p)) : openFileInEditor(it.path, ev)
                  }
                />
              ))
            )}
            <div className="fx-pop-sep" />
            <PopItem
              icon={<Ico name="reveal" />}
              label="Reveal in Files"
              onSelect={(ev) => {
                const d = peek.dir;
                setPeek(null);
                openFilesAt(d, ev);
              }}
            />
          </div>
        </Popover>
      )}

      {locked && status === "ready" && !isMedia && (
        <Banner tone="info" icon="lock">
          {lossy
            ? "This file isn't UTF-8 text, so it is open read-only: saving it here would damage it."
            : "This file is read-only. You can read it here, but changes can't be saved."}
        </Banner>
      )}
      {disk?.t === "changed" && (
        <Banner
          tone="warning"
          icon="warning"
          actions={
            <>
              <button className="fx-banner-btn" onClick={() => reloadFromDisk(disk)}>
                Reload
              </button>
              <button
                className="fx-banner-btn"
                onClick={() => {
                  ignoredDiskRef.current = disk.content;
                  setDisk(null);
                }}
              >
                Keep mine
              </button>
            </>
          }
        >
          {filename} changed on disk, and you have unsaved edits.
        </Banner>
      )}
      {disk?.t === "deleted" && (
        <Banner
          tone="warning"
          icon="warning"
          actions={
            <>
              <button className="fx-banner-btn" onClick={() => void save()}>
                Save again
              </button>
              <button className="fx-banner-btn" onClick={() => window.close()}>
                Close
              </button>
            </>
          }
          onDismiss={() => setDisk(null)}
        >
          {filename} was deleted from disk.
        </Banner>
      )}
      {copyNote && (
        <Banner
          tone="info"
          icon="download"
          actions={
            copyNote.again && (
              <button className="fx-banner-btn" onClick={copyNote.again}>
                Save
              </button>
            )
          }
          onDismiss={() => setCopyNote(null)}
        >
          {copyNote.text}
        </Banner>
      )}
      {saveError && (
        <Banner
          actions={
            <button className="fx-banner-btn" onClick={() => void save()}>
              Retry
            </button>
          }
          onDismiss={() => setSaveError(null)}
        >
          <span title={saveError}>
            Couldn't save {filename}. {saveError}
          </span>
        </Banner>
      )}

      <div className="ed-body">
        {status === "loading" ? (
          <FileLoadProgress progress={loadProgress} name={filename} placeholder={<Skeleton />} />
        ) : status === "missing" ? (
          <div className="mln-empty">
            <div className="mln-empty__icon">
              <Ico name="file" size={22} />
            </div>
            <div className="mln-empty__title">{filename} doesn't exist</div>
            <div className="mln-empty__hint">It may have been moved or deleted. You can create it again at {path}.</div>
            {suggest && suggest.length > 0 && (
              <div className="ed-suggest">
                <div className="ed-suggest__title">Did you mean</div>
                {suggest.map((p) => (
                  <button key={p} className="ed-suggest__row" title={p} onClick={(e) => openFileInEditor(p, e)}>
                    <FileTypeIcon entry={{ name: baseName(p), kind: "file" }} size={16} />
                    <span className="ed-suggest__name">{baseName(p)}</span>
                    <span className="ed-suggest__dir">{p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "Space folder"}</span>
                  </button>
                ))}
              </div>
            )}
            <div style={{ display: "flex", gap: 6 }}>
              <button className="mln-btn mln-btn--primary" onClick={() => void createMissing()}>
                Create file
              </button>
              <button className="mln-btn" onClick={() => window.close()}>
                Close
              </button>
            </div>
          </div>
        ) : status === "error" ? (
          <div className="mln-empty">
            <div className="mln-empty__icon">
              <Ico name="error" size={22} />
            </div>
            <div className="mln-empty__title">Couldn't open {filename}</div>
            <div className="mln-empty__hint">{loadError}</div>
            <button className="mln-btn" onClick={() => setLoadNonce((n) => n + 1)}>
              Try again
            </button>
          </div>
        ) : isMedia && media ? (
          <MediaPreview
            kind={kind}
            mime={media.mime}
            blob={media.blob}
            name={filename}
            path={path}
            size={media.size}
            actions={
              <div style={{ display: "flex", gap: 6 }}>
                <button className="mln-btn" onClick={(ev) => openFilesAt(parentOf(path), ev)}>
                  Reveal in Files
                </button>
                {!remote && (
                  <button
                    className="mln-btn mln-btn--ghost"
                    onClick={() => void client.call("fs.reveal", { spaceId, path }).catch(() => {})}
                  >
                    Reveal in Finder
                  </button>
                )}
              </div>
            }
          />
        ) : isMedia ? (
          <Skeleton />
        ) : (
          <div className={`ed-grid ${previewable ? view : "code"}`}>
            <div className="ed-pane-code">
              <Editor
                theme={MELON_THEME}
                language={lang}
                value={value}
                loading={<Skeleton />}
                beforeMount={applyMelonTheme}
                onChange={(v) => {
                  const nv = v ?? "";
                  valueRef.current = nv;
                  setValue(nv);
                  setDirty(nv !== savedRef.current);
                }}
                onMount={onMount}
                options={options}
              />
            </div>
            {previewable && view !== "code" && (
              <div ref={prevRef} className="ed-pane-prev mln-scroll">
                <TextPreview kind={kind} text={previewText} path={path ?? undefined} spaceId={spaceId ?? undefined} />
              </div>
            )}
          </div>
        )}
      </div>

      {isMedia
        ? status === "ready" &&
          media && (
            <div className="ed-status">
              <span className="ed-spacer" />
              <span className="ed-stat is-static">
                {kind[0]!.toUpperCase() + kind.slice(1)} · {formatBytes(media.size)}
              </span>
            </div>
          )
        : status === "ready" && (
            <EditorStatus
              git={
                gitState && spaceId && path && repoState.root
                  ? {
                      label: gitLabel(gitState),
                      state: gitState,
                      add: gitCounts?.add,
                      del: gitCounts?.del,
                      onOpen: (ev) => openSourceControl(spaceId, repoState.repo, pathInRepo(path, repoState.root!, rootPath), ev.metaKey || ev.altKey || ev.shiftKey ? ev : null),
                    }
                  : undefined
              }
              line={cursor.line}
              col={cursor.col}
              selection={selection}
              language={lang}
              insertSpaces={indent.insertSpaces}
              tabSize={indent.tabSize}
              eol={eol}
              errors={problems.errors}
              warnings={problems.warnings}
              lsp={lsp}
              readOnly={locked}
              minimap={minimap}
              onGoToLine={() => runAction("editor.action.gotoLine")}
              onNextProblem={() => runAction("editor.action.marker.next")}
              onLanguage={setLang}
              onIndent={setIndentOpt}
              onEol={setEolOpt}
              onMinimap={toggleMinimap}
            />
          )}
    </div>
  );
}
