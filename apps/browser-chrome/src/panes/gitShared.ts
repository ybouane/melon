/**
 * Git state shared by the tools that show files (Files, the editor) and the Source Control tool they open: which
 * repository a folder or file is in (the Space folder's, one nested inside it, or one outside it), that repository's
 * status as each file's state keyed the way the tools name paths, and how to open Source Control on a file.
 */
import { useEffect, useMemo, useState } from "react";
import { useClient, useCoreEvent } from "@melon/client";
import type { GitFileState, GitStatus, SpaceId } from "@melon/types";
import { toolURL, openToolPage, type OpenModifiers } from "../toolUrl.js";
import { toSpacePath } from "./filesModel.js";

/** The repository `path` (a file or folder, as the tools name it) is in: its top folder, absolute; null for none. */
export function useRepoOf(spaceId: SpaceId | undefined, path: string | undefined): string | null | undefined {
  const client = useClient();
  const [root, setRoot] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    if (!spaceId || path === undefined) return setRoot(undefined);
    let alive = true;
    (client as unknown as { call(m: string, p: unknown): Promise<{ root: string | null }> })
      .call("git.repoOf", { spaceId, path })
      .then((r) => alive && setRoot(r.root))
      .catch(() => alive && setRoot(null));
    return () => {
      alive = false;
    };
  }, [client, spaceId, path]);
  return root;
}

/** The `repo` to pass git calls for `root`: none for the Space folder's own repository. */
export function repoParam(root: string | null | undefined, spaceRoot: string | null | undefined): string | undefined {
  if (!root) return undefined;
  const r = spaceRoot?.replace(/\/+$/, "");
  return r && root.replace(/\/+$/, "") === r ? undefined : root;
}

export interface RepoStatus {
  /** The repository's top folder (absolute), null when the place isn't in one, undefined while unknown. */
  root: string | null | undefined;
  /** What to pass git calls (`repo`), undefined for the Space folder's repository. */
  repo: string | undefined;
  status: GitStatus | null;
  /** Each changed file's state, keyed as the tools name paths (relative inside the Space folder, else absolute). */
  states: Map<string, GitFileState>;
}

/** The status of the repository `place` is in, live. `spaceRoot` is the Space's folder (absolute), when known. */
export function useRepoStatus(spaceId: SpaceId | undefined, place: string | undefined, spaceRoot: string | null | undefined): RepoStatus {
  const client = useClient();
  // A Space folder named from home (`~/app`, on an SSH host) can't be compared with git's absolute paths: inside it,
  // its own repository, as before.
  const legacy = !!spaceRoot && !spaceRoot.startsWith("/") && place !== undefined && !place.startsWith("/") && !place.startsWith("~");
  const found = useRepoOf(spaceId, legacy ? undefined : place);
  const root = legacy ? spaceRoot : found;
  const repo = legacy ? undefined : repoParam(root, spaceRoot);
  const [status, setStatus] = useState<GitStatus | null>(null);
  useEffect(() => {
    if (!spaceId || !root) return setStatus(null);
    let alive = true;
    client
      .call("git.status", repo ? { spaceId, repo } : { spaceId })
      .then((s) => alive && setStatus(s))
      .catch(() => alive && setStatus(null));
    return () => {
      alive = false;
    };
  }, [client, spaceId, root, repo]);
  useCoreEvent("git.changed", (p) => {
    if (p.spaceId === spaceId && ((p as { repo?: string }).repo ?? undefined) === repo && root) setStatus(p.status);
  });
  const states = useMemo(() => {
    const m = new Map<string, GitFileState>();
    if (!root) return m;
    for (const f of status?.files ?? []) {
      const st = f.worktree !== "clean" ? f.worktree : f.index;
      if (st === "clean") continue;
      m.set(legacy ? f.path : toSpacePath(`${root.replace(/\/+$/, "")}/${f.path}`, spaceRoot), st);
    }
    return m;
  }, [status, root, legacy, spaceRoot]);
  return { root, repo, status, states };
}

/** A path as the repository names it (relative to its top folder), from the way the tools name it. */
export function pathInRepo(path: string, root: string, spaceRoot: string | null | undefined): string {
  const abs = path.startsWith("/") ? path : spaceRoot ? `${spaceRoot.replace(/\/+$/, "")}/${path === "." ? "" : path}` : path;
  const r = root.replace(/\/+$/, "");
  return abs === r ? "." : abs.startsWith(`${r}/`) ? abs.slice(r.length + 1) : path;
}

/** Open Source Control on a repository (none: the Space folder's), showing `file` (repository-relative) when given. */
export function openSourceControl(spaceId: string, repo: string | undefined, file?: string, ev?: OpenModifiers | null): void {
  const params: Record<string, string> = { spaceId };
  if (repo) params.repo = repo;
  if (file) params.path = file;
  // Its own tab unless a modifier says otherwise: it's another tool, not this one's next page.
  openToolPage(toolURL("git", params), ev ?? { metaKey: true, shiftKey: true });
}
