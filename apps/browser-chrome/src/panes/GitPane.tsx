/**
 * Git pane — a full Source Control app (PLAN.md §9.4, §12). The Space folder IS the repo (local OR
 * remote-SSH — everything routes through the Core's remote-aware git layer). Branch switch/create,
 * pull/push, stage/unstage/discard, view diffs, commit, worktrees, and GitHub PRs. Updates live from
 * git.changed events.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { useClient, useCoreEvent } from "@melon/client";
import { PANE } from "@melon/layout";
import { Button, Toolbar } from "@melon/ui";
import type { GitBranch, GitFileDiff, GitStatus, GitWorktree } from "@melon/types";
import { useApp } from "../store.js";
import { paneParams } from "./util.js";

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

  const refresh = useCallback(() => {
    if (!spaceId) return;
    client.call("git.status", { spaceId }).then(setStatus).catch((e) => setError(String(e)));
    client.call("git.worktrees", { spaceId }).then(setWorktrees).catch(() => setWorktrees([]));
    client.call("git.branches", { spaceId }).then(setBranches).catch(() => setBranches([]));
  }, [client, spaceId]);

  // Wrap a git mutation: surface errors, refresh after. Used by branch switch / pull / push / discard.
  const run = (fn: () => Promise<unknown>) => {
    setBusy(true);
    void Promise.resolve(fn()).catch((e) => setError(String(e))).finally(() => { setBusy(false); refresh(); });
  };
  const switchBranch = (name: string) => { setBranchMenu(false); if (spaceId) run(() => client.call("git.checkout", { spaceId, branch: name })); };
  const createBranch = () => {
    setBranchMenu(false);
    const name = window.prompt("New branch name:");
    if (name?.trim() && spaceId) run(() => client.call("git.checkout", { spaceId, branch: name.trim(), create: true }));
  };
  const pull = () => { if (spaceId) run(() => client.call("git.pull", { spaceId })); };
  const push = () => { if (spaceId) run(() => client.call("git.push", { spaceId })); };
  const discard = (path: string) => { if (spaceId && window.confirm(`Discard changes to “${path}”? This cannot be undone.`)) run(() => client.call("git.discard", { spaceId, paths: [path] })); };
  const stageAll = () => {
    const paths = (status?.files.filter((f) => f.worktree !== "clean") ?? []).map((f) => f.path);
    if (spaceId && paths.length) run(() => client.call("git.stage", { spaceId, paths }));
  };

  useEffect(refresh, [refresh]);
  useCoreEvent("git.changed", (p) => { if (p.spaceId === spaceId) setStatus(p.status); });

  // ── Worktrees (PLAN.md §12) — isolated checkouts sharing one .git; the backbone for parallel agents.
  const addWorktree = async () => {
    if (!spaceId) return;
    const branch = window.prompt("New worktree — branch name (created on a sibling dir):");
    if (!branch?.trim()) return;
    try { setWorktrees(await client.call("git.worktreeAdd", { spaceId, branch: branch.trim() })); }
    catch (e) { setError(String(e)); }
  };
  const removeWorktree = async (wt: GitWorktree) => {
    if (!spaceId || wt.main) return;
    if (!window.confirm(`Remove worktree at ${wt.path}?`)) return;
    try { setWorktrees(await client.call("git.worktreeRemove", { spaceId, path: wt.path })); }
    catch (e) {
      // Offer a forced remove if the tree is dirty.
      if (window.confirm(`${String(e)}\n\nForce-remove and discard changes?`)) {
        try { setWorktrees(await client.call("git.worktreeRemove", { spaceId, path: wt.path, force: true })); }
        catch (e2) { setError(String(e2)); }
      }
    }
  };
  const pruneWorktrees = async () => {
    if (!spaceId) return;
    try { setWorktrees(await client.call("git.worktreePrune", { spaceId })); } catch (e) { setError(String(e)); }
  };

  const showDiff = async (path: string, staged: boolean) => {
    if (!spaceId) return;
    setSelected(path);
    setDiff(await client.call("git.diff", { spaceId, path, staged }));
  };

  const stage = async (path: string) => { if (spaceId) { await client.call("git.stage", { spaceId, paths: [path] }); refresh(); } };
  const unstage = async (path: string) => { if (spaceId) { await client.call("git.unstage", { spaceId, paths: [path] }); refresh(); } };
  const commit = async () => {
    if (!spaceId || !message.trim()) return;
    try { await client.call("git.commit", { spaceId, message }); setMessage(""); setDiff(null); refresh(); }
    catch (e) { setError(String(e)); }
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

  if (!spaceId) return <div className="pane"><div className="muted" style={{ padding: 12 }}>This Space has no folder/repo.</div></div>;
  const staged = status?.files.filter((f) => f.index !== "clean" && f.index !== "untracked") ?? [];
  const changed = status?.files.filter((f) => f.worktree !== "clean") ?? [];

  return (
    <div className="pane">
      <Toolbar>
        <div className="git-branchwrap">
          <button className="git-branchbtn" disabled={busy} onClick={() => setBranchMenu((o) => !o)} title="Switch / create branch">
            ⎇ {status?.branch ?? "…"} <span className="git-caret">▾</span>
          </button>
          {branchMenu && (
            <div className="git-branchmenu" onMouseLeave={() => setBranchMenu(false)}>
              {branches.length === 0 && <div className="git-branch-empty">No branches</div>}
              {branches.map((b) => (
                <button key={b.name} className={b.current ? "on" : ""} onClick={() => switchBranch(b.name)}>
                  <span className="git-branch-dot">{b.current ? "●" : ""}</span>{b.name}
                </button>
              ))}
              <div className="git-branchmenu-sep" />
              <button onClick={createBranch}>+ Create new branch…</button>
            </div>
          )}
        </div>
        <button className="git-syncbtn" disabled={busy} title="Pull" onClick={pull}>↓ {status?.behind ?? 0}</button>
        <button className="git-syncbtn" disabled={busy} title="Push" onClick={push}>↑ {status?.ahead ?? 0}</button>
        <span style={{ marginLeft: "auto" }} />
        <Button onClick={createPr} title="Create a GitHub PR with gh">Create PR</Button>
        <Button onClick={refresh}>Refresh</Button>
      </Toolbar>
      <div className="pane-body" style={{ display: "grid", gridTemplateColumns: "260px 1fr" }}>
        <div style={{ borderRight: "1px solid var(--border-subtle)", overflow: "auto" }}>
          {error && <div className="muted" style={{ padding: 8 }}>{error}</div>}
          <div className="muted" style={{ fontSize: 10, padding: "6px 8px" }}>STAGED</div>
          {staged.map((f) => (
            <div key={f.path} className={`list-row ${selected === f.path ? "active" : ""}`} onClick={() => showDiff(f.path, true)}>
              <span style={{ color: "var(--status-done)" }}>{f.index[0]}</span>
              <span className="mono" style={{ fontSize: 11, flex: 1, overflow: "hidden", textOverflow: "ellipsis" }}>{f.path}</span>
              <span onClick={(e) => { e.stopPropagation(); void unstage(f.path); }}>−</span>
            </div>
          ))}
          <div className="muted git-sec" style={{ fontSize: 10, padding: "6px 8px" }}>
            <span style={{ flex: 1 }}>CHANGES</span>
            {changed.length > 0 && <span className="git-secact" title="Stage all changes" onClick={stageAll}>Stage all ＋</span>}
          </div>
          {changed.map((f) => (
            <div key={f.path} className={`list-row ${selected === f.path ? "active" : ""}`} onClick={() => showDiff(f.path, false)}>
              <span style={{ color: "var(--status-needs)" }}>{f.worktree[0]}</span>
              <span className="mono" style={{ fontSize: 11, flex: 1, overflow: "hidden", textOverflow: "ellipsis" }}>{f.path}</span>
              <span className="git-rowact" title="Discard changes" onClick={(e) => { e.stopPropagation(); discard(f.path); }}>↺</span>
              <span className="git-rowact" title="Stage" onClick={(e) => { e.stopPropagation(); void stage(f.path); }}>＋</span>
            </div>
          ))}
          <div style={{ padding: 8 }}>
            <textarea
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              placeholder="Commit message"
              style={{ width: "100%", height: 56, background: "var(--bg)", color: "var(--text)", border: "1px solid var(--border)", borderRadius: 4, font: "inherit", fontSize: 12, padding: 6 }}
            />
            <Button variant="primary" onClick={commit} disabled={!message.trim() || staged.length === 0}>Commit</Button>
          </div>
          <div className="muted" style={{ fontSize: 10, padding: "6px 8px", display: "flex", alignItems: "center", gap: 6 }}>
            <span style={{ flex: 1 }}>WORKTREES</span>
            <span title="New worktree" style={{ cursor: "pointer" }} onClick={addWorktree}>＋</span>
            {worktrees?.some((w) => w.prunable) && (
              <span title="Prune stale worktrees" style={{ cursor: "pointer" }} onClick={pruneWorktrees}>⌫</span>
            )}
          </div>
          {worktrees?.map((wt) => {
            const name = wt.path.split("/").pop() || wt.path;
            return (
              <div key={wt.path} className="list-row" title={wt.path}>
                <span style={{ color: wt.main ? "var(--text-faint)" : "var(--status-needs)" }}>⌥</span>
                <span className="mono" style={{ fontSize: 11, flex: 1, overflow: "hidden", textOverflow: "ellipsis" }}>
                  {name}
                  <span className="muted" style={{ marginLeft: 6 }}>
                    {wt.branch ? `⎇ ${wt.branch}` : wt.detached ? "detached" : ""}
                    {wt.main ? " · main" : ""}{wt.locked ? " · 🔒" : ""}{wt.prunable ? " · stale" : ""}
                  </span>
                </span>
                {!wt.main && (
                  <span title="Remove worktree" style={{ cursor: "pointer" }} onClick={() => removeWorktree(wt)}>×</span>
                )}
              </div>
            );
          })}
        </div>
        <div style={{ overflow: "auto", fontFamily: "var(--font-mono)", fontSize: 12 }}>
          {!diff && <div className="muted" style={{ padding: 12 }}>Select a file to see its diff.</div>}
          {diff?.map((f) => (
            <div key={f.path}>
              {f.hunks.map((h, hi) => (
                <div key={hi}>
                  <div style={{ color: "var(--text-faint)", padding: "2px 8px" }}>{h.header}</div>
                  {h.lines.map((l, li) => (
                    <div key={li} style={{ padding: "0 8px", whiteSpace: "pre", background: l.kind === "add" ? "rgba(76,175,118,0.12)" : l.kind === "del" ? "rgba(229,83,75,0.12)" : undefined, color: l.kind === "add" ? "var(--status-done)" : l.kind === "del" ? "var(--status-error)" : "var(--text-muted)" }}>
                      {l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "}{l.content}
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

const CSS = `
.git-branchwrap{position:relative}
.git-branchbtn{display:inline-flex;align-items:center;gap:5px;border:1px solid var(--border,#34353a);background:var(--bg-raised,#232327);color:var(--text,#e6e7ea);font:inherit;font-size:12px;padding:4px 9px;border-radius:8px;cursor:pointer}
.git-branchbtn:hover:not(:disabled){border-color:#4279c4}
.git-caret{color:var(--text-faint,#83848a);font-size:9px}
.git-branchmenu{position:absolute;top:30px;left:0;z-index:30;min-width:200px;max-height:300px;overflow:auto;background:var(--bg-raised,#202126);border:1px solid var(--border,#34353a);border-radius:10px;box-shadow:0 14px 36px rgba(0,0,0,.5);padding:5px;display:flex;flex-direction:column;gap:1px}
.git-branchmenu>button{display:flex;align-items:center;gap:7px;text-align:left;border:0;background:transparent;color:var(--text,#e6e7ea);font:inherit;font-size:12.5px;padding:6px 9px;border-radius:7px;cursor:pointer}
.git-branchmenu>button:hover{background:#2f5b97;color:#fff}
.git-branchmenu>button.on{color:#6ca8ff}
.git-branch-dot{width:8px;color:#6ca8ff;font-size:9px}
.git-branch-empty{font-size:11.5px;color:var(--text-faint,#9a9b9f);padding:6px 9px}
.git-branchmenu-sep{height:1px;background:var(--border,#34353a);margin:4px 2px}
.git-syncbtn{display:inline-flex;align-items:center;gap:3px;border:1px solid var(--border,#34353a);background:var(--bg-raised,#232327);color:var(--text-muted,#b3b4b9);font:inherit;font-size:11.5px;padding:4px 8px;border-radius:8px;cursor:pointer}
.git-syncbtn:hover:not(:disabled){border-color:#4279c4;color:var(--text)}
.git-syncbtn:disabled{opacity:.5;cursor:default}
.git-sec{display:flex;align-items:center}
.git-secact{cursor:pointer;color:#6ca8ff;text-transform:none;font-size:10.5px}
.git-secact:hover{text-decoration:underline}
.git-rowact{cursor:pointer;padding:0 4px;color:var(--text-muted,#9a9b9f)}
.git-rowact:hover{color:#fff}
`;
