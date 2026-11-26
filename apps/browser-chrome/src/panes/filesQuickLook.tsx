/**
 * The Files tool's Quick Look panel: a resizable side panel previewing whatever is selected (image, markdown, SVG,
 * code, PDF, audio, video) with its metadata and the open / reveal actions. Previews are debounced so holding an
 * arrow key doesn't flood the Core, and size-capped so a stray 2 GB file never travels over SSH.
 */
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import DOMPurify from "dompurify";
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
import { clampQuickLook, errorText, formatBytes, formatModified, fsStat, kindLabel, readFileBlob } from "./filesModel.js";
import { languageForPath } from "./util.js";
import { applyMelonTheme, watchMelonTheme } from "./editorTheme.js";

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
    void import("monaco-editor")
      .then(async (monaco) => {
        if (!alive) return;
        applyMelonTheme(monaco);
        stop = watchMelonTheme(monaco);
        const out = await monaco.editor.colorize(shown, languageForPath(path), { tabSize: 2 });
        if (alive) setHtml(DOMPurify.sanitize(out));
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
      {shown.length < text.length && <div className="fx-ql-note">Showing the start of this file.</div>}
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

  useEffect(() => {
    if (!path) return;
    let alive = true;
    setPreview({ t: "loading" });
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
          if (kind === "binary") return setPreview({ t: "none", reason: "No preview for this file type." });
          const isMedia = kind === "image" || kind === "pdf" || kind === "video" || kind === "audio";
          if (isMedia) {
            if ((size ?? 0) > MEDIA_MAX_BYTES)
              return setPreview({ t: "none", reason: "This file is too large to preview." });
            const startedAt = Date.now();
            const r = await readFileBlob(client, spaceId, path, {
              signal: { get aborted() { return !alive; } },
              onProgress: (done, total) => alive && setLoadProgress({ done, total, startedAt }),
            });
            if (!alive) return;
            setPreview({
              t: "media",
              kind,
              mime: imageMimeFromBase64(r.head) ?? mimeForExt(path),
              blob: r.blob,
              size: r.size,
            });
            return;
          }
          if ((size ?? 0) > TEXT_MAX_BYTES)
            return setPreview({ t: "none", reason: "This file is too large to preview." });
          const r = await client.call("fs.read", { spaceId, path });
          if (!alive) return;
          if (looksBinary(r.content)) return setPreview({ t: "none", reason: "No preview for this file type." });
          setPreview({ t: "text", kind, text: r.content, lines: r.content.split("\n").length });
        } catch (e) {
          if (alive) setPreview({ t: "error", message: errorText(e) });
        }
      })();
    }, 120);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [client, spaceId, path, entryKind, knownSize, knownMtime, reloadKey]);

  return { preview, stat, loadProgress };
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
    <aside className="fx-ql" style={{ width: p.width }} aria-label="Quick Look">
      <div
        className="fx-ql-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize Quick Look"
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
            <div className="mln-empty__title">{p.selectionCount} items selected</div>
            {p.selectionSize != null && p.selectionSize > 0 && (
              <div className="mln-empty__hint">{formatBytes(p.selectionSize)} in total</div>
            )}
          </div>
        </div>
      ) : !entry ? (
        <div className="fx-ql-stage">
          <div className="mln-empty">
            <div className="mln-empty__icon">
              <Ico name="eye" size={22} />
            </div>
            <div className="mln-empty__hint">Select a file to preview it here.</div>
          </div>
        </div>
      ) : (
        <>
          <div className="fx-ql-stage">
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
                size={preview.size}
              />
            ) : preview.t === "text" ? (
              preview.kind === "markdown" || preview.kind === "svg" ? (
                <TextPreview kind={preview.kind} text={preview.text} path={entry.path} spaceId={p.spaceId} />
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
          <div className="fx-ql-info">
            <div className="fx-ql-title">
              <FileTypeIcon entry={entry} />
              <span>{entry.name}</span>
            </div>
            <dl className="fx-ql-meta">
              <dt>Kind</dt>
              <dd>{kindLabel(entry)}</dd>
              {entry.kind === "dir" && stat.items !== undefined && (
                <>
                  <dt>Contains</dt>
                  <dd>
                    {stat.items} {stat.items === 1 ? "item" : "items"}
                  </dd>
                </>
              )}
              {entry.kind === "file" && stat.size !== undefined && (
                <>
                  <dt>Size</dt>
                  <dd>{formatBytes(stat.size)}</dd>
                </>
              )}
              {preview.t === "text" && (
                <>
                  <dt>Lines</dt>
                  <dd>{preview.lines.toLocaleString()}</dd>
                </>
              )}
              {stat.mtime !== undefined && (
                <>
                  <dt>Modified</dt>
                  <dd>{formatModified(stat.mtime)}</dd>
                </>
              )}
              {(p.gitLabel || p.ignored) && (
                <>
                  <dt>Git</dt>
                  <dd>{p.ignored ? "Ignored" : p.gitLabel}</dd>
                </>
              )}
              <dt>Path</dt>
              <dd>{entry.path}</dd>
            </dl>
          </div>
          <div className="fx-ql-actions">
            <button className="mln-btn mln-btn--primary" onClick={(ev) => p.onOpen(entry, ev)}>
              Open
            </button>
            {p.remote ? (
              <button className="mln-btn" onClick={() => p.onDownload(entry)}>
                Download
              </button>
            ) : (
              <button className="mln-btn" onClick={() => p.onReveal(entry)}>
                Reveal in Finder
              </button>
            )}
          </div>
        </>
      )}
    </aside>
  );
}
