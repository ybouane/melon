/**
 * Files pane — a full file explorer over the Space folder (PLAN.md §9.3), local OR remote (everything
 * goes through the Core's remote-aware fs.*). Breadcrumb navigation, list/grid views, search, right-click
 * context menu (open · run · rename · duplicate · move · delete), drag-and-drop upload, and new file/folder.
 * Files open as editor tabs; runnable files open a terminal with the right command.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { useClient, useCoreEvent } from "@melon/client";
import type { FsEntry } from "@melon/types";
import { paneParams } from "./util.js";
import { toolURL } from "../toolUrl.js";

const sh = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

/** A shell command to RUN a file by extension (null = not runnable). */
function runCommandFor(name: string): string | null {
  const ext = name.split(".").pop()?.toLowerCase();
  switch (ext) {
    case "sh": case "bash": return `bash ${sh(name)}`;
    case "js": case "mjs": case "cjs": return `node ${sh(name)}`;
    case "ts": return `npx -y tsx ${sh(name)}`;
    case "py": return `python3 ${sh(name)}`;
    case "rb": return `ruby ${sh(name)}`;
    case "go": return `go run ${sh(name)}`;
    case "php": return `php ${sh(name)}`;
    default: return null;
  }
}

const IMG = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "heic", "bmp", "ico"]);
function iconFor(e: FsEntry): { glyph: string; cls: string } {
  if (e.kind === "dir") return { glyph: "folder", cls: "dir" };
  const ext = e.name.split(".").pop()?.toLowerCase() ?? "";
  if (IMG.has(ext)) return { glyph: "image", cls: "img" };
  if (["ts", "tsx", "js", "jsx", "py", "rs", "go", "c", "cpp", "h", "mm", "java", "rb", "php", "swift"].includes(ext)) return { glyph: "code", cls: "code" };
  if (["md", "txt", "rtf"].includes(ext)) return { glyph: "doc", cls: "doc" };
  if (["json", "yaml", "yml", "toml", "xml", "lock"].includes(ext)) return { glyph: "braces", cls: "data" };
  if (["mp4", "mov", "webm", "mp3", "wav"].includes(ext)) return { glyph: "media", cls: "media" };
  if (["zip", "tar", "gz", "tgz"].includes(ext)) return { glyph: "archive", cls: "arch" };
  return { glyph: "file", cls: "file" };
}

const SVG: Record<string, string> = {
  folder: '<path d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  file: '<path d="M6 3h8l4 4v14H6z" fill="none" stroke="currentColor" stroke-width="1.6"/>',
  code: '<path d="M9 8l-4 4 4 4M15 8l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  doc: '<path d="M6 3h8l4 4v14H6z" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8 12h8M8 16h6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>',
  braces: '<path d="M9 5c-2 0-2 3-2 4s0 2-2 2c2 0 2 1 2 2s0 4 2 4M15 5c2 0 2 3 2 4s0 2 2 2c-2 0-2 1-2 2s0 4-2 4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>',
  image: '<rect x="4" y="5" width="16" height="14" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="9" cy="10" r="1.5" fill="currentColor"/><path d="M5 17l4-4 3 3 3-3 4 4" fill="none" stroke="currentColor" stroke-width="1.5"/>',
  media: '<rect x="4" y="5" width="16" height="14" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M10 9l5 3-5 3z" fill="currentColor"/>',
  archive: '<rect x="5" y="4" width="14" height="16" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M12 4v3M12 9v2M12 13v2" stroke="currentColor" stroke-width="1.4"/>',
};
function FileIcon({ e }: { e: FsEntry }): ReactNode {
  const { glyph, cls } = iconFor(e);
  return <span className={`fx-icon ${cls}`} dangerouslySetInnerHTML={{ __html: `<svg viewBox="0 0 24 24" width="100%" height="100%">${SVG[glyph] ?? SVG.file}</svg>` }} />;
}

function readBase64(file: File): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(",")[1] ?? "");
    r.onerror = () => rej(new Error("read"));
    r.readAsDataURL(file);
  });
}

export function FilesPane(props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { spaceId } = paneParams(props);
  const [dir, setDir] = useState(".");
  const [entries, setEntries] = useState<FsEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<"list" | "grid">("list");
  const [filter, setFilter] = useState("");
  const [menu, setMenu] = useState<{ x: number; y: number; e: FsEntry } | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const join = (d: string, name: string) => (d === "." ? name : `${d}/${name}`);
  const crumbs = dir === "." ? [] : dir.split("/");

  const load = useCallback((d: string) => {
    if (!spaceId) return;
    setLoading(true); setDir(d); setEntries([]);
    client.call("fs.tree", { spaceId, dir: d })
      .then((t) => { setEntries(t); setError(null); })
      .catch((e) => setError(String(e)))
      .finally(() => setLoading(false));
  }, [client, spaceId]);

  useEffect(() => { load("."); }, [load]);
  // Live refresh when the current directory changes on disk (local watcher).
  useCoreEvent("fs.changed", (p) => {
    if (p.spaceId !== spaceId) return;
    const ed = (p.event as { path?: string }).path ?? "";
    const parent = ed.includes("/") ? ed.slice(0, ed.lastIndexOf("/")) : ".";
    if (parent === dir) load(dir);
  });

  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return f ? entries.filter((e) => e.name.toLowerCase().includes(f)) : entries;
  }, [entries, filter]);

  const openEditor = (path: string) => window.open(toolURL("editor", spaceId ? { spaceId, path } : { path }), "_blank");
  const run = (e: FsEntry) => {
    const cmd = runCommandFor(e.name);
    if (cmd) window.open(toolURL("terminal", spaceId ? { spaceId, command: cmd } : { command: cmd }), "_blank");
  };
  const activate = (e: FsEntry) => { if (e.kind === "dir") load(e.path); else openEditor(e.path); };

  const mutate = async (fn: () => Promise<unknown>) => { try { await fn(); } catch (e) { setError(String(e)); } load(dir); };
  const del = (e: FsEntry) => {
    if (window.confirm(`Delete “${e.name}”?${e.kind === "dir" ? " This folder and its contents." : ""}`)) {
      void mutate(() => client.call("fs.delete", { spaceId: spaceId!, path: e.path }));
    }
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
  const startRename = (e: FsEntry) => { setRenaming(e.path); setRenameText(e.name); };
  const commitRename = (e: FsEntry) => {
    const nm = renameText.trim(); setRenaming(null);
    if (nm && nm !== e.name) void mutate(() => client.call("fs.rename", { spaceId: spaceId!, from: e.path, to: join(dir, nm) }));
  };
  const newFolder = () => { const n = window.prompt("New folder name:", ""); if (n?.trim()) void mutate(() => client.call("fs.mkdir", { spaceId: spaceId!, path: join(dir, n.trim()) })); };
  const newFile = () => { const n = window.prompt("New file name:", ""); if (n?.trim()) { const p = join(dir, n.trim()); void mutate(() => client.call("fs.write", { spaceId: spaceId!, path: p, content: "" })).then(() => openEditor(p)); } };

  const upload = async (files: FileList | File[]) => {
    for (const file of Array.from(files)) {
      try {
        const dataBase64 = await readBase64(file);
        await client.call("fs.upload", { spaceId: spaceId!, path: join(dir, file.name), dataBase64 });
      } catch (e) { setError(String(e)); }
    }
    load(dir);
  };

  useEffect(() => {
    const close = () => setMenu(null);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, []);

  if (!spaceId) return <div className="pane"><div className="muted" style={{ padding: 12 }}>This Space has no project directory.</div></div>;

  return (
    <div
      className={`fx ${dragOver ? "drag" : ""}`}
      onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => { e.preventDefault(); setDragOver(false); if (e.dataTransfer.files.length) void upload(e.dataTransfer.files); }}
    >
      <style>{CSS}</style>
      <div className="fx-bar">
        <button className="fx-ico" title="Up" disabled={dir === "."} onClick={() => { const p = crumbs.slice(0, -1); load(p.length ? p.join("/") : "."); }}>↑</button>
        <div className="fx-crumbs">
          <button onClick={() => load(".")}>Project</button>
          {crumbs.map((c, i) => (
            <span key={i}><span className="fx-sep">/</span><button onClick={() => load(crumbs.slice(0, i + 1).join("/"))}>{c}</button></span>
          ))}
        </div>
        <span style={{ flex: 1 }} />
        <input className="fx-search" placeholder="Filter…" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <div className="fx-seg">
          <button className={view === "list" ? "on" : ""} title="List" onClick={() => setView("list")}>☰</button>
          <button className={view === "grid" ? "on" : ""} title="Grid" onClick={() => setView("grid")}>▦</button>
        </div>
        <button className="fx-ico" title="New folder" onClick={newFolder}>＋📁</button>
        <button className="fx-ico" title="New file" onClick={newFile}>＋📄</button>
        <button className="fx-ico" title="Upload files" onClick={() => fileInput.current?.click()}>⤓</button>
        <input ref={fileInput} type="file" multiple hidden onChange={(e) => { if (e.target.files) void upload(e.target.files); e.currentTarget.value = ""; }} />
      </div>

      {error && <div className="fx-err">{error}</div>}

      <div className={`fx-body mln-scroll ${view}`}>
        {loading ? (
          <div className="fx-empty"><span className="fx-spin" /> Loading…</div>
        ) : shown.length === 0 ? (
          <div className="fx-empty">{filter ? "No matches" : "Empty folder — drag files here to upload"}</div>
        ) : (
          shown.map((e) => (
            <div
              key={e.path}
              className={`fx-row ${view}`}
              onDoubleClick={() => activate(e)}
              onClick={() => view === "grid" && activate(e)}
              onContextMenu={(ev) => { ev.preventDefault(); setMenu({ x: ev.clientX, y: ev.clientY, e }); }}
              title={e.name}
            >
              <FileIcon e={e} />
              {renaming === e.path ? (
                <input className="fx-rename" autoFocus value={renameText}
                  onChange={(ev) => setRenameText(ev.target.value)}
                  onBlur={() => commitRename(e)} onKeyDown={(ev) => { if (ev.key === "Enter") commitRename(e); if (ev.key === "Escape") setRenaming(null); }} />
              ) : (
                <span className="fx-name">{e.name}</span>
              )}
            </div>
          ))
        )}
      </div>

      {menu && (
        <div className="fx-menu" style={{ left: Math.min(menu.x, window.innerWidth - 180), top: Math.min(menu.y, window.innerHeight - 260) }} onClick={(e) => e.stopPropagation()}>
          <button onClick={() => { activate(menu.e); setMenu(null); }}>{menu.e.kind === "dir" ? "Open" : "Open in Editor"}</button>
          {menu.e.kind === "file" && runCommandFor(menu.e.name) && <button onClick={() => { run(menu.e); setMenu(null); }}>Run</button>}
          <button onClick={() => { startRename(menu.e); setMenu(null); }}>Rename…</button>
          <button onClick={() => { duplicate(menu.e); setMenu(null); }}>Duplicate</button>
          <button onClick={() => { move(menu.e); setMenu(null); }}>Move…</button>
          <div className="fx-menu-sep" />
          <button className="danger" onClick={() => { del(menu.e); setMenu(null); }}>Delete</button>
        </div>
      )}
      {dragOver && <div className="fx-droplay">Drop to upload to {dir === "." ? "the project root" : dir}</div>}
    </div>
  );
}

const CSS = `
.fx{position:absolute;inset:0;display:flex;flex-direction:column;background:var(--bg,#191a1d);color:var(--text,#e6e7ea);font-size:13px}
.fx.drag{outline:2px dashed #4f8ff7;outline-offset:-6px}
.fx-bar{display:flex;align-items:center;gap:6px;padding:8px 10px;border-bottom:1px solid var(--border-subtle,#26272b)}
.fx-ico{border:1px solid var(--border,#34353a);background:var(--bg-raised,#202126);color:var(--text);border-radius:7px;font-size:12px;padding:4px 8px;cursor:pointer;white-space:nowrap}
.fx-ico:hover:not(:disabled){border-color:#4f8ff7}
.fx-ico:disabled{opacity:.4;cursor:default}
.fx-crumbs{display:flex;align-items:center;gap:2px;overflow:hidden}
.fx-crumbs button{border:0;background:transparent;color:var(--text-muted,#b3b4b9);font:inherit;font-size:12.5px;padding:2px 4px;border-radius:5px;cursor:pointer;white-space:nowrap}
.fx-crumbs button:hover{background:var(--bg-raised,#202126);color:var(--text)}
.fx-sep{color:var(--text-faint,#6c6c75);margin:0 1px}
.fx-search{width:130px;background:var(--bg-raised,#202126);border:1px solid var(--border,#34353a);border-radius:7px;color:var(--text);font:inherit;font-size:12px;padding:4px 8px;outline:none}
.fx-seg{display:inline-flex;border:1px solid var(--border,#34353a);border-radius:7px;overflow:hidden}
.fx-seg button{border:0;background:transparent;color:var(--text-muted,#9a9b9f);font:inherit;padding:4px 8px;cursor:pointer}
.fx-seg button.on{background:#3a6fb5;color:#fff}
.fx-err{padding:6px 12px;font-size:12px;color:#ff8a8a;background:rgba(255,80,80,.08)}
.fx-body{flex:1;overflow:auto;padding:6px}
.fx-body.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(96px,1fr));gap:6px;align-content:start}
.fx-empty{display:flex;align-items:center;justify-content:center;gap:8px;height:120px;color:var(--text-faint,#8a8b90);font-size:12.5px;grid-column:1/-1}
.fx-spin{width:15px;height:15px;border-radius:50%;border:2px solid rgba(255,255,255,.18);border-top-color:rgba(255,255,255,.85);animation:fx-spin .7s linear infinite}
@keyframes fx-spin{to{transform:rotate(360deg)}}
.fx-row{display:flex;align-items:center;gap:9px;padding:6px 8px;border-radius:8px;cursor:default;user-select:none}
.fx-row.list:hover{background:var(--bg-raised,#202126)}
.fx-row.grid{flex-direction:column;gap:6px;text-align:center;padding:12px 6px}
.fx-row.grid:hover{background:var(--bg-raised,#202126)}
.fx-icon{width:18px;height:18px;flex:0 0 auto;color:#9aa0a6}
.fx-row.grid .fx-icon{width:40px;height:40px}
.fx-icon.dir{color:#7fb0ff}
.fx-icon.dir svg path{fill:#7fb0ff}
.fx-icon.code{color:#9b8cff}.fx-icon.img{color:#5ec9a7}.fx-icon.media{color:#ff9f6b}.fx-icon.data{color:#e0c060}.fx-icon.doc{color:#bcd}
.fx-name{font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fx-row.grid .fx-name{font-size:12px;max-width:100%;word-break:break-word;white-space:normal;line-height:1.2;max-height:2.4em;overflow:hidden}
.fx-rename{flex:1;background:#15161a;border:1px solid #4f8ff7;border-radius:5px;color:var(--text);font:inherit;font-size:13px;padding:2px 5px;outline:none}
.fx-menu{position:fixed;z-index:50;min-width:160px;background:var(--bg-raised,#202126);border:1px solid var(--border,#34353a);border-radius:10px;box-shadow:0 14px 34px rgba(0,0,0,.5);padding:5px}
.fx-menu button{display:block;width:100%;text-align:left;border:0;background:transparent;color:var(--text);font:inherit;font-size:12.5px;padding:7px 9px;border-radius:6px;cursor:pointer}
.fx-menu button:hover{background:#2f5b97;color:#fff}
.fx-menu button.danger{color:#ff8a8a}.fx-menu button.danger:hover{background:#7a2020;color:#fff}
.fx-menu-sep{height:1px;background:var(--border,#34353a);margin:4px 2px}
.fx-droplay{position:absolute;inset:8px;border-radius:12px;background:rgba(79,143,247,.12);display:flex;align-items:center;justify-content:center;font-size:14px;font-weight:600;color:#bcd6ff;pointer-events:none}
`;
