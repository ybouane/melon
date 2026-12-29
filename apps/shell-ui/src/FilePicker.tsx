/**
 * Melon's file picker, as macOS's FilePicker (macos/Sources/Melon/UI/FilePicker.swift): the current Space's folder in a
 * glass card over the dimmed window — "Find a file" first (this folder's names, then the whole project's, from
 * `search.files`), the folder's path as crumbs under it with New Folder and Open in a Files tab, the entries (folders
 * first, as the Core lists them), and the keys at the bottom. A file opens in the editor, a folder opens in place.
 * Rename in the row; Move…, New Folder and Delete ask in a small sheet in the card (the Mac's alerts). Works for remote
 * Spaces too: everything goes through the Core (`fs.*`).
 */
import type { Host } from "@melon/bridge";
import { forwardRef, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { callCore } from "./core.js";
import { Icon, type IconName } from "./icons.js";
import { showMenu } from "./menu.js";
import "./file-picker.css";
import { t as tr } from "@melon/i18n";

interface FsEntry {
  path: string;
  name: string;
  kind: "dir" | "file";
}

/** The icon of a file's kind (FilePicker.iconFor). */
function iconFor(name: string): IconName {
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  if (["swift", "ts", "tsx", "js", "jsx", "py", "rs", "go", "c", "cpp", "h", "mm", "java", "rb"].includes(ext)) return "chevron.left.forwardslash.chevron.right";
  if (["png", "jpg", "jpeg", "gif", "svg", "webp", "heic"].includes(ext)) return "photo";
  if (["md", "txt", "rtf"].includes(ext)) return "doc.text";
  if (["json", "yaml", "yml", "toml", "xml"].includes(ext)) return "curlybraces";
  if (["mp4", "mov", "webm", "mp3", "wav"].includes(ext)) return "play.rectangle";
  if (ext === "pdf") return "doc.richtext";
  if (["zip", "tar", "gz"].includes(ext)) return "archivebox";
  return "doc";
}

const parentOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".");
const join = (dir: string, name: string) => (dir === "." ? name : `${dir}/${name}`);

type Ask =
  | { kind: "delete"; entry: FsEntry }
  | { kind: "move"; entry: FsEntry; value: string }
  | { kind: "folder"; value: string };

interface Props {
  host: Host;
  spaceId: string;
  /** The ssh host of a remote Space, shown at the footer's right. */
  remote?: string;
  /** Opens a tool tab (`melon://<kind>/?…`). */
  openTool(kind: "editor" | "files", params: Record<string, string>): void;
  close(): void;
}

export const FilePicker = forwardRef<HTMLDivElement, Props>(function FilePicker({ host, spaceId, remote, openTool, close }, ref) {
  const [dir, setDir] = useState(".");
  const [entries, setEntries] = useState<FsEntry[] | null>(null);
  const [filter, setFilter] = useState("");
  const [hits, setHits] = useState<string[]>([]);
  const [sel, setSel] = useState(0);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);

  const load = useCallback(
    (to: string) => {
      setEntries(null);
      callCore<FsEntry[]>(host, "fs.tree", { spaceId, dir: to })
        .then((got) => setEntries(Array.isArray(got) ? got : []))
        .catch(() => setEntries([]));
      setDir(to);
      setSel(0);
      search.current?.focus();
    },
    [host, spaceId],
  );
  useEffect(() => load("."), [load]);

  // The whole project's matches, for two characters or more, 140 ms after the typing stops.
  useEffect(() => {
    const q = filter.trim();
    if (q.length < 2) return setHits([]);
    const t = setTimeout(() => {
      callCore<string[]>(host, "search.files", { spaceId, query: q, limit: 30 })
        .then((got) => setHits(Array.isArray(got) ? got : []))
        .catch(() => setHits([]));
    }, 140);
    return () => clearTimeout(t);
  }, [host, spaceId, filter]);

  const shown = useMemo<FsEntry[]>(() => {
    const all = entries ?? [];
    const q = filter.trim().toLowerCase();
    if (!q) return all;
    const here = all.filter((e) => e.name.toLowerCase().includes(q));
    const seen = new Set(here.map((e) => e.path));
    const far = hits.filter((p) => !seen.has(p)).map<FsEntry>((p) => ({ path: p, name: p.split("/").pop() ?? p, kind: "file" }));
    return [...here, ...far];
  }, [entries, filter, hits]);

  useEffect(() => setSel(0), [filter]);
  // The selection stays in view, centred.
  useLayoutEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-row="${sel}"]`)?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  const activate = (e: FsEntry) => {
    if (e.kind === "dir") {
      setFilter("");
      load(e.path);
    } else {
      openTool("editor", { path: e.path });
      close();
    }
  };
  const reload = () => load(dir);
  const run = (p: Promise<unknown>) => p.catch(() => undefined).finally(reload);

  const rowMenu = (e: React.MouseEvent, entry: FsEntry, i: number) => {
    e.preventDefault();
    setSel(i);
    showMenu(host.send, e, [
      { label: entry.kind === "dir" ? tr("Open Folder") : tr("Open File"), run: () => activate(entry) },
      { label: tr("Rename…"), run: () => setRenaming(entry.path) },
      { label: tr("Move…"), run: () => setAsk({ kind: "move", entry, value: entry.path }) },
      null,
      { label: tr("Delete"), destructive: true, run: () => setAsk({ kind: "delete", entry }) },
    ]);
  };

  const answer = (ok: boolean) => {
    const a = ask;
    setAsk(null);
    search.current?.focus();
    if (!ok || !a) return;
    if (a.kind === "delete") return void run(callCore(host, "fs.delete", { spaceId, path: a.entry.path }));
    const value = a.value.trim();
    if (!value) return;
    if (a.kind === "move") void run(callCore(host, "fs.rename", { spaceId, from: a.entry.path, to: value }));
    else void run(callCore(host, "fs.mkdir", { spaceId, path: join(dir, value) }));
  };

  const crumbs = dir === "." ? [] : dir.split("/");
  const loading = entries === null;

  return (
    <div
      ref={ref}
      className="file-picker glass"
      role="dialog"
      aria-label={tr("Open a file")}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !renaming && !ask) {
          e.preventDefault();
          close();
        }
      }}
    >
      <div className="fp-search">
        <Icon name="magnifyingglass" size={17} weight="medium" />
        <input
          ref={search}
          autoFocus
          placeholder={tr("Find a file")}
          value={filter}
          spellCheck={false}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => {
            if (renaming || ask) return;
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setSel((s) => Math.min(s + 1, Math.max(shown.length - 1, 0)));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setSel((s) => Math.max(s - 1, 0));
            } else if (e.key === "Enter") {
              e.preventDefault();
              const pick = shown[sel];
              if (pick) activate(pick);
            } else if (e.key === "Backspace" && !filter && dir !== ".") {
              e.preventDefault();
              load(parentOf(dir));
            }
          }}
        />
        {filter && (
          <button className="fp-clear" title={tr("Clear search")} aria-label={tr("Clear search")} onClick={() => setFilter("")}>
            <Icon name="xmark.circle.fill" size={16} />
          </button>
        )}
      </div>
      <div className="fp-crumbs">
        <button className={crumbs.length ? "fp-crumb" : "fp-crumb on"} onClick={() => load(".")}>{tr("Project")}</button>
        {crumbs.map((c, i) => (
          <span key={i} className="fp-crumb-step">
            <Icon name="chevron.right" size={10} weight="semibold" />
            <button className={i === crumbs.length - 1 ? "fp-crumb on" : "fp-crumb"} onClick={() => load(crumbs.slice(0, i + 1).join("/"))}>
              {c}
            </button>
          </span>
        ))}
        <span className="fp-spacer" />
        <button className="fp-icon" title={tr("New Folder")} aria-label={tr("New Folder")} onClick={() => setAsk({ kind: "folder", value: "" })}>
          <Icon name="folder.badge.plus" size={15} />
        </button>
        <button
          className="fp-icon"
          title={tr("Open in a Files tab")}
          aria-label={tr("Open in a Files tab")}
          onClick={() => {
            openTool("files", dir === "." ? {} : { dir });
            close();
          }}
        >
          <Icon name="arrow.up.left.and.arrow.down.right" size={15} />
        </button>
      </div>
      <div className="fp-list" ref={list} role="listbox">
        {loading ? (
          Array.from({ length: 6 }, (_, i) => (
            <div key={i} className="fp-skeleton">
              <i />
              <b style={{ width: 120 + ((i * 53) % 150) }} />
            </div>
          ))
        ) : shown.length === 0 ? (
          <div className="fp-empty">
            <Icon name={filter ? "magnifyingglass" : "folder"} size={25} />
            <span>{filter ? tr("No files match “{filter}”", { filter }) : tr("This folder is empty")}</span>
          </div>
        ) : (
          shown.map((e, i) => {
            const far = parentOf(e.path) !== dir;
            return (
              <div
                key={e.path}
                data-row={i}
                role="option"
                aria-selected={i === sel}
                className={i === sel ? "fp-row on" : "fp-row"}
                onClick={() => {
                  setSel(i);
                  if (renaming !== e.path) activate(e);
                }}
                onContextMenu={(ev) => rowMenu(ev, e, i)}
              >
                <span className={e.kind === "dir" ? "fp-ico dir" : "fp-ico"}>
                  <Icon name={e.kind === "dir" ? "folder.fill" : iconFor(e.name)} size={16} />
                </span>
                {renaming === e.path ? (
                  <input
                    className="fp-rename"
                    autoFocus
                    defaultValue={e.name}
                    onFocus={(ev) => ev.currentTarget.select()}
                    onClick={(ev) => ev.stopPropagation()}
                    onKeyDown={(ev) => {
                      ev.stopPropagation();
                      if (ev.key === "Escape") {
                        ev.preventDefault();
                        setRenaming(null);
                        search.current?.focus();
                      } else if (ev.key === "Enter") {
                        ev.preventDefault();
                        const nm = ev.currentTarget.value.trim();
                        setRenaming(null);
                        if (nm && nm !== e.name) void run(callCore(host, "fs.rename", { spaceId, from: e.path, to: join(dir, nm) }));
                        else search.current?.focus();
                      }
                    }}
                    onBlur={() => setRenaming(null)}
                  />
                ) : (
                  <span className="fp-name">
                    {e.name}
                    {far && <span className="fp-where">{parentOf(e.path)}</span>}
                  </span>
                )}
                {e.kind === "dir" && <Icon className="fp-chev" name="chevron.right" size={12} weight="semibold" />}
              </div>
            );
          })
        )}
      </div>
      <div className="fp-foot">
        <span className="fp-hint">
          <Icon name="arrow.up.arrow.down" size={11} weight="semibold" />{tr("Navigate")}</span>
        <span className="fp-hint">
          <Icon name="return" size={11} weight="semibold" />{tr("Open")}</span>
        {dir !== "." && !filter && (
          <span className="fp-hint">
            <Icon name="delete.left" size={11} weight="semibold" />{tr("Up a folder")}</span>
        )}
        <span className="fp-spacer" />
        {remote && (
          <span className="fp-hint">
            <Icon name="network" size={11} weight="semibold" />
            {remote}
          </span>
        )}
      </div>
      {ask && (
        <div className="fp-ask-scrim" onPointerDown={() => answer(false)}>
          <div className="fp-ask" role="alertdialog" onPointerDown={(e) => e.stopPropagation()}>
            <b>{ask.kind === "delete" ? tr("Delete “{name}”?", { name: ask.entry.name }) : ask.kind === "move" ? tr("Move “{name}”", { name: ask.entry.name }) : tr("New Folder")}</b>
            <p>
              {ask.kind === "delete" ? ask.entry.kind === "dir" ? tr("This folder and its contents will be deleted.") : tr("This file will be deleted.") : ask.kind === "move" ? tr("New path (relative to the project root)") : tr("Folder name")}
            </p>
            {ask.kind !== "delete" && (
              <input
                autoFocus
                value={ask.value}
                spellCheck={false}
                onChange={(e) => setAsk({ ...ask, value: e.target.value })}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === "Enter") answer(true);
                  else if (e.key === "Escape") answer(false);
                }}
              />
            )}
            <div className="fp-ask-buttons">
              <button onClick={() => answer(false)}>{tr("Cancel")}</button>
              <button
                className={ask.kind === "delete" ? "danger" : "primary"}
                autoFocus={ask.kind === "delete"}
                onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), answer(false))}
                onClick={() => answer(true)}
              >
                {ask.kind === "delete" ? tr("Delete") : tr("OK")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
});
