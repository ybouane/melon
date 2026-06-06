/**
 * Git module — real `git` via simple-git, scoped to the Space's folder (PLAN.md §9.4, §12).
 * The folder IS the repo; no picker. Emits git.changed when the working tree moves.
 */
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { simpleGit, type SimpleGit } from "simple-git";
import type {
  GitBranch,
  GitCommitInfo,
  GitFileDiff,
  GitDiffHunk,
  GitDiffLine,
  GitFileState,
  GitFileStatus,
  GitPullRequest,
  GitStatus,
  GitWorktree,
  Space,
} from "@melon/types";
import type { CoreContext } from "../ctx.js";
import type { CoreModule, ModuleFactory } from "./module.js";

const pexec = promisify(execFile);

/** Parse `git worktree list --porcelain` into structured worktrees. */
export function parseWorktrees(porcelain: string): GitWorktree[] {
  const out: GitWorktree[] = [];
  let cur: Partial<GitWorktree> = {};
  for (const line of porcelain.split("\n")) {
    if (line.startsWith("worktree ")) cur = { path: line.slice(9), primary: out.length === 0 };
    else if (line.startsWith("branch ")) cur.branch = line.slice(7).replace("refs/heads/", "");
    else if (line === "detached") cur.branch = "(detached)";
    else if (line.trim() === "") {
      if (cur.path) out.push({ path: cur.path, branch: cur.branch ?? "(none)", primary: !!cur.primary });
      cur = {};
    }
  }
  if (cur.path) out.push({ path: cur.path, branch: cur.branch ?? "(none)", primary: !!cur.primary });
  return out;
}

function mapState(code: string): GitFileState | "clean" {
  switch (code.trim()) {
    case "M":
      return "modified";
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "?":
      return "untracked";
    case "!":
      return "ignored";
    case "U":
      return "conflicted";
    case "":
      return "clean";
    default:
      return "modified";
  }
}

/** Parse a unified diff (possibly multi-file) into structured GitFileDiff[]. */
export function parseUnifiedDiff(patch: string): GitFileDiff[] {
  const files: GitFileDiff[] = [];
  const lines = patch.split("\n");
  let current: GitFileDiff | null = null;
  let hunk: GitDiffHunk | null = null;

  for (const line of lines) {
    if (line.startsWith("diff --git")) {
      current = { path: "", hunks: [], binary: false };
      hunk = null;
      files.push(current);
    } else if (line.startsWith("--- ") && current) {
      current.oldPath = line.slice(4).replace(/^a\//, "");
    } else if (line.startsWith("+++ ") && current) {
      current.path = line.slice(4).replace(/^b\//, "");
    } else if (line.startsWith("Binary files") && current) {
      current.binary = true;
    } else if (line.startsWith("@@") && current) {
      const m = /@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      hunk = {
        header: line,
        oldStart: m ? Number(m[1]) : 0,
        oldLines: m && m[2] ? Number(m[2]) : 1,
        newStart: m ? Number(m[3]) : 0,
        newLines: m && m[4] ? Number(m[4]) : 1,
        lines: [],
      };
      current.hunks.push(hunk);
    } else if (hunk && (line.startsWith("+") || line.startsWith("-") || line.startsWith(" "))) {
      const kind: GitDiffLine["kind"] = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "context";
      hunk.lines.push({ kind, content: line.slice(1) });
    }
  }
  return files.filter((f) => f.path || f.oldPath);
}

export const gitModule: ModuleFactory = (ctx: CoreContext): CoreModule => {
  function git(space: Space): SimpleGit {
    return simpleGit(ctx.spaceRoot(space));
  }

  async function emitStatus(space: Space): Promise<GitStatus> {
    const status = await readStatus(space);
    ctx.bus.emit("git.changed", { spaceId: space.id, status });
    return status;
  }

  async function readStatus(space: Space): Promise<GitStatus> {
    const g = git(space);
    const s = await g.status();
    const files: GitFileStatus[] = s.files.map((f) => ({
      path: f.path,
      index: mapState(f.index),
      worktree: mapState(f.working_dir),
    }));
    return {
      branch: s.current ?? "(detached)",
      upstream: s.tracking ?? undefined,
      ahead: s.ahead,
      behind: s.behind,
      dirty: files.length > 0,
      files,
    };
  }

  return {
    name: "git",
    handlers: {
      "git.status": async ({ spaceId }) => readStatus(await ctx.requireSpace(spaceId)),
      "git.diff": async ({ spaceId, path, staged }) => {
        const space = await ctx.requireSpace(spaceId);
        const args = staged ? ["--cached"] : [];
        if (path) args.push("--", path);
        const patch = await git(space).diff(args);
        return parseUnifiedDiff(patch);
      },
      "git.stage": async ({ spaceId, paths }) => {
        const space = await ctx.requireSpace(spaceId);
        await git(space).add(paths);
        await emitStatus(space);
      },
      "git.unstage": async ({ spaceId, paths }) => {
        const space = await ctx.requireSpace(spaceId);
        await git(space).reset(["--", ...paths]);
        await emitStatus(space);
      },
      "git.commit": async ({ spaceId, message }) => {
        const space = await ctx.requireSpace(spaceId);
        const res = await git(space).commit(message);
        await emitStatus(space);
        const info: GitCommitInfo = {
          hash: res.commit,
          shortHash: res.commit.slice(0, 7),
          author: "",
          date: Date.now(),
          subject: message.split("\n")[0] ?? message,
        };
        return info;
      },
      "git.branches": async ({ spaceId }) => {
        const space = await ctx.requireSpace(spaceId);
        const b = await git(space).branchLocal();
        return Object.values(b.branches).map(
          (br): GitBranch => ({ name: br.name, current: br.current, upstream: undefined }),
        );
      },
      "git.checkout": async ({ spaceId, branch, create }) => {
        const space = await ctx.requireSpace(spaceId);
        if (create) await git(space).checkoutLocalBranch(branch);
        else await git(space).checkout(branch);
        await emitStatus(space);
      },
      "git.log": async ({ spaceId, limit }) => {
        const space = await ctx.requireSpace(spaceId);
        const log = await git(space).log({ maxCount: limit ?? 50 });
        return log.all.map(
          (c): GitCommitInfo => ({
            hash: c.hash,
            shortHash: c.hash.slice(0, 7),
            author: c.author_name,
            date: new Date(c.date).getTime(),
            subject: c.message,
          }),
        );
      },
      "git.push": async ({ spaceId }) => {
        const space = await ctx.requireSpace(spaceId);
        await git(space).push();
        await emitStatus(space);
      },
      "git.pull": async ({ spaceId }) => {
        const space = await ctx.requireSpace(spaceId);
        await git(space).pull();
        await emitStatus(space);
      },

      // ── worktrees (parallel-agent isolation, §7.3/§12) ──────────────────────
      "git.worktrees": async ({ spaceId }) => {
        const space = await ctx.requireSpace(spaceId);
        return parseWorktrees(await git(space).raw(["worktree", "list", "--porcelain"]));
      },
      "git.worktreeAdd": async ({ spaceId, name, branch }) => {
        const space = await ctx.requireSpace(spaceId);
        // Checkout lives in the EXTERNAL Space store, not in the working tree → no pollution.
        const wtPath = join(ctx.config.spacesDir, space.id, "worktrees", name);
        const br = branch ?? `melon/${name}`;
        await git(space).raw(["worktree", "add", wtPath, "-b", br]);
        return { path: wtPath, branch: br, primary: false };
      },
      "git.worktreePrune": async ({ spaceId, path }) => {
        const space = await ctx.requireSpace(spaceId);
        await git(space)
          .raw(["worktree", "remove", path, "--force"])
          .catch(() => {});
        await git(space).raw(["worktree", "prune"]);
      },

      // ── GitHub PRs via `gh` (§12) ───────────────────────────────────────────
      "git.prList": async ({ spaceId }) => {
        const space = await ctx.requireSpace(spaceId);
        const { stdout } = await pexec(
          "gh",
          ["pr", "list", "--json", "number,title,url,state,author,isDraft", "--limit", "30"],
          { cwd: ctx.spaceRoot(space) },
        );
        const raw = JSON.parse(stdout) as {
          number: number;
          title: string;
          url: string;
          state: string;
          author?: { login?: string };
          isDraft?: boolean;
        }[];
        return raw.map(
          (p): GitPullRequest => ({
            number: p.number,
            title: p.title,
            url: p.url,
            state: p.state,
            author: p.author?.login ?? "",
            isDraft: p.isDraft,
          }),
        );
      },
      "git.prCreate": async ({ spaceId, title, body, base, draft }) => {
        const space = await ctx.requireSpace(spaceId);
        const args = ["pr", "create", "--title", title, "--body", body ?? ""];
        if (base) args.push("--base", base);
        if (draft) args.push("--draft");
        const { stdout } = await pexec("gh", args, { cwd: ctx.spaceRoot(space) });
        const url = stdout.trim().split("\n").pop() ?? "";
        ctx.bus.emit("notify", { level: "info", title: "PR created", body: url, spaceId: space.id });
        return { number: 0, title, url, state: "open", author: "", isDraft: !!draft };
      },
    },
  };
};
