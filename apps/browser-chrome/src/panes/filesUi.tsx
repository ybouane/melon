/**
 * Small UI parts shared by the Files and Editor tools: the anchored popover (`.mln-pop`), the path bar with middle
 * truncation, the confirm/prompt sheets, inline banners, the rename field and lazy image thumbnails.
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useClient } from "@melon/client";
import type { FsEntry, SpaceId } from "@melon/types";
import { FileTypeIcon, Ico } from "./filesIcons.js";
import { extension, fitCrumbs, fsStat, stemEnd, type Crumb } from "./filesModel.js";
import { t as tr } from "@melon/i18n";

// ── Popover ──────────────────────────────────────────────────────────────────────────────────────────
/** A `.mln-pop` anchored to an element: stays inside the viewport, closes on Escape, outside click, resize or
 *  blur, and moves focus through its items with the arrow keys. Rendered in a portal so nothing clips it. */
export function Popover({
  anchor,
  onClose,
  align = "start",
  minWidth = 180,
  label,
  children,
}: {
  anchor: HTMLElement;
  onClose: () => void;
  align?: "start" | "end";
  minWidth?: number;
  label?: string;
  children: ReactNode;
}): ReactNode {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const a = anchor.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const left = align === "end" ? a.right - r.width : a.left;
    const below = a.bottom + 4;
    const top = below + r.height > window.innerHeight - 8 ? Math.max(8, a.top - r.height - 4) : below;
    setPos({ left: Math.max(8, Math.min(left, window.innerWidth - r.width - 8)), top });
    // Focus what the content asked for (a filter field), else the current item, else the first.
    const first =
      el.querySelector<HTMLElement>("[data-autofocus]") ??
      el.querySelector<HTMLElement>(".mln-pop__item.is-on") ??
      el.querySelector<HTMLElement>(".mln-pop__item:not(:disabled)");
    first?.focus({ preventScroll: true });
    if (first?.classList.contains("is-on")) first.scrollIntoView({ block: "nearest" });
  }, [anchor, align]);

  // Hand focus back to the trigger, unless whatever the item did has already moved it elsewhere.
  useEffect(
    () => () => {
      if (document.activeElement === document.body) anchor.focus({ preventScroll: true });
    },
    [anchor],
  );

  useEffect(() => {
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (ref.current?.contains(t) || anchor.contains(t)) return;
      closeRef.current();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      closeRef.current();
    };
    const close = () => closeRef.current();
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
    };
  }, [anchor]);

  const onKeyDown = (e: ReactKeyboardEvent) => {
    e.stopPropagation();
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const items = [...(ref.current?.querySelectorAll<HTMLElement>(".mln-pop__item:not(:disabled)") ?? [])];
    if (!items.length) return;
    e.preventDefault();
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = e.key === "ArrowDown" ? (at + 1) % items.length : at <= 0 ? items.length - 1 : at - 1;
    items[next]!.focus();
    items[next]!.scrollIntoView({ block: "nearest" });
  };

  return createPortal(
    <div
      ref={ref}
      className="mln-pop fx-pop mln-scroll"
      role="menu"
      aria-label={label}
      style={{
        position: "fixed",
        left: pos?.left ?? 0,
        top: pos?.top ?? 0,
        minWidth,
        visibility: pos ? "visible" : "hidden",
      }}
      onKeyDown={onKeyDown}
    >
      {children}
    </div>,
    document.body,
  );
}

export function PopItem({
  icon,
  label,
  hint,
  checked,
  disabled,
  onSelect,
}: {
  icon?: ReactNode;
  label: ReactNode;
  hint?: string;
  checked?: boolean;
  disabled?: boolean;
  onSelect: (ev: ReactMouseEvent) => void;
}): ReactNode {
  return (
    <button
      className={`mln-pop__item ${checked ? "is-on" : ""}`}
      role={checked === undefined ? "menuitem" : "menuitemradio"}
      aria-checked={checked}
      disabled={disabled}
      onClick={onSelect}
    >
      {icon && <span className="fx-pop-ico">{icon}</span>}
      <span className="fx-pop-label">{label}</span>
      {hint && <span className="fx-pop-hint">{hint}</span>}
      {checked && (
        <span className="fx-pop-check">
          <Ico name="check" size={14} />
        </span>
      )}
    </button>
  );
}

// ── Path bar ─────────────────────────────────────────────────────────────────────────────────────────
const SEP_W = 18; // chevron separator cost, in px
const PAD_W = 14; // segment horizontal padding, in px
const ICON_W = 20; // the root segment's icon

let measureCtx: CanvasRenderingContext2D | null = null;
function textWidth(text: string, font: string): number {
  measureCtx ??= document.createElement("canvas").getContext("2d");
  if (!measureCtx) return text.length * 7;
  measureCtx.font = font;
  return measureCtx.measureText(text).width;
}

/** Clickable path segments, truncating the MIDDLE when narrow (hidden parents move into a "more" popover).
 *  `onPeek` turns each separator into a button (the editor's folder peek). */
export function PathBar({
  crumbs,
  onSelect,
  onPeek,
  trailing,
  dropProps,
  dropTarget,
  rootIcon = "folder",
  onMenu,
  onEdit,
}: {
  crumbs: Crumb[];
  onSelect: (crumb: Crumb, ev: ReactMouseEvent) => void;
  onPeek?: (crumb: Crumb, el: HTMLElement) => void;
  trailing?: ReactNode;
  dropProps?: (crumb: Crumb) => Record<string, (e: ReactDragEvent) => void>;
  /** The crumb path a drag is currently hovering, to highlight it. */
  dropTarget?: string | null;
  rootIcon?: string;
  /** Right-click on a crumb (Copy Path and the like). */
  onMenu?: (crumb: Crumb, ev: ReactMouseEvent) => void;
  /** A click on the bar's empty space: type a path instead. */
  onEdit?: () => void;
}): ReactNode {
  const ref = useRef<HTMLElement>(null);
  const [avail, setAvail] = useState(Number.POSITIVE_INFINITY);
  const [font, setFont] = useState("13px sans-serif");
  const [more, setMore] = useState<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const cs = getComputedStyle(el);
    setFont(`500 ${cs.fontSize} ${cs.fontFamily}`);
    setAvail(el.clientWidth);
    const ro = new ResizeObserver(() => setAvail(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const widths = crumbs.map((c, i) => Math.min(textWidth(c.label, font), 200) + PAD_W + SEP_W + (i === 0 ? ICON_W : 0));
  const fit = fitCrumbs(widths, avail - (trailing ? 16 : 0), 30);
  const lastIdx = crumbs.length - 1;

  const seg = (i: number) => {
    const c = crumbs[i]!;
    return (
      <span className="fx-crumb-wrap" key={c.path}>
        {i > 0 && sep(i - 1)}
        <button
          className={`fx-crumb ${i === lastIdx ? "is-current" : ""} ${dropTarget === c.path ? "is-drop" : ""}`}
          aria-current={i === lastIdx ? "location" : undefined}
          title={c.path === "." ? c.label : c.path}
          onClick={(e) => onSelect(c, e)}
          onContextMenu={
            onMenu
              ? (e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  onMenu(c, e);
                }
              : undefined
          }
          {...dropProps?.(c)}
        >
          {i === 0 && <Ico name={rootIcon} size={15} />}
          <span className="fx-crumb-text">{c.label}</span>
          {i === lastIdx && trailing}
        </button>
      </span>
    );
  };
  // A separator is plain decoration in Files, and opens that folder's contents in the Editor.
  const sep = (parentIdx: number) =>
    onPeek ? (
      <button
        className="fx-crumb-peek"
        title={tr("Browse {label}", { label: crumbs[parentIdx]!.label })}
        onClick={(e) => onPeek(crumbs[parentIdx]!, e.currentTarget)}
      >
        <Ico name="chevron" size={12} />
      </button>
    ) : (
      <span className="fx-crumb-sep">
        <Ico name="chevron" size={12} />
      </span>
    );

  return (
    <nav
      ref={ref}
      className="fx-path"
      aria-label={tr("Path")}
      title={onEdit ? tr("Click to type a path (⇧⌘G)") : undefined}
      onClick={onEdit && ((e) => e.target === ref.current && onEdit())}
    >
      {fit.head.map(seg)}
      {fit.hidden.length > 0 && (
        <span className="fx-crumb-wrap">
          <span className="fx-crumb-sep">
            <Ico name="chevron" size={12} />
          </span>
          <button
            className="fx-crumb fx-crumb-more"
            title={tr("Show hidden folders")}
            aria-haspopup="menu"
            onClick={(e) => setMore(more ? null : e.currentTarget)}
          >
            <Ico name="more" size={15} />
          </button>
        </span>
      )}
      {fit.tail.map(seg)}
      {more && (
        <Popover anchor={more} onClose={() => setMore(null)} label={tr("Hidden folders")}>
          {fit.hidden.map((i) => (
            <PopItem
              key={crumbs[i]!.path}
              icon={<Ico name="folder" />}
              label={crumbs[i]!.label}
              onSelect={(e) => {
                setMore(null);
                onSelect(crumbs[i]!, e);
              }}
            />
          ))}
        </Popover>
      )}
    </nav>
  );
}

// ── Sheets ───────────────────────────────────────────────────────────────────────────────────────────
export function ConfirmSheet({
  title,
  detail,
  confirmLabel,
  cancelLabel = tr("Cancel"),
  other,
  danger,
  onConfirm,
  onCancel,
}: {
  title: string;
  detail?: string;
  confirmLabel: string;
  cancelLabel?: string;
  /** A third choice, between cancelling and confirming; it takes the focus (the safe one). */
  other?: { label: string; run: () => void };
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}): ReactNode {
  const ok = useRef<HTMLButtonElement>(null);
  const middle = useRef<HTMLButtonElement>(null);
  useEffect(() => (middle.current ?? ok.current)?.focus(), []);
  return (
    <div className="fx-scrim" role="presentation" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div
        className="mln-pop fx-sheet"
        role="alertdialog"
        aria-label={title}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape") onCancel();
        }}
      >
        <div className="fx-sheet-title">{title}</div>
        {detail && <div className="fx-sheet-detail">{detail}</div>}
        <div className="fx-sheet-actions">
          <button className="mln-btn mln-btn--ghost" onClick={onCancel}>
            {cancelLabel}
          </button>
          {other && (
            <button ref={middle} className="mln-btn mln-btn--primary" onClick={other.run}>
              {other.label}
            </button>
          )}
          <button ref={ok} className={`mln-btn ${danger ? "fx-btn-danger" : "mln-btn--primary"}`} onClick={onConfirm}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

export function PromptSheet({
  title,
  detail,
  initial,
  confirmLabel,
  validate,
  onConfirm,
  onCancel,
}: {
  title: string;
  detail?: string;
  initial: string;
  confirmLabel: string;
  validate?: (v: string) => string | null;
  onConfirm: (v: string) => void;
  onCancel: () => void;
}): ReactNode {
  const [val, setVal] = useState(initial);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  const problem = validate?.(val) ?? null;
  return (
    <div className="fx-scrim" role="presentation" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div
        className="mln-pop fx-sheet"
        role="dialog"
        aria-label={title}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape") onCancel();
          if (e.key === "Enter" && !problem) onConfirm(val);
        }}
      >
        <div className="fx-sheet-title">{title}</div>
        {detail && <div className="fx-sheet-detail">{detail}</div>}
        <input
          ref={input}
          className="mln-input fx-sheet-input"
          value={val}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => setVal(e.target.value)}
        />
        {problem && val.trim() && <div className="fx-sheet-problem">{problem}</div>}
        <div className="fx-sheet-actions">
          <button className="mln-btn mln-btn--ghost" onClick={onCancel}>{tr("Cancel")}</button>
          <button className="mln-btn mln-btn--primary" disabled={!!problem} onClick={() => onConfirm(val)}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Banner ───────────────────────────────────────────────────────────────────────────────────────────
/** An inline message strip under a toolbar: what happened, then what you can do about it. */
export function Banner({
  tone = "danger",
  icon = "error",
  children,
  actions,
  onDismiss,
}: {
  tone?: "danger" | "warning" | "info";
  icon?: string;
  children: ReactNode;
  actions?: ReactNode;
  onDismiss?: () => void;
}): ReactNode {
  return (
    <div className={`fx-banner is-${tone}`} role={tone === "info" ? "status" : "alert"}>
      <span className="fx-banner-ico">
        <Ico name={icon} />
      </span>
      <span className="fx-banner-text">{children}</span>
      {actions}
      {onDismiss && (
        <button className="fx-banner-x" title={tr("Dismiss")} onClick={onDismiss}>
          <Ico name="close" size={14} />
        </button>
      )}
    </div>
  );
}

// ── Inline rename ────────────────────────────────────────────────────────────────────────────────────
/** Focuses and selects the stem (not the extension), like Finder. ⌘A selects all, Return commits, Escape cancels. */
export function RenameInput({
  name,
  placeholder,
  onCommit,
  onCancel,
}: {
  name: string;
  placeholder?: string;
  onCommit: (v: string) => void;
  onCancel: () => void;
}): ReactNode {
  const [val, setVal] = useState(name);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(0, stemEnd(name));
  }, [name]);
  const commit = () => {
    if (done.current) return;
    done.current = true;
    onCommit(val);
  };
  return (
    <input
      ref={ref}
      className="fx-rename"
      value={val}
      placeholder={placeholder}
      spellCheck={false}
      autoComplete="off"
      onChange={(ev) => setVal(ev.target.value)}
      onClick={(ev) => ev.stopPropagation()}
      onDoubleClick={(ev) => ev.stopPropagation()}
      onBlur={commit}
      onKeyDown={(ev) => {
        ev.stopPropagation();
        if (ev.key === "Enter") {
          ev.preventDefault();
          commit();
        } else if (ev.key === "Escape") {
          ev.preventDefault();
          done.current = true;
          onCancel();
        } else if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "a") {
          ev.preventDefault();
          ev.currentTarget.select();
        }
      }}
    />
  );
}

// ── Thumbnails ───────────────────────────────────────────────────────────────────────────────────────
const THUMB_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "apng", "svg"]);
const THUMB_MAX_BYTES = 3_000_000;
const THUMB_MIME: Record<string, string> = { svg: "image/svg+xml", ico: "image/x-icon", jpg: "image/jpeg" };
const THUMB_CACHE_MAX = 200;
const thumbCache = new Map<string, string>();

// At most three thumbnails read at a time: over SSH each one is a separate exec.
let thumbsActive = 0;
const thumbQueue: (() => void)[] = [];
function nextThumb(): void {
  while (thumbsActive < 3 && thumbQueue.length) {
    thumbsActive++;
    thumbQueue.shift()!();
  }
}

/** A grid tile's picture: a real image for reasonably sized images once scrolled into view, else the type icon.
 *  Local listings carry the size; remote ones don't, so those stat first rather than pull a huge file over SSH. */
export function Thumb({ spaceId, entry }: { spaceId: SpaceId; entry: FsEntry }): ReactNode {
  const client = useClient();
  const ext = extension(entry.name);
  const isImg = entry.kind === "file" && THUMB_EXT.has(ext) && (entry.size ?? 0) < THUMB_MAX_BYTES;
  const key = `${spaceId}:${entry.path}:${entry.mtime ?? ""}:${entry.size ?? ""}`;
  const [url, setUrl] = useState<string | null>(() => thumbCache.get(key) ?? null);
  const [visible, setVisible] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || !isImg || url) return;
    const io = new IntersectionObserver(
      ([e]) => {
        if (e?.isIntersecting) {
          setVisible(true);
          io.disconnect();
        }
      },
      { rootMargin: "120px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [isImg, url]);

  useEffect(() => {
    if (!isImg || !visible || url) return;
    let alive = true;
    const job = async () => {
      try {
        if (!alive) return;
        if (entry.size === undefined) {
          const st = await fsStat(client, spaceId, entry.path);
          if ((st?.size ?? 0) > THUMB_MAX_BYTES || !alive) return;
        }
        const r = await client.call("fs.readBase64", { spaceId, path: entry.path });
        const u = `data:${THUMB_MIME[ext] ?? `image/${ext}`};base64,${r.dataBase64}`;
        if (thumbCache.size >= THUMB_CACHE_MAX) {
          const oldest = thumbCache.keys().next().value;
          if (oldest !== undefined) thumbCache.delete(oldest);
        }
        thumbCache.set(key, u);
        if (alive) setUrl(u);
      } catch {
        /* keeps the type icon */
      } finally {
        thumbsActive--;
        nextThumb();
      }
    };
    thumbQueue.push(() => void job());
    nextThumb();
    return () => {
      alive = false;
    };
  }, [isImg, visible, url, client, spaceId, entry.path, entry.size, ext, key]);

  return (
    <span ref={ref} className={`fx-thumb ${url ? "has-img" : ""}`}>
      {url ? <img src={url} alt="" draggable={false} /> : <FileTypeIcon entry={entry} size={30} />}
    </span>
  );
}
