/**
 * Git module — the real `git` binary, scoped to the Space's folder. The folder
 * IS the repo; no picker. Every op flows through `gitRaw`, which dispatches LOCAL (run `git` with
 * cwd = the folder) vs REMOTE (run `ssh <host> 'cd <root> && git …'`) on the same `space.folder?.ssh`
 * seam the fs module uses — so the whole Git app, worktrees, and the explorer's git decorations work
 * identically on local and remote-SSH spaces. We parse git's own porcelain (`status --porcelain=v1 -z`,
 * `worktree list --porcelain`) rather than depend on simple-git, so local and remote share one parser.
 * Emits git.changed when the working tree moves.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, posix } from "node:path";
import type {
  GitBranch,
  GitCommitInfo,
  GitFileDiff,
  GitDiffHunk,
  GitDiffLine,
  GitFileState,
  GitPullRequest,
  GitStatus,
  GitWorktree,
  Space,
} from "@melon/types";
import { RpcError } from "@melon/rpc-protocol";
import type { CoreContext } from "../ctx.js";
import type { CoreModule, ModuleFactory } from "./module.js";
import { remoteGit } from "./remote-fs.js";
import { gitGuardArgs } from "../remote/noShell.js";
import { refreshWindowsPath } from "../platform.js";
import { programPath } from "../programs.js";

/** Refs/paths handed to git positionally must not be parseable as options (`--upload-pack=…`, `-f`) or contain NUL/newlines. */
export function assertGitRef(ref: unknown, what = "ref"): asserts ref is string {
  if (typeof ref !== "string" || ref.length === 0 || ref.length > 1024 || ref.startsWith("-") || /[\0\r\n]/.test(ref))
    throw new Error(`invalid ${what}`);
}

export const GIT_MISSING = "Git isn't installed on this computer";

/** Run `git <args>` for a Space (local: cwd = root; remote: over ssh). Rejects with stderr on failure. */
function gitRaw(space: Space, argv: string[], input?: string): Promise<string> {
  const args = [...gitGuardArgs(), ...argv]; // a device without a terminal never makes git run a program
  if (space.folder?.ssh) return remoteGit(space.folder.ssh, space.folder.path ?? "~", args, input);
  const root = space.folder?.path;
  if (!root) return Promise.reject(new Error(`space ${space.id} has no folder (browse space)`));
  const run = () =>
    new Promise<string>((resolve, reject) => {
      const p = execFile(programPath("git"), args, { cwd: root, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") reject(new Error(stderr?.toString().trim() || (err as Error).message));
          // ENOENT is also what a missing working folder gives.
          else if (!existsSync(root)) reject(new RpcError("not_found", `No such folder: ${root}`));
          // No git program on this computer (a fresh Windows machine): say so, not `spawn git ENOENT`.
          else reject(new RpcError("not_found", GIT_MISSING, { reason: "git_missing" }));
        }
        else resolve(stdout.toString());
      });
      if (input != null) p.stdin?.end(input);
    });
  return run().catch(async (e: unknown) => {
    if (process.platform !== "win32" || !(e instanceof RpcError) || e.message !== GIT_MISSING) throw e;
    // Git may have been installed since Melon started ("Check again").
    await refreshWindowsPath();
    return run();
  });
}

/** Map a single porcelain XY column letter to a domain file-state. */
function mapState(code: string): GitFileState | "clean" {
  switch (code) {
    case "M":
      return "modified";
    case "T":
      return "modified"; // type-changed
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "C":
      return "renamed"; // copied
    case "?":
      return "untracked";
    case "!":
      return "ignored";
    case "U":
      return "conflicted";
    case " ":
    case "":
      return "clean";
    default:
      return "modified";
  }
}

/**
 * Parse `git status --porcelain=v1 -b -z`. With -z each record is NUL-terminated and a rename emits the
 * NEW path first then the ORIGINAL (git reverses the field order under -z), so we key files on the new
 * path — the location that actually exists in the working tree (matches VS Code's GitStatusParser).
 */
export function parsePorcelainStatus(raw: string): GitStatus {
  const out: GitStatus = { branch: "(detached)", ahead: 0, behind: 0, dirty: false, files: [] };
  const tokens = raw.split("\0");
  let i = 0;
  // Branch header: "## main...origin/main [ahead 1, behind 2]" (present with -b).
  if (tokens[i]?.startsWith("## ")) {
    // A repo with no commit yet reports "## No commits yet on main" / "## Initial commit on main" (older git).
    const head = tokens[i]!.slice(3).replace(/^(?:No commits yet on|Initial commit on) /, "");
    // A branch name may hold dots ("release/1.2") but never two in a row, so "..." is where the upstream starts.
    const m = /^(\S+?)(?:\.\.\.(\S+))?(?:\s\[(.*)\])?$/.exec(head);
    if (m) {
      const name = m[1] ?? "";
      out.branch = name && !head.includes("(no branch)") ? name : "(detached)";
      out.upstream = m[2] ?? undefined;
      const ab = m[3] ?? "";
      const ahead = /ahead (\d+)/.exec(ab);
      const behind = /behind (\d+)/.exec(ab);
      out.ahead = ahead ? Number(ahead[1]) : 0;
      out.behind = behind ? Number(behind[1]) : 0;
    }
    i++;
  }
  for (; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry) continue;
    const x = entry[0] ?? " ";
    const y = entry[1] ?? " ";
    const path = entry.slice(3);
    // Rename/copy: the ORIGINAL path follows in the next NUL-terminated token; consume it.
    if (x === "R" || x === "C" || y === "R" || y === "C") i++;
    if (!path) continue;
    out.files.push({ path, index: mapState(x), worktree: mapState(y) });
  }
  out.dirty = out.files.length > 0;
  return out;
}

/** Parse `git worktree list --porcelain` (records separated by a blank line; first record = main). */
export function parseWorktreePorcelain(raw: string): GitWorktree[] {
  return raw
    .split(/\n\n+/)
    .map((r) => r.trim())
    .filter(Boolean)
    .map((rec, idx) => {
      const wt: GitWorktree = {
        path: "",
        bare: false,
        detached: false,
        locked: false,
        prunable: false,
        main: idx === 0,
      };
      for (const line of rec.split("\n")) {
        const sp = line.indexOf(" ");
        const key = sp === -1 ? line : line.slice(0, sp);
        const val = sp === -1 ? "" : line.slice(sp + 1);
        switch (key) {
          case "worktree":
            wt.path = val;
            break;
          case "HEAD":
            wt.head = val;
            break;
          case "branch":
            wt.branch = val.replace(/^refs\/heads\//, "");
            break;
          case "bare":
            wt.bare = true;
            break;
          case "detached":
            wt.detached = true;
            break;
          case "locked":
            wt.locked = true;
            wt.lockedReason = val || undefined;
            break;
          case "prunable":
            wt.prunable = true;
            wt.prunableReason = val || undefined;
            break;
        }
      }
      return wt;
    })
    .filter((w) => w.path);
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

/** Undo git's C-style path quoting (`"a/caf\\303\\251 \\"x\\".txt"`); plain paths pass through. */
function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const bytes: number[] = [];
  const body = raw.slice(1, -1);
  const named: Record<string, number> = { n: 10, t: 9, r: 13, '"': 34, "\\": 92, a: 7, b: 8, f: 12, v: 11 };
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== "\\") {
      bytes.push(...Buffer.from(body[i]!, "utf8"));
      continue;
    }
    const octal = /^[0-7]{3}/.exec(body.slice(i + 1));
    if (octal) {
      bytes.push(parseInt(octal[0], 8));
      i += 3;
    } else {
      bytes.push(named[body[++i] ?? ""] ?? 92);
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

const stripDiffPrefix = (p: string): string => unquoteGitPath(p).replace(/^[ab]\//, "");

/**
 * Parse a patch for the Git app's viewer. Unlike parseUnifiedDiff this keeps files that have no ---/+++ lines
 * (binary, pure rename, mode change) by reading the `diff --git` header, reports a deleted file under its real
 * path, and counts each hunk's lines so a removed `-- comment` is never mistaken for a file header.
 */
export function parseDiffDetail(patch: string): GitFileDiff[] {
  const files: GitFileDiff[] = [];
  let cur: GitFileDiff | null = null;
  let hunk: GitDiffHunk | null = null;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of patch.split("\n")) {
    if (hunk && (oldLeft > 0 || newLeft > 0)) {
      if (line.startsWith("+")) {
        hunk.lines.push({ kind: "add", content: line.slice(1) });
        newLeft--;
      } else if (line.startsWith("-")) {
        hunk.lines.push({ kind: "del", content: line.slice(1) });
        oldLeft--;
      } else if (!line.startsWith("\\")) {
        hunk.lines.push({ kind: "context", content: line.slice(1) });
        oldLeft--;
        newLeft--;
      }
      continue;
    }
    if (line.startsWith("diff --cc ") || line.startsWith("diff --combined ")) {
      // A conflicted file's combined diff has no two-sided form; the app shows it as a conflict instead.
      cur = null;
      hunk = null;
    } else if (line.startsWith("diff --git ")) {
      const m = /^diff --git (?:"a\/.*"|a\/.*) ("b\/.*"|b\/.*)$/.exec(line);
      cur = { path: m ? stripDiffPrefix(m[1]!) : "", hunks: [], binary: false };
      hunk = null;
      files.push(cur);
    } else if (!cur) {
      continue;
    } else if (line.startsWith("rename from ") || line.startsWith("copy from ")) {
      cur.oldPath = unquoteGitPath(line.slice(line.indexOf(" from ") + 6));
    } else if (line.startsWith("rename to ") || line.startsWith("copy to ")) {
      cur.path = unquoteGitPath(line.slice(line.indexOf(" to ") + 4));
    } else if (line.startsWith("--- ")) {
      // git appends a tab after a path containing spaces.
      if (line !== "--- /dev/null") cur.path = stripDiffPrefix(line.slice(4).replace(/\t$/, ""));
    } else if (line.startsWith("+++ ")) {
      if (line !== "+++ /dev/null") cur.path = stripDiffPrefix(line.slice(4).replace(/\t$/, ""));
    } else if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      cur.binary = true;
    } else if (line.startsWith("@@")) {
      const m = /@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      oldLeft = m && m[2] !== undefined ? Number(m[2]) : 1;
      newLeft = m && m[4] !== undefined ? Number(m[4]) : 1;
      hunk = {
        header: line,
        oldStart: m ? Number(m[1]) : 0,
        oldLines: oldLeft,
        newStart: m ? Number(m[3]) : 0,
        newLines: newLeft,
        lines: [],
      };
      cur.hunks.push(hunk);
    }
  }
  return files.filter((f) => f.path);
}

/** Stable output for parseDiffDetail whatever the user's diff.* config says. */
const DIFF_FLAGS = ["--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/"];

const SEP = "\x1f"; // unit separator for --pretty fields (safe inside commit subjects)

export const gitModule: ModuleFactory = (ctx: CoreContext): CoreModule => {
  // Several panes ask for the status at the same moment (a window coming back). One `git status` runs per repository;
  // whoever asks meanwhile shares the one after it, because the running one may have started before their change.
  const statusReads = new Map<string, { now: Promise<GitStatus>; next?: Promise<GitStatus> }>();
  function readStatus(space: Space): Promise<GitStatus> {
    const key = JSON.stringify([space.id, space.folder?.ssh, space.folder?.path]);
    const start = (): Promise<GitStatus> => {
      const read: { now: Promise<GitStatus>; next?: Promise<GitStatus> } = {
        now: gitRaw(space, ["status", "--porcelain=v1", "-b", "-z"]).then(parsePorcelainStatus),
      };
      statusReads.set(key, read);
      const done = () => {
        if (!read.next && statusReads.get(key) === read) statusReads.delete(key);
      };
      read.now.then(done, done);
      return read.now;
    };
    const running = statusReads.get(key);
    if (!running) return start();
    return (running.next ??= running.now.then(start, start));
  }

  async function emitStatus(space: Space, repo?: string): Promise<GitStatus> {
    const status = await readStatus(space);
    ctx.bus.emit("git.changed", repo ? { spaceId: space.id, status, repo } : { spaceId: space.id, status });
    return status;
  }

  /** The Space, pointed at `repo` when given: another repository than its folder's (a path in or outside it). */
  async function at(spaceId: Space["id"], repo?: string): Promise<Space> {
    const space = await ctx.requireSpace(spaceId);
    if (repo === undefined || repo === null || repo === "") return space;
    if (typeof repo !== "string" || /[\0\r\n]/.test(repo)) throw new Error("invalid repo");
    if (space.folder?.ssh) {
      const root = space.folder.path ?? "~";
      const path = repo.startsWith("/") || repo === "~" || repo.startsWith("~/") ? repo : posix.join(root, repo);
      return { ...space, folder: { ...space.folder, path } };
    }
    return { ...space, folder: { ...(space.folder ?? {}), path: ctx.resolveInSpace(space, repo) } };
  }

  return {
    name: "git",
    handlers: {
      "git.repoOf": async ({ spaceId, path }) => {
        const space = await ctx.requireSpace(spaceId);
        if (typeof path !== "string" || /[\0\r\n]/.test(path)) throw new Error("invalid path");
        // A file's folder: git runs there (`-C` a file fails).
        // A path on an SSH host is POSIX; a local one is this machine's.
        const dir = path === "." || path === "" ? "." : (space.folder?.ssh ? posix.dirname : dirname)(path);
        try {
          const top = (await gitRaw(space, ["-C", dir, "rev-parse", "--show-toplevel"])).trim();
          return { root: top || null };
        } catch {
          // Maybe the path is itself a folder (a repo's top, or one inside it).
          try {
            const top = (await gitRaw(space, ["-C", path, "rev-parse", "--show-toplevel"])).trim();
            return { root: top || null };
          } catch {
            return { root: null };
          }
        }
      },
      "git.status": async ({ spaceId, repo  }) => readStatus(await at(spaceId, repo)),
      "git.diff": async ({ spaceId, repo, path, staged  }) => {
        const space = await at(spaceId, repo);
        const args = ["diff", ...(staged ? ["--cached"] : [])];
        if (path) args.push("--", path);
        return parseUnifiedDiff(await gitRaw(space, args));
      },
      "git.diffDetail": async ({ spaceId, repo, path, staged, untracked, commit  }) => {
        const space = await at(spaceId, repo);
        if (commit !== undefined) {
          if (!/^[0-9a-f]{7,64}$/i.test(commit)) throw new Error("invalid commit");
          const args = ["show", "--format=", ...DIFF_FLAGS, "-M", "-m", "--first-parent", commit];
          if (path) args.push("--", path);
          return parseDiffDetail(await gitRaw(space, args));
        }
        if (untracked) {
          if (!path || /[\0\r\n]/.test(path)) throw new Error("invalid path");
          // `git diff --no-index` exits 1 when the files differ, which is the point here; a function alias turns
          // that into success on both the local and the ssh path, and still fails on a real error (exit 128+).
          const noIndex = `!f() { git diff --no-index ${DIFF_FLAGS.join(" ")} -- /dev/null "$1"; test $? -le 1; }; f`;
          return parseDiffDetail(
            await gitRaw(space, ["-c", `alias.melon-new-file=${noIndex}`, "melon-new-file", path]),
          );
        }
        const args = ["diff", ...(staged ? ["--cached"] : []), ...DIFF_FLAGS, "-M"];
        if (path) args.push("--", path);
        return parseDiffDetail(await gitRaw(space, args));
      },
      "git.stage": async ({ spaceId, repo, paths  }) => {
        const space = await at(spaceId, repo);
        await gitRaw(space, ["add", "--", ...paths]);
        await emitStatus(space, repo);
      },
      "git.unstage": async ({ spaceId, repo, paths  }) => {
        const space = await at(spaceId, repo);
        await gitRaw(space, ["reset", "-q", "--", ...paths]);
        await emitStatus(space, repo);
      },
      "git.discard": async ({ spaceId, repo, paths  }) => {
        const space = await at(spaceId, repo);
        if (!paths.length) return;
        // `checkout` refuses the whole list when one path in it is new, so it gets only the tracked files. New files are
        // removed only once the edits are back: a failure (an unmerged file) is reported with nothing deleted.
        // Paths are names, never patterns.
        const literal = "--literal-pathspecs";
        try {
          const listed = await gitRaw(space, [literal, "ls-files", "-z", "--", ...paths]);
          const tracked = [...new Set(listed.split("\0").filter(Boolean))]; // an unmerged file is listed once per side
          for (let i = 0; i < tracked.length; i += 200)
            await gitRaw(space, [literal, "checkout", "-q", "--", ...tracked.slice(i, i + 200)]);
          await gitRaw(space, [literal, "clean", "-fdq", "--", ...paths]);
        } finally {
          await emitStatus(space, repo);
        }
      },
      "git.commit": async ({ spaceId, repo, message, paths, expectBranch  }) => {
        const space = await at(spaceId, repo);
        if (expectBranch) {
          const now = (await gitRaw(space, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
          if (now !== expectBranch) throw new Error(`The branch changed from ${expectBranch} to ${now}; nothing was committed.`);
        }
        if (paths?.length) {
          await gitRaw(space, ["add", "-A", "--", ...paths]);
          await gitRaw(space, ["commit", "-m", message, "--", ...paths]);
        } else await gitRaw(space, ["commit", "-m", message]);
        const hash = (await gitRaw(space, ["rev-parse", "HEAD"])).trim();
        await emitStatus(space, repo);
        return {
          hash,
          shortHash: hash.slice(0, 7),
          author: "",
          date: Date.now(),
          subject: message.split("\n")[0] ?? message,
        } satisfies GitCommitInfo;
      },
      "git.branches": async ({ spaceId, repo  }) => {
        const space = await at(spaceId, repo);
        const out = await gitRaw(space, [
          "branch",
          "--list",
          "--format=%(HEAD)%00%(refname:short)%00%(upstream:short)",
        ]);
        return out
          .split("\n")
          .map((l) => l.split("\0"))
          .filter((parts) => parts[1])
          .map(([head, name, upstream]): GitBranch => ({
            name: name!,
            current: head === "*",
            upstream: upstream || undefined,
          }));
      },
      "git.checkout": async ({ spaceId, repo, branch, create  }) => {
        const space = await at(spaceId, repo);
        assertGitRef(branch, "branch");
        await gitRaw(space, create ? ["checkout", "-b", branch] : ["checkout", branch]);
        await emitStatus(space, repo);
      },
      "git.log": async ({ spaceId, repo, limit  }) => {
        const space = await at(spaceId, repo);
        const fmt = `%H${SEP}%an${SEP}%aI${SEP}%s`;
        const out = await gitRaw(space, [
          "log",
          `--max-count=${Math.max(1, Math.min(Math.trunc(Number(limit ?? 50)) || 50, 10_000))}`,
          `--pretty=format:${fmt}`,
        ]);
        return out
          .split("\n")
          .filter(Boolean)
          .map((line): GitCommitInfo => {
            const [hash = "", author = "", date = "", subject = ""] = line.split(SEP);
            return { hash, shortHash: hash.slice(0, 7), author, date: new Date(date).getTime(), subject };
          });
      },
      "git.push": async ({ spaceId, repo  }) => {
        const space = await at(spaceId, repo);
        await gitRaw(space, ["push"]);
        await emitStatus(space, repo);
      },
      "git.pull": async ({ spaceId, repo  }) => {
        const space = await at(spaceId, repo);
        await gitRaw(space, ["pull"]);
        await emitStatus(space, repo);
      },

      // ── Worktrees ────────────
      "git.worktrees": async ({ spaceId, repo  }) => {
        const space = await at(spaceId, repo);
        return parseWorktreePorcelain(await gitRaw(space, ["worktree", "list", "--porcelain"]));
      },
      "git.worktreeAdd": async ({ spaceId, repo, path, branch, commitish, force  }) => {
        const space = await at(spaceId, repo);
        // Default the location to a sibling of the repo (outside the working tree so it never shows up
        // in `git status`). `git rev-parse --show-toplevel` returns an absolute path on the remote host
        // too, so this resolves correctly for local AND remote-SSH spaces without guessing `~`.
        let dest = path?.trim();
        if (!dest || !dest.startsWith("/")) {
          const top = (await gitRaw(space, ["rev-parse", "--show-toplevel"])).trim();
          const slug = (branch || commitish || "wt").replace(/[^A-Za-z0-9._-]+/g, "-");
          dest = posix.join(posix.dirname(top), `${posix.basename(top)}-${slug}`);
        }
        if (branch) assertGitRef(branch, "branch");
        if (commitish) assertGitRef(commitish, "commitish");
        assertGitRef(dest, "path");
        const args = ["worktree", "add"];
        if (force) args.push("--force");
        if (branch) args.push("-b", branch);
        args.push(dest);
        if (commitish) args.push(commitish);
        try {
          await gitRaw(space, args);
        } catch (e) {
          const msg = String((e as Error).message);
          // The classic worktree constraint — one branch can be checked out in only one worktree.
          if (/is already used by worktree at/.test(msg)) {
            throw new Error(`Branch "${branch}" is already checked out in another worktree.`);
          }
          throw e;
        }
        return parseWorktreePorcelain(await gitRaw(space, ["worktree", "list", "--porcelain"]));
      },
      "git.worktreeRemove": async ({ spaceId, repo, path, force  }) => {
        const space = await at(spaceId, repo);
        assertGitRef(path, "path");
        try {
          await gitRaw(space, ["worktree", "remove", ...(force ? ["--force"] : []), path]);
        } catch (e) {
          const msg = String((e as Error).message);
          if (/contains modified or untracked files/.test(msg)) {
            throw new Error("Worktree has uncommitted changes — remove with force to discard them.");
          }
          throw e;
        }
        return parseWorktreePorcelain(await gitRaw(space, ["worktree", "list", "--porcelain"]));
      },
      "git.worktreePrune": async ({ spaceId, repo  }) => {
        const space = await at(spaceId, repo);
        await gitRaw(space, ["worktree", "prune"]);
        return parseWorktreePorcelain(await gitRaw(space, ["worktree", "list", "--porcelain"]));
      },

      // ── Ignored-file check for explorer decorations (batched, like VS Code's GitIgnore provider) ─
      "git.ignored": async ({ spaceId, repo, paths  }) => {
        const space = await at(spaceId, repo);
        if (paths.length === 0) return [];
        try {
          // check-ignore -z --stdin: NUL-delimited in & out; matched (ignored) paths are echoed back.
          const out = await gitRaw(space, ["check-ignore", "-z", "--stdin"], paths.join("\0") + "\0");
          return out.split("\0").filter(Boolean);
        } catch {
          // Non-zero exit just means "nothing matched" (or no repo) — treat as none ignored.
          return [];
        }
      },

      // ── GitHub PRs via `gh` (§12) — local spaces only (gh runs against the local checkout) ────
      "git.prList": async ({ spaceId, repo  }) => {
        const space = await at(spaceId, repo);
        if (space.folder?.ssh) return []; // `gh` runs against the local checkout; skip for remote spaces
        return new Promise<GitPullRequest[]>((resolve) => {
          execFile(
            programPath("gh"),
            ["pr", "list", "--json", "number,title,url,state,author,isDraft", "--limit", "30"],
            { cwd: ctx.spaceRoot(space) },
            (err, stdout) => {
              if (err) return resolve([]);
              try {
                const raw = JSON.parse(stdout) as {
                  number: number;
                  title: string;
                  url: string;
                  state: string;
                  author?: { login?: string };
                  isDraft?: boolean;
                }[];
                resolve(
                  raw.map((p): GitPullRequest => ({
                    number: p.number,
                    title: p.title,
                    url: p.url,
                    state: p.state,
                    author: p.author?.login ?? "",
                    isDraft: p.isDraft,
                  })),
                );
              } catch {
                resolve([]);
              }
            },
          );
        });
      },
      "git.prCreate": async ({ spaceId, repo, title, body, base, draft  }) => {
        const space = await at(spaceId, repo);
        const args = ["pr", "create", "--title", title, "--body", body ?? ""];
        if (base) args.push("--base", base);
        if (draft) args.push("--draft");
        const url = await new Promise<string>((resolve, reject) => {
          execFile(programPath("gh"), args, { cwd: ctx.spaceRoot(space) }, (err, stdout) => {
            if (err) reject(err);
            else resolve(stdout.trim().split("\n").pop() ?? "");
          });
        });
        ctx.bus.emit("notify", { level: "info", title: "PR created", body: url, spaceId: space.id });
        return { number: 0, title, url, state: "open", author: "", isDraft: !!draft };
      },
    },
  };
};
