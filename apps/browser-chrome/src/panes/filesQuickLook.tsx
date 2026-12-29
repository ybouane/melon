/**
 * The Files tool's Quick Look panel: a resizable side panel previewing whatever is selected (image, markdown, SVG,
 * code, PDF, audio, video) with its metadata and the open / reveal actions. Previews are debounced so holding an
 * arrow key doesn't flood the Core, and size-capped so a stray 2 GB file never travels over SSH.
 */
import React, { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { sanitizeHtml } from "./safeHtml.js";
import { useClient } from "@melon/client";
import type { FsEntry, SpaceId } from "@melon/types";
import {
  classifyByExt,
  FileLoadProgress,
  imageMimeFromBase64,
  looksBinary,
  MediaPreview,
  mimeForExt,
  TextPreview,
  type LoadProgress,
} from "./filePreview.js";
import type { FileKind } from "./filePreview.js";
import { FileTypeIcon, Ico } from "./filesIcons.js";
import { clampQuickLook, errorText, formatBytes, formatModified, fsStat, kindLabel } from "./filesModel.js";
import { fileStore } from "./fileStore.js";
import { languageForPath } from "./util.js";
import { applyMelonTheme, watchMelonTheme } from "./editorTheme.js";
import { locale, t } from "@melon/i18n";

const TEXT_MAX_BYTES = 1_000_000; // above this a preview isn't worth reading
/** Media read for a preview up to this size (read in pieces, so it's memory, not the connection, that limits it). */
const MEDIA_MAX_BYTES = 512 * 1024 * 1024;
const CODE_PREVIEW_CHARS = 120_000;

type Preview =
  | { t: "loading" }
  | { t: "text"; kind: FileKind; text: string; lines: number }
  | { t: "media"; kind: FileKind; mime: string; blob: Blob; size: number }
  | { t: "none"; reason: string }
  | { t: "error"; message: string };

/** Code with Monaco's tokenizer colours: plain text at once, tokens when ready. */
function CodeView({ text, path }: { text: string; path: string }): ReactNode {
  const shown = text.length > CODE_PREVIEW_CHARS ? text.slice(0, CODE_PREVIEW_CHARS) : text;
  const [html, setHtml] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    let stop = () => {};
    setHtml(null);
    void import("../monaco-setup.js")
      .then(async ({ monaco }) => {
        if (!alive) return;
        applyMelonTheme(monaco);
        stop = watchMelonTheme(monaco);
        const out = await monaco.editor.colorize(shown, languageForPath(path), { tabSize: 2 });
        if (alive) setHtml(sanitizeHtml(out));
      })
      .catch(() => {
        /* the plain text stays */
      });
    return () => {
      alive = false;
      stop();
    };
  }, [shown, path]);
  return (
    <>
      {html !== null ? (
        <div className="fx-ql-code" dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <div className="fx-ql-code">{shown}</div>
      )}
      {shown.length < text.length && <div className="fx-ql-note">{t("Showing the start of this file.")}</div>}
    </>
  );
}

function usePreview(spaceId: SpaceId, entry: FsEntry | null, reloadKey: number) {
  const client = useClient();
  const [preview, setPreview] = useState<Preview>({ t: "loading" });
  const [loadProgress, setLoadProgress] = useState<LoadProgress | null>(null);
  const [stat, setStat] = useState<{ size?: number; mtime?: number; items?: number }>({});
  const path = entry?.path;
  const entryKind = entry?.kind;
  const knownSize = entry?.size;
  const knownMtime = entry?.mtime;
  const shownPath = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!path) return;
    let alive = true;
    const stop = new AbortController();
    // The same file asked for again (it may have changed) stays on screen until the answer: a video keeps playing.
    if (shownPath.current !== path) setPreview({ t: "loading" });
    shownPath.current = path;
    setLoadProgress(null);
    setStat({ size: knownSize, mtime: knownMtime });
    const timer = setTimeout(() => {
      void (async () => {
        try {
          if (entryKind === "dir") {
            const [children, st] = await Promise.all([
              client.call("fs.tree", { spaceId, dir: path }),
              knownMtime === undefined ? fsStat(client, spaceId, path) : null,
            ]);
            if (!alive) return;
            setStat({ mtime: knownMtime ?? st?.mtime, items: children.length });
            setPreview({ t: "none", reason: "" });
            return;
          }
          // Listings over SSH carry no size or date; ask, then decide what's safe to pull.
          let size = knownSize;
          if (size === undefined || knownMtime === undefined) {
            const st = await fsStat(client, spaceId, path);
            if (!alive) return;
            size = size ?? st?.size;
            setStat({ size, mtime: knownMtime ?? st?.mtime });
          }
          const kind = classifyByExt(path);
          if (kind === "binary") return setPreview({ t: "none", reason: t("No preview for this file type.") });
          const isMedia = kind === "image" || kind === "pdf" || kind === "video" || kind === "audio";
          if (isMedia) {
            if ((size ?? 0) > MEDIA_MAX_BYTES)
              return setPreview({ t: "none", reason: t("This file is too large to preview.") });
            const startedAt = Date.now();
            const r = await fileStore(client).get(spaceId, path, {
              signal: stop.signal,
              onProgress: (done, total) => alive && setLoadProgress({ done, total, startedAt }),
            });
            if (!alive) return;
            const mime = imageMimeFromBase64(r.head) ?? mimeForExt(path);
            setPreview((was) =>
              was.t === "media" && was.blob === r.blob ? was : { t: "media", kind, mime, blob: r.blob, size: r.size },
            );
            return;
          }
          if ((size ?? 0) > TEXT_MAX_BYTES)
            return setPreview({ t: "none", reason: t("This file is too large to preview.") });
          const r = await client.call("fs.read", { spaceId, path });
          if (!alive) return;
          if (looksBinary(r.content)) return setPreview({ t: "none", reason: t("No preview for this file type.") });
          setPreview({ t: "text", kind, text: r.content, lines: r.content.split("\n").length });
        } catch (e) {
          if (alive) setPreview({ t: "error", message: errorText(e) });
        }
      })();
    }, 120);
    return () => {
      alive = false;
      stop.abort();
      clearTimeout(timer);
    };
  }, [client, spaceId, path, entryKind, knownSize, knownMtime, reloadKey]);

  return { preview, stat, loadProgress };
}


const downloadLabel = (pct: number | null | undefined): string =>
  pct === undefined ? t("Download") : pct === null ? t("Downloading…") : t("Downloading {pct}%", { pct });

/** The preview itself (image, media, Markdown, code…), shared by the Quick Look panel and the preview window. */
function PreviewStage({
  entry,
  preview,
  loadProgress,
  spaceId,
  onContextMenu,
}: {
  entry: FsEntry;
  preview: Preview;
  loadProgress: LoadProgress | null;
  spaceId: SpaceId;
  onContextMenu?: (entry: FsEntry, x: number, y: number, image: Blob | null) => void;
}): ReactNode {
  const onMenu = onContextMenu
    ? (ev: ReactMouseEvent) => {
        ev.preventDefault();
        ev.stopPropagation();
        onContextMenu(entry, ev.clientX, ev.clientY, preview.t === "media" && preview.kind === "image" ? preview.blob : null);
      }
    : undefined;
  return (
    <div className="fx-ql-stage" onContextMenu={onMenu}>
            {preview.t === "loading" ? (
              <FileLoadProgress
                progress={loadProgress}
                name={entry.name}
                placeholder={
                  <div className="fx-ql-skel">
                    {[92, 76, 84, 58, 70].map((w) => (
                      <span key={w} className="mln-skeleton" style={{ width: `${w}%` }} />
                    ))}
                  </div>
                }
              />
            ) : preview.t === "media" ? (
              <MediaPreview
                kind={preview.kind}
                mime={preview.mime}
                blob={preview.blob}
                name={entry.name}
                path={entry.path}
                size={preview.size}
              />
            ) : preview.t === "text" ? (
              preview.kind === "markdown" || preview.kind === "svg" ? (
                <TextPreview kind={preview.kind} text={preview.text} path={entry.path} spaceId={spaceId} />
              ) : (
                <CodeView text={preview.text} path={entry.path} />
              )
            ) : preview.t === "error" ? (
              <div className="mln-empty">
                <div className="mln-empty__icon">
                  <Ico name="error" size={22} />
                </div>
                <div className="mln-empty__hint">{preview.message}</div>
              </div>
            ) : (
              <div className="mln-empty">
                <div className="mln-empty__icon">
                  <FileTypeIcon entry={entry} size={24} />
                </div>
                {preview.reason && <div className="mln-empty__hint">{preview.reason}</div>}
              </div>
            )}
          </div>
  );
}

export interface QuickLookProps {
  spaceId: SpaceId;
  entry: FsEntry | null;
  selectionCount: number;
  selectionSize?: number;
  gitLabel?: string;
  ignored?: boolean;
  remote: boolean;
  width: number;
  reloadKey: number;
  onResize: (w: number) => void;
  onResizeEnd: (w: number) => void;
  onOpen: (e: FsEntry, ev?: { metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; button?: number }) => void;
  onReveal: (e: FsEntry) => void;
  onDownload: (e: FsEntry) => void;
  /** Set while the shown file is downloading (null: how far isn't known). */
  downloadPercent?: number | null;
  /** Right-click on the preview (`image` is the shown image, for Copy Image). */
  onContextMenu?: (entry: FsEntry, x: number, y: number, image: Blob | null) => void;
}

export function QuickLook(p: QuickLookProps): ReactNode {
  const { entry } = p;
  const { preview, stat, loadProgress } = usePreview(p.spaceId, entry, p.reloadKey);
  const widthRef = useRef(p.width);
  widthRef.current = p.width;

  const startResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startW = widthRef.current;
    const move = (ev: PointerEvent) => p.onResize(clampQuickLook(startW + (startX - ev.clientX)));
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      p.onResizeEnd(widthRef.current);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  };

  return (
    <aside className="fx-ql" style={{ width: p.width }} aria-label={t("Quick Look")}>
      <div
        className="fx-ql-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label={t("Resize Quick Look")}
        tabIndex={0}
        onPointerDown={startResize}
        onKeyDown={(e) => {
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
          e.preventDefault();
          e.stopPropagation();
          p.onResizeEnd(clampQuickLook(p.width + (e.key === "ArrowLeft" ? 24 : -24)));
        }}
      />
      {p.selectionCount > 1 ? (
        <div className="fx-ql-stage">
          <div className="mln-empty">
            <div className="mln-empty__icon">
              <Ico name="file" size={22} />
            </div>
            <div className="mln-empty__title">{t("{selectionCount} items selected", { selectionCount: p.selectionCount })}</div>
            {p.selectionSize != null && p.selectionSize > 0 && (
              <div className="mln-empty__hint">{t("{value} in total", { value: formatBytes(p.selectionSize) })}</div>
            )}
          </div>
        </div>
      ) : !entry ? (
        <div className="fx-ql-stage">
          <div className="mln-empty">
            <div className="mln-empty__icon">
              <Ico name="eye" size={22} />
            </div>
            <div className="mln-empty__hint">{t("Select a file to preview it here.")}</div>
          </div>
        </div>
      ) : (
        <>
          <PreviewStage entry={entry} preview={preview} loadProgress={loadProgress} spaceId={p.spaceId} onContextMenu={p.onContextMenu} />
          <div className="fx-ql-info">
            <div className="fx-ql-title">
              <FileTypeIcon entry={entry} />
              <span>{entry.name}</span>
            </div>
            <dl className="fx-ql-meta">
              <dt>{t("Kind")}</dt>
              <dd>{kindLabel(entry)}</dd>
              {entry.kind === "dir" && stat.items !== undefined && (
                <>
                  <dt>{t("Contains")}</dt>
                  <dd>
                    {stat.items} {stat.items === 1 ? t("item") : t("items")}
                  </dd>
                </>
              )}
              {entry.kind === "file" && stat.size !== undefined && (
                <>
                  <dt>{t("Size")}</dt>
                  <dd>{formatBytes(stat.size)}</dd>
                </>
              )}
              {preview.t === "text" && (
                <>
                  <dt>{t("Lines")}</dt>
                  <dd>{preview.lines.toLocaleString(locale())}</dd>
                </>
              )}
              {stat.mtime !== undefined && (
                <>
                  <dt>{t("Modified")}</dt>
                  <dd>{formatModified(stat.mtime)}</dd>
                </>
              )}
              {(p.gitLabel || p.ignored) && (
                <>
                  <dt>Git</dt>
                  <dd>{p.ignored ? t("Ignored") : p.gitLabel}</dd>
                </>
              )}
              <dt>{t("Path")}</dt>
              <dd>{entry.path}</dd>
            </dl>
          </div>
          <div className="fx-ql-actions">
            <button className="mln-btn mln-btn--primary" onClick={(ev) => p.onOpen(entry, ev)}>{t("Open")}</button>
            {p.remote ? (
              <button className="mln-btn" disabled={p.downloadPercent !== undefined} onClick={() => p.onDownload(entry)}>
                {downloadLabel(p.downloadPercent)}
              </button>
            ) : (
              <button className="mln-btn" onClick={() => p.onReveal(entry)}>{t("Reveal in Finder")}</button>
            )}
          </div>
        </>
      )}
    </aside>
  );
}

/**
 * A file opened from Files, previewed in a window over the list: ← and → (or the side buttons) step through the
 * folder's files, Esc closes, ⌘↩ opens it in the Editor. Right-click for Copy Image, Copy Path, Download….
 */
export function PreviewModal(p: {
  spaceId: SpaceId;
  files: FsEntry[];
  index: number;
  onIndex: (i: number) => void;
  onClose: () => void;
  onOpen: (e: FsEntry) => void;
  onDownload: (e: FsEntry) => void;
  downloadPercent?: number | null;
  onContextMenu?: (entry: FsEntry, x: number, y: number, image: Blob | null) => void;
}): ReactNode {
  const entry = p.files[p.index] ?? null;
  const { preview, loadProgress } = usePreview(p.spaceId, entry, 0);
  const n = p.files.length;
  const box = useRef<HTMLDivElement>(null);
  const go = (d: number) => n > 1 && p.onIndex((p.index + d + n) % n);
  useEffect(() => {
    box.current?.focus({ preventScroll: true });
  }, []);
  const onKey = (e: React.KeyboardEvent) => {
    if ((e.target as HTMLElement).closest("input,textarea,video,audio")) return;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") go(1);
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") go(-1);
    else if (e.key === "Escape" || (e.key === " " && !e.metaKey)) p.onClose();
    else if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && entry) p.onOpen(entry);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  if (!entry) return null;
  return (
    <div className="fx-pv" role="dialog" aria-modal="true" aria-label={t("Preview of {name}", { name: entry.name })} onMouseDown={(e) => e.target === e.currentTarget && p.onClose()}>
      <div className="fx-pv-box" ref={box} tabIndex={-1} onKeyDown={onKey}>
        <header className="fx-pv-bar">
          <FileTypeIcon entry={entry} />
          <span className="fx-pv-name" title={entry.path}>{entry.name}</span>
          {n > 1 && <span className="fx-pv-count">{t("{value} of {n}", { value: p.index + 1, n })}</span>}
          <span className="fx-pv-spacer" />
          <button className="mln-btn" disabled={p.downloadPercent !== undefined} onClick={() => p.onDownload(entry)} title={t("Download")}>
            {downloadLabel(p.downloadPercent)}
          </button>
          <button className="mln-btn mln-btn--primary" onClick={() => p.onOpen(entry)} title={t("Open in Editor (⌘↩)")}>{t("Open")}</button>
          <button className="mln-icon-btn" onClick={p.onClose} title={t("Close (Esc)")} aria-label={t("Close")}><Ico name="close" /></button>
        </header>
        <div className="fx-pv-body">
          {n > 1 && (
            <button className="fx-pv-nav fx-pv-prev" onClick={() => go(-1)} aria-label={t("Previous file")} title={t("Previous (←)")}>
              <Ico name="chevron" size={16} />
            </button>
          )}
          <PreviewStage entry={entry} preview={preview} loadProgress={loadProgress} spaceId={p.spaceId} onContextMenu={p.onContextMenu} />
          {n > 1 && (
            <button className="fx-pv-nav fx-pv-next" onClick={() => go(1)} aria-label={t("Next file")} title={t("Next (→)")}>
              <Ico name="chevron" size={16} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** Put an image on the clipboard (as PNG, the one image type every app takes). */
export async function copyImageBlob(blob: Blob): Promise<void> {
  let png = blob;
  if (blob.type !== "image/png") {
    const bmp = await createImageBitmap(blob);
    const c = document.createElement("canvas");
    c.width = bmp.width;
    c.height = bmp.height;
    c.getContext("2d")!.drawImage(bmp, 0, 0);
    png = await new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("no image"))), "image/png"));
  }
  await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
}
