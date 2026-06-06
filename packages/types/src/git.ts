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

/** A git worktree — the backbone of safe parallel agent work (PLAN.md §7.3, §12). */
export interface GitWorktree {
  path: string;
  branch: string;
  /** True for the main working tree (the Space folder itself). */
  primary: boolean;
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
