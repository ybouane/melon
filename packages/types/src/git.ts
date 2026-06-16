/**
 * Git domain (PLAN.md §9.4, §12). The Git app and widgets assume the Space's bound
 * folder *is* the repo — no repo picker in the common case.
 */

export type GitFileState =
  | "modified"
  | "added"
  | "deleted"
  | "renamed"
  | "untracked"
  | "ignored"
  | "conflicted"
  | "staged";

export interface GitFileStatus {
  path: string;
  /** Worktree (unstaged) state. */
  worktree: GitFileState | "clean";
  /** Index (staged) state. */
  index: GitFileState | "clean";
}

export interface GitStatus {
  branch: string;
  upstream?: string;
  ahead: number;
  behind: number;
  /** True if there are any uncommitted changes. */
  dirty: boolean;
  files: GitFileStatus[];
}

export interface GitBranch {
  name: string;
  current: boolean;
  upstream?: string;
}

export interface GitCommitInfo {
  hash: string;
  shortHash: string;
  author: string;
  date: number;
  subject: string;
}

/** A parsed unified diff for one file, rendered side-by-side or inline. */
export interface GitFileDiff {
  path: string;
  oldPath?: string;
  hunks: GitDiffHunk[];
  binary: boolean;
}

export interface GitDiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: GitDiffLine[];
}

export interface GitDiffLine {
  kind: "context" | "add" | "del";
  content: string;
}

/**
 * A git worktree (PLAN.md §12 — isolated checkouts that share one object store; the backbone for
 * safe parallel agent work). Parsed from `git worktree list --porcelain`. The first entry is `main`.
 */
export interface GitWorktree {
  /** Absolute path of the worktree's working directory. */
  path: string;
  /** The checked-out commit (absent for a bare repo). */
  head?: string;
  /** Short branch name, if on a branch (absent when detached). */
  branch?: string;
  bare: boolean;
  detached: boolean;
  locked: boolean;
  lockedReason?: string;
  /** Git considers this worktree stale/removable (its working dir is gone) — `git worktree prune`. */
  prunable: boolean;
  prunableReason?: string;
  /** True for the repository's main worktree (cannot be removed). */
  main: boolean;
}

/** A GitHub pull request (via Octokit/`gh`, PLAN.md §12). */
export interface GitPullRequest {
  number: number;
  title: string;
  url: string;
  state: string;
  author: string;
  isDraft?: boolean;
}
