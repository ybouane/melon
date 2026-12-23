/**
 * Git runs programs that a repository's own config names (fsmonitor, filters, hooks, …), so merely showing a folder
 * that was unzipped or shared could run its code. Every git Melon starts gets these overrides; in a folder the person
 * hasn't trusted the repository's filters and hooks stay off, and a command that would need them asks for trust.
 */
import { readdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { RpcError } from "@melon/rpc-protocol";

/** Runs `git <args>` in the repository; rejects with git's stderr. */
export type GitRunner = (args: string[]) => Promise<string>;

export interface RepoRisk {
  /** Filter drivers this repository defines itself (anything but Git LFS's own commands). */
  filters: string[];
  /** Whether it names other programs git would run (hooks, ssh command, credential helper…). */
  programs: boolean;
}

/** Off in every repository: fsmonitor is a program run by `status`, showSignature runs `gpg.program` on `log`. */
export const GIT_ALWAYS = ["-c", "core.fsmonitor=false", "-c", "log.showSignature=false"];

const CONFIG_KEYS =
  "^(filter\\..*\\.(clean|smudge|process)|merge\\..*\\.driver|core\\.(hookspath|sshcommand|gitproxy|askpass)|gpg\\.(.*\\.)?program|credential\\.(.*\\.)?helper|remote\\..*\\.(uploadpack|receivepack))$";
const LFS = /^git-lfs (clean|smudge|filter-process)( --skip)?( -- %f)?$/;
/** Commands that run the repository's hooks as part of what the person asked for. */
const HOOKED = new Set(["commit", "push", "pull", "checkout", "merge", "worktree add"]);
/** Commands that do what the repository says (filters rewrite content, hooks run): in an untrusted folder that names
 *  any, they ask for trust instead of silently doing something else. */
const NEEDS_TRUST = new Set(["add", "commit", "checkout", "pull", "push", "merge", "worktree add"]);

/** The git subcommand in `args` (after `-C <dir>` / `-c <key=value>`), with `worktree add` kept as one. */
export function gitSubcommand(args: string[]): string {
  let i = 0;
  while (args[i] === "-C" || args[i] === "-c") i += 2;
  const sub = args[i] ?? "";
  return sub === "worktree" ? `worktree ${args[i + 1] ?? ""}` : sub;
}

/** Entries of `git config --show-scope -z` (`scope NUL key LF value NUL`) that come from the repository itself. */
export function repoRisk(raw: string): RepoRisk {
  const filters = new Set<string>();
  let programs = false;
  const parts = raw.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (parts[i] !== "local" && parts[i] !== "worktree") continue;
    const entry = parts[i + 1]!;
    const nl = entry.indexOf("\n");
    const key = nl < 0 ? entry : entry.slice(0, nl);
    const value = nl < 0 ? "" : entry.slice(nl + 1);
    if (key.startsWith("filter.")) {
      if (value && !LFS.test(value.trim())) filters.add(key.slice("filter.".length, key.lastIndexOf(".")));
    } else programs = true;
  }
  return { filters: [...filters], programs };
}

async function configRisk(run: GitRunner): Promise<RepoRisk> {
  const read = (scope: string[]) => run([...GIT_ALWAYS, "config", ...scope, "--includes", "-z", "--get-regexp", CONFIG_KEYS]);
  try {
    return repoRisk(await read(["--show-scope"]));
  } catch (e) {
    // Exit 1 = nothing matched. A git older than 2.26 has no --show-scope: read the repository's own file.
    if (!/unknown option/i.test(String((e as Error).message))) return { filters: [], programs: false };
    const out = await read(["--local"]).catch(() => "");
    return repoRisk(out.split("\0").filter(Boolean).flatMap((entry) => ["local", entry]).map((x) => x + "\0").join(""));
  }
}

/** Whether the repository in `root` has a hook of its own installed (local folders only). */
async function hasHooks(run: GitRunner, root: string): Promise<boolean> {
  try {
    const dir = (await run([...GIT_ALWAYS, "rev-parse", "--git-path", "hooks"])).trim();
    const names = await readdir(isAbsolute(dir) ? dir : join(root, dir));
    return names.some((n) => !n.endsWith(".sample"));
  } catch {
    return false;
  }
}

const cache = new Map<string, { at: number; risk: Promise<RepoRisk> }>();
export const forgetRepoRisk = (): void => cache.clear();

/**
 * The overrides to put before `args`. `key` names the repository for a short cache; `root` is its local folder (none on
 * a server); `trusted` leaves the repository's filters and hooks as they are.
 */
export async function gitOverrides(o: { run: GitRunner; key: string; root?: string; trusted: boolean; args: string[] }): Promise<string[]> {
  const sub = gitSubcommand(o.args);
  const out = [...GIT_ALWAYS];
  // `status` and friends can fire post-index-change: only what the person asked for runs hooks.
  if (!HOOKED.has(sub)) out.push("-c", "core.hooksPath=/dev/null");
  if (o.trusted || sub === "config" || sub === "rev-parse") return out;
  let hit = cache.get(o.key);
  if (!hit || Date.now() - hit.at > 3_000) {
    hit = { at: Date.now(), risk: configRisk(o.run) };
    cache.set(o.key, hit);
    if (cache.size > 200) cache.delete(cache.keys().next().value!);
  }
  const risk = await hit.risk;
  if (NEEDS_TRUST.has(sub)) {
    if (risk.filters.length || risk.programs || (o.root && (await hasHooks(o.run, o.root))))
      throw new RpcError("permission_denied", "This folder's repository runs its own programs. Trust the folder to do this.", {
        reason: "untrusted_folder",
      });
    return out;
  }
  for (const name of risk.filters) {
    // `-c` splits at the first "=": a name holding one can't be overridden, so nothing runs.
    if (/[=\n]/.test(name)) throw new RpcError("permission_denied", "This repository has a filter Melon can't turn off. Trust the folder to use it.", { reason: "untrusted_folder" });
    for (const k of ["clean", "smudge", "process"]) out.push("-c", `filter.${name}.${k}=`);
    out.push("-c", `filter.${name}.required=false`);
  }
  // A submodule has its own config; looking for changes inside it would run that.
  out.push("-c", "diff.ignoreSubmodules=dirty");
  return out;
}
