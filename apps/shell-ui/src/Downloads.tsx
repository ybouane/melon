import type { DownloadState } from "@melon/bridge";
import { forwardRef, useEffect, useRef, useState } from "react";
import { Icon } from "./icons.js";
import type { MenuEntry } from "./menu.js";
import { FILE_MANAGER, onLinux } from "./os";
import { ltr, t as tr, tn } from "@melon/i18n";

type Action = "cancel" | "pause" | "resume" | "open" | "show" | "remove" | "folder" | "openWith" | "copy" | "trash" | "retry" | "thumbnail" | "drag" | "share" | "keep";

interface Props {
  items: readonly DownloadState[];
  /** Where it opens: under the downloads button (App's anchorFor). */
  at?: { left: number; top: number };
  act(id: string, action: Action): void;
  /** A native menu at the pointer (a row's right-click). */
  menu?(at: { clientX: number; clientY: number }, entries: MenuEntry[]): void;
  /** Open Source Page: the page the download came from, in a new tab. */
  openSource?(url: string): void;
}

/** The row's right-click menu (DownloadsPopover.menu): what applies to the download in its current state. (Share is
 *  Windows' share sheet; Linux desktops have none.) */
export function downloadMenu(d: DownloadState, act: (id: string, action: Action) => void, openSource?: (url: string) => void): MenuEntry[] {
  const file = d.state === "done" && !!d.path && !d.missing;
  const going = d.state === "active" || d.state === "paused";
  const copy = (text: string) => void navigator.clipboard?.writeText(text).catch(() => {});
  const out: MenuEntry[] = [];
  if (file) {
    out.push({ label: tr("Open"), icon: "arrow.up.right", run: () => act(d.id, "open") });
    out.push({ label: tr("Open With…"), icon: "arrow.up.right", run: () => act(d.id, "openWith") });
    out.push({ label: tr("Show in folder"), icon: "folder", run: () => act(d.id, "show") });
    if (!onLinux) out.push(null, { label: tr("Share…"), icon: "square.and.arrow.up", run: () => act(d.id, "share") });
    out.push(null, { label: tr("Copy"), icon: "doc.on.doc", keys: "Ctrl+C", run: () => act(d.id, "copy") }, null);
  } else if (going && d.dangerous) {
    out.push({ label: tr("Keep"), icon: "checkmark", run: () => act(d.id, "keep") }, { label: tr("Discard"), icon: "trash", destructive: true, run: () => act(d.id, "remove") }, null);
  } else if (going) {
    out.push(
      d.state === "paused"
        ? { label: tr("Resume"), icon: "play.fill", run: () => act(d.id, "resume") }
        : { label: tr("Pause"), icon: "pause.fill", run: () => act(d.id, "pause") },
    );
    out.push({ label: tr("Cancel"), icon: "xmark", run: () => act(d.id, "cancel") }, null);
  } else if (d.state === "failed") {
    out.push({ label: tr("Retry"), icon: "arrow.clockwise", disabled: !d.url, run: () => act(d.id, "retry") }, null);
  } else if (d.state === "done" && d.missing) {
    // The file was moved or deleted: its folder is the best there is to show.
    out.push({ label: tr("Show Folder"), icon: "folder", run: () => act(d.id, "show") }, null);
  }
  out.push({ label: tr("Copy Download Link"), icon: "link", disabled: !d.url, run: () => copy(d.url) });
  if (file) out.push({ label: tr("Copy Path"), icon: "text.cursor", run: () => copy(d.path) });
  const source = d.source && /^https?:/i.test(d.source) ? d.source : undefined;
  out.push({ label: tr("Open Source Page"), icon: "globe", disabled: !source || !openSource, run: () => source && openSource?.(source) });
  out.push(null);
  if (file) out.push({ label: onLinux ? tr("Move to Trash") : tr("Move to Recycle Bin"), icon: "trash", keys: "Ctrl+Delete", destructive: true, run: () => act(d.id, "trash") });
  if (!going) out.push({ label: tr("Remove from List"), icon: "minus", keys: tr("Delete"), run: () => act(d.id, "remove") });
  return out;
}

/** Sizes as macOS writes them (ByteCountFormatter, file style): "1 byte", "12 KB", "201.3 MB", "1.07 GB". */
export function bytes(n: number): string {
  return n < 0 ? "" : ltr(sized(n));
}

function sized(n: number): string {
  if (n < 1000) return tn(n, "{count} byte", "{count} bytes");
  if (n < 1e6) return `${Math.round(n / 1e3)} KB`;
  if (n < 1e9) return `${(n / 1e6).toFixed(1)} MB`;
  return `${(n / 1e9).toFixed(2)} GB`;
}

const left = (seconds: number) =>
  seconds < 60 ? tr("{value}s left", { value: Math.max(1, Math.round(seconds)) }) : seconds < 3600 ? tr("{value} min left", { value: Math.round(seconds / 60) }) : tr("{value} h left", { value: Math.round(seconds / 3600) });

const host = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
};

/** Speeds from the last two reports of each download, smoothed a little. */
function useSpeeds(items: readonly DownloadState[]) {
  const last = useRef(new Map<string, { at: number; received: number; speed: number }>());
  const [, tick] = useState(0);
  const now = performance.now();
  for (const d of items) {
    const prev = last.current.get(d.id);
    if (!prev) {
      last.current.set(d.id, { at: now, received: d.received, speed: 0 });
    } else if (d.received !== prev.received && now - prev.at > 200) {
      const instant = ((d.received - prev.received) * 1000) / (now - prev.at);
      last.current.set(d.id, { at: now, received: d.received, speed: prev.speed ? prev.speed * 0.6 + instant * 0.4 : instant });
    }
  }
  // A download that stalls reads as stalled, not as its last speed.
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
  return (d: DownloadState) => {
    const s = last.current.get(d.id);
    return s && performance.now() - s.at < 3000 ? s.speed : 0;
  };
}

const KIND: Record<string, string> = {
  zip: "zip", gz: "zip", "7z": "zip", rar: "zip", tar: "zip", dmg: "disk", iso: "disk", img: "disk", exe: "app", msi: "app",
  jpg: "image", jpeg: "image", png: "image", gif: "image", webp: "image", svg: "image", heic: "image",
  pdf: "doc", doc: "doc", docx: "doc", txt: "doc", md: "doc", rtf: "doc",
  xls: "sheet", xlsx: "sheet", csv: "sheet", mp4: "video", mov: "video", mkv: "video", mp3: "audio", wav: "audio",
};

/** A page with its corner folded, its kind drawn on it, and the download's state as a badge (DownloadThumb): a progress
 * ring while it runs or waits, the failure mark when it failed. */
export function FileTile({ name, state, progress, picture }: { name: string; state: DownloadState["state"]; /** null: size unknown. */ progress: number | null; picture?: string }) {
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  const kind = KIND[ext] ?? "file";
  return (
    <span className="file">
      {picture && state === "done" ? <img className="picture" alt="" src={picture} draggable={false} /> : <svg viewBox="0 0 28 34" aria-hidden="true">
        <path className="sheet" d="M3 1.5h15.500L25.500 8.500V32.500H3z" />
        <path className="fold" d="M18.500 1.500V8.500h7" />
        {kind === "zip" && <path className="mark" d="M14 4v2M14 7.500v2M14 11v2M12.500 14.500h3v4h-3z" />}
        {kind === "image" && <path className="mark" d="M8 14h12v9H8zM8 21l3.500-3.500 3 3 2-2L20 21" />}
        {kind === "doc" && <path className="mark" d="M8 14h12M8 17h12M8 20h12M8 23h7" />}
        {kind === "sheet" && <path className="mark" d="M8 14h12v10H8zM8 17.500h12M8 21h12M12 14v10M16 14v10" />}
        {kind === "disk" && <path className="mark" d="M14 13v7M11 17.500l3 3 3-3M9.500 23h9" />}
        {kind === "video" && <path className="mark" d="M11 14.500v8l6.500-4z" />}
        {kind === "audio" && <path className="mark" d="M12 22v-8l7-1.500v8M12 22a1.500 1.500 0 1 1-3 0 1.500 1.500 0 0 1 3 0zM19 20.500a1.500 1.500 0 1 1-3 0 1.500 1.500 0 0 1 3 0z" />}
        {kind === "app" && <path className="mark" d="M9 14h10v9H9zM9 16.500h10" />}
        {ext && kind !== "file" && (
          <text x="14" y="30" textAnchor="middle">
            {ext.slice(0, 4).toUpperCase()}
          </text>
        )}
      </svg>}
      {(state === "active" || state === "paused") && (
        <i className="badge">
          <svg className={progress === null && state === "active" ? "ring indet dl-live" : "ring"} viewBox="0 0 12 12" aria-hidden="true">
            <circle className="track" cx="6" cy="6" r="5" />
            <circle className="done" cx="6" cy="6" r="5" pathLength={1} strokeDasharray={progress === null ? "0.25 0.75" : `${Math.max(0.03, progress)} 1`} />
          </svg>
          {state === "paused" && <Icon name="pause.fill" size={5.5} weight="black" />}
        </i>
      )}
      {(state === "failed" || state === "cancelled") && <i className={state === "cancelled" ? "badge failed cancelled" : "badge failed"}>{state === "cancelled" ? "×" : "!"}</i>}
    </span>
  );
}

/** The bar under a download. With no size known a piece goes from end to end and back while it comes in, and stands
 *  still when paused or held for Keep. */
export function ProgressBar({ d }: { d: DownloadState }) {
  if (d.total > 0) {
    return (
      <div className="bar">
        <div style={{ width: `${Math.min(100, (d.received / d.total) * 100)}%` }} />
      </div>
    );
  }
  const moving = d.state === "active" && !d.dangerous;
  return (
    <div className={moving ? "bar indet moving" : "bar indet"} role="progressbar" aria-label={tr("Size unknown")}>
      <div className={moving ? "dl-live" : undefined} />
    </div>
  );
}

/** The downloads popover, as macOS's: a summary, Clear and the folder, then each download with what can be done. */
export const Downloads = forwardRef<HTMLDivElement, Props>(function Downloads({ items, act, at, menu, openSource }, ref) {
  const [selected, setSelected] = useState<string>();
  // The keys work at once (↑ ↓, Return, Delete): the list takes the keyboard when it opens.
  const root = useRef<HTMLDivElement | null>(null);
  useEffect(() => root.current?.focus({ preventScroll: true }), []);
  // Clear fades the finished rows out over 0.18 s before they leave the list, as macOS's Clear does.
  const [leaving, setLeaving] = useState<ReadonlySet<string>>(new Set());
  const speedOf = useSpeeds(items);
  const shown = items.filter((d) => d.state !== "cancelled").slice(0, 12);
  // The finished files' thumbnails or icons, asked for once each.
  const asked = useRef(new Set<string>());
  useEffect(() => {
    for (const d of shown) {
      if (d.state !== "done" || d.missing || d.thumbnail || asked.current.has(d.id)) continue;
      asked.current.add(d.id);
      act(d.id, "thumbnail");
    }
  });
  const live = shown.filter((d) => d.state === "active");
  const total = live.reduce((sum, d) => sum + speedOf(d), 0);
  const summary =
    live.length > 0
      ? `${live.length === 1 ? "1 download" : `${live.length} downloads`}${total > 0 ? ` · ${bytes(Math.round(total))}/s` : " in progress"}`
      : shown.length > 0
        ? `${shown.length} ${shown.length === 1 ? "item" : "items"}`
        : "";
  return (
    <div
      ref={(el) => {
        root.current = el;
        if (typeof ref === "function") ref(el);
        else if (ref) ref.current = el;
      }}
      className="dl-pop panel-glass"
      role="dialog"
      aria-label={tr("Downloads")}
      style={at}
      tabIndex={-1}
      onKeyDown={(e) => {
        // The Mac's keys: ↑ ↓ choose a row, Return opens it, Delete takes it off the list.
        const i = shown.findIndex((d) => d.id === selected);
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const next = i < 0 ? (e.key === "ArrowDown" ? 0 : shown.length - 1) : Math.max(0, Math.min(shown.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)));
          setSelected(shown[next]?.id);
        } else if (e.key === "Enter" && i >= 0) {
          const d = shown[i]!;
          act(d.id, d.state === "done" ? "open" : "show");
        } else if (e.key === "Delete" && e.ctrlKey && i >= 0 && shown[i]!.state === "done" && !shown[i]!.missing) {
          // Ctrl+Delete: to the Recycle Bin, Linux's Trash (the Mac's ⌘⌫).
          act(shown[i]!.id, "trash");
        } else if (e.key === "c" && e.ctrlKey && i >= 0 && shown[i]!.state === "done" && !shown[i]!.missing) {
          act(shown[i]!.id, "copy");
        } else if ((e.key === "Delete" || e.key === "Backspace") && i >= 0 && shown[i]!.state !== "active" && shown[i]!.state !== "paused") {
          act(shown[i]!.id, "remove");
        }
      }}
    >
      <header>
        <div>
          <h3>{tr("Downloads")}</h3>
          {summary && <small>{summary}</small>}
        </div>
        <div className="glass-buttons">
          {shown.some((d) => d.state !== "active" && d.state !== "paused") && (
            <button
              className="pill"
              title={tr("Remove finished downloads from the list")}
              onClick={() => {
                const done = shown.filter((d) => d.state !== "active" && d.state !== "paused").map((d) => d.id);
                setLeaving(new Set(done));
                setTimeout(() => {
                  done.forEach((id) => act(id, "remove"));
                  setLeaving(new Set());
                }, 180);
              }}
            >{tr("Clear")}</button>
          )}
          <button className="round" aria-label={tr("Show the Downloads folder")} title={tr("Show the Downloads folder")} onClick={() => act("", "folder")}>
            <Icon name="folder" size={11.5} weight="medium" />
          </button>
        </div>
      </header>
      {shown.length === 0 && (
        <div className="empty">
          <Icon name="arrow.down.circle" size={26} weight="light" />
          <b>{tr("No downloads yet")}</b>
          <span>{tr("Files you download appear here.")}</span>
        </div>
      )}
      <ul>
        {shown.map((d) => {
          const going = d.state === "active" || d.state === "paused";
          const speed = speedOf(d);
          // Held until the person says: the kind of file, or how it came, can harm the computer.
          const blocked = going && d.dangerous;
          const status = blocked
            ? tr("This file may harm your computer")
            : d.state === "active"
              ? [
                  d.total > 0 ? `${bytes(d.received)} of ${bytes(d.total)}` : bytes(d.received),
                  speed > 0 ? `${bytes(Math.round(speed))}/s` : "",
                  speed > 0 && d.total > 0 ? left((d.total - d.received) / speed) : "",
                ]
                  .filter(Boolean)
                  .join(" · ")
              : d.state === "paused"
                ? tr("Paused · {progress}", { progress: d.total > 0 ? tr("{received} of {total}", { received: bytes(d.received), total: bytes(d.total) }) : bytes(d.received) })
                : d.state === "failed"
                  ? tr("Failed · Network error")
                  : d.missing
                    ? tr("Moved or deleted")
                  : [bytes(d.total > 0 ? d.total : d.received), host(d.url)].filter(Boolean).join(" · ");
          return (
            <li
              key={d.id}
              className={`${d.state}${d.missing ? " missing" : ""}${selected === d.id ? " selected" : ""}${leaving.has(d.id) ? " leaving" : ""}`}
              onClick={() => {
                // A click opens a finished file, as on macOS; anything else is just chosen.
                setSelected(d.id);
                if (d.state === "done") act(d.id, d.missing ? "show" : "open");
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                setSelected(d.id);
                menu?.(e, downloadMenu(d, act, openSource));
              }}
              // A finished file drags out as the file (Explorer, a mail, a chat), as the Mac's row does.
              draggable={d.state === "done" && !!d.path && !d.missing}
              onDragStart={(e) => {
                // The window starts the file's own drag (Chrome's, as its downloads page does).
                e.preventDefault();
                act(d.id, "drag");
              }}
            >
              <FileTile name={d.name} state={d.state} picture={d.missing ? undefined : d.thumbnail} progress={d.total > 0 ? d.received / d.total : null} />
              <div className="what">
                <strong title={d.path}>{d.name || tr("Download")}</strong>
                {going && <ProgressBar d={d} />}
                <small className={d.state === "failed" || blocked ? "warn" : undefined}>{status}</small>
              </div>
              <span className="actions" onClick={(e) => e.stopPropagation()}>
              {blocked && (
                <>
                  <button className="pill" onClick={() => act(d.id, "keep")}>{tr("Keep")}</button>
                  <button className="pill" onClick={() => act(d.id, "remove")}>{tr("Discard")}</button>
                </>
              )}
              {going && !blocked && (
                <>
                  <button
                    className="round"
                    aria-label={d.state === "paused" ? tr("Resume") : tr("Pause")}
                    onClick={() => act(d.id, d.state === "paused" ? "resume" : "pause")}
                  >
                    <Icon name={d.state === "paused" ? "play.fill" : "pause.fill"} size={9.5} weight="bold" />
                  </button>
                  <button className="round" aria-label={tr("Cancel")} onClick={() => act(d.id, "cancel")}>
                    <Icon name="xmark" size={9.5} weight="bold" />
                  </button>
                </>
              )}
              {d.state === "failed" && (
                <>
                  <button className="round" aria-label={tr("Retry")} onClick={() => act(d.id, "retry")}>
                    <Icon name="arrow.clockwise" size={9.5} weight="bold" />
                  </button>
                  <button className="round" aria-label={tr("Remove")} onClick={() => act(d.id, "remove")}>
                    <Icon name="xmark" size={9.5} weight="bold" />
                  </button>
                </>
              )}
              {(d.state === "done" || d.state === "cancelled") && (
                <>
                  {d.state === "done" && (
                    <button className="round later" aria-label={tr("Show in folder {name}", { name: d.name })} title={tr("Show in folder")} onClick={() => act(d.id, "show")}>
                      <Icon name="magnifyingglass" size={9.5} weight="bold" />
                    </button>
                  )}
                  <button className="round later" aria-label={tr("Remove from List {name}", { name: d.name })} title={tr("Remove from List")} onClick={() => act(d.id, "remove")}>
                    <Icon name="xmark" size={9.5} weight="bold" />
                  </button>
                </>
              )}
              </span>
            </li>
          );
        })}
      </ul>
      {/* Older downloads aren't listed: they're in the Downloads folder. */}
      {items.filter((d) => d.state !== "cancelled").length > shown.length && (
        <button className="show-all" onClick={() => act("", "folder")}>{tr("Show All in {FILE_MANAGER}", { FILE_MANAGER })}</button>
      )}
    </div>
  );
});
