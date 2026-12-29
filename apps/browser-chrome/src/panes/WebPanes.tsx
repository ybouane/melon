/**
 * Web-surface panes: Browser, Preview, Logs, Docs.
 *
 * In production these are real Chromium tabs/views provided by the embedded engine. In the
 * dev host we stand them in with an <iframe> (many sites set X-Frame-Options and won't frame —
 * that's expected; the engine path renders them natively).
 *
 * This file also holds the small parts the lightweight panes (Notes, Tasks, Search, Activity) share: the line
 * icons, relative times, designed empty/error states and the markdown prose styles.
 */
import { linkHref, sanitizeHtml } from "./safeHtml.js";
import { marked } from "marked";
import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { useClient, useCoreEvent } from "@melon/client";
import { Segmented } from "@melon/ui";
import { paneParams } from "./util.js";
import { locale, t } from "@melon/i18n";

// ── Shared by the lightweight panes ─────────────────────────────────────────────────────────────────

const RING = "M8 2.5a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11z";

/** One line-icon set, drawn on a 16px grid. */
export const ICON = {
  plus: "M8 3.5v9M3.5 8h9",
  search: "M7 2.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9zM10.4 10.4l3.1 3.1",
  note: t("M4 2.5h5.5l3 3v8H4zM9.5 2.5v3h3M6 8.5h4.5M6 11h3"),
  file: "M4 2.5h5.5l3 3v8H4zM9.5 2.5v3h3",
  tasks: `${RING}M5.5 8.2l1.8 1.8 3.2-3.8`,
  chevron: "M6 4l4 4-4 4",
  back: "M10 3.5L5.5 8l4.5 4.5",
  pencil: "M10.5 3L13 5.5 5.5 13H3v-2.5z",
  refresh: "M13 8a5 5 0 0 1-8.6 3.5M3 8a5 5 0 0 1 8.6-3.5M11.6 2.2v2.4H9.2M4.4 13.8v-2.4h2.4",
  alert: "M8 2.5L14 13H2zM8 6.5v3M8 11.4v.1",
  check: "M3.5 8.5l3 3 6-7",
  checkCircle: `${RING}M5.5 8.2l1.8 1.8 3.2-3.8`,
  xCircle: `${RING}M6 6l4 4M10 6l-4 4`,
  question: `${RING}M6.2 6.4a1.9 1.9 0 1 1 2.7 1.7c-.6.3-.9.6-.9 1.2M8 11.1v.1`,
  info: `${RING}M8 7.5v3.2M8 5.2v.1`,
  arc: "M8 2.5a5.5 5.5 0 0 1 5.5 5.5",
  close: "M4 4l8 8M12 4l-8 8",
  play: "M5 3.5L12.5 8 5 12.5z",
  pause: "M5.5 3.5v9M10.5 3.5v9",
  activity: "M2 8.5h3l2-5 2.5 9 2-4H14",
  globe: `${RING}M2.5 8h11M8 2.5c2 1.6 2.5 3.6 2.5 5.5s-.5 3.9-2.5 5.5C6 11.9 5.5 9.9 5.5 8S6 4.1 8 2.5z`,
  book: "M3 3h3.5A1.5 1.5 0 0 1 8 4.5a1.5 1.5 0 0 1 1.5-1.5H13v9.5H9.5A1.5 1.5 0 0 0 8 14a1.5 1.5 0 0 0-1.5-1.5H3zM8 4.5V14",
  logs: "M3 4l3.5 3.5L3 11M8 12h5",
  eye: "M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8zM8 6a2 2 0 1 1 0 4 2 2 0 0 1 0-4z",
  trash: "M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.5a1 1 0 0 0 1 1h3.8a1 1 0 0 0 1-1l.6-8.5",
  link: "M6.5 9.5l3-3M7 4.5l1-1a2.8 2.8 0 0 1 4 4l-1 1M9 11.5l-1 1a2.8 2.8 0 0 1-4-4l1-1",
  up: "M8 12.5v-9M4.5 7L8 3.5 11.5 7",
  down: "M8 3.5v9M4.5 9L8 12.5 11.5 9",
} as const;

export function LineIcon(props: { name: keyof typeof ICON; size?: number; className?: string }): ReactNode {
  const size = props.size ?? 16;
  return (
    <svg
      className={props.name === "chevron" || props.name === "back" ? `dir-icon ${props.className ?? ""}` : props.className}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flex: "none" }}
    >
      <path d={ICON[props.name]} />
    </svg>
  );
}

/** "just now", "5m ago", "3h ago", "2d ago", then a short date. */
export function relTime(ts: number, now = Date.now()): string {
  const s = Math.max(0, (now - ts) / 1000);
  if (s < 45) return t("just now");
  if (s < 3600) return t("{value}m ago", { value: Math.max(1, Math.round(s / 60)) });
  if (s < 86400) return t("{value}h ago", { value: Math.round(s / 3600) });
  if (s < 86400 * 7) return t("{value}d ago", { value: Math.round(s / 86400) });
  const d = new Date(ts);
  return d.toLocaleDateString(locale(), {
    month: "short",
    day: "numeric",
    year: d.getFullYear() === new Date(now).getFullYear() ? undefined : "numeric",
  });
}

export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The designed empty state: icon, one sentence, one action. */
export function PaneEmpty(props: {
  icon: keyof typeof ICON;
  title: string;
  hint?: ReactNode;
  action?: ReactNode;
}): ReactNode {
  return (
    <div className="mln-empty">
      <div className="mln-empty__icon">
        <LineIcon name={props.icon} size={20} />
      </div>
      <div className="mln-empty__title">{props.title}</div>
      {props.hint && <div className="mln-empty__hint">{props.hint}</div>}
      {props.action}
    </div>
  );
}

/** A whole view that failed: what happened, plus a retry. */
export function PaneError(props: { title: string; message: string; onRetry: () => void }): ReactNode {
  return (
    <PaneEmpty
      icon="alert"
      title={props.title}
      hint={props.message}
      action={
        <button className="mln-btn" onClick={props.onRetry}>
          <LineIcon name="refresh" size={14} />{t("Try again")}</button>
      }
    />
  );
}

/** A failed action in an otherwise working view: a hairline strip above the content. */
export function InlineError(props: { message: string; onRetry?: () => void; onDismiss: () => void }): ReactNode {
  return (
    <div className="sp-strip" role="alert">
      <LineIcon name="alert" size={14} />
      <span className="sp-strip__text" title={props.message}>
        {props.message}
      </span>
      {props.onRetry && (
        <button className="sp-link" onClick={props.onRetry}>{t("Retry")}</button>
      )}
      <button className="sp-strip__x" onClick={props.onDismiss} aria-label={t("Dismiss")}>
        <LineIcon name="close" size={14} />
      </button>
    </div>
  );
}

const SKELETON_WIDTHS = ["62%", "44%", "71%", "53%", "38%", "66%", "48%"];

/** Placeholder rows for a list that is still loading. */
export function RowSkeleton(props: { rows?: number; twoLine?: boolean }): ReactNode {
  return (
    <div className="sp-rows" aria-busy="true" aria-label={t("Loading")}>
      {Array.from({ length: props.rows ?? 6 }, (_, i) => (
        <div key={i} className="sp-skel">
          <span className="mln-skeleton" style={{ width: SKELETON_WIDTHS[i % SKELETON_WIDTHS.length] }} />
          {props.twoLine && <span className="mln-skeleton sp-skel__sub" />}
        </div>
      ))}
    </div>
  );
}

export const SMALL_PANE_CSS = `
.sp-input{flex:1;min-width:0;height:28px;padding:0 9px;border:1px solid var(--border-subtle);border-radius:8px;background:var(--bg-sunken);color:var(--text);font:13px/1 var(--font-ui);transition:border-color .14s var(--ease),box-shadow .14s var(--ease)}
.sp-input::placeholder{color:var(--text-faint)}
.sp-input:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
.sp-rows{display:flex;flex-direction:column;gap:1px;padding:4px 6px}
.sp-skel{display:flex;flex-direction:column;justify-content:center;gap:7px;min-height:32px;padding:6px 8px}
.sp-skel__sub{width:24%;height:9px}
.sp-section{display:flex;align-items:center;gap:6px;min-height:26px;padding:8px 8px 3px;color:var(--text-muted);font:600 12px/1 var(--font-ui)}
.sp-section__n{color:var(--text-faint);font-weight:500}
.sp-strip{display:flex;align-items:center;gap:8px;flex:none;min-height:32px;padding-block: 0 0; padding-inline: 12px 6px;border-bottom:1px solid var(--border-subtle);color:var(--danger);font-size:12px}
.sp-strip__text{flex:1;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.sp-strip__x{display:grid;place-items:center;width:26px;height:26px;border:0;border-radius:7px;background:transparent;color:var(--text-muted);transition:background .14s var(--ease)}
.sp-strip__x:hover{background:var(--bg-hover);color:var(--text)}
.sp-strip__x:active{background:var(--bg-active)}
.sp-strip__x:focus-visible,.sp-link:focus-visible{outline:none;box-shadow:var(--ring)}
.sp-link{height:26px;padding:0 8px;border:0;border-radius:7px;background:transparent;color:var(--accent-text);font:600 12px/1 var(--font-ui);transition:background .14s var(--ease)}
.sp-link:hover{background:var(--accent-soft)}
.sp-link:active{background:var(--bg-active)}
.mln-listrow:active{background:var(--bg-active)}
.mln-segmented button:focus-visible{outline:none;box-shadow:var(--ring)}
`;

/** Rendered-markdown typography, shared by Docs and the Notes preview. */
export const PROSE_CSS = `
.mln-prose{color:var(--text);font:14px/1.65 var(--font-ui);overflow-wrap:break-word}
.mln-prose>:first-child{margin-top:0}
.mln-prose>:last-child{margin-bottom:0}
.mln-prose h1,.mln-prose h2,.mln-prose h3,.mln-prose h4{margin:1.5em 0 .5em;font-weight:650;line-height:1.3}
.mln-prose h1{font-size:22px}
.mln-prose h2{padding-bottom:6px;border-bottom:1px solid var(--border-subtle);font-size:18px}
.mln-prose h3{font-size:15px}
.mln-prose h4{color:var(--text-muted);font-size:14px}
.mln-prose p,.mln-prose ul,.mln-prose ol,.mln-prose pre,.mln-prose blockquote,.mln-prose table{margin:0 0 .9em}
.mln-prose ul,.mln-prose ol{padding-inline-start:22px}
.mln-prose li{margin:.2em 0}
.mln-prose a{color:var(--accent-text);text-decoration:none;cursor:pointer}
.mln-prose a:hover{text-decoration:underline}
.mln-prose code{padding:1px 5px;border-radius:5px;background:var(--bg-raised);font:12px/1.5 var(--font-mono)}
.mln-prose pre{padding:10px 12px;overflow:auto;border-radius:9px;background:var(--bg-sunken)}
.mln-prose pre code{padding:0;background:transparent}
.mln-prose blockquote{padding-inline-start:12px;border-inline-start:2px solid var(--border-strong);color:var(--text-muted)}
.mln-prose hr{height:1px;margin:1.5em 0;border:0;background:var(--border-subtle)}
.mln-prose img{max-width:100%;border-radius:8px}
.mln-prose table{display:block;overflow:auto;border-collapse:collapse;font-size:13px}
.mln-prose th,.mln-prose td{padding:5px 10px;border:1px solid var(--border-subtle);text-align: start}
.mln-prose th{background:var(--bg-raised);font-weight:600}
`;

/** Rendered markdown must not navigate the tool tab away: links open as new tabs instead. */
export function openProseLink(e: MouseEvent): void {
  const a = (e.target as HTMLElement).closest("a");
  if (!a) return;
  e.preventDefault();
  const href = linkHref(a);
  if (/^https?:/i.test(href)) window.open(href, "_blank");
}

// ── Browser · Preview ───────────────────────────────────────────────────────────────────────────────

const CSS = `
.wp-log{display:flex;align-items:baseline;gap:8px;min-height:24px;padding:3px 12px;font:12px/1.5 var(--font-mono)}
.wp-log svg{align-self:center}
.wp-log:hover{background:var(--bg-hover)}
.wp-log__time{flex:none;color:var(--text-faint)}
.wp-log__msg{flex:1;min-width:0;overflow-wrap:anywhere;white-space:pre-wrap}
.wp-log--error svg{color:var(--danger)}
.wp-log--warn svg{color:var(--warning)}
.wp-log--info svg{color:var(--text-faint)}
.wp-doc{flex:1;min-height:0;overflow:auto}
.wp-doc__in{clip-path:inset(0);max-width:760px;margin:0 auto;padding:24px}
.wp-count{color:var(--text-faint);font-size:12px}
`;

function PaneStyles(): ReactNode {
  return <style>{SMALL_PANE_CSS + PROSE_CSS + CSS}</style>;
}

function Frame(props: { url: string; reload?: number }): ReactNode {
  return (
    <iframe
      key={props.reload}
      src={props.url}
      title={props.url}
      style={{ flex: 1, border: "none", width: "100%", height: "100%", background: "white" }}
    />
  );
}

export function BrowserPane(props: IDockviewPanelProps): ReactNode {
  const { url } = paneParams(props);
  const [value, setValue] = useState(url ?? "");
  const [current, setCurrent] = useState(url ?? "");
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="pane">
      <PaneStyles />
      <div className="mln-bar">
        <span className="muted" style={{ display: "flex" }}>
          <LineIcon name="globe" />
        </span>
        <input
          ref={input}
          className="sp-input"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && setCurrent(value.startsWith("http") ? value : `https://${value}`)}
          placeholder="https://…"
          aria-label={t("Address")}
        />
      </div>
      {current ? (
        <Frame url={current} />
      ) : (
        <PaneEmpty
          icon="globe"
          title={t("Web tab")}
          hint={t("Enter a URL (rendered natively by the engine in production).")}
          action={
            <button className="mln-btn" onClick={() => input.current?.focus()}>{t("Enter a URL")}</button>
          }
        />
      )}
    </div>
  );
}

export function PreviewPane(props: IDockviewPanelProps): ReactNode {
  const { url } = paneParams(props);
  const [value, setValue] = useState(url ?? "http://localhost:3000");
  const [current, setCurrent] = useState(url ?? "");
  const [reload, setReload] = useState(0);
  return (
    <div className="pane">
      <PaneStyles />
      <div className="mln-bar">
        <span className="muted" style={{ display: "flex" }} title={t("Preview")}>
          <LineIcon name="eye" />
        </span>
        <input
          className="sp-input"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && setCurrent(value)}
          aria-label={t("Preview address")}
        />
        <button
          className="mln-icon-btn"
          title={t("Reload")}
          aria-label={t("Reload")}
          disabled={!current}
          onClick={() => setReload((n) => n + 1)}
        >
          <LineIcon name="refresh" />
        </button>
      </div>
      {current ? (
        <Frame url={current} reload={reload} />
      ) : (
        <PaneEmpty
          icon="eye"
          title={t("App preview")}
          hint={t("Point at your dev server (localhost:xxxx).")}
          action={
            <button className="mln-btn mln-btn--primary" onClick={() => setCurrent(value)}>{t("Open {value}", { value })}</button>
          }
        />
      )}
    </div>
  );
}

// ── Logs ────────────────────────────────────────────────────────────────────────────────────────────

interface LogLine {
  id: number;
  at: number;
  level: string;
  text: string;
}

const LOG_ICON: Record<string, keyof typeof ICON> = { error: "xCircle", warn: "alert", info: "info" };

export function LogsPane(_props: IDockviewPanelProps): ReactNode {
  const [lines, setLines] = useState<LogLine[]>([]);
  const body = useRef<HTMLDivElement>(null);
  const seq = useRef(0);
  const pinned = useRef(true);
  useCoreEvent("notify", (p) =>
    setLines((l) =>
      [
        ...l,
        {
          id: ++seq.current,
          at: Date.now(),
          level: String(p.level),
          text: `[${p.level}] ${p.title}${p.body ? " — " + p.body : ""}`,
        },
      ].slice(-500),
    ),
  );
  // touch client so the hook order is stable even when no events arrive yet
  useClient();
  // Follow the tail unless the reader scrolled up.
  useEffect(() => {
    const el = body.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [lines]);
  return (
    <div className="pane">
      <PaneStyles />
      <div className="mln-bar">
        <span className="wp-count">{lines.length === 1 ? t("1 line") : t("{count} lines", { count: lines.length })}</span>
        <span className="mln-bar__spacer" />
        <button
          className="mln-icon-btn"
          title={t("Clear")}
          aria-label={t("Clear")}
          disabled={lines.length === 0}
          onClick={() => setLines([])}
        >
          <LineIcon name="trash" />
        </button>
      </div>
      {lines.length === 0 ? (
        <PaneEmpty icon="logs" title={t("No log output yet")} hint={t("Notifications and jobs stream here as they happen.")} />
      ) : (
        <div
          ref={body}
          className="pane-body"
          style={{ padding: "4px 0" }}
          onScroll={(e) => {
            const el = e.currentTarget;
            pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          }}
        >
          {lines.map((l) => (
            <div key={l.id} className={`wp-log wp-log--${l.level}`}>
              <LineIcon name={LOG_ICON[l.level] ?? "info"} size={14} />
              <span className="wp-log__time">
                {new Date(l.at).toLocaleTimeString(locale(), {
                  hour: "2-digit",
                  minute: "2-digit",
                  second: "2-digit",
                })}
              </span>
              <span className="wp-log__msg">{l.text}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ── Docs ────────────────────────────────────────────────────────────────────────────────────────────

const DOC_CANDIDATES = ["CLAUDE.md", "AGENTS.md", "README.md", "docs/README.md"];

export function DocsPane(props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { spaceId } = paneParams(props);
  const [found, setFound] = useState<string[] | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [probe, setProbe] = useState(0);

  // Probe which docs exist in the Space folder.
  useEffect(() => {
    if (!spaceId) return;
    let cancelled = false;
    setFound(null);
    (async () => {
      const present: string[] = [];
      for (const f of DOC_CANDIDATES) {
        try {
          await client.call("fs.read", { spaceId, path: f });
          present.push(f);
        } catch {
          /* not present */
        }
      }
      if (!cancelled) {
        setFound(present);
        if (present[0]) void load(present[0]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, spaceId, probe]); // eslint-disable-line react-hooks/exhaustive-deps

  const load = async (path: string) => {
    if (!spaceId) return;
    setActive(path);
    setHtml(null);
    setError(null);
    try {
      const { content } = await client.call("fs.read", { spaceId, path });
      const rendered = await marked.parse(content);
      setHtml(sanitizeHtml(rendered));
    } catch (e) {
      setError(errorText(e));
    }
  };

  if (!spaceId)
    return (
      <div className="pane">
        <PaneStyles />
        <PaneEmpty icon="book" title={t("Open a folder-backed Space")} hint={t("Project docs appear here.")} />
      </div>
    );
  if (found === null)
    return (
      <div className="pane">
        <PaneStyles />
        <div className="mln-bar" />
        <RowSkeleton rows={7} />
      </div>
    );
  if (found.length === 0)
    return (
      <div className="pane">
        <PaneStyles />
        <PaneEmpty
          icon="book"
          title={t("No docs found")}
          hint={t("Add CLAUDE.md / AGENTS.md / README.md to the project.")}
          action={
            <button className="mln-btn" onClick={() => setProbe((n) => n + 1)}>
              <LineIcon name="refresh" size={14} />{t("Check again")}</button>
          }
        />
      </div>
    );

  return (
    <div className="pane">
      <PaneStyles />
      <div className="mln-bar">
        <Segmented options={found.map((f) => ({ value: f, label: f }))} value={active ?? ""} onChange={load} />
      </div>
      {error ? (
        <PaneError title={t("Couldn't open this doc")} message={error} onRetry={() => active && void load(active)} />
      ) : html === null ? (
        <RowSkeleton rows={7} />
      ) : (
        <div className="wp-doc">
          <div className="wp-doc__in mln-prose" onClick={openProseLink} dangerouslySetInnerHTML={{ __html: html }} />
        </div>
      )}
    </div>
  );
}
