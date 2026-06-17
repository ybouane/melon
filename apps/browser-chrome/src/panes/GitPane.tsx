/**
 * Git pane — a full Source Control app (PLAN.md §9.4, §12). The Space folder IS the repo (local OR
 * remote-SSH — everything routes through the Core's remote-aware git layer). Branch switch/create,
 * pull/push, stage/unstage/discard, view diffs, commit, worktrees, and GitHub PRs. Updates live from
 * git.changed events.
 */
import { useCallback, useEffect, useState, type ReactNode, type KeyboardEvent as ReactKeyboardEvent } from "react";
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

  // VS Code SCM status letter + color class per file state.
  const STATUS = (s: string): { letter: string; cls: string } => {
    switch (s) {
      case "modified": case "staged": return { letter: "M", cls: "m" };
      case "added": return { letter: "A", cls: "a" };
      case "untracked": return { letter: "U", cls: "u" };
      case "deleted": return { letter: "D", cls: "d" };
      case "renamed": return { letter: "R", cls: "r" };
      case "conflicted": return { letter: "!", cls: "c" };
      default: return { letter: s[0]?.toUpperCase() ?? "·", cls: "m" };
    }
  };
  const commitKey = (e: ReactKeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); void commit(); } };
  const fileRow = (f: GitStatus["files"][number], stagedRow: boolean): ReactNode => {
    const st = STATUS(stagedRow ? f.index : f.worktree);
    const name = f.path.split("/").pop() || f.path;
    const dir = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "";
    return (
      <div key={f.path} className={`scm-row ${selected === f.path ? "sel" : ""}`} onClick={() => showDiff(f.path, stagedRow)} title={f.path}>
        <span className="scm-fic" />
        <span className="scm-name">{name}</span>
        <span className="scm-dir">{dir}</span>
        <span className="scm-actions">
          {!stagedRow && <button title="Discard changes" onClick={(e) => { e.stopPropagation(); discard(f.path); }}>↺</button>}
          <button title={stagedRow ? "Unstage" : "Stage"} onClick={(e) => { e.stopPropagation(); void (stagedRow ? unstage(f.path) : stage(f.path)); }}>{stagedRow ? "−" : "+"}</button>
        </span>
        <span className={`scm-st s-${st.cls}`}>{st.letter}</span>
      </div>
    );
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
      <div className="pane-body" style={{ display: "grid", gridTemplateColumns: "300px 1fr" }}>
        <div className="scm mln-scroll">
          {error && <div className="scm-err">{error}</div>}

          {/* commit box on top (VS Code SCM) */}
          <div className="scm-commit">
            <textarea className="scm-msg" value={message} onChange={(e) => setMessage(e.target.value)} onKeyDown={commitKey}
              placeholder={`Message (${navigator.platform.includes("Mac") ? "⌘" : "Ctrl"}Enter to commit on “${status?.branch ?? "…"}”)`} rows={2} />
            <button className="scm-commit-btn" onClick={() => void commit()} disabled={!message.trim() || staged.length === 0}>
              ✓ Commit{staged.length ? ` (${staged.length})` : ""}
            </button>
          </div>

          {/* merge conflicts */}
          {changed.some((f) => f.worktree === "conflicted") && (
            <div className="scm-group">
              <div className="scm-grouphdr"><span className="scm-groupname">Merge Changes</span></div>
              {changed.filter((f) => f.worktree === "conflicted").map((f) => fileRow(f, false))}
            </div>
          )}

          {staged.length > 0 && (
            <div className="scm-group">
              <div className="scm-grouphdr">
                <span className="scm-groupname">Staged Changes</span>
                <span className="scm-groupacts"><button title="Unstage all" onClick={() => { const p = staged.map((f) => f.path); if (spaceId && p.length) run(() => client.call("git.unstage", { spaceId, paths: p })); }}>−</button></span>
                <span className="scm-count">{staged.length}</span>
              </div>
              {staged.map((f) => fileRow(f, true))}
            </div>
          )}

          <div className="scm-group">
            <div className="scm-grouphdr">
              <span className="scm-groupname">Changes</span>
              {changed.length > 0 && <span className="scm-groupacts">
                <button title="Discard all changes" onClick={() => { const p = changed.map((f) => f.path); if (spaceId && p.length && window.confirm(`Discard ALL ${p.length} changes?`)) run(() => client.call("git.discard", { spaceId, paths: p })); }}>↺</button>
                <button title="Stage all changes" onClick={stageAll}>+</button>
              </span>}
              <span className="scm-count">{changed.length}</span>
            </div>
            {changed.length === 0 ? <div className="scm-clean">No changes</div> : changed.filter((f) => f.worktree !== "conflicted").map((f) => fileRow(f, false))}
          </div>

          {/* worktrees */}
          <div className="scm-group">
            <div className="scm-grouphdr">
              <span className="scm-groupname">Worktrees</span>
              <span className="scm-groupacts">
                {worktrees?.some((w) => w.prunable) && <button title="Prune stale worktrees" onClick={pruneWorktrees}>⌫</button>}
                <button title="New worktree" onClick={addWorktree}>+</button>
              </span>
            </div>
            {worktrees?.map((wt) => {
              const name = wt.path.split("/").pop() || wt.path;
              return (
                <div key={wt.path} className="scm-row" title={wt.path}>
                  <span className="scm-fic wt" />
                  <span className="scm-name">{name}</span>
                  <span className="scm-dir">{wt.branch ? `⎇ ${wt.branch}` : wt.detached ? "detached" : ""}{wt.main ? " · main" : ""}{wt.locked ? " · 🔒" : ""}{wt.prunable ? " · stale" : ""}</span>
                  {!wt.main && <span className="scm-actions"><button title="Remove worktree" onClick={() => removeWorktree(wt)}>×</button></span>}
                </div>
              );
            })}
          </div>
        </div>
        <div className="scm-diff mln-scroll" style={{ overflow: "auto", fontFamily: "var(--font-mono)", fontSize: 12 }}>
          {selected && diff && <div className="scm-diff-hdr">{selected}</div>}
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
/* ── VS Code-style Source Control panel ─────────────────────────────────────────────────────── */
.scm{border-right:1px solid var(--border-subtle,#26272b);overflow:auto;display:flex;flex-direction:column;padding-bottom:14px}
.scm-err{margin:8px;padding:7px 9px;font-size:11.5px;color:#ff8a8a;background:rgba(255,80,80,.08);border-radius:7px}
.scm-commit{padding:10px;display:flex;flex-direction:column;gap:8px}
.scm-msg{width:100%;resize:vertical;min-height:46px;background:var(--bg-sunken,#15161a);border:1px solid var(--border,#34353a);border-radius:8px;color:var(--text,#e6e7ea);font:inherit;font-size:12.5px;line-height:1.45;padding:8px 10px;outline:none;box-sizing:border-box}
.scm-msg:focus{border-color:#4f8ff7}
.scm-commit-btn{width:100%;border:1px solid #2f7d4f;background:#2f7d4f;color:#fff;font:inherit;font-size:12.5px;font-weight:600;padding:7px;border-radius:8px;cursor:pointer}
.scm-commit-btn:hover:not(:disabled){background:#368a58}
.scm-commit-btn:disabled{opacity:.45;cursor:default}
.scm-group{margin-top:4px}
.scm-grouphdr{display:flex;align-items:center;gap:6px;padding:5px 10px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:var(--text-muted,#9a9b9f)}
.scm-groupname{flex:1}
.scm-count{background:var(--bg-raised,#2a2b30);border-radius:9px;padding:0 7px;font-size:10.5px;font-weight:700;color:var(--text-muted,#b3b4b9)}
.scm-groupacts{display:none;gap:2px}
.scm-grouphdr:hover .scm-groupacts{display:inline-flex}
.scm-groupacts button{border:0;background:transparent;color:var(--text-muted,#9a9b9f);font:inherit;font-size:13px;width:20px;height:18px;border-radius:5px;cursor:pointer}
.scm-groupacts button:hover{background:var(--bg-raised,#2f3036);color:#fff}
.scm-clean{padding:5px 12px;font-size:12px;color:var(--text-faint,#73747a)}
.scm-row{display:flex;align-items:center;gap:7px;padding:4px 10px 4px 12px;cursor:pointer;user-select:none}
.scm-row:hover{background:var(--bg-raised,#202126)}
.scm-row.sel{background:#26323f;box-shadow:inset 2px 0 0 #4f8ff7}
.scm-fic{width:14px;height:14px;flex:0 0 auto;border-radius:2px;background:#9aa0a6;clip-path:polygon(0 0,68% 0,100% 26%,100% 100%,0 100%)}
.scm-fic.wt{background:#7fb0ff;clip-path:polygon(0 18%,38% 18%,48% 34%,100% 34%,100% 100%,0 100%)}
.scm-name{font-size:12.5px;color:var(--text,#e6e7ea);white-space:nowrap}
.scm-dir{flex:1;font-size:11px;color:var(--text-faint,#73747a);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.scm-actions{display:none;align-items:center;gap:1px}
.scm-row:hover .scm-actions{display:inline-flex}
.scm-actions button{border:0;background:transparent;color:var(--text-muted,#b3b4b9);font:inherit;font-size:14px;width:22px;height:20px;border-radius:5px;cursor:pointer;line-height:1}
.scm-actions button:hover{background:#2f5b97;color:#fff}
.scm-st{width:16px;text-align:center;font-family:var(--font-mono,monospace);font-size:11.5px;font-weight:700;flex:0 0 auto}
.scm-st.s-m{color:#e2c08d}.scm-st.s-a,.scm-st.s-u{color:#73c991}.scm-st.s-d{color:#c74e39}.scm-st.s-r{color:#6cb6ff}.scm-st.s-c{color:#e4676b}
.scm-diff-hdr{position:sticky;top:0;background:var(--bg-sunken,#161719);border-bottom:1px solid var(--border-subtle,#26272b);padding:7px 12px;font-size:11.5px;color:var(--text-muted,#9a9b9f);z-index:1}
`;
