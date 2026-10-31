/**
 * Editor pane — the flagship editing surface (PLAN.md §9.1). The native shell owns the title bar (icon,
 * name, zoom, Save), so this pane has NO web toolbar — just the editing surface + a premium status bar.
 *
 * It routes by file kind: images / PDF / audio / video / unknown-binary open in a read-only PREVIEW
 * (Monaco never sees binary bytes); markdown / SVG / HTML are text and gain a Code · Preview · Split
 * toggle; everything else is a Monaco editor. The status bar carries a clickable path breadcrumb plus
 * VS Code-style controls (problems · cursor · indent · EOL · encoding · language), all editable.
 *
 * Save is driven from the native title bar: we expose window.__melonSave (and keep window.__melonDirty
 * for the confirm-on-close path). ⌘S still works inside Monaco.
 */
import Editor, { type OnMount, type Monaco } from "@monaco-editor/react";
import { useEffect, useMemo, useRef, useState, type ReactNode, type MouseEvent as ReactMouseEvent } from "react";
import type { IDockviewPanelProps } from "dockview";
import type { editor as MonacoEditor } from "monaco-editor";
import type { FsEntry } from "@melon/types";
import { useClient } from "@melon/client";
import { languageForPath, languageForContent, paneParams } from "./util.js";
import { attachLsp } from "./lspClient.js";
import {
  classifyByExt,
  extOf,
  imageMimeFromBase64,
  looksBinary,
  MediaPreview,
  mimeForExt,
  MEDIA_KINDS,
  PREVIEWABLE_TEXT,
  TextPreview,
  type FileKind,
} from "./filePreview.js";
import { toolURL } from "../toolUrl.js";

const LANGS = [
  "plaintext",
  "typescript",
  "javascript",
  "json",
  "html",
  "css",
  "scss",
  "less",
  "markdown",
  "python",
  "rust",
  "go",
  "c",
  "cpp",
  "csharp",
  "java",
  "kotlin",
  "scala",
  "objective-c",
  "swift",
  "ruby",
  "php",
  "perl",
  "lua",
  "r",
  "dart",
  "elixir",
  "shell",
  "powershell",
  "bat",
  "yaml",
  "ini",
  "xml",
  "sql",
  "graphql",
  "dockerfile",
  "makefile",
  "hcl",
  "diff",
];

type View = "code" | "preview" | "split";

export function EditorPane(props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { spaceId, path, line } = paneParams(props);

  // File-kind routing. Media kinds preview only; previewable text adds a Code/Preview/Split toggle.
  const [kind, setKind] = useState<FileKind>(() => (path ? classifyByExt(path) : "text"));
  const [media, setMedia] = useState<{ mime: string; dataBase64: string; size?: number } | null>(null);

  const [value, setValue] = useState<string>("");
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lang, setLang] = useState<string>(() => (path ? languageForPath(path) : "plaintext"));
  const [view, setView] = useState<View>(() =>
    path && PREVIEWABLE_TEXT.includes(classifyByExt(path)) ? "preview" : "code",
  );
  const valueRef = useRef(value);
  valueRef.current = value;
  const savedRef = useRef("");
  const [cursor, setCursor] = useState({ line: 1, col: 1 });
  const [indent, setIndent] = useState({ insertSpaces: true, tabSize: 2 });
  const [eol, setEol] = useState<"LF" | "CRLF">("LF");
  const [problems, setProblems] = useState({ errors: 0, warnings: 0 });
  const [menu, setMenu] = useState<null | "lang" | "indent" | "eol">(null);
  const editorRef = useRef<MonacoEditor.IStandaloneCodeEditor | null>(null);
  const monacoRef = useRef<Monaco | null>(null);
  const [mounted, setMounted] = useState(false);
  const [loading, setLoading] = useState(false); // true while fs.read/readBase64 downloads (esp. remote)
  // Breadcrumb dropdown (VS Code-style): clicking a folder segment lists that folder's contents inline so
  // you can open a sibling/child file WITHOUT switching to the Files tool.
  const [crumb, setCrumb] = useState<{ dir: string; left: number; bottom: number } | null>(null);
  const [crumbItems, setCrumbItems] = useState<FsEntry[] | null>(null);

  const filename = path ? path.split("/").pop() || path : "Editor";
  const isMedia = MEDIA_KINDS.includes(kind);
  const previewable = PREVIEWABLE_TEXT.includes(kind);

  // ── Load: media kinds fetch bytes; text kinds read UTF-8 (and fall back to a preview if the bytes turn
  // out to be binary — e.g. an extension-less image named "1").
  useEffect(() => {
    if (!spaceId || !path) return;
    setError(null);
    setLoading(true);
    const ext = classifyByExt(path);
    setLang(languageForPath(path));
    setView(PREVIEWABLE_TEXT.includes(ext) ? "preview" : "code");

    const asMedia = async (k: FileKind) => {
      const r = await client.call("fs.readBase64", { spaceId, path });
      const sniffed = imageMimeFromBase64(r.dataBase64);
      const resolvedKind: FileKind = k === "binary" && sniffed ? (sniffed === "application/pdf" ? "pdf" : "image") : k;
      setKind(resolvedKind);
      setMedia({
        mime: sniffed ?? mimeForExt(path),
        dataBase64: r.dataBase64,
        size: Math.floor((r.dataBase64.length * 3) / 4),
      });
      setLoading(false);
    };

    if (MEDIA_KINDS.includes(ext) || ext === "binary") {
      setKind(ext);
      void asMedia(ext).catch((e) => {
        setError(String(e));
        setLoading(false);
      });
      return;
    }
    setKind(ext);
    client
      .call("fs.read", { spaceId, path })
      .then((res) => {
        if (looksBinary(res.content)) {
          void asMedia("binary").catch((e) => {
            setError(String(e));
            setLoading(false);
          });
          return;
        }
        setMedia(null);
        setValue(res.content);
        savedRef.current = res.content;
        setDirty(false);
        // Filename gave no language (extension-less / unknown) → sniff the content (shebang, markers).
        if (languageForPath(path) === "plaintext") {
          const sniffed = languageForContent(res.content);
          if (sniffed) setLang(sniffed);
        }
        setLoading(false);
      })
      .catch((e) => {
        setError(String(e));
        setLoading(false);
      });
  }, [client, spaceId, path]);

  // Reflect saved/dirty in the (native) tab + window title, and expose the save hook + dirty flag the
  // native title bar reads (Save button → window.__melonSave; close-confirm → window.__melonDirty).
  useEffect(() => {
    document.title = (dirty ? "• " : "") + filename;
    const w = window as unknown as { __melonDirty?: boolean; __melonSave?: () => void };
    w.__melonDirty = dirty;
    w.__melonSave = () => void save();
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

  const save = async () => {
    if (!spaceId || !path || isMedia) return;
    try {
      await client.call("fs.write", { spaceId, path, content: valueRef.current });
      savedRef.current = valueRef.current;
      setDirty(false);
    } catch (e) {
      setError(String(e));
    }
  };

  // Attach LSP once mounted + bound (text mode only — media has no editor). didChange syncs later loads.
  useEffect(() => {
    const editor = editorRef.current,
      monaco = monacoRef.current;
    if (isMedia || !editor || !monaco || !spaceId || !path) return;
    let dispose = () => {};
    let cancelled = false;
    void attachLsp(monaco, editor, client, { spaceId, path, languageId: lang }).then((d) => {
      if (cancelled) d();
      else dispose = d;
    });
    return () => {
      cancelled = true;
      dispose();
    };
  }, [client, spaceId, path, lang, mounted, isMedia]);

  const onMount: OnMount = (editor, monaco) => {
    editorRef.current = editor;
    monacoRef.current = monaco;
    setMounted(true);
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => void save());
    const syncIndent = () => {
      const m = editor.getModel();
      if (m) {
        const o = m.getOptions();
        setIndent({ insertSpaces: o.insertSpaces, tabSize: o.tabSize });
        setEol(m.getEOL() === "\r\n" ? "CRLF" : "LF");
      }
    };
    editor.onDidChangeCursorPosition((e) => setCursor({ line: e.position.lineNumber, col: e.position.column }));
    editor.onDidChangeModelOptions(syncIndent);
    editor.onDidChangeModel(syncIndent);
    syncIndent();
    // Problems badge from diagnostics markers.
    const refreshMarkers = () => {
      const m = editor.getModel();
      if (!m) return;
      const ms = monaco.editor.getModelMarkers({ resource: m.uri });
      setProblems({
        errors: ms.filter((x) => x.severity === monaco.MarkerSeverity.Error).length,
        warnings: ms.filter((x) => x.severity === monaco.MarkerSeverity.Warning).length,
      });
    };
    monaco.editor.onDidChangeMarkers(refreshMarkers);
    if (line && line > 0) {
      editor.revealLineInCenter(line);
      editor.setPosition({ lineNumber: line, column: 1 });
    }
  };

  // ── status-bar actions ──────────────────────────────────────────────────────────────────────
  const setIndentOpt = (insertSpaces: boolean, tabSize?: number) => {
    const m = editorRef.current?.getModel();
    m?.updateOptions({ insertSpaces, tabSize: tabSize ?? indent.tabSize });
    setMenu(null);
  };
  const setEolOpt = (next: "LF" | "CRLF") => {
    const m = editorRef.current?.getModel();
    m?.setEOL(next === "LF" ? 0 : 1);
    setEol(next);
    setMenu(null);
  };

  const openFilesAt = (dir: string) => window.open(toolURL("files", spaceId ? { spaceId, dir } : { dir }), "_blank");

  // ── Breadcrumb dropdown: fetch the folder's contents on open/drill; close on outside-click / Escape.
  useEffect(() => {
    if (!crumb || !spaceId) {
      setCrumbItems(null);
      return;
    }
    let alive = true;
    setCrumbItems(null);
    client
      .call("fs.tree", { spaceId, dir: crumb.dir || "." })
      .then((t) => {
        if (alive) setCrumbItems(t);
      })
      .catch(() => {
        if (alive) setCrumbItems([]);
      });
    return () => {
      alive = false;
    };
  }, [crumb, spaceId, client]);
  useEffect(() => {
    if (!crumb) return;
    const close = () => setCrumb(null);
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setCrumb(null);
    };
    window.addEventListener("click", close);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", esc);
    };
  }, [crumb]);
  const openCrumb = (dir: string, ev: ReactMouseEvent) => {
    ev.stopPropagation();
    const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
    // The breadcrumb lives in the BOTTOM status bar, so the dropdown must open UPWARD (anchor its bottom
    // just above the segment) — opening downward would render it off-screen below the viewport. Clamp the
    // left edge so a right-packed crumb's menu stays fully on-screen.
    const left = Math.max(8, Math.min(r.left, window.innerWidth - 348));
    setCrumb((c) => (c && c.dir === dir ? null : { dir, left, bottom: window.innerHeight - r.top + 3 }));
  };
  // Open a breadcrumb file: DEFAULT opens it in THIS editor tab; ⌘-click opens a new tab; ⌥-click opens it
  // as a split panel beside the current one (routed to the native shell via the melon:// console bridge).
  const openFileInEditor = (p: string, ev?: ReactMouseEvent) => {
    setCrumb(null);
    const url = toolURL("editor", spaceId ? { spaceId, path: p } : { path: p });
    if (ev?.metaKey) {
      window.open(url, "_blank");
      return;
    }
    if (ev?.altKey) {
      console.log("__MELON_OPEN_SPLIT__" + url);
      return;
    }
    window.location.href = url; // same tab
  };

  if (!spaceId || !path)
    return (
      <div className="ed-root">
        <div className="ed-empty">No file.</div>
        <style>{CSS}</style>
      </div>
    );

  const crumbs = path.split("/");
  const langs = LANGS.includes(lang) ? LANGS : [lang, ...LANGS];

  return (
    <div className="ed-root" onClick={() => menu && setMenu(null)}>
      <div className="ed-body">
        {error ? (
          <div className="ed-empty">{error}</div>
        ) : loading ? (
          <div className="ed-empty">
            <span className="ed-spin" /> Loading…
          </div>
        ) : isMedia && media ? (
          <MediaPreview kind={kind} mime={media.mime} dataBase64={media.dataBase64} name={filename} size={media.size} />
        ) : isMedia ? (
          <div className="ed-empty">
            <span className="ed-spin" /> Loading…
          </div>
        ) : (
          <div className={`ed-grid ${previewable ? view : "code"}`}>
            {(view !== "preview" || !previewable) && (
              <div className="ed-pane-code">
                <Editor
                  theme="vs-dark"
                  language={lang}
                  value={value}
                  onChange={(v) => {
                    const nv = v ?? "";
                    setValue(nv);
                    setDirty(nv !== savedRef.current);
                  }}
                  onMount={onMount}
                  options={{
                    fontSize: 13,
                    minimap: { enabled: view === "code" },
                    automaticLayout: true,
                    scrollBeyondLastLine: false,
                  }}
                />
              </div>
            )}
            {previewable && view !== "code" && (
              <div className="ed-pane-prev">
                <TextPreview kind={kind} text={value} />
              </div>
            )}
          </div>
        )}
      </div>

      {/* No blanket stopPropagation here: a click anywhere on the status bar that ISN'T one of the menu
          toggles must bubble to ed-root and close an open menu (each toggle stops propagation itself so
          opening/switching still works). */}
      <div className="ed-status">
        {/* breadcrumb — clicking a segment opens a dropdown of that folder's contents (VS Code-style) */}
        <div className="ed-crumbs">
          <button className="ed-crumb" onClick={(e) => openCrumb(".", e)}>
            Project
          </button>
          {crumbs.map((c, i) => {
            const isLast = i === crumbs.length - 1;
            const segDir = crumbs.slice(0, i + 1).join("/"); // the folder this segment represents
            const parentDir = crumbs.slice(0, i).join("/") || "."; // the file segment lists its siblings
            return (
              <span key={i} className="ed-crumb-seg">
                <span className="ed-crumb-sep">›</span>
                {isLast ? (
                  <button className="ed-crumb ed-crumb-file" onClick={(e) => openCrumb(parentDir, e)}>
                    {c}
                    {dirty ? " •" : ""}
                  </button>
                ) : (
                  <button className="ed-crumb" onClick={(e) => openCrumb(segDir, e)}>
                    {c}
                  </button>
                )}
              </span>
            );
          })}
        </div>

        <span className="ed-spacer" />

        {isMedia ? (
          <span className="ed-stat ed-stat-static">
            {kind} · {fmtKB(media?.size)}
          </span>
        ) : (
          <>
            {previewable && (
              <div className="ed-seg">
                {(["code", "preview", "split"] as View[]).map((v) => (
                  <button key={v} className={view === v ? "on" : ""} onClick={() => setView(v)}>
                    {v[0]!.toUpperCase() + v.slice(1)}
                  </button>
                ))}
              </div>
            )}
            {(problems.errors > 0 || problems.warnings > 0) && (
              <span className="ed-stat ed-stat-static" title="Problems">
                {problems.errors > 0 && <span className="ed-prob err">✕ {problems.errors}</span>}
                {problems.warnings > 0 && <span className="ed-prob warn">⚠ {problems.warnings}</span>}
              </span>
            )}
            <span className="ed-stat ed-stat-static" title="Cursor">
              Ln {cursor.line}, Col {cursor.col}
            </span>

            <button
              className="ed-stat"
              onClick={(e) => {
                e.stopPropagation();
                setMenu(menu === "indent" ? null : "indent");
              }}
            >
              {indent.insertSpaces ? "Spaces" : "Tab Size"}: {indent.tabSize}
              {menu === "indent" && (
                <div className="ed-menu">
                  <div className="ed-menu-h">Indentation</div>
                  <button className={indent.insertSpaces ? "on" : ""} onClick={() => setIndentOpt(true)}>
                    Spaces
                  </button>
                  <button className={!indent.insertSpaces ? "on" : ""} onClick={() => setIndentOpt(false)}>
                    Tabs
                  </button>
                  <div className="ed-menu-h">Size</div>
                  {[2, 4, 8].map((n) => (
                    <button
                      key={n}
                      className={indent.tabSize === n ? "on" : ""}
                      onClick={() => setIndentOpt(indent.insertSpaces, n)}
                    >
                      {n}
                    </button>
                  ))}
                </div>
              )}
            </button>

            <button
              className="ed-stat"
              onClick={(e) => {
                e.stopPropagation();
                setMenu(menu === "eol" ? null : "eol");
              }}
            >
              {eol}
              {menu === "eol" && (
                <div className="ed-menu">
                  {(["LF", "CRLF"] as const).map((e) => (
                    <button key={e} className={eol === e ? "on" : ""} onClick={() => setEolOpt(e)}>
                      {e}
                    </button>
                  ))}
                </div>
              )}
            </button>

            <span className="ed-stat ed-stat-static">UTF-8</span>

            <button
              className="ed-stat"
              onClick={(e) => {
                e.stopPropagation();
                setMenu(menu === "lang" ? null : "lang");
              }}
            >
              {lang}
              {menu === "lang" && (
                <div className="ed-menu ed-menu-tall">
                  {langs.map((l) => (
                    <button
                      key={l}
                      className={lang === l ? "on" : ""}
                      onClick={() => {
                        setLang(l);
                        setMenu(null);
                      }}
                    >
                      {l}
                    </button>
                  ))}
                </div>
              )}
            </button>
          </>
        )}
      </div>

      {crumb && (
        <div
          className="ed-crumb-menu"
          style={{ left: crumb.left, bottom: crumb.bottom }}
          onClick={(e) => e.stopPropagation()}
        >
          {crumbItems === null ? (
            <div className="ed-crumb-msg">
              <span className="ed-spin" />
            </div>
          ) : crumbItems.length === 0 ? (
            <div className="ed-crumb-msg">Empty folder</div>
          ) : (
            [...crumbItems]
              .sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1))
              .map((it) => (
                <button
                  key={it.path}
                  className={`ed-ci ${it.path === path ? "on" : ""}`}
                  onClick={(ev) =>
                    it.kind === "dir"
                      ? setCrumb((c) => (c ? { ...c, dir: it.path } : c))
                      : openFileInEditor(it.path, ev)
                  }
                >
                  <span className={`ed-ci-ic ${it.kind}`} />
                  <span className="ed-ci-name">{it.name}</span>
                  {it.kind === "dir" && <span className="ed-ci-arrow">›</span>}
                </button>
              ))
          )}
          <div className="ed-ci-foot">
            <button
              className="ed-ci ed-ci-reveal"
              onClick={() => {
                const d = crumb.dir;
                setCrumb(null);
                openFilesAt(d);
              }}
            >
              Reveal in Files
            </button>
          </div>
        </div>
      )}
      <style>{CSS}</style>
    </div>
  );
}

function fmtKB(n?: number): string {
  if (n == null) return "";
  return n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

const CSS = `
.ed-root{position:absolute;inset:0;display:flex;flex-direction:column;background:var(--bg,#191a1d);color:var(--text,#e6e7ea)}
.ed-body{flex:1;position:relative;overflow:hidden}
.ed-empty{display:flex;align-items:center;justify-content:center;gap:8px;height:100%;color:var(--text-faint,#8a8b90);font-size:13px}
.ed-spin{width:15px;height:15px;border-radius:50%;border:2px solid rgba(255,255,255,.18);border-top-color:rgba(255,255,255,.85);animation:ed-spin .7s linear infinite}
@keyframes ed-spin{to{transform:rotate(360deg)}}
.ed-grid{position:absolute;inset:0;display:grid}
.ed-grid.code,.ed-grid.preview{grid-template-columns:1fr}
.ed-grid.split{grid-template-columns:1fr 1fr}
.ed-pane-code{position:relative;min-width:0;overflow:hidden}
.ed-pane-prev{position:relative;min-width:0;overflow:auto;border-left:1px solid var(--border-subtle,#26272b);background:var(--bg,#191a1d)}
.ed-grid.preview .ed-pane-prev{border-left:0}
/* previews */
.ed-preview{padding:22px 28px;max-width:920px;margin:0 auto}
.ed-preview-frame{position:absolute;inset:0;width:100%;height:100%;border:0;background:#fff}
.ed-md{line-height:1.6;font-size:14px}
.ed-md h1,.ed-md h2,.ed-md h3{font-weight:700;margin:1.2em 0 .5em;line-height:1.25}
.ed-md h1{font-size:1.7em;border-bottom:1px solid var(--border-subtle,#26272b);padding-bottom:.3em}
.ed-md h2{font-size:1.4em;border-bottom:1px solid var(--border-subtle,#26272b);padding-bottom:.25em}
.ed-md h3{font-size:1.18em}
.ed-md a{color:#6ca8ff;text-decoration:none}.ed-md a:hover{text-decoration:underline}
.ed-md code{font-family:var(--font-mono,ui-monospace,Menlo,monospace);font-size:.88em;background:var(--bg-raised,#202126);padding:.15em .4em;border-radius:5px}
.ed-md pre{background:var(--bg-sunken,#15161a);border:1px solid var(--border-subtle,#26272b);border-radius:9px;padding:12px 14px;overflow:auto}
.ed-md pre code{background:none;padding:0}
.ed-md blockquote{border-left:3px solid var(--border,#34353a);margin:.6em 0;padding:.1em 1em;color:var(--text-muted,#9a9b9f)}
.ed-md table{border-collapse:collapse;margin:.6em 0}.ed-md th,.ed-md td{border:1px solid var(--border,#34353a);padding:5px 9px}
.ed-md img{max-width:100%}
.ed-preview-svg{display:flex;align-items:center;justify-content:center;height:100%;background:repeating-conic-gradient(#2a2b30 0% 25%,#222327 0% 50%) 50%/22px 22px}
.ed-svg-stage{max-width:90%;max-height:90%}.ed-svg-stage svg{max-width:100%;max-height:80vh;height:auto}
/* media */
.ed-media{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:14px;padding:18px;overflow:auto;background:repeating-conic-gradient(#202126 0% 25%,#191a1d 0% 50%) 50%/24px 24px}
.ed-media-img img{max-width:100%;max-height:calc(100% - 30px);object-fit:contain;border-radius:6px;box-shadow:0 8px 30px rgba(0,0,0,.45)}
.ed-media video{max-width:100%;max-height:100%;border-radius:6px}
.ed-media-meta{font-size:11.5px;color:var(--text-faint,#9a9b9f);font-family:var(--font-mono,monospace)}
.ed-media-frame{position:absolute;inset:0;width:100%;height:100%;border:0;background:#525659}
.ed-media-bin .ed-bin-card{background:var(--bg-raised,#202126);border:1px solid var(--border,#34353a);border-radius:14px;padding:26px 34px;text-align:center}
.ed-bin-title{font-size:14px;font-weight:700}.ed-bin-sub{font-size:12px;color:var(--text-faint,#9a9b9f);margin-top:5px;font-family:var(--font-mono,monospace)}
/* status bar — premium, unselectable, themed */
.ed-status{display:flex;align-items:center;gap:3px;height:26px;padding:0 8px;font-size:11px;color:var(--text-muted,#9a9b9f);background:var(--bg-sunken,#161719);border-top:1px solid var(--border-subtle,#26272b);user-select:none;font-family:var(--font-ui,inherit)}
.ed-spacer{flex:1}
/* justify-content:flex-end packs the crumbs to the RIGHT, so when they overflow a narrow window the LEFT
   (Project/parent folders) is clipped and the filename on the right stays visible — not the reverse. */
.ed-crumbs{display:flex;align-items:center;gap:1px;overflow:hidden;flex:0 1 auto;min-width:0;justify-content:flex-end}
.ed-crumb{border:0;background:transparent;color:var(--text-muted,#9a9b9f);font:inherit;font-size:11.5px;padding:2px 5px;border-radius:5px;cursor:pointer;white-space:nowrap}
.ed-crumb:hover{background:var(--bg-raised,#26272b);color:var(--text)}
.ed-crumb-seg{display:flex;align-items:center}
.ed-crumb-sep{color:var(--text-faint,#5c5d63);padding:0 1px}
.ed-crumb-file{color:var(--text,#e6e7ea);font-size:11.5px;padding:2px 4px;white-space:nowrap;font-weight:500}
.ed-stat{position:relative;border:0;background:transparent;color:var(--text-muted,#9a9b9f);font:inherit;font-size:11px;padding:3px 7px;border-radius:5px;cursor:pointer;white-space:nowrap;display:inline-flex;align-items:center;gap:5px}
.ed-stat:hover{background:var(--bg-raised,#26272b);color:var(--text)}
.ed-stat-static{cursor:default}.ed-stat-static:hover{background:transparent;color:var(--text-muted,#9a9b9f)}
.ed-prob{display:inline-flex;align-items:center;gap:3px}.ed-prob.err{color:#e4676b}.ed-prob.warn{color:#e2c08d}
.ed-seg{display:inline-flex;border:1px solid var(--border,#34353a);border-radius:6px;overflow:hidden;margin-right:4px}
.ed-seg button{border:0;background:transparent;color:var(--text-muted,#9a9b9f);font:inherit;font-size:10.5px;padding:2px 8px;cursor:pointer}
.ed-seg button.on{background:#3a6fb5;color:#fff}
.ed-menu{position:absolute;bottom:26px;right:0;min-width:120px;background:var(--bg-raised,#202126);border:1px solid var(--border,#34353a);border-radius:9px;box-shadow:0 -10px 30px rgba(0,0,0,.5);padding:4px;display:flex;flex-direction:column;gap:1px;z-index:30}
.ed-menu-tall{max-height:280px;overflow:auto}
.ed-menu-h{font-size:9.5px;text-transform:uppercase;letter-spacing:.5px;color:var(--text-faint,#73747a);padding:5px 8px 2px}
.ed-menu button{text-align:left;border:0;background:transparent;color:var(--text,#e6e7ea);font:inherit;font-size:11.5px;padding:5px 9px;border-radius:6px;cursor:pointer}
.ed-menu button:hover{background:#2f5b97;color:#fff}
.ed-menu button.on{color:#6ca8ff}
/* breadcrumb dropdown (VS Code-style folder peek) */
.ed-crumb-menu{position:fixed;z-index:40;min-width:200px;max-width:340px;max-height:60vh;overflow:auto;background:var(--bg-raised,#202126);border:1px solid var(--border,#34353a);border-radius:10px;box-shadow:0 16px 40px rgba(0,0,0,.55);padding:5px}
.ed-crumb-msg{display:flex;align-items:center;justify-content:center;gap:8px;padding:14px;color:var(--text-faint,#8a8b90);font-size:12px}
.ed-ci{display:flex;align-items:center;gap:8px;width:100%;text-align:left;border:0;background:transparent;color:var(--text,#e6e7ea);font:inherit;font-size:12.5px;padding:6px 9px;border-radius:7px;cursor:pointer}
.ed-ci:hover{background:#2f5b97;color:#fff}
.ed-ci.on{color:#6ca8ff}
.ed-ci-name{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ed-ci-arrow{color:var(--text-faint,#8a8b90)}
.ed-ci-ic{width:13px;height:13px;flex:0 0 auto;border-radius:2px}
.ed-ci-ic.dir{background:#7fb0ff;clip-path:polygon(0 18%,38% 18%,48% 34%,100% 34%,100% 100%,0 100%)}
.ed-ci-ic.file{background:#9aa0a6;clip-path:polygon(0 0,70% 0,100% 26%,100% 100%,0 100%)}
.ed-ci-foot{border-top:1px solid var(--border-subtle,#26272b);margin-top:4px;padding-top:4px}
.ed-ci-reveal{color:var(--text-muted,#9a9b9f);font-size:12px}
`;
