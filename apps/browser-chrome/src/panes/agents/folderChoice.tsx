/**
 * The folder a new session runs in: the Space's folder unless another is picked here. A chip on the start screen opens a
 * small browser of folders (the Space's machine, local or over SSH): click one to go in, "Up" to leave it, "Use this
 * folder" to pick it. `value` is "." (the Space's folder) or an absolute path.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useClient } from "@melon/client";
import type { SpaceId } from "@melon/types";
import { LineIcon } from "../gitIcons.js";
import { t as tr } from "@melon/i18n";

const sep = (p: string) => (p.includes("\\") && !p.includes("/") ? "\\" : "/");
const trimEnd = (p: string) => (p.length > 1 && /[\\/]$/.test(p) && !/^[A-Za-z]:[\\/]$/.test(p) ? p.slice(0, -1) : p);
export const joinPath = (dir: string, name: string): string => (/[\\/]$/.test(dir) ? dir + name : dir + sep(dir) + name);
export function parentPath(p: string): string | null {
  const t = trimEnd(p);
  const i = Math.max(t.lastIndexOf("/"), t.lastIndexOf("\\"));
  if (i < 0 || t === "/" || /^[A-Za-z]:[\\/]?$/.test(t)) return null;
  return i === 0 ? "/" : /^[A-Za-z]:$/.test(t.slice(0, i)) ? t.slice(0, i) + t[i] : t.slice(0, i);
}
const baseOf = (p: string) => trimEnd(p).split(/[\\/]/).filter(Boolean).pop() ?? p;

export function FolderChoice(props: {
  spaceId: string;
  /** "." for the Space's own folder, else the absolute folder picked. */
  value: string;
  onChange(value: string): void;
}): ReactNode {
  const client = useClient();
  const [root, setRoot] = useState<string | null>(null); // the Space's folder, absolute
  const [open, setOpen] = useState(false);
  const [dir, setDir] = useState<string>("");
  const [dirs, setDirs] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    void client
      .call("spaces.get", { id: props.spaceId as SpaceId })
      .then((s) => live && setRoot(s?.folder?.path ?? null))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [client, props.spaceId]);

  const here = props.value === "." ? root : props.value;
  useEffect(() => {
    if (!open || !dir) return;
    let live = true;
    setError(null);
    void client
      .call("fs.tree", { spaceId: props.spaceId as SpaceId, dir })
      .then((entries) => live && setDirs(entries.filter((e) => e.kind === "dir").map((e) => e.name).sort((a, b) => a.localeCompare(b))))
      .catch((e) => {
        if (!live) return;
        setDirs([]);
        setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      live = false;
    };
  }, [open, dir, client, props.spaceId]);

  useEffect(() => {
    if (!open) return;
    const off = (e: PointerEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("pointerdown", off, true);
    window.addEventListener("keydown", esc, true);
    return () => {
      window.removeEventListener("pointerdown", off, true);
      window.removeEventListener("keydown", esc, true);
    };
  }, [open]);

  const up = dir ? parentPath(dir) : null;
  const custom = props.value !== ".";
  return (
    <div className="ag-folder" ref={box}>
      <button
        className={`ag-folder__chip${custom ? " is-custom" : ""}`}
        title={here ? tr("New sessions run in {here}", { here }) : tr("Choose the folder the session runs in")}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          setDir(here ?? "");
          setOpen((o) => !o);
        }}
      >
        <LineIcon name="folder" size={12} />
        <span>{here ? baseOf(here) : tr("Folder")}</span>
        <span className="ag-folder__caret">▾</span>
      </button>
      {open && (
        <div className="ag-folder__pop mln-pop" role="dialog" aria-label={tr("Choose a folder")}>
          <div className="ag-folder__path" title={dir}>{dir || "…"}</div>
          <div className="ag-folder__list">
            {up !== null && (
              <button className="ag-folder__row mln-pop__item" onClick={() => setDir(up)}>
                <LineIcon name="folder" size={12} /> ..
              </button>
            )}
            {dirs.map((n) => (
              <button key={n} className="ag-folder__row mln-pop__item" onClick={() => setDir(joinPath(dir, n))}>
                <LineIcon name="folder" size={12} /> {n}
              </button>
            ))}
            {!dirs.length && !error && <div className="ag-folder__empty">{tr("No folders in here")}</div>}
            {error && <div className="ag-folder__empty">{error}</div>}
          </div>
          <div className="ag-folder__foot">
            {custom && (
              <button
                className="mln-btn"
                onClick={() => {
                  props.onChange(".");
                  setOpen(false);
                }}
              >{tr("Space's folder")}</button>
            )}
            <button
              className="mln-btn mln-btn--primary"
              disabled={!dir}
              onClick={() => {
                props.onChange(dir === root ? "." : dir);
                setOpen(false);
              }}
            >{tr("Use this folder")}</button>
          </div>
        </div>
      )}
    </div>
  );
}

export const folderChoiceCss = `
.ag-folder{position:relative;align-self:center}
.ag-folder__chip{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;border:1px solid var(--line);background:transparent;color:var(--soft,inherit);font:500 12px var(--font-ui);cursor:pointer}
.ag-folder__chip:hover,.ag-folder__chip.is-custom{color:var(--text,inherit);background:var(--hover,rgba(127,127,127,.12))}
.ag-folder__caret{font-size:9px;opacity:.7}
.ag-folder__pop{position:absolute;z-index:30;top:calc(100% + 6px);left:50%;transform:translateX(-50%);width:min(340px,86vw);padding:8px;display:flex;flex-direction:column;gap:6px}
.ag-folder__path{font:500 11px var(--font-mono,monospace);opacity:.7;padding:2px 6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ag-folder__list{max-height:220px;overflow:auto;display:flex;flex-direction:column}
.ag-folder__row{display:flex;align-items:center;gap:8px;padding:6px 8px;border:0;background:transparent;color:inherit;text-align:left;border-radius:8px;font:13px var(--font-ui);cursor:pointer}
.ag-folder__empty{padding:10px;opacity:.6;font-size:12px}
.ag-folder__foot{display:flex;justify-content:flex-end;gap:6px}
`;
