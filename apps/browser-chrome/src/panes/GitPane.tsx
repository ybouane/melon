/**
 * Git pane — a full Source Control app (PLAN.md §9.4, §12) modeled on VS Code's SCM view. The Space
 * folder IS the repo (local OR remote-SSH — everything routes through the Core's remote-aware git
 * layer). Branch switch/create, pull/push, stage/unstage/discard, view diffs (unified or split),
 * commit, worktrees, and GitHub PRs. Updates live from git.changed events.
 */
import { useCallback, useEffect, useState, type ReactNode, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { IDockviewPanelProps } from "dockview";
import { useClient, useCoreEvent } from "@melon/client";
import { PANE } from "@melon/layout";
import type { GitBranch, GitFileDiff, GitStatus, GitWorktree } from "@melon/types";
import { useApp } from "../store.js";
import { paneParams } from "./util.js";

// Codicon-style line icons. Discard (revert/undo, a left-curving arrow) is deliberately distinct from
// refresh (a two-arc sync), which the old ↺/glyph buttons conflated.
const I = {
  refresh:
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M13 8a5 5 0 0 1-8.6 3.5"/><path d="M3 8a5 5 0 0 1 8.6-3.5"/><path d="M11.2 2.2v2.4H8.8"/><path d="M4.8 13.8v-2.4h2.4"/></svg>',
  discard:
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4.2 7H10a3.4 3.4 0 0 1 0 6.8H6"/><path d="M6.4 4.6 3.8 7l2.6 2.4"/></svg>',
  plus: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M8 3.5v9M3.5 8h9"/></svg>',
  minus:
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M3.5 8h9"/></svg>',
  close:
    '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>',
  check:
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5l3 3 6-7"/></svg>',
  prune:
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 6.5v6M8 6.5v6M10.5 6.5v6"/><path d="M3 4h10M6 4V2.7h4V4M4.5 4l.6 9.3a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9L11.5 4"/></svg>',
  split:
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3"><rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M8 3v10"/></svg>',
  unified:
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3"><rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M2 8h12"/></svg>',
  pr: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="4" cy="4" r="1.6"/><circle cx="4" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><path d="M4 5.6v4.8M12 10.4V8a2 2 0 0 0-2-2H7l1.6-1.6M7 6l1.6 1.6"/></svg>',
};
const ic = (svg: string) => <span className="gi" dangerouslySetInnerHTML={{ __html: svg }} />;

type DiffLine = GitFileDiff["hunks"][number]["lines"][number];

export function GitPane(props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { openTab } = useApp();
  const { spaceId } = paneParams(props);
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [diff, setDiff] = useState<GitFileDiff[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [worktrees, setWorktrees] = useState<GitWorktree[] | null>(null);
  const [branches, setBranches] = useState<GitBranch[]>([]);
  const [branchMenu, setBranchMenu] = useState(false);
  const [busy, setBusy] = useState(false);
  const [diffView, setDiffView] = useState<"unified" | "split">(
    () => (localStorage.getItem("melon.git.diffView") as "unified" | "split") ?? "unified",
  );
  useEffect(() => {
    localStorage.setItem("melon.git.diffView", diffView);
  }, [diffView]);

  const refresh = useCallback(() => {
    if (!spaceId) return;
    client
      .call("git.status", { spaceId })
      .then(setStatus)
      .catch((e) => setError(String(e)));
    client
      .call("git.worktrees", { spaceId })
      .then(setWorktrees)
      .catch(() => setWorktrees([]));
    client
      .call("git.branches", { spaceId })
      .then(setBranches)
      .catch(() => setBranches([]));
  }, [client, spaceId]);

  // Wrap a git mutation: surface errors, refresh after. Used by branch switch / pull / push / discard.
  const run = (fn: () => Promise<unknown>) => {
    setBusy(true);
    void Promise.resolve(fn())
      .catch((e) => setError(String(e)))
      .finally(() => {
        setBusy(false);
        refresh();
      });
  };
  const switchBranch = (name: string) => {
    setBranchMenu(false);
    if (spaceId) run(() => client.call("git.checkout", { spaceId, branch: name }));
  };
  const createBranch = () => {
    setBranchMenu(false);
    const name = window.prompt("New branch name:");
    if (name?.trim() && spaceId) run(() => client.call("git.checkout", { spaceId, branch: name.trim(), create: true }));
  };
  const pull = () => {
    if (spaceId) run(() => client.call("git.pull", { spaceId }));
  };
  const push = () => {
    if (spaceId) run(() => client.call("git.push", { spaceId }));
  };
  const discard = (path: string) => {
    if (spaceId && window.confirm(`Discard changes to “${path}”? This cannot be undone.`))
      run(() => client.call("git.discard", { spaceId, paths: [path] }));
  };
  const stageAll = () => {
    const paths = (status?.files.filter((f) => f.worktree !== "clean") ?? []).map((f) => f.path);
    if (spaceId && paths.length) run(() => client.call("git.stage", { spaceId, paths }));
  };

  useEffect(refresh, [refresh]);
  useCoreEvent("git.changed", (p) => {
    if (p.spaceId === spaceId) setStatus(p.status);
  });

  // ── Worktrees (PLAN.md §12) — isolated checkouts sharing one .git; the backbone for parallel agents.
  const addWorktree = async () => {
    if (!spaceId) return;
    const branch = window.prompt("New worktree — branch name (created on a sibling dir):");
    if (!branch?.trim()) return;
    try {
      setWorktrees(await client.call("git.worktreeAdd", { spaceId, branch: branch.trim() }));
    } catch (e) {
      setError(String(e));
    }
  };
  const removeWorktree = async (wt: GitWorktree) => {
    if (!spaceId || wt.main) return;
    if (!window.confirm(`Remove worktree at ${wt.path}?`)) return;
    try {
      setWorktrees(await client.call("git.worktreeRemove", { spaceId, path: wt.path }));
    } catch (e) {
      if (window.confirm(`${String(e)}\n\nForce-remove and discard changes?`)) {
        try {
          setWorktrees(await client.call("git.worktreeRemove", { spaceId, path: wt.path, force: true }));
        } catch (e2) {
          setError(String(e2));
        }
      }
    }
  };
  const pruneWorktrees = async () => {
    if (!spaceId) return;
    try {
      setWorktrees(await client.call("git.worktreePrune", { spaceId }));
    } catch (e) {
      setError(String(e));
    }
  };

  const showDiff = async (path: string, staged: boolean) => {
    if (!spaceId) return;
    setSelected(path);
    setDiff(await client.call("git.diff", { spaceId, path, staged }));
  };

  const stage = async (path: string) => {
    if (spaceId) {
      await client.call("git.stage", { spaceId, paths: [path] });
      refresh();
    }
  };
  const unstage = async (path: string) => {
    if (spaceId) {
      await client.call("git.unstage", { spaceId, paths: [path] });
      refresh();
    }
  };
  const commit = async () => {
    if (!spaceId || !message.trim()) return;
    try {
      await client.call("git.commit", { spaceId, message });
      setMessage("");
      setDiff(null);
      refresh();
    } catch (e) {
      setError(String(e));
    }
  };
  const createPr = async () => {
    if (!spaceId) return;
    const title = window.prompt("Pull request title?");
    if (!title) return;
    try {
      const pr = await client.call("git.prCreate", { spaceId, title });
      if (pr.url) openTab({ id: `web:${pr.url}`, component: PANE.browser, title: "PR", params: { url: pr.url } });
    } catch (e) {
      setError(`gh: ${String(e)} (is the GitHub CLI installed & authed?)`);
    }
  };

  // VS Code SCM status letter + color class per file state.
  const STATUS = (s: string): { letter: string; cls: string } => {
    switch (s) {
      case "modified":
      case "staged":
        return { letter: "M", cls: "m" };
      case "added":
        return { letter: "A", cls: "a" };
      case "untracked":
        return { letter: "U", cls: "u" };
      case "deleted":
        return { letter: "D", cls: "d" };
      case "renamed":
        return { letter: "R", cls: "r" };
      case "conflicted":
        return { letter: "!", cls: "c" };
      default:
        return { letter: s[0]?.toUpperCase() ?? "·", cls: "m" };
    }
  };
  const commitKey = (e: ReactKeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      void commit();
    }
  };
  const fileRow = (f: GitStatus["files"][number], stagedRow: boolean): ReactNode => {
    const st = STATUS(stagedRow ? f.index : f.worktree);
    const name = f.path.split("/").pop() || f.path;
    const dir = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "";
    return (
      <div
        key={f.path}
        className={`scm-row ${selected === f.path ? "sel" : ""}`}
        onClick={() => showDiff(f.path, stagedRow)}
        title={f.path}
      >
        <span className="scm-fic" />
        <span className="scm-name">{name}</span>
        <span className="scm-dir">{dir}</span>
        {/* Actions stay in the layout always (opacity, not display) so hovering never reflows/jitters. */}
        <span className="scm-actions">
          {!stagedRow && (
            <button
              className="scm-act"
              title="Discard changes"
              onClick={(e) => {
                e.stopPropagation();
                discard(f.path);
              }}
            >
              {ic(I.discard)}
            </button>
          )}
          <button
            className="scm-act"
            title={stagedRow ? "Unstage" : "Stage"}
            onClick={(e) => {
              e.stopPropagation();
              void (stagedRow ? unstage(f.path) : stage(f.path));
            }}
          >
            {ic(stagedRow ? I.minus : I.plus)}
          </button>
        </span>
        <span className={`scm-st s-${st.cls}`}>{st.letter}</span>
      </div>
    );
  };

  if (!spaceId)
    return (
      <div className="pane">
        <div className="muted" style={{ padding: 12 }}>
          This Space has no folder/repo.
        </div>
      </div>
    );
  const staged = status?.files.filter((f) => f.index !== "clean" && f.index !== "untracked") ?? [];
  const changed = status?.files.filter((f) => f.worktree !== "clean") ?? [];

  return (
    <div className="pane git">
      {/* Toolbar — REPOSITORIES row (branch · sync · actions), VS Code style. */}
      <div className="git-bar">
        <div className="git-branchwrap">
          <button
            className="git-branchbtn"
            disabled={busy}
            onClick={() => setBranchMenu((o) => !o)}
            title="Switch / create branch"
          >
            <span className="git-branch-ic">⎇</span>
            <span className="git-branch-name">{status?.branch ?? "…"}</span>
            <span className="git-caret">▾</span>
          </button>
          {branchMenu && (
            <div className="git-branchmenu" onMouseLeave={() => setBranchMenu(false)}>
              {branches.length === 0 && <div className="git-branch-empty">No branches</div>}
              {branches.map((b) => (
                <button key={b.name} className={b.current ? "on" : ""} onClick={() => switchBranch(b.name)}>
                  <span className="git-branch-dot">{b.current ? "●" : ""}</span>
                  {b.name}
                </button>
              ))}
              <div className="git-branchmenu-sep" />
              <button onClick={createBranch}>+ Create new branch…</button>
            </div>
          )}
        </div>
        <button className="git-syncbtn" disabled={busy} title="Pull" onClick={pull}>
          ↓ {status?.behind ?? 0}
        </button>
        <button className="git-syncbtn" disabled={busy} title="Push" onClick={push}>
          ↑ {status?.ahead ?? 0}
        </button>
        <span className="git-bar-spacer" />
        <button className="git-iconbtn" title="Create a GitHub PR (gh)" onClick={createPr}>
          {ic(I.pr)}
        </button>
        <button className="git-iconbtn" title="Refresh" disabled={busy} onClick={refresh}>
          {ic(I.refresh)}
        </button>
      </div>

      <div className="git-body">
        <div className="scm mln-scroll">
          {error && (
            <div className="scm-err" onClick={() => setError(null)} title="Dismiss">
              {error}
            </div>
          )}

          {/* commit box on top (VS Code SCM) */}
          <div className="scm-commit">
            <textarea
              className="scm-msg"
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              onKeyDown={commitKey}
              placeholder={`Message (${navigator.platform.includes("Mac") ? "⌘" : "Ctrl"}Enter to commit on “${status?.branch ?? "…"}”)`}
              rows={2}
            />
            <button
              className="scm-commit-btn"
              onClick={() => void commit()}
              disabled={!message.trim() || staged.length === 0}
            >
              {ic(I.check)} Commit{staged.length ? ` (${staged.length})` : ""}
            </button>
          </div>

          {/* merge conflicts */}
          {changed.some((f) => f.worktree === "conflicted") && (
            <div className="scm-group">
              <div className="scm-grouphdr">
                <span className="scm-groupname">Merge Changes</span>
              </div>
              {changed.filter((f) => f.worktree === "conflicted").map((f) => fileRow(f, false))}
            </div>
          )}

          {staged.length > 0 && (
            <div className="scm-group">
              <div className="scm-grouphdr">
                <span className="scm-groupname">Staged Changes</span>
                <span className="scm-groupacts">
                  <button
                    className="scm-act"
                    title="Unstage all"
                    onClick={() => {
                      const p = staged.map((f) => f.path);
                      if (spaceId && p.length) run(() => client.call("git.unstage", { spaceId, paths: p }));
                    }}
                  >
                    {ic(I.minus)}
                  </button>
                </span>
                <span className="scm-count">{staged.length}</span>
              </div>
              {staged.map((f) => fileRow(f, true))}
            </div>
          )}

          <div className="scm-group">
            <div className="scm-grouphdr">
              <span className="scm-groupname">Changes</span>
              {changed.length > 0 && (
                <span className="scm-groupacts">
                  <button
                    className="scm-act"
                    title="Discard all changes"
                    onClick={() => {
                      const p = changed.map((f) => f.path);
                      if (spaceId && p.length && window.confirm(`Discard ALL ${p.length} changes?`))
                        run(() => client.call("git.discard", { spaceId, paths: p }));
                    }}
                  >
                    {ic(I.discard)}
                  </button>
                  <button className="scm-act" title="Stage all changes" onClick={stageAll}>
                    {ic(I.plus)}
                  </button>
                </span>
              )}
              <span className="scm-count">{changed.length}</span>
            </div>
            {changed.length === 0 ? (
              <div className="scm-clean">No changes</div>
            ) : (
              changed.filter((f) => f.worktree !== "conflicted").map((f) => fileRow(f, false))
            )}
          </div>

          {/* worktrees */}
          <div className="scm-group">
            <div className="scm-grouphdr">
              <span className="scm-groupname">Worktrees</span>
              <span className="scm-groupacts">
                {worktrees?.some((w) => w.prunable) && (
                  <button className="scm-act" title="Prune stale worktrees" onClick={pruneWorktrees}>
                    {ic(I.prune)}
                  </button>
                )}
                <button className="scm-act" title="New worktree" onClick={addWorktree}>
                  {ic(I.plus)}
                </button>
              </span>
            </div>
            {worktrees?.map((wt) => {
              const name = wt.path.split("/").pop() || wt.path;
              return (
                <div key={wt.path} className="scm-row" title={wt.path}>
                  <span className="scm-fic wt" />
                  <span className="scm-name">{name}</span>
                  <span className="scm-dir">
                    {wt.branch ? `⎇ ${wt.branch}` : wt.detached ? "detached" : ""}
                    {wt.main ? " · main" : ""}
                    {wt.locked ? " · 🔒" : ""}
                    {wt.prunable ? " · stale" : ""}
                  </span>
                  {!wt.main && (
                    <span className="scm-actions">
                      <button className="scm-act" title="Remove worktree" onClick={() => removeWorktree(wt)}>
                        {ic(I.close)}
                      </button>
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        <div className="scm-diff mln-scroll">
          {selected && diff && (
            <div className="scm-diff-hdr">
              <span className="scm-diff-path">{selected}</span>
              <span className="scm-diff-toggle">
                <button
                  className={diffView === "unified" ? "on" : ""}
                  title="Unified view"
                  onClick={() => setDiffView("unified")}
                >
                  {ic(I.unified)}
                </button>
                <button
                  className={diffView === "split" ? "on" : ""}
                  title="Split view"
                  onClick={() => setDiffView("split")}
                >
                  {ic(I.split)}
                </button>
              </span>
            </div>
          )}
          {!diff && (
            <div className="muted" style={{ padding: 12 }}>
              Select a file to see its diff.
            </div>
          )}
          {diff?.map((f) => (
            <div key={f.path} className="scm-diff-file">
              {f.hunks.map((h, hi) => (
                <div key={hi} className="scm-hunk">
                  <div className="scm-hunk-hdr">{h.header}</div>
                  {diffView === "unified"
                    ? h.lines.map((l, li) => (
                        <div key={li} className={`scm-dl ${l.kind}`}>
                          <span className="scm-dl-sign">{l.kind === "add" ? "+" : l.kind === "del" ? "−" : " "}</span>
                          <span className="scm-dl-txt">{l.content}</span>
                        </div>
                      ))
                    : splitRows(h.lines).map((r, ri) => (
                        <div key={ri} className="scm-split">
                          <div className={`scm-dl ${r.l ? r.l.kind : "empty"}`}>
                            <span className="scm-dl-sign">{r.l?.kind === "del" ? "−" : " "}</span>
                            <span className="scm-dl-txt">{r.l?.content ?? ""}</span>
                          </div>
                          <div className={`scm-dl ${r.r ? r.r.kind : "empty"}`}>
                            <span className="scm-dl-sign">{r.r?.kind === "add" ? "+" : " "}</span>
                            <span className="scm-dl-txt">{r.r?.content ?? ""}</span>
                          </div>
                        </div>
                      ))}
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
      <style>{CSS}</style>
    </div>
  );
}

/** Build aligned old/new rows for the split view: context lines pair up; runs of deletions and
 *  additions are zipped left/right so a modified line shows old-on-left, new-on-right. */
function splitRows(lines: DiffLine[]): { l?: DiffLine; r?: DiffLine }[] {
  const out: { l?: DiffLine; r?: DiffLine }[] = [];
  let del: DiffLine[] = [];
  let add: DiffLine[] = [];
  const flush = () => {
    const n = Math.max(del.length, add.length);
    for (let i = 0; i < n; i++) out.push({ l: del[i], r: add[i] });
    del = [];
    add = [];
  };
  for (const ln of lines) {
    if (ln.kind === "del") del.push(ln);
    else if (ln.kind === "add") add.push(ln);
    else {
      flush();
      out.push({ l: ln, r: ln });
    }
  }
  flush();
  return out;
}

const CSS = `
.git{display:flex;flex-direction:column;height:100%}
.gi{display:inline-flex;align-items:center;justify-content:center;line-height:0}
.gi svg{display:block}
/* toolbar */
.git-bar{display:flex;align-items:center;gap:7px;padding:7px 9px;border-bottom:1px solid var(--border-subtle,#26272b);flex:0 0 auto}
.git-bar-spacer{margin-left:auto}
.git-branchwrap{position:relative}
.git-branchbtn{display:inline-flex;align-items:center;gap:6px;max-width:230px;border:1px solid var(--border,#34353a);background:var(--bg-raised,#232327);color:var(--text,#e6e7ea);font:inherit;font-size:12px;padding:4px 9px;border-radius:8px;cursor:pointer}
.git-branchbtn:hover:not(:disabled){border-color:#4279c4}
.git-branch-ic{color:#6ca8ff}
.git-branch-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.git-caret{color:var(--text-faint,#83848a);font-size:9px}
.git-branchmenu{position:absolute;top:30px;left:0;z-index:30;min-width:210px;max-height:320px;overflow:auto;background:var(--bg-raised,#202126);border:1px solid var(--border,#34353a);border-radius:10px;box-shadow:0 14px 36px rgba(0,0,0,.5);padding:5px;display:flex;flex-direction:column;gap:1px}
.git-branchmenu>button{display:flex;align-items:center;gap:7px;text-align:left;border:0;background:transparent;color:var(--text,#e6e7ea);font:inherit;font-size:12.5px;padding:6px 9px;border-radius:7px;cursor:pointer}
.git-branchmenu>button:hover{background:#2f5b97;color:#fff}
.git-branchmenu>button.on{color:#6ca8ff}
.git-branch-dot{width:8px;color:#6ca8ff;font-size:9px}
.git-branch-empty{font-size:11.5px;color:var(--text-faint,#9a9b9f);padding:6px 9px}
.git-branchmenu-sep{height:1px;background:var(--border,#34353a);margin:4px 2px}
.git-syncbtn{display:inline-flex;align-items:center;gap:3px;border:1px solid var(--border,#34353a);background:var(--bg-raised,#232327);color:var(--text-muted,#b3b4b9);font:inherit;font-size:11.5px;padding:4px 8px;border-radius:8px;cursor:pointer}
.git-syncbtn:hover:not(:disabled){border-color:#4279c4;color:var(--text)}
.git-syncbtn:disabled{opacity:.5;cursor:default}
.git-iconbtn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border:1px solid var(--border,#34353a);background:var(--bg-raised,#232327);color:var(--text-muted,#b3b4b9);border-radius:8px;cursor:pointer}
.git-iconbtn:hover:not(:disabled){border-color:#4279c4;color:var(--text)}
.git-iconbtn:disabled{opacity:.5;cursor:default}
.git-body{flex:1;min-height:0;display:grid;grid-template-columns:300px 1fr}
/* ── VS Code-style Source Control panel ─────────────────────────────────────────────────────── */
.scm{border-right:1px solid var(--border-subtle,#26272b);overflow:auto;display:flex;flex-direction:column;padding-bottom:14px}
.scm-err{margin:8px;padding:7px 9px;font-size:11.5px;color:#ff8a8a;background:rgba(255,80,80,.08);border-radius:7px;cursor:pointer}
.scm-commit{padding:10px;display:flex;flex-direction:column;gap:8px}
.scm-msg{width:100%;resize:vertical;min-height:46px;background:var(--bg-sunken,#15161a);border:1px solid var(--border,#34353a);border-radius:8px;color:var(--text,#e6e7ea);font:inherit;font-size:12.5px;line-height:1.45;padding:8px 10px;outline:none;box-sizing:border-box}
.scm-msg:focus{border-color:#4f8ff7}
.scm-commit-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;width:100%;border:1px solid #2f7d4f;background:#2f7d4f;color:#fff;font:inherit;font-size:12.5px;font-weight:600;padding:7px;border-radius:8px;cursor:pointer}
.scm-commit-btn:hover:not(:disabled){background:#368a58}
.scm-commit-btn:disabled{opacity:.45;cursor:default}
.scm-group{margin-top:4px}
.scm-grouphdr{display:flex;align-items:center;gap:6px;padding:5px 10px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:var(--text-muted,#9a9b9f)}
.scm-groupname{flex:1}
.scm-count{background:var(--bg-raised,#2a2b30);border-radius:9px;padding:0 7px;font-size:10.5px;font-weight:700;color:var(--text-muted,#b3b4b9)}
.scm-groupacts{display:inline-flex;gap:2px;opacity:0;transition:opacity .1s}
.scm-grouphdr:hover .scm-groupacts{opacity:1}
.scm-act{display:inline-flex;align-items:center;justify-content:center;border:0;background:transparent;color:var(--text-muted,#9a9b9f);width:22px;height:20px;border-radius:5px;cursor:pointer}
.scm-act:hover{background:#2f5b97;color:#fff}
.scm-clean{padding:5px 12px;font-size:12px;color:var(--text-faint,#73747a)}
/* fixed-height rows; actions reserved via opacity so hover never reflows/jitters the list */
.scm-row{display:flex;align-items:center;gap:7px;height:24px;padding:0 10px 0 12px;cursor:pointer;user-select:none}
.scm-row:hover{background:var(--bg-raised,#202126)}
.scm-row.sel{background:#26323f;box-shadow:inset 2px 0 0 #4f8ff7}
.scm-fic{width:14px;height:14px;flex:0 0 auto;border-radius:2px;background:#9aa0a6;clip-path:polygon(0 0,68% 0,100% 26%,100% 100%,0 100%)}
.scm-fic.wt{background:#7fb0ff;clip-path:polygon(0 18%,38% 18%,48% 34%,100% 34%,100% 100%,0 100%)}
.scm-name{font-size:12.5px;color:var(--text,#e6e7ea);white-space:nowrap}
.scm-dir{flex:1;font-size:11px;color:var(--text-faint,#73747a);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.scm-actions{display:inline-flex;align-items:center;gap:1px;opacity:0;transition:opacity .1s}
.scm-row:hover .scm-actions{opacity:1}
.scm-st{width:16px;text-align:center;font-family:var(--font-mono,monospace);font-size:11.5px;font-weight:700;flex:0 0 auto}
.scm-st.s-m{color:#e2c08d}.scm-st.s-a,.scm-st.s-u{color:#73c991}.scm-st.s-d{color:#c74e39}.scm-st.s-r{color:#6cb6ff}.scm-st.s-c{color:#e4676b}
/* diff */
.scm-diff{overflow:auto;font-family:var(--font-mono,monospace);font-size:12px}
.scm-diff-hdr{position:sticky;top:0;display:flex;align-items:center;gap:8px;background:var(--bg-sunken,#161719);border-bottom:1px solid var(--border-subtle,#26272b);padding:6px 10px;font-size:11.5px;color:var(--text-muted,#9a9b9f);z-index:1}
.scm-diff-path{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--font-mono,monospace)}
.scm-diff-toggle{display:inline-flex;gap:2px;background:var(--bg-raised,#232327);border:1px solid var(--border,#34353a);border-radius:7px;padding:2px}
.scm-diff-toggle button{display:inline-flex;align-items:center;justify-content:center;width:24px;height:20px;border:0;background:transparent;color:var(--text-faint,#83848a);border-radius:5px;cursor:pointer}
.scm-diff-toggle button.on{background:#2f5b97;color:#fff}
.scm-hunk-hdr{color:var(--text-faint,#73747a);padding:3px 10px;background:rgba(127,176,255,.06)}
.scm-dl{display:flex;min-height:18px;white-space:pre}
.scm-dl-sign{flex:0 0 auto;width:16px;text-align:center;color:var(--text-faint,#73747a);user-select:none}
.scm-dl-txt{flex:1;padding-right:8px}
.scm-dl.add{background:rgba(76,175,118,.13)}
.scm-dl.add .scm-dl-txt,.scm-dl.add .scm-dl-sign{color:var(--status-done,#73c991)}
.scm-dl.del{background:rgba(229,83,75,.13)}
.scm-dl.del .scm-dl-txt,.scm-dl.del .scm-dl-sign{color:var(--status-error,#e0726b)}
.scm-dl.ctx .scm-dl-txt{color:var(--text-muted,#b3b4b9)}
.scm-dl.empty{background:rgba(127,127,127,.05)}
/* split view — two equal columns sharing each aligned row */
.scm-split{display:grid;grid-template-columns:1fr 1fr}
.scm-split>.scm-dl{border-right:1px solid var(--border-subtle,#26272b);overflow:hidden}
`;
