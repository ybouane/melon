/**
 * Git pane — review-centric (PLAN.md §9.4, §12). The Space folder IS the repo. Stage/unstage,
 * view diffs, commit. Updates live from git.changed events.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { useClient, useCoreEvent } from "@melon/client";
import { PANE } from "@melon/layout";
import { Button, Toolbar } from "@melon/ui";
import type { GitFileDiff, GitStatus, GitWorktree } from "@melon/types";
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

  const refresh = useCallback(() => {
    if (!spaceId) return;
    client.call("git.status", { spaceId }).then(setStatus).catch((e) => setError(String(e)));
    client.call("git.worktrees", { spaceId }).then(setWorktrees).catch(() => setWorktrees([]));
  }, [client, spaceId]);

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
        <span>⎇ {status?.branch ?? "…"}{status ? ` · ${status.ahead}↑ ${status.behind}↓` : ""}</span>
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
          <div className="muted" style={{ fontSize: 10, padding: "6px 8px" }}>CHANGES</div>
          {changed.map((f) => (
            <div key={f.path} className={`list-row ${selected === f.path ? "active" : ""}`} onClick={() => showDiff(f.path, false)}>
              <span style={{ color: "var(--status-needs)" }}>{f.worktree[0]}</span>
              <span className="mono" style={{ fontSize: 11, flex: 1, overflow: "hidden", textOverflow: "ellipsis" }}>{f.path}</span>
              <span onClick={(e) => { e.stopPropagation(); void stage(f.path); }}>＋</span>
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
    </div>
  );
}
