/** The Git tool's right column: the diff of one file or one commit, unified or side by side. */
import { memo, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import type { GitCommitInfo, GitFileDiff } from "@melon/types";
import { fileIconName, LineIcon } from "./gitIcons.js";
import {
  diffStats,
  firstChangedLine,
  hunkRows,
  hunkTitle,
  isTooLarge,
  looksBinary,
  relativeTime,
  splitPath,
  splitRows,
  type DiffRow,
} from "./gitModel.js";
import { locale, t } from "@melon/i18n";

export type DiffView = "unified" | "split";
export type OpenFile = (path: string, line?: number) => void;

/** Past this many lines in one commit, further files start collapsed. */
const COMMIT_OPEN_LINES = 3000;

export function EmptyState(props: {
  icon: Parameters<typeof LineIcon>[0]["name"];
  title: string;
  hint?: string;
  action?: string;
  onAction?: () => void;
}): ReactNode {
  return (
    <div className="mln-empty">
      <span className="mln-empty__icon">
        <LineIcon name={props.icon} size={20} />
      </span>
      <div className="mln-empty__title">{props.title}</div>
      {props.hint && <div className="mln-empty__hint">{props.hint}</div>}
      {props.action && (
        <button className="mln-btn" onClick={props.onAction}>
          {props.action}
        </button>
      )}
    </div>
  );
}

export function PathLabel(props: { path: string; oldPath?: string }): ReactNode {
  const { name, dir } = splitPath(props.path);
  return (
    <span className="git-path" title={props.oldPath ? t("{oldPath} to {path}", { oldPath: props.oldPath, path: props.path }) : props.path}>
      {props.oldPath && (
        <>
          <span className="git-path__dir">{splitPath(props.oldPath).name}</span>
          <span className="git-path__arrow">
            <LineIcon name="arrow" size={12} />
          </span>
        </>
      )}
      <span className="git-path__name">{name}</span>
      {dir && <span className="git-path__dir">{dir}</span>}
    </span>
  );
}

function Counts(props: { add: number; del: number }): ReactNode {
  return (
    <span className="gd-counts">
      <span className="gd-add">+{props.add}</span>
      <span className="gd-del">-{props.del}</span>
    </span>
  );
}

function LineText(props: { row: DiffRow }): ReactNode {
  const { content, hl, kind } = props.row;
  if (!hl) return <>{content}</>;
  return (
    <>
      {content.slice(0, hl[0])}
      <mark className={`gd-word ${kind}`}>{content.slice(hl[0], hl[1])}</mark>
      {content.slice(hl[1])}
    </>
  );
}

const SIGN = { add: "+", del: "-", context: "" } as const;

/** A line number. On the new side it opens the file there (delegated from the file body). */
function LineNo(props: { n?: number; link?: boolean }): ReactNode {
  return (
    <span className={`gd-no${props.link && props.n ? " is-link" : ""}`} data-line={props.link ? props.n : undefined}>
      {props.n ?? ""}
    </span>
  );
}

const UnifiedRow = memo(function UnifiedRow(props: { row: DiffRow; link: boolean }): ReactNode {
  const { row } = props;
  return (
    <div className={`gd-line gd-line--unified ${row.kind}`}>
      <LineNo n={row.oldNo} />
      <LineNo n={row.newNo} link={props.link} />
      <span className="gd-sign">{SIGN[row.kind]}</span>
      <span className="gd-text">
        <LineText row={row} />
      </span>
    </div>
  );
});

function SplitCell(props: { row?: DiffRow; side: "l" | "r"; link: boolean }): ReactNode {
  const { row, side } = props;
  if (!row) return <div className="gd-line gd-line--cell empty" />;
  return (
    <div className={`gd-line gd-line--cell ${row.kind}`}>
      <LineNo n={side === "l" ? row.oldNo : row.newNo} link={side === "r" && props.link} />
      <span className="gd-sign">{SIGN[row.kind]}</span>
      <span className="gd-text">
        <LineText row={row} />
      </span>
    </div>
  );
}

function FileBody(props: { file: GitFileDiff; view: DiffView; openable: boolean; onOpen: OpenFile }): ReactNode {
  const { file, view, openable, onOpen } = props;
  const [forced, setForced] = useState(false);
  const hunks = useMemo(() => file.hunks.map((h) => ({ title: hunkTitle(h.header), rows: hunkRows(h) })), [file]);
  const open = (e: MouseEvent) => {
    const line = (e.target as HTMLElement).closest<HTMLElement>(".gd-no.is-link")?.dataset.line;
    if (line) onOpen(file.path, Number(line));
  };
  const openAction = openable ? { action: t("Open in editor"), onAction: () => onOpen(file.path) } : {};
  if (looksBinary(file))
    return <EmptyState icon="file" title={t("Binary file")} hint={t("There is no text diff to show.")} {...openAction} />;
  if (file.hunks.length === 0)
    return (
      <EmptyState
        icon="file"
        title={file.oldPath ? t("Renamed with no content changes") : t("No content changes")}
        hint={file.oldPath ? undefined : t("This file may be empty, or only its mode changed.")}
      />
    );
  if (isTooLarge(file) && !forced) {
    const { lines } = diffStats(file);
    return (
      <EmptyState
        icon="diff"
        title={t("This diff is large")}
        hint={t("{lines} changed lines may be slow to show.", { lines: lines.toLocaleString(locale()) })}
        action={t("Show it anyway")}
        onAction={() => setForced(true)}
      />
    );
  }
  return (
    <div className="gd-scroll" onClick={open}>
      <div className={`gd-body ${view}`}>
        {hunks.map((h, i) => (
          <section key={i} className="gd-hunk">
            <div className="gd-hunk__hdr">
              <span className="gd-hunk__range">{h.title.range}</span>
              {h.title.section && <span className="gd-hunk__section">{h.title.section}</span>}
            </div>
            {view === "unified"
              ? h.rows.map((row, r) => <UnifiedRow key={r} row={row} link={openable} />)
              : splitRows(h.rows).map((pair, r) => (
                  <div key={r} className="gd-pair">
                    <SplitCell row={pair.l} side="l" link={openable} />
                    <SplitCell row={pair.r} side="r" link={openable} />
                  </div>
                ))}
          </section>
        ))}
      </div>
    </div>
  );
}

function CommitFile(props: { file: GitFileDiff; view: DiffView; startOpen: boolean; onOpen: OpenFile }): ReactNode {
  const { file } = props;
  const [open, setOpen] = useState(props.startOpen);
  const stats = useMemo(() => diffStats(file), [file]);
  return (
    <section className="gd-file">
      <header className="gd-file__hdr">
        <button
          className="git-act"
          aria-expanded={open}
          title={open ? t("Collapse") : t("Expand")}
          aria-label={open ? t("Collapse") : t("Expand")}
          onClick={() => setOpen(!open)}
        >
          <LineIcon name={open ? "down" : "right"} size={14} />
        </button>
        <LineIcon name={fileIconName(file.path)} size={14} className="git-ficon" />
        <PathLabel path={file.path} oldPath={file.oldPath} />
        <Counts add={stats.add} del={stats.del} />
        <button
          className="git-act"
          title={t("Open in editor")}
          aria-label={t("Open in editor")}
          onClick={() => props.onOpen(file.path, firstChangedLine(file))}
        >
          <LineIcon name="open" size={14} />
        </button>
      </header>
      {open && <FileBody file={file} view={props.view} openable onOpen={props.onOpen} />}
    </section>
  );
}

export function DiffSkeleton(): ReactNode {
  const widths = [52, 74, 38, 66, 81, 45, 70, 30];
  return (
    <div className="git-delayed gd-skeleton" aria-hidden="true">
      {widths.map((w, i) => (
        <span key={i} className="mln-skeleton" style={{ width: `${w}%` }} />
      ))}
    </div>
  );
}

export function ViewToggle(props: { view: DiffView; onChange: (v: DiffView) => void }): ReactNode {
  return (
    <div className="mln-segmented git-seg git-seg--icons" role="group" aria-label={t("Diff layout")}>
      <button
        className={props.view === "unified" ? "is-on" : ""}
        aria-pressed={props.view === "unified"}
        title={t("Unified")}
        aria-label={t("Unified")}
        onClick={() => props.onChange("unified")}
      >
        <LineIcon name="unified" size={14} />
      </button>
      <button
        className={props.view === "split" ? "is-on" : ""}
        aria-pressed={props.view === "split"}
        title={t("Side by side")}
        aria-label={t("Side by side")}
        onClick={() => props.onChange("split")}
      >
        <LineIcon name="split" size={14} />
      </button>
    </div>
  );
}

export type DiffData =
  { kind: "idle" } | { kind: "loading" } | { kind: "error"; message: string } | { kind: "ready"; files: GitFileDiff[] };

const BackButton = (props: { onBack: () => void }): ReactNode => (
  <button className="git-act git-back" title={t("Back to the list")} aria-label={t("Back to the list")} onClick={props.onBack}>
    <LineIcon name="left" size={16} />
  </button>
);

/** One selected file: the top bar is its sticky header. */
export function FileDiffPanel(props: {
  path: string;
  deleted: boolean;
  conflict: boolean;
  data: DiffData;
  view: DiffView;
  onView: (v: DiffView) => void;
  onOpen: OpenFile;
  onBack: () => void;
  onRetry: () => void;
  /** Open this file in the Source Control tool (from a panel outside it, as the agent's). */
  onOpenInGit?: () => void;
}): ReactNode {
  const { path, data } = props;
  const isDir = path.endsWith("/");
  const file = data.kind === "ready" ? data.files[0] : undefined;
  const stats = useMemo(() => (file ? diffStats(file) : null), [file]);
  return (
    <>
      <div className="mln-bar git-right__bar">
        <BackButton onBack={props.onBack} />
        <LineIcon name={fileIconName(path)} className="git-ficon" />
        <PathLabel path={file?.path ?? path} oldPath={file?.oldPath} />
        {stats && <Counts add={stats.add} del={stats.del} />}
        <span className="mln-bar__spacer" />
        <ViewToggle view={props.view} onChange={props.onView} />
        {props.onOpenInGit && (
          <button
            className="mln-icon-btn git-iconbtn"
            title={t("Open in Source Control")}
            aria-label={t("Open in Source Control")}
            onClick={props.onOpenInGit}
          >
            <LineIcon name="branch" />
          </button>
        )}
        <button
          className="mln-icon-btn git-iconbtn"
          disabled={props.deleted || isDir}
          title={props.deleted ? t("This file was deleted") : t("Open in editor (Return)")}
          aria-label={t("Open in editor")}
          onClick={() => props.onOpen(path, file ? firstChangedLine(file) : undefined)}
        >
          <LineIcon name="open" />
        </button>
      </div>
      <div className="git-right__body mln-scroll">
        {isDir ? (
          <EmptyState icon="folder" title={t("Untracked folder")} hint={t("Stage it to see the files inside.")} />
        ) : data.kind === "error" ? (
          <EmptyState
            icon="warning"
            title={t("Could not load this diff")}
            hint={data.message}
            action={t("Try again")}
            onAction={props.onRetry}
          />
        ) : data.kind === "ready" && file ? (
          <FileBody file={file} view={props.view} openable={!props.deleted} onOpen={props.onOpen} />
        ) : data.kind === "ready" && props.conflict ? (
          <EmptyState
            icon="warning"
            title={t("This file has conflicts")}
            hint={t("Resolve them in the editor, then mark the file resolved.")}
            action={t("Open in editor")}
            onAction={() => props.onOpen(path)}
          />
        ) : data.kind === "ready" ? (
          <EmptyState icon="diff" title={t("No differences to show")} hint={t("The file may have changed back on disk.")} />
        ) : (
          <DiffSkeleton />
        )}
      </div>
    </>
  );
}

/** One selected commit: its files stack, each with a sticky header. */
export function CommitDiffPanel(props: {
  commit: GitCommitInfo;
  data: DiffData;
  view: DiffView;
  onView: (v: DiffView) => void;
  onOpen: OpenFile;
  onBack: () => void;
  onRetry: () => void;
}): ReactNode {
  const { commit, data } = props;
  const files = data.kind === "ready" ? data.files : null;
  const openFlags = useMemo(() => {
    let seen = 0;
    return (files ?? []).map((f) => {
      const open = seen < COMMIT_OPEN_LINES && !isTooLarge(f);
      seen += diffStats(f).lines;
      return open;
    });
  }, [files]);
  return (
    <>
      <div className="mln-bar git-right__bar">
        <BackButton onBack={props.onBack} />
        <LineIcon name="commit" className="git-ficon" />
        <span className="git-path" title={commit.subject}>
          <span className="git-path__name">{commit.subject}</span>
          <span className="git-path__dir git-hash">{commit.shortHash}</span>
        </span>
        <span className="mln-bar__spacer" />
        <span className="git-right__meta">
          {commit.author}, {relativeTime(commit.date)}
        </span>
        <ViewToggle view={props.view} onChange={props.onView} />
      </div>
      <div className="git-right__body mln-scroll">
        {data.kind === "error" ? (
          <EmptyState
            icon="warning"
            title={t("Could not load this commit")}
            hint={data.message}
            action={t("Try again")}
            onAction={props.onRetry}
          />
        ) : files && files.length === 0 ? (
          <EmptyState
            icon="commit"
            title={t("No file changes")}
            hint={t("This commit changes nothing compared to its parent.")}
          />
        ) : files ? (
          files.map((f, i) => (
            <CommitFile
              key={`${commit.hash}:${f.path}`}
              file={f}
              view={props.view}
              startOpen={openFlags[i] ?? true}
              onOpen={props.onOpen}
            />
          ))
        ) : (
          <DiffSkeleton />
        )}
      </div>
    </>
  );
}
