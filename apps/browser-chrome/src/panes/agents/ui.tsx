/**
 * Small pieces the agent pane's views share: the spinner, step glyphs, copy button, +/- counts, images and the
 * lightbox, the user's message bubble, and the plain diff view.
 */
import { useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { baseName, type StepIcon } from "../agentModel.js";
import { LineIcon } from "../gitIcons.js";
import type { AgentImage } from "@melon/types";
import { ProseCtx } from "./context.js";
import { t } from "@melon/i18n";

/** Premium animated indicator — a dual-arc conic ring with a soft glow (not the overused spinner glyph). */
export function Spinner({ size = 14, color }: { size?: number; color?: string }): ReactNode {
  return <span className="agent-spinner" style={{ width: size, height: size, ...(color ? { color } : {}) }} />;
}

/** Line icons the work log needs on top of the Git tool's set (16px grid, 1.6 stroke). */
export const STEP_PATHS: Record<StepIcon, string> = {
  file: "M4 2.25h5l3.25 3.25v8.25H4ZM9 2.25V5.5h3.25",
  edit: "M3 13l.75-3L10.5 3.25l2.25 2.25L6 12.25ZM9.25 4.5l2.25 2.25",
  terminal: "M2.5 3.25h11v9.5h-11ZM5 6.25 7 8l-2 1.75M8.5 10h2.5",
  search: "M7 2.75a4.25 4.25 0 1 0 0 8.5 4.25 4.25 0 0 0 0-8.5ZM10.25 10.25 13.5 13.5",
  globe:
    "M8 2.25a5.75 5.75 0 1 0 0 11.5 5.75 5.75 0 0 0 0-11.5ZM2.25 8h11.5M8 2.25c1.6 1.6 2.4 3.5 2.4 5.75S9.6 12.15 8 13.75M8 2.25C6.4 3.85 5.6 5.75 5.6 8s.8 4.15 2.4 5.75",
  agent:
    "M8 2.5l1.3 3.2L12.5 7 9.3 8.3 8 11.5 6.7 8.3 3.5 7l3.2-1.3ZM12.5 11l.55 1.45L14.5 13l-1.45.55L12.5 15l-.55-1.45L10.5 13l1.45-.55Z",
  list: "M6 4h7M6 8h7M6 12h7M3 4h.01M3 8h.01M3 12h.01",
  tool: "M10.75 2.75a3 3 0 0 0-2.9 3.8L3 11.4 4.6 13l4.85-4.85a3 3 0 0 0 3.8-2.9l-1.7 1.7-1.75-.25-.25-1.75Z",
};
export function StepGlyph({ icon, size = 14 }: { icon: StepIcon; size?: number }): ReactNode {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d={STEP_PATHS[icon]} />
    </svg>
  );
}

export const SEND_SVG =
  '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M8 13V3.5M3.75 7.5 8 3.25l4.25 4.25"/></svg>';
export const STOP_SVG =
  '<svg viewBox="0 0 16 16" width="12" height="12"><rect x="3" y="3" width="10" height="10" rx="2.25" fill="currentColor"/></svg>';
export const PAPERCLIP_SVG =
  '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M13 7.5 8.1 12.4a3 3 0 0 1-4.25-4.25l5.3-5.3a2 2 0 0 1 2.85 2.85l-5.3 5.3a1 1 0 0 1-1.4-1.4L10.2 4.7"/></svg>';
export const SHIELD_SVG =
  '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M8 2 13 4v3.5c0 3-2 5.2-5 6.5-3-1.3-5-3.5-5-6.5V4Z"/></svg>';

export const dirOf = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

export function DiffText({ diff }: { diff: string }): ReactNode {
  const lines = diff.split("\n");
  const shown = lines.slice(0, 800);
  return (
    <pre className="ag-diff" aria-label={t("Changes made in this turn")}>
      {shown.map((l, i) => (
        <div
          key={i}
          className={
            l.startsWith("+++") || l.startsWith("---") || l.startsWith("diff ")
              ? "is-meta"
              : l.startsWith("@@")
                ? "is-hunk"
                : l.startsWith("+")
                  ? "is-add"
                  : l.startsWith("-")
                    ? "is-del"
                    : ""
          }
        >
          {l || " "}
        </div>
      ))}
      {lines.length > shown.length && (
        <div className="is-meta">… {lines.length - shown.length} more lines. Use Review changes.</div>
      )}
    </pre>
  );
}

export function Counts({ add, del }: { add: number; del: number }): ReactNode {
  if (!add && !del) return null;
  return (
    <span className="ag-counts">
      {add > 0 && <span className="gd-add">+{add}</span>}
      {del > 0 && <span className="gd-del">−{del}</span>}
    </span>
  );
}

export const ATTACHED_RE = /^\[Attached image: (.+)\]$/;
const ATTACHED_FILE_RE = /^\[Attached file: (.+)\]$/;
/** Does the prompt use markdown worth rendering (the composer writes markdown)? */
const LOOKS_MARKDOWN =
  /(^|\n)\s{0,3}(#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s?|```|~~~)|\*\*[^*\n]+\*\*|`[^`\n]+`|\[[^\]\n]+\]\([^)\s]+\)/;

export function UserMessage({
  text,
  renderMarkdown,
  meta,
}: {
  text: string;
  renderMarkdown?: (md: string) => ReactNode;
  /** Shown beside the copy button under the bubble (the message's time). */
  meta?: ReactNode;
}): ReactNode {
  // Attached images travel as `[Attached image: path]` lines (every harness can Read a path); show them as images.
  // A big paste travels as `[Attached file: path]`: shown as a file chip.
  const prose = useContext(ProseCtx);
  const lines = text.split("\n");
  const images = lines.map((l) => ATTACHED_RE.exec(l.trim())?.[1]).filter((x): x is string => !!x);
  const files = lines.map((l) => ATTACHED_FILE_RE.exec(l.trim())?.[1]).filter((x): x is string => !!x);
  const body = lines
    .filter((l) => !ATTACHED_RE.test(l.trim()) && !ATTACHED_FILE_RE.test(l.trim()))
    .join("\n")
    .trim();
  const sources = useMemo(
    () =>
      images.map((p) => ({ label: baseName(p), title: p, load: () => prose.readImage?.(p) ?? Promise.resolve(null) })),
    [images.join("\n"), prose], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const rich = !!renderMarkdown && LOOKS_MARKDOWN.test(body);
  return (
    <div className="ag-user">
      {images.length > 0 && <ImageStrip sources={sources} className="ag-user__images" />}
      {files.length > 0 && (
        <div className="ag-user__files">
          {files.map((f) => (
            <span key={f} className="ag-user__file" title={f}>
              <LineIcon name="text" size={13} />
              {baseName(f)}
            </span>
          ))}
        </div>
      )}
      {body && <div className={`ag-user__bubble ${rich ? "is-rich" : ""}`}>{rich ? renderMarkdown!(body) : body}</div>}
      <div className="ag-user__foot">
        <CopyButton text={text} className="ag-copy ag-copy--user" />
        {meta}
      </div>
    </div>
  );
}

type ImageSource = { label: string; title?: string; key?: string; load: () => Promise<string | null> };

/** What each reader (one per thread) has already loaded, so a row mounting again shows its images at once, and the box
 *  each picture took, so it has that size before it has decoded. */
const loadedImages = new WeakMap<object, Map<string, string>>();
const imageBoxes = new Map<string, { w: number; h: number }>();
const sourceKey = (s: ImageSource, i: number): string => s.key ?? s.title ?? `${i}:${s.label}`;

/** A row of images that open full size (as one gallery) on click; one that can't be read shows its name instead.
 *  An image already shown stays while its source is read again: going back to the placeholder changed the row's height
 *  on every update of a running turn, and the virtualized list then placed rows over one another. */
export function ImageStrip(props: {
  sources: ImageSource[];
  className: string;
  /** Images only guessed at (paths named in a reply): one that can't be read is left out instead of shown as a chip. */
  hideMissing?: boolean;
}): ReactNode {
  const prose = useContext(ProseCtx);
  const cached = (): Map<string, string> => {
    let m = loadedImages.get(prose);
    if (!m) loadedImages.set(prose, (m = new Map()));
    return m;
  };
  const [read, setRead] = useState<ReadonlyMap<string, string | null>>(() => new Map());
  useEffect(() => {
    let live = true;
    props.sources.forEach((src, i) => {
      const key = sourceKey(src, i);
      void src.load().then((u) => {
        if (u) cached().set(key, u);
        if (live) setRead((cur) => (cur.get(key) === u ? cur : new Map(cur).set(key, u)));
      });
    });
    return () => {
      live = false;
    };
  }, [props.sources]); // eslint-disable-line react-hooks/exhaustive-deps
  const keys = props.sources.map(sourceKey);
  // A later read that fails keeps the picture already shown.
  const urls = keys.map((key) => read.get(key) || (cached().get(key) ?? read.get(key)));
  const loaded = urls.filter((u): u is string => !!u);
  if (props.hideMissing && urls.length && urls.every((u) => u === null)) return null;
  return (
    <div className={`ag-imgs ${props.className}`}>
      {props.sources.map((src, i) => {
        const u = urls[i];
        const key = keys.indexOf(keys[i]!) === i ? keys[i]! : `${keys[i]}#${i}`;
        if (u === undefined) return <span key={key} className="ag-img ag-img--wait" />;
        if (u === null && props.hideMissing) return null;
        if (u === null)
          return (
            <span key={key} className="ag-img ag-img--missing" title={src.title}>
              <StepGlyph icon="file" size={13} />
              {src.label}
            </span>
          );
        // Strips of different sizes (a step's, a folded group's) show the same picture: a box per strip kind.
        const boxKey = `${props.className}\n${u}`;
        const box = imageBoxes.get(boxKey);
        return (
          <button
            key={key}
            className="ag-img"
            title={src.title}
            onClick={() => prose.showImages?.(loaded, loaded.indexOf(u))}
          >
            <img
              src={u}
              alt={src.label}
              style={box ? { width: box.w, height: "auto", aspectRatio: `${box.w} / ${box.h}` } : undefined}
              onLoad={(e) => {
                const { offsetWidth: w, offsetHeight: h } = e.currentTarget;
                // Not a box squeezed by a narrow pane: it would stay that small once the pane is wider.
                const strip = e.currentTarget.parentElement?.parentElement?.clientWidth ?? 0;
                if (w && h && w < strip - 40) imageBoxes.set(boxKey, { w, h });
              }}
            />
          </button>
        );
      })}
    </div>
  );
}

/** An image file, by its name. */
export const IMAGE_FILE = /\.(png|jpe?g|gif|webp|svg)$/i;

/** The image files a step looked at or made: an image it read, one it wrote or edited. */
export function stepImagePath(it: { type: string; payload: { path?: string } }): string | undefined {
  const path = it.payload.path;
  return path && IMAGE_FILE.test(path) && (it.type === "file_read" || it.type === "file_change") ? path : undefined;
}

/** Image files a reply names (`/tmp/shot.png`, `~/Desktop/a.jpg`, `docs/diagram.svg`), not those it already shows as
 *  images; each once, at most 8. */
export function imagePathsIn(text: string): string[] {
  const shown = new Set(Array.from(text.matchAll(/!\[[^\]]*\]\(([^)\s]+)/g), (m) => m[1]!));
  const out: string[] = [];
  for (const m of text.matchAll(/(?:^|[\s`'"(\[])((?:~|\.{0,2})?\/?[\w@.+-]+(?:\/[\w@.+ -]*[\w@.+-])*\.(?:png|jpe?g|gif|webp|svg))(?=$|[\s`'"),.:;\]])/gim)) {
    const p = m[1]!;
    if (!p.includes("/") || /^https?:/i.test(p) || shown.has(p) || out.includes(p)) continue;
    out.push(p);
    if (out.length >= 8) break;
  }
  return out;
}

/** The images a tool step returned or looked at. */
export function StepImages(props: { images?: AgentImage[]; path?: string; className?: string }): ReactNode {
  const prose = useContext(ProseCtx);
  const sources = useMemo(() => {
    const out: ImageSource[] = [];
    for (const img of props.images ?? []) {
      const key = img.ref ?? img.path ?? (img.data ? `${img.data.length}:${img.data.slice(-64)}` : undefined);
      if (img.data) out.push({ key, label: "image", load: () => Promise.resolve(`data:${img.mime};base64,${img.data}`) });
      else if (img.ref) out.push({ key, label: "image", load: () => prose.readMedia?.(img.ref!) ?? Promise.resolve(null) });
      else if (img.path)
        out.push({
          key,
          label: baseName(img.path),
          title: img.path,
          load: () => prose.readImage?.(img.path!) ?? Promise.resolve(null),
        });
    }
    if (!out.length && props.path)
      out.push({
        label: baseName(props.path),
        title: props.path,
        load: () => prose.readImage?.(props.path!) ?? Promise.resolve(null),
      });
    return out;
  }, [props.images, props.path, prose]);
  return sources.length ? <ImageStrip sources={sources} className={props.className ?? "ag-step__images"} /> : null;
}

/** Full-size images over the pane: ←/→ through a gallery, click to zoom to actual size, Esc or the backdrop closes. */
export function Lightbox(props: { srcs: string[]; index: number; onClose: () => void }): ReactNode {
  const [i, setI] = useState(props.index);
  const [zoom, setZoom] = useState(false);
  const { srcs, onClose } = props;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      if (e.key !== "Escape" && !step) return;
      // Captured before the pane's own keys, so Esc closes the image instead of stopping the agent.
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") onClose();
      else setI((x) => Math.min(srcs.length - 1, Math.max(0, x + step)));
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [srcs.length, onClose]);
  useEffect(() => setZoom(false), [i]);
  return (
    <div className="ag-lightbox" role="dialog" aria-modal="true" aria-label={t("Image")} onClick={onClose}>
      <div className={`ag-lightbox__stage ${zoom ? "is-zoom" : ""}`} onClick={(e) => e.stopPropagation()}>
        <img src={srcs[i]} alt="" onClick={() => setZoom((z) => !z)} title={zoom ? t("Fit to window") : t("Actual size")} />
      </div>
      {srcs.length > 1 && (
        <>
          <button
            className="ag-lightbox__nav is-prev"
            aria-label={t("Previous image")}
            disabled={i === 0}
            onClick={(e) => (e.stopPropagation(), setI(i - 1))}
          >
            <LineIcon name="right" size={16} />
          </button>
          <button
            className="ag-lightbox__nav is-next"
            aria-label={t("Next image")}
            disabled={i === srcs.length - 1}
            onClick={(e) => (e.stopPropagation(), setI(i + 1))}
          >
            <LineIcon name="right" size={16} />
          </button>
          <span className="ag-lightbox__count">
            {i + 1} / {srcs.length}
          </span>
        </>
      )}
      <button className="ag-lightbox__close" aria-label={t("Close")} onClick={onClose}>
        <LineIcon name="close" size={14} />
      </button>
    </div>
  );
}

// A lightbulb: the model's reasoning.
export const THOUGHT_PATH =
  "M8 2.25a4 4 0 0 0-2.4 7.2c.5.4.8.9.8 1.5v.3h3.2v-.3c0-.6.3-1.1.8-1.5A4 4 0 0 0 8 2.25ZM6.6 13.5h2.8";

export const COPY_SVG =
  '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/></svg>';
export function CopyButton({ text, className = "ag-copy" }: { text: string; className?: string }): ReactNode {
  const [done, setDone] = useState(false);
  return (
    <button
      className={className}
      title={t("Copy")}
      onClick={(e) => {
        e.stopPropagation();
        void navigator.clipboard.writeText(text);
        setDone(true);
        setTimeout(() => setDone(false), 1100);
      }}
    >
      {done ? <span className="ag-copied">{t("Copied")}</span> : <span dangerouslySetInnerHTML={{ __html: COPY_SVG }} />}
    </button>
  );
}
