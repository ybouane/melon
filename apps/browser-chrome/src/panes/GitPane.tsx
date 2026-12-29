/**
 * Git pane: a full Source Control app. The Space folder IS the repo (local OR remote-SSH: everything
 * routes through the Core's remote-aware git layer). The left column has the branch, sync, and either the change list
 * with the commit box or the history; the right column is the diff viewer. Worktrees and GitHub PRs live behind the
 * More button. Updates live from git.changed events.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { useClient, useCoreEvent } from "@melon/client";
import { PANE } from "@melon/layout";
import type { GitBranch, GitCommitInfo, GitFileDiff, GitStatus, GitWorktree } from "@melon/types";
import { useApp } from "../store.js";
import { isSinglePane, keepInUrl, toolURL, urlParam } from "../toolUrl.js";
import { nativeMenu, type MenuItem } from "../nativeMenu.js";
import { paneParams } from "./util.js";
import { keys } from "./keyHints.js";
import { fileIconName, LineIcon } from "./gitIcons.js";
import { BranchPicker, MorePanel } from "./gitPickers.js";
import { CommitDiffPanel, EmptyState, FileDiffPanel, PathLabel, type DiffData, type DiffView } from "./gitDiffView.js";
import {
  clampColumn,
  COLUMN_DEFAULT,
  errorText,
  groupFiles,
  isNoFolder,
  isNotRepo,
  neighborKey,
  relativeTime,
  statusMeta,
  subjectHint,
  type GitGroup,
  type GitRow,
} from "./gitModel.js";
import { GIT_CSS } from "./gitStyles.js";
import { t as tr, tn } from "@melon/i18n";

const LOG_PAGE = 100;
const DIFF_VIEW_KEY = "melon.git.diffView";
const COLUMN_KEY = "melon.git.column";

function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeStored(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage can be unavailable; the setting just won't persist */
  }
}

const copyText = (text: string): void => void navigator.clipboard.writeText(text).catch(() => {});

interface ActionError {
  title: string;
  message: string;
  retry?: () => void;
}

const GROUP_TITLE: Record<GitGroup, string> = { conflict: tr("Conflicts"), staged: tr("Staged"), unstaged: tr("Unstaged") };
/** Order of the list top to bottom, which is also the order arrow keys walk. */
const GROUP_ORDER: GitGroup[] = ["conflict", "staged", "unstaged"];

export function GitPane(props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { openTab } = useApp();
  // `repo`: another repository than the Space folder's; `path`: a file to show first (from the agent's diff, Files…).
  const { spaceId, repo, path: initialPath } = paneParams(props);
  const rp = useMemo(() => (repo ? { repo } : {}), [repo]);
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [worktrees, setWorktrees] = useState<GitWorktree[] | null>(null);
  const [branches, setBranches] = useState<GitBranch[]>([]);
  const [tab, setTab] = useState<"changes" | "history">(() => (urlParam("view") === "history" ? "history" : "changes"));
  const [selKey, setSelKey] = useState<string | null>(null);
  const [diff, setDiff] = useState<DiffData>({ kind: "idle" });
  const [diffNonce, setDiffNonce] = useState(0);
  const [commits, setCommits] = useState<GitCommitInfo[] | null>(null);
  const [logError, setLogError] = useState<string | null>(null);
  const [logLimit, setLogLimit] = useState(LOG_PAGE);
  const [logNonce, setLogNonce] = useState(0);
  const [selCommit, setSelCommit] = useState<GitCommitInfo | null>(null);
  const [commitDiff, setCommitDiff] = useState<DiffData>({ kind: "idle" });
  const [message, setMessage] = useState("");
  const [justCommitted, setJustCommitted] = useState<string | null>(null);
  const [actionError, setActionError] = useState<ActionError | null>(null);
  const [busy, setBusy] = useState<"pull" | "push" | "checkout" | "commit" | null>(null);
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [confirm, setConfirm] = useState<string | null>(null);
  const [view, setViewState] = useState<DiffView>(() => (readStored(DIFF_VIEW_KEY) === "split" ? "split" : "unified"));
  const [column, setColumn] = useState(() => Number(readStored(COLUMN_KEY)) || COLUMN_DEFAULT);
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const historyRef = useRef<HTMLDivElement>(null);

  const setView = (v: DiffView) => {
    setViewState(v);
    writeStored(DIFF_VIEW_KEY, v);
  };

  // Counts refreshes: an answer that arrives after a newer request (a slow host, another repository chosen
  // meanwhile) is dropped.
  const asked = useRef(0);
  const refresh = useCallback(() => {
    if (!spaceId) return;
    const turn = ++asked.current;
    const latest =
      <T,>(use: (v: T) => void) =>
      (v: T): void => {
        if (turn === asked.current) use(v);
      };
    client.call("git.status", { spaceId, ...rp }).then(
      latest((s: Parameters<typeof setStatus>[0]) => {
        setStatus(s);
        setStatusError(null);
      }),
      latest((e: unknown) => setStatusError(errorText(e))),
    );
    client.call("git.worktrees", { spaceId, ...rp }).then(latest(setWorktrees), latest(() => setWorktrees([])));
    client.call("git.branches", { spaceId, ...rp }).then(latest(setBranches), latest(() => setBranches([])));
  }, [client, spaceId, rp]);

  useEffect(refresh, [refresh]);
  useCoreEvent("git.changed", (p) => {
    if (p.spaceId === spaceId && (p.repo ?? "") === (repo ?? "")) {
      setStatus(p.status);
      setStatusError(null);
    }
  });
  // Commits and edits made elsewhere (a terminal, an editor) only show up on the way back to this tab.
  useEffect(() => {
    const onFocus = () => {
      if (document.visibilityState !== "visible") return;
      refresh();
      setDiffNonce((n) => n + 1);
      setLogNonce((n) => n + 1);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);

  const groups = useMemo(() => groupFiles(status?.files ?? []), [status]);
  const rows = useMemo(() => GROUP_ORDER.flatMap((g) => groups[g]), [groups]);
  const rowKeys = useMemo(() => rows.map((r) => r.key), [rows]);
  const selRow = rows.find((r) => r.key === selKey) ?? null;
  const filesSig = useMemo(() => JSON.stringify(status?.files ?? []), [status]);

  // Opened on a file (the agent's diff, Files): select it once it's listed.
  const preselected = useRef(false);
  useEffect(() => {
    if (preselected.current || !initialPath || !status) return;
    preselected.current = true;
    const want = initialPath.replace(/^\.\//, "");
    const hit = rows.find((r) => r.path === want) ?? rows.find((r) => want.endsWith("/" + r.path) || r.path.endsWith("/" + want));
    if (hit) setSelKey(hit.key);
  }, [initialPath, status, rows]);

  // What's shown stays in the tab's URL (the view, the file, the commit): a restart reopens it. The file is written once
  // the opening one was looked for, the commit once the history listed it.
  const restoredCommit = useRef(urlParam("commit"));
  useEffect(() => keepInUrl({ view: tab === "history" ? "history" : null }), [tab]);
  useEffect(() => {
    if (initialPath && !preselected.current) return;
    keepInUrl({ path: selRow?.path ?? null });
  }, [selRow?.path, initialPath, status]);
  useEffect(() => {
    if (restoredCommit.current) {
      if (!commits) return;
      const hit = commits.find((c) => c.hash === restoredCommit.current);
      restoredCommit.current = null;
      if (hit) setSelCommit(hit);
      else keepInUrl({ commit: null });
      return;
    }
    if (tab === "history") keepInUrl({ commit: selCommit?.hash ?? null });
  }, [selCommit, commits, tab]);

  // A selected file that moved (staged elsewhere, say) follows to its other list. One that's gone clears.
  useEffect(() => {
    if (!selKey || !status || selRow) return;
    const path = selKey.slice(selKey.indexOf(":") + 1);
    setSelKey(rows.find((r) => r.path === path)?.key ?? null);
  }, [selKey, selRow, rows, status]);

  // ── Diff of the selected file. Re-fetched when the status changes, without flashing the skeleton.
  const shownKey = useRef<string | null>(null);
  useEffect(() => {
    if (!spaceId || !selRow) {
      shownKey.current = null;
      setDiff({ kind: "idle" });
      return;
    }
    if (selRow.path.endsWith("/")) {
      shownKey.current = null;
      setDiff({ kind: "idle" });
      return;
    }
    if (shownKey.current !== selRow.key) setDiff({ kind: "loading" });
    shownKey.current = selRow.key;
    let live = true;
    diffDetail(client, {
      spaceId,
      ...rp,
      path: selRow.path,
      staged: selRow.group === "staged",
      untracked: selRow.state === "untracked",
    })
      .then((files) => live && setDiff({ kind: "ready", files }))
      .catch((e) => live && setDiff({ kind: "error", message: errorText(e) }));
    return () => {
      live = false;
    };
  }, [client, spaceId, rp, selRow?.key, selRow?.path, selRow?.group, selRow?.state, filesSig, diffNonce]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── History, loaded once it's opened and kept fresh after that.
  useEffect(() => {
    if (!spaceId || tab !== "history") return;
    let live = true;
    client
      .call("git.log", { spaceId, ...rp, limit: logLimit })
      .then((c) => {
        if (!live) return;
        setCommits(c);
        setLogError(null);
      })
      .catch((e) => {
        if (!live) return;
        const text = errorText(e);
        // A repo with no commits yet is a state, not a failure.
        if (/does not have any commits/i.test(text)) setCommits([]);
        else setLogError(text);
      });
    return () => {
      live = false;
    };
  }, [client, spaceId, rp, tab, logLimit, logNonce]);

  useEffect(() => {
    if (!spaceId || !selCommit) return;
    setCommitDiff({ kind: "loading" });
    let live = true;
    diffDetail(client, { spaceId, ...rp, commit: selCommit.hash })
      .then((files) => live && setCommitDiff({ kind: "ready", files }))
      .catch((e) => live && setCommitDiff({ kind: "error", message: errorText(e) }));
    return () => {
      live = false;
    };
  }, [client, spaceId, rp, selCommit]);

  // Keep the keyboard selection on screen.
  useEffect(() => {
    listRef.current?.querySelector(".mln-listrow.is-on")?.scrollIntoView({ block: "nearest" });
  }, [selKey]);
  useEffect(() => {
    historyRef.current?.querySelector(".mln-listrow.is-on")?.scrollIntoView({ block: "nearest" });
  }, [selCommit]);

  // ── Mutations. Failures land in the inline error with the git message and a retry.
  const run = (op: NonNullable<typeof busy>, title: string, fn: () => Promise<unknown>) => {
    const attempt = () => {
      setBusy(op);
      setActionError(null);
      void fn()
        .catch((e) => setActionError({ title, message: errorText(e), retry: attempt }))
        .finally(() => {
          setBusy(null);
          refresh();
          setLogNonce((n) => n + 1);
        });
    };
    attempt();
  };
  const rowAction = (keys: string[], title: string, fn: () => Promise<unknown>) => {
    const attempt = () => {
      setActionError(null);
      setPending((p) => new Set([...p, ...keys]));
      void fn()
        .catch((e) => setActionError({ title, message: errorText(e), retry: attempt }))
        .finally(() => {
          setPending((p) => new Set([...p].filter((k) => !keys.includes(k))));
          refresh();
        });
    };
    attempt();
  };
  /** The selection steps aside before a row leaves its list, so the keyboard keeps walking. */
  const stepAside = (key: string) => {
    if (selKey === key) setSelKey(neighborKey(rowKeys, key));
  };

  const pull = () => spaceId && run("pull", tr("Pull failed"), () => client.call("git.pull", { spaceId, ...rp }));
  const push = () => spaceId && run("push", tr("Push failed"), () => client.call("git.push", { spaceId, ...rp }));
  const switchBranch = (branch: string) =>
    spaceId && run("checkout", tr("Could not switch to {branch}", { branch }), () => client.call("git.checkout", { spaceId, ...rp, branch }));
  const createBranch = (branch: string) =>
    spaceId &&
    run("checkout", tr("Could not create {branch}", { branch }), () => client.call("git.checkout", { spaceId, ...rp, branch, create: true }));

  const stageRows = (list: GitRow[]) => {
    if (!spaceId || !list.length) return;
    const paths = list.map((r) => r.path);
    rowAction(
      list.map((r) => r.key),
      tr("Could not stage"),
      () => client.call("git.stage", { spaceId, ...rp, paths }),
    );
  };
  const unstageRows = (list: GitRow[]) => {
    if (!spaceId || !list.length) return;
    const paths = list.map((r) => r.path);
    rowAction(
      list.map((r) => r.key),
      tr("Could not unstage"),
      () => client.call("git.unstage", { spaceId, ...rp, paths }),
    );
  };
  const discardRows = (list: GitRow[]) => {
    if (!spaceId || !list.length) return;
    setConfirm(null);
    const paths = list.map((r) => r.path);
    rowAction(
      list.map((r) => r.key),
      tr("Could not discard"),
      () => client.call("git.discard", { spaceId, ...rp, paths }),
    );
  };
  const cancelConfirm = (refocus: boolean) => {
    setConfirm(null);
    if (refocus) listRef.current?.focus({ preventScroll: true });
  };
  const toggleStage = (row: GitRow) => {
    stepAside(row.key);
    if (row.group === "staged") unstageRows([row]);
    else stageRows([row]);
  };

  const commit = () => {
    if (!spaceId || !message.trim() || groups.staged.length === 0 || busy) return;
    const text = message;
    run("commit", tr("Commit failed"), async () => {
      const made = await client.call("git.commit", { spaceId, ...rp, message: text });
      setMessage("");
      setJustCommitted(made.shortHash);
    });
  };
  useEffect(() => {
    if (!justCommitted) return;
    const t = setTimeout(() => setJustCommitted(null), 4000);
    return () => clearTimeout(t);
  }, [justCommitted]);

  const openFile = (path: string, line?: number) => {
    if (spaceId && !path.endsWith("/")) window.open(toolURL("editor", { spaceId, path: repo ? joinRepo(repo, path) : path, line }), "_blank");
  };
  const openPr = (url: string) => {
    if (isSinglePane()) window.open(url, "_blank");
    else openTab({ id: `web:${url}`, component: PANE.browser, title: tr("PR"), params: { url } });
  };

  // ── Column divider: dragged via a CSS variable so the diff doesn't re-render per pixel.
  const resizeTo = (width: number) => {
    const next = clampColumn(width, rootRef.current?.clientWidth ?? 1200);
    setColumn(next);
    writeStored(COLUMN_KEY, String(next));
  };
  const startResize = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const handle = e.currentTarget;
    const root = rootRef.current;
    if (!root) return;
    handle.setPointerCapture(e.pointerId);
    const left = root.getBoundingClientRect().left;
    let width = column;
    handle.classList.add("is-dragging");
    root.classList.add("is-resizing");
    const move = (ev: PointerEvent) => {
      width = clampColumn(ev.clientX - left, root.clientWidth);
      root.style.setProperty("--git-col", `${width}px`);
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      handle.classList.remove("is-dragging");
      root.classList.remove("is-resizing");
      resizeTo(width);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  };

  // ── Keyboard: up/down moves, space stages or unstages, return opens, escape backs out.
  const onListKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      if (confirm) setConfirm(null);
      else setSelKey(null);
      return;
    }
    // Keys typed on a row's own button belong to that button.
    if (e.target !== e.currentTarget) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!rowKeys.length) return;
      const i = selKey ? rowKeys.indexOf(selKey) : -1;
      const next = e.key === "ArrowDown" ? Math.min(i + 1, rowKeys.length - 1) : Math.max(i - 1, 0);
      setSelKey(rowKeys[next] ?? null);
    } else if (e.key === " " && selRow) {
      e.preventDefault();
      toggleStage(selRow);
    } else if (e.key === "Enter" && selRow) {
      e.preventDefault();
      if (selRow.state !== "deleted") openFile(selRow.path);
    }
  };
  const onHistoryKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      setSelCommit(null);
      return;
    }
    if (!commits?.length || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    e.preventDefault();
    const i = selCommit ? commits.findIndex((c) => c.hash === selCommit.hash) : -1;
    const next = e.key === "ArrowDown" ? Math.min(i + 1, commits.length - 1) : Math.max(i - 1, 0);
    setSelCommit(commits[next] ?? null);
  };

  const rowMenu = async (e: React.MouseEvent, row: GitRow) => {
    e.preventDefault();
    const items: MenuItem[] = [
      { id: "open", label: tr("Open in Editor"), enabled: row.state !== "deleted" && !row.path.endsWith("/") },
      { type: "separator" },
      { id: "toggle", label: row.group === "staged" ? tr("Unstage") : tr("Stage") },
      ...(row.group === "unstaged" ? [{ id: "discard", label: tr("Discard Changes") }] : []),
      { type: "separator" },
      { id: "copy", label: tr("Copy Path") },
    ];
    const pick = await nativeMenu(items, e.clientX, e.clientY);
    if (pick === "open") openFile(row.path);
    else if (pick === "toggle") toggleStage(row);
    else if (pick === "discard") setConfirm(row.key);
    else if (pick === "copy") copyText(row.path);
  };
  const commitMenu = async (e: React.MouseEvent, c: GitCommitInfo) => {
    e.preventDefault();
    const pick = await nativeMenu(
      [
        { id: "hash", label: tr("Copy Hash") },
        { id: "subject", label: tr("Copy Subject") },
      ],
      e.clientX,
      e.clientY,
    );
    if (pick === "hash") copyText(c.hash);
    else if (pick === "subject") copyText(c.subject);
  };

  // ── States that replace the whole tool.
  const blocked = !spaceId
    ? "no-folder"
    : !status && statusError
      ? isNoFolder(statusError)
        ? "no-folder"
        : isNotRepo(statusError)
          ? "not-repo"
          : /Git isn't installed/.test(statusError)
            ? "no-git"
            : "failed"
      : null;
  if (blocked)
    return (
      <div className="pane git">
        {blocked === "no-folder" && (
          <EmptyState
            icon="folder"
            title={tr("This Space has no folder")}
            hint={tr("Git works on the folder a Space is bound to.")}
          />
        )}
        {blocked === "no-git" && (
          <EmptyState
            icon="warning"
            title={tr("Git isn't installed on this computer")}
            hint={tr("Install Git, then check again.")}
            action={tr("Check again")}
            onAction={refresh}
          />
        )}
        {blocked === "not-repo" && (
          <EmptyState
            icon="branch"
            title={tr("This folder is not a Git repository")}
            hint={tr("Run git init in a terminal, then check again.")}
            action={tr("Check again")}
            onAction={refresh}
          />
        )}
        {blocked === "failed" && (
          <EmptyState
            icon="warning"
            title={tr("Could not read this repository")}
            hint={statusError ?? ""}
            action={tr("Try again")}
            onAction={refresh}
          />
        )}
        <style>{GIT_CSS}</style>
      </div>
    );

  const branchName = status?.branch ?? null;
  const detached = branchName === "(detached)";
  const hasSelection = tab === "changes" ? !!selKey : !!selCommit;
  const stagedCount = groups.staged.length;
  const changeCount = new Set(rows.map((r) => r.path)).size;
  const subject = subjectHint(message);
  const canCommit = !!message.trim() && stagedCount > 0 && !busy;
  const commitHint =
    stagedCount === 0
      ? rows.length
        ? tr("Only staged files are committed. Stage a file to continue.")
        : tr("Nothing to commit.")
      : message.trim()
        ? `${stagedCount} ${stagedCount === 1 ? "file" : "files"} staged`
        : tr("Write a message to commit.");

  const renderRow = (row: GitRow): ReactNode => {
    const meta = statusMeta(row.state);
    const asking = confirm === row.key;
    return (
      <div
        key={row.key}
        id={`git-row-${row.key}`}
        role="option"
        aria-selected={row.key === selKey}
        className={`mln-listrow git-row${row.key === selKey ? " is-on" : ""}${pending.has(row.key) ? " is-pending" : ""}`}
        title={row.path}
        onClick={() => setSelKey(row.key)}
        onDoubleClick={() => row.state !== "deleted" && openFile(row.path)}
        onContextMenu={(e) => void rowMenu(e, row)}
      >
        <LineIcon name={fileIconName(row.path)} className="git-ficon" />
        {asking ? (
          <ConfirmDiscard
            ask={row.state === "untracked" ? tr("Delete this file?") : tr("Discard changes?")}
            action={row.state === "untracked" ? tr("Delete") : tr("Discard")}
            onYes={() => {
              stepAside(row.key);
              discardRows([row]);
              listRef.current?.focus({ preventScroll: true });
            }}
            onNo={cancelConfirm}
          />
        ) : (
          <>
            <PathLabel path={row.path} />
            {/* Actions keep their space (opacity, not display), so hovering never moves the filename. */}
            <span className="git-row__acts">
              {row.group === "unstaged" && (
                <button
                  className="git-act"
                  title={row.state === "untracked" ? tr("Delete file") : tr("Discard changes")}
                  aria-label={tr("Discard {path}", { path: row.path })}
                  onClick={(e) => {
                    e.stopPropagation();
                    setConfirm(row.key);
                  }}
                >
                  <LineIcon name="undo" size={14} />
                </button>
              )}
              <button
                className="git-act"
                title={
                  row.group === "staged" ? tr("Unstage (Space)") : row.group === "conflict" ? tr("Mark resolved (Space)") : tr("Stage (Space)")
                }
                aria-label={row.group === "staged" ? tr("Unstage {path}", { path: row.path }) : tr("Stage {path}", { path: row.path })}
                onClick={(e) => {
                  e.stopPropagation();
                  // The button may leave with its row; the list keeps the focus so the keyboard carries on.
                  listRef.current?.focus({ preventScroll: true });
                  toggleStage(row);
                }}
              >
                <LineIcon
                  name={row.group === "staged" ? "minus" : row.group === "conflict" ? "check" : "plus"}
                  size={14}
                />
              </button>
            </span>
          </>
        )}
        <span className={`git-letter ${meta.tone}`} title={meta.label}>
          {meta.letter}
        </span>
      </div>
    );
  };

  const renderGroup = (group: GitGroup): ReactNode => {
    const list = groups[group];
    if (!list.length) return null;
    const askKey = `group:${group}`;
    return (
      <div key={group} className="git-group">
        <div className="git-grouphdr">
          {confirm === askKey ? (
            <ConfirmDiscard
              ask={tn(list.length, "Discard {count} change?", "Discard {count} changes?")}
              action={tr("Discard")}
              onYes={() => {
                setSelKey(selRow?.group === group ? null : selKey);
                discardRows(list);
                listRef.current?.focus({ preventScroll: true });
              }}
              onNo={cancelConfirm}
            />
          ) : (
            <>
              <span>{GROUP_TITLE[group]}</span>
              <span className="git-grouphdr__count">{list.length}</span>
              <span className="git-grouphdr__acts">
                {group === "unstaged" && (
                  <button
                    className="git-act"
                    title={tr("Discard all")}
                    aria-label={tr("Discard all")}
                    onClick={() => setConfirm(askKey)}
                  >
                    <LineIcon name="undo" size={14} />
                  </button>
                )}
                {group === "staged" ? (
                  <button
                    className="git-act"
                    title={tr("Unstage all")}
                    aria-label={tr("Unstage all")}
                    onClick={() => unstageRows(list)}
                  >
                    <LineIcon name="minus" size={14} />
                  </button>
                ) : (
                  <button
                    className="git-act"
                    title={group === "conflict" ? tr("Mark all resolved") : tr("Stage all")}
                    aria-label={group === "conflict" ? tr("Mark all resolved") : tr("Stage all")}
                    onClick={() => stageRows(list)}
                  >
                    <LineIcon name={group === "conflict" ? "check" : "plus"} size={14} />
                  </button>
                )}
              </span>
            </>
          )}
        </div>
        {list.map(renderRow)}
      </div>
    );
  };

  return (
    <div
      ref={rootRef}
      className={`pane git${hasSelection ? " has-selection" : ""}`}
      style={{ "--git-col": `${column}px` } as React.CSSProperties}
    >
      <div className="git-left">
        <div className="mln-bar git-bar">
          <BranchPicker
            current={branchName}
            branches={branches}
            disabled={!!busy}
            onSwitch={switchBranch}
            onCreate={createBranch}
          />
          <SyncButton
            icon="pull"
            count={status?.behind ?? 0}
            working={busy === "pull"}
            disabled={!!busy || !status}
            title={
              status?.upstream ? status.behind ? tr("Pull from {upstream} ({count} behind)", { upstream: status.upstream, count: status.behind }) : tr("Pull from {upstream}", { upstream: status.upstream }) : tr("Pull (no upstream branch set)")
            }
            onClick={pull}
          />
          <SyncButton
            icon="push"
            count={status?.ahead ?? 0}
            working={busy === "push"}
            disabled={!!busy || !status}
            title={
              status?.upstream ? status.ahead ? tr("Push to {upstream} ({count} ahead)", { upstream: status.upstream, count: status.ahead }) : tr("Push to {upstream}", { upstream: status.upstream }) : tr("Push (no upstream branch set)")
            }
            onClick={push}
          />
        </div>
        <RepoBar repo={repo} />
        <div className="git-sub">
          <div className="mln-segmented git-seg" role="tablist">
            <button
              role="tab"
              aria-selected={tab === "changes"}
              className={tab === "changes" ? "is-on" : ""}
              onClick={() => setTab("changes")}
            >{tr("Changes")}{changeCount > 0 && <span className="git-tabcount">{changeCount}</span>}
            </button>
            <button
              role="tab"
              aria-selected={tab === "history"}
              className={tab === "history" ? "is-on" : ""}
              onClick={() => setTab("history")}
            >{tr("History")}</button>
          </div>
          {spaceId && (
            <MorePanel
              spaceId={spaceId}
              repo={repo}
              worktrees={worktrees}
              onWorktrees={setWorktrees}
              onRefresh={() => {
                refresh();
                setDiffNonce((n) => n + 1);
                setLogNonce((n) => n + 1);
              }}
              onOpenPr={openPr}
            />
          )}
        </div>

        {(actionError || (statusError && status)) && (
          <div className="git-err" role="alert">
            <span className="git-err__body">
              <span className="git-err__title">{actionError?.title ?? tr("Could not refresh")}</span>
              <span className="git-err__msg mln-scroll">{actionError?.message ?? statusError}</span>
            </span>
            <span className="git-err__actions">
              <button
                className="git-act"
                title={tr("Try again")}
                aria-label={tr("Try again")}
                onClick={() => (actionError?.retry ? actionError.retry() : refresh())}
              >
                <LineIcon name="restart" size={14} />
              </button>
              <button
                className="git-act"
                title={tr("Dismiss")}
                aria-label={tr("Dismiss")}
                onClick={() => {
                  setActionError(null);
                  setStatusError(null);
                }}
              >
                <LineIcon name="close" size={14} />
              </button>
            </span>
          </div>
        )}

        {tab === "changes" ? (
          <>
            {!status ? (
              <div className="git-list git-delayed" aria-hidden="true">
                {[62, 44, 78, 52, 68].map((w, i) => (
                  <div key={i} className="git-skeleton-row">
                    <span className="mln-skeleton" />
                    <span className="mln-skeleton" style={{ width: `${w}%` }} />
                  </div>
                ))}
              </div>
            ) : rows.length === 0 ? (
              <EmptyState
                icon="check"
                title={tr("No changes")}
                hint={tr("The working tree matches the last commit.")}
                action={tr("View history")}
                onAction={() => setTab("history")}
              />
            ) : (
              <div
                ref={listRef}
                className="git-list mln-scroll"
                role="listbox"
                aria-label={tr("Changed files")}
                aria-activedescendant={selKey ? `git-row-${selKey}` : undefined}
                tabIndex={0}
                onKeyDown={onListKey}
              >
                {GROUP_ORDER.map(renderGroup)}
              </div>
            )}

            <div className="git-commitbox">
              <textarea
                className="mln-textarea git-msg"
                value={message}
                rows={1}
                placeholder={tr("Commit message")}
                aria-label={tr("Commit message")}
                onChange={(e) => setMessage(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                    e.preventDefault();
                    commit();
                  }
                }}
              />
              <div className="git-commitbox__meta">
                {justCommitted ? (
                  <span className="git-commitbox__hint is-done">{tr("Committed {justCommitted}", { justCommitted })}</span>
                ) : (
                  <span className="git-commitbox__hint">{commitHint}</span>
                )}
                {subject.tone !== "none" && (
                  <span
                    className={`git-commitbox__count ${subject.tone}`}
                    title={tr("Subject line length; 72 is the usual limit")}
                  >
                    {subject.length}/72
                  </span>
                )}
                {canCommit && (
                  <span className="git-commitbox__keys">
                    <span className="mln-kbd">{keys("⌘")}</span>
                    <span className="mln-kbd">{tr("Return")}</span>
                  </span>
                )}
              </div>
              <button className="mln-btn mln-btn--primary git-commitbtn" disabled={!canCommit} onClick={commit}>
                <LineIcon
                  name={busy === "commit" ? "spinner" : "check"}
                  size={14}
                  className={busy === "commit" ? "git-spin" : undefined}
                />
                <span className="git-commitbtn__name">
                  {detached || !branchName ? tr("Commit") : tr("Commit to {branchName}", { branchName })}
                </span>
              </button>
            </div>
          </>
        ) : logError && !commits ? (
          <EmptyState
            icon="warning"
            title={tr("Could not load history")}
            hint={logError}
            action={tr("Try again")}
            onAction={() => setLogNonce((n) => n + 1)}
          />
        ) : !commits ? (
          <div className="git-list git-delayed" aria-hidden="true">
            {[70, 48, 62, 80, 54].map((w, i) => (
              <div key={i} className="git-commit-row mln-listrow">
                <span className="mln-skeleton" style={{ width: `${w}%` }} />
                <span className="mln-skeleton" style={{ width: "42%", height: 10 }} />
              </div>
            ))}
          </div>
        ) : commits.length === 0 ? (
          <EmptyState icon="commit" title={tr("No commits yet")} hint={tr("Your first commit will appear here.")} />
        ) : (
          <div
            ref={historyRef}
            className="git-list mln-scroll"
            role="listbox"
            aria-label={tr("Commits")}
            tabIndex={0}
            onKeyDown={onHistoryKey}
          >
            {commits.map((c) => (
              <div
                key={c.hash}
                role="option"
                aria-selected={selCommit?.hash === c.hash}
                className={`mln-listrow git-commit-row${selCommit?.hash === c.hash ? " is-on" : ""}`}
                title={c.subject}
                onClick={() => setSelCommit(c)}
                onContextMenu={(e) => void commitMenu(e, c)}
              >
                <span className="git-commit-row__subject">{c.subject}</span>
                <span className="git-commit-row__meta">
                  <span className="git-commit-row__author">{c.author}</span>
                  <span className="git-commit-row__time">{relativeTime(c.date)}</span>
                  <span className="git-hash">{c.shortHash}</span>
                </span>
              </div>
            ))}
            {commits.length >= logLimit && (
              <button className="mln-btn mln-btn--ghost git-showmore" onClick={() => setLogLimit(logLimit + LOG_PAGE)}>{tr("Show more")}</button>
            )}
          </div>
        )}
      </div>

      <div
        className="git-divider"
        role="separator"
        aria-orientation="vertical"
        aria-label={tr("Resize columns")}
        aria-valuenow={column}
        tabIndex={0}
        title={tr("Drag to resize. Double-click to reset.")}
        onPointerDown={startResize}
        onDoubleClick={() => resizeTo(COLUMN_DEFAULT)}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft") resizeTo(column - 16);
          else if (e.key === "ArrowRight") resizeTo(column + 16);
        }}
      />

      <div className="git-right">
        {tab === "history" ? (
          selCommit ? (
            <CommitDiffPanel
              commit={selCommit}
              data={commitDiff}
              view={view}
              onView={setView}
              onOpen={openFile}
              onBack={() => setSelCommit(null)}
              onRetry={() => setSelCommit({ ...selCommit })}
            />
          ) : (
            <EmptyState
              icon="commit"
              title={tr("Select a commit to see what it changed")}
              action={commits?.length ? tr("Show the latest") : undefined}
              onAction={() => setSelCommit(commits?.[0] ?? null)}
            />
          )
        ) : selRow ? (
          <FileDiffPanel
            path={selRow.path}
            deleted={selRow.state === "deleted"}
            conflict={selRow.group === "conflict"}
            data={diff}
            view={view}
            onView={setView}
            onOpen={openFile}
            onBack={() => setSelKey(null)}
            onRetry={() => setDiffNonce((n) => n + 1)}
          />
        ) : !status ? null : rows.length === 0 ? (
          <EmptyState icon="diff" title={tr("Nothing to compare")} hint={tr("Changes to your files will show up here.")} />
        ) : (
          <EmptyState
            icon="diff"
            title={tr("Select a file to see its diff")}
            hint={tr("Up and down move through the list, Space stages, Return opens the file.")}
            action={tr("Show the first change")}
            onAction={() => setSelKey(rowKeys[0] ?? null)}
          />
        )}
      </div>
      <style>{GIT_CSS}</style>
    </div>
  );
}

function ConfirmDiscard(props: {
  ask: string;
  action: string;
  onYes: () => void;
  /** `refocus`: the person answered, so focus returns to the list. Clicking elsewhere leaves it where it went. */
  onNo: (refocus: boolean) => void;
}): ReactNode {
  return (
    <span
      className="git-confirm"
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") props.onNo(true);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) props.onNo(false);
      }}
    >
      <span className="git-confirm__ask">{props.ask}</span>
      <button autoFocus className="mln-btn git-btn-sm git-btn-danger" onClick={props.onYes}>
        {props.action}
      </button>
      <button className="mln-btn mln-btn--ghost git-btn-sm" onClick={() => props.onNo(true)}>{tr("Cancel")}</button>
    </span>
  );
}

function SyncButton(props: {
  icon: "pull" | "push";
  count: number;
  working: boolean;
  disabled: boolean;
  title: string;
  onClick: () => void;
}): ReactNode {
  const { count, working } = props;
  return (
    <button
      className={`git-sync${count > 0 ? " is-due" : ""}${working ? " is-working" : ""}`}
      disabled={props.disabled}
      title={props.title}
      aria-label={props.title}
      aria-busy={working}
      onClick={props.onClick}
    >
      {working ? <LineIcon name="spinner" size={14} className="git-spin" /> : <LineIcon name={props.icon} size={14} />}
      {count > 0 && <span>{count}</span>}
    </button>
  );
}

/** Not in the typed method map until @melon/rpc-protocol's dist is rebuilt, so it goes through a narrow cast. */
function diffDetail(
  client: unknown,
  params: { spaceId: string; repo?: string; path?: string; staged?: boolean; untracked?: boolean; commit?: string },
): Promise<GitFileDiff[]> {
  return (client as { call(method: string, p: unknown): Promise<GitFileDiff[]> }).call("git.diffDetail", params);
}

/** A path in a repository other than the Space folder's, for the editor (absolute, or under the Space folder). */
function joinRepo(repo: string, path: string): string {
  return path.startsWith("/") ? path : `${repo.replace(/\/+$/, "")}/${path}`;
}

/** Which repository this is, and a way to open another (any folder: in the Space or outside it). */
function RepoBar(props: { repo?: string }): ReactNode {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(props.repo ?? "");
  const go = (to: string) => {
    const u = new URL(window.location.href);
    if (to) u.searchParams.set("repo", to);
    else u.searchParams.delete("repo");
    u.searchParams.delete("path");
    window.location.href = u.toString();
  };
  const name = props.repo ? props.repo.replace(/\/+$/, "").split("/").pop() || props.repo : tr("Space folder");
  return (
    <div className="git-repo">
      <LineIcon name="folder" size={12} />
      {editing ? (
        <input
          className="git-repo__input"
          autoFocus
          value={value}
          placeholder={tr("Path to a repository, e.g. ~/Projects/app")}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") go(value.trim());
            if (e.key === "Escape") setEditing(false);
          }}
          onBlur={() => setEditing(false)}
        />
      ) : (
        <>
          <span className="git-repo__name" title={props.repo ?? tr("The Space folder's repository")}>
            {name}
          </span>
          <button className="git-repo__btn" onClick={() => setEditing(true)} title={tr("Open another repository")}>{tr("Change…")}</button>
          {props.repo && (
            <button className="git-repo__btn" onClick={() => go("")} title={tr("Back to the Space folder's repository")}>{tr("Space folder")}</button>
          )}
        </>
      )}
    </div>
  );
}
