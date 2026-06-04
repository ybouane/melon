/**
 * File explorer domain (PLAN.md §9.3). Core-backed, virtualized, git- and agent-aware.
 * Rooted at the Space's folder.
 */
import type { GitFileState } from "./git.js";

export interface FsEntry {
  /** Path relative to the Space folder. */
  path: string;
  name: string;
  kind: "file" | "dir";
  /** Children loaded lazily for dirs (undefined = not yet expanded). */
  childrenLoaded?: boolean;
  size?: number;
  mtime?: number;
  /** Git status decoration, if inside a repo. */
  git?: GitFileState | "clean";
  /** An agent is currently reading/writing this file (live decoration). */
  agentTouching?: boolean;
}

export type FsWatchEvent =
  | { t: "add"; path: string; kind: "file" | "dir" }
  | { t: "change"; path: string }
  | { t: "unlink"; path: string };
