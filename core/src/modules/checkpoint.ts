/**
 * Turn checkpoints (the T3 Code idea): snapshot the working tree when a turn starts, diff against it when the turn
 * ends. The snapshot is a tree object written through a throwaway index, so it never touches the user's index, HEAD,
 * stash or branches — and it honours .gitignore.
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MAX_DIFF = 400_000;

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      { cwd, env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024, timeout: 30_000 },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
  });
}

/** Tree id of the working tree right now (tracked + untracked, minus ignored), or null if `cwd` isn't a git repo. */
export async function snapshotTree(cwd: string): Promise<string | null> {
  const dir = await mkdtemp(join(tmpdir(), "melon-ckpt-"));
  try {
    const top = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
    const env = { GIT_INDEX_FILE: join(dir, "index") };
    await git(top, ["add", "-A", "--", "."], env);
    return (await git(top, ["write-tree"], env)).trim();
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
    const top = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
    const out = await git(top, ["diff", "--no-color", "--no-ext-diff", "-M", before, after]);
    return out.length > MAX_DIFF ? out.slice(0, MAX_DIFF) + "\n… diff truncated …\n" : out;
  } catch {
    return "";
  }
}
