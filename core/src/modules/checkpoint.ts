/**
 * Turn checkpoints (the T3 Code idea): snapshot the working tree when a turn starts, diff against it when the turn
 * ends. The snapshot is a tree object written through a throwaway index, so it never touches the user's index, HEAD,
 * stash or branches — and it honours .gitignore.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultHome } from "../platform.js";
import { programPath } from "../programs.js";
import { isTrustedFolder } from "../trust.js";
import { gitOverrides } from "./gitSafe.js";

const MAX_DIFF = 400_000;

async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
  // A snapshot or a restore never runs the repository's hooks, and its filters only in a trusted folder (gitSafe.ts).
  // Asked for as a `diff`, which never needs trust: a checkpoint is taken either way.
  const overrides = await gitOverrides({
    run: (a) => exec(cwd, a, env),
    key: `checkpoint\0${env.GIT_DIR ?? cwd}`,
    trusted: isTrustedFolder(process.env.MELON_HOME ?? defaultHome(), cwd),
    args: ["diff"],
  });
  return exec(cwd, [...overrides, ...args], env);
}

function exec(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    // A checkpoint stores and restores bytes as they are: Git for Windows' line-ending conversion would rewrite the
    // person's files when a turn is undone.
    execFile(
      programPath("git"),
      ["-c", "core.autocrlf=false", "-c", "core.eol=lf", ...args],
      { cwd, env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024, timeout: 30_000 },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
  });
}

interface Ctx {
  /** Directory git commands run in (the repo root, or the folder itself for a shadow repo). */
  top: string;
  /** Extra env: GIT_DIR/GIT_WORK_TREE for a shadow repo. */
  env: NodeJS.ProcessEnv;
}

const SHADOW_IGNORE = ["node_modules/", ".git/", ".DS_Store", "dist/", "build/", ".next/", "target/", "__pycache__/", ".venv/", "*.log", ""].join("\n");

/**
 * Where to run git for `cwd`: its own repo when it has one, otherwise a shadow repo kept in the app's support
 * folder (so a plain folder can be checkpointed without a `.git` appearing in the user's project).
 */
async function context(cwd: string): Promise<Ctx> {
  try {
    return { top: (await git(cwd, ["rev-parse", "--show-toplevel"])).trim(), env: {} };
  } catch {
    const home = process.env.MELON_HOME ?? defaultHome();
    const dir = join(home, "checkpoints", createHash("sha1").update(cwd).digest("hex").slice(0, 16));
    const env = { GIT_DIR: dir, GIT_WORK_TREE: cwd };
    try {
      await git(cwd, ["rev-parse", "--git-dir"], env);
    } catch {
      await mkdir(dir, { recursive: true });
      await git(cwd, ["init", "-q"], env);
      await mkdir(join(dir, "info"), { recursive: true });
      await writeFile(join(dir, "info", "exclude"), SHADOW_IGNORE);
    }
    return { top: cwd, env };
  }
}

/** Tree id of the working tree right now (tracked + untracked, minus ignored), or null if `cwd` isn't a git repo. */
export async function snapshotTree(cwd: string): Promise<string | null> {
  const dir = await mkdtemp(join(tmpdir(), "melon-ckpt-"));
  try {
    const c = await context(cwd);
    const env = { ...c.env, GIT_INDEX_FILE: join(dir, "index") };
    await git(c.top, ["add", "-A", "--", "."], env);
    return (await git(c.top, ["write-tree"], env)).trim();
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Unified diff of what changed since `before` (a tree from snapshotTree). Empty string = nothing changed. */
export async function diffSince(cwd: string, before: string): Promise<string> {
  const after = await snapshotTree(cwd);
  if (!after || after === before) return "";
  try {
    const c = await context(cwd);
    const out = await git(c.top, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "-M", before, after], c.env);
    return out.length > MAX_DIFF ? out.slice(0, MAX_DIFF) + "\n… diff truncated …\n" : out;
  } catch {
    return "";
  }
}

const REF_PREFIX = "refs/melon/ckpt/";

/** Keep a checkpoint tree alive (git would otherwise gc it) under a ref named for its run. */
export async function pinTree(cwd: string, runId: string, tree: string): Promise<void> {
  try {
    const c = await context(cwd);
    await git(c.top, ["update-ref", `${REF_PREFIX}${runId}-${tree.slice(0, 12)}`, tree], c.env);
  } catch {
    // an unpinned checkpoint still works until git's next gc
  }
}

/** Is `tree` a checkpoint this run pinned? Guards `restoreTree` against being pointed at arbitrary trees. */
export async function isPinned(cwd: string, runId: string, tree: string): Promise<boolean> {
  try {
    const c = await context(cwd);
    const out = await git(c.top, ["for-each-ref", "--format=%(objectname)", `${REF_PREFIX}${runId}-*`], c.env);
    return out.split("\n").some((l) => l.trim() === tree);
  } catch {
    return false;
  }
}

/**
 * Put the working tree back to `target`: files the agent added are removed, modified/deleted ones are restored.
 * Ignored files and the user's index/HEAD are left alone. Returns the paths that changed.
 */
export async function restoreTree(cwd: string, target: string): Promise<string[]> {
  const c = await context(cwd);
  const top = c.top;
  const current = await snapshotTree(cwd);
  if (!current || current === target) return [];
  const rows = (await git(top, ["diff", "--name-status", "--no-renames", "-z", target, current], c.env)).split("\0");
  const added: string[] = [];
  const restore: string[] = [];
  for (let i = 0; i + 1 < rows.length; i += 2) {
    const [status, path] = [rows[i]!, rows[i + 1]!];
    if (!status || !path) continue;
    (status === "A" ? added : restore).push(path);
  }
  for (const p of added) await rm(join(top, p), { force: true });
  if (restore.length) {
    const dir = await mkdtemp(join(tmpdir(), "melon-ckpt-"));
    try {
      const env = { ...c.env, GIT_INDEX_FILE: join(dir, "index") };
      await git(top, ["read-tree", target], env);
      await git(top, ["checkout-index", "-f", "-q", "--", ...restore], env);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  return [...added, ...restore];
}
