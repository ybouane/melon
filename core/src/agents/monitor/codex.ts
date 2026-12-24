/**
 * Codex holders (docs/AGENT-SESSIONS.md §7.3). While any `codex app-server` (CLI, the Codex app inside ChatGPT.app, an
 * IDE extension, T3, another Melon) has a thread loaded, it holds an exclusive lock on
 * `<CODEX_HOME or ~/.codex>/thread-writer-locks/<threadId>.lock`. Lock files stay behind after release, so a holder
 * is a process that has the file OPEN (lsof on macOS, /proc/*\/fd on Linux, the Restart Manager on Windows) — never probed by taking the lock, which
 * would make another client fail with "already has an active writer". Busy vs idle comes from the rollout tail.
 */
import { closeSync, existsSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Holder } from "@melon/types";
import { appOf, lsofHolders, procFdHolders, windowsHolders, type Exec, type ProcTable } from "./proc.js";

export const codexDir = (env: NodeJS.ProcessEnv = process.env): string => env.CODEX_HOME || join(env.HOME || homedir(), ".codex");
export const codexLockPath = (threadId: string, env: NodeJS.ProcessEnv = process.env): string => join(codexDir(env), "thread-writer-locks", `${threadId}.lock`);

/** lock path → pids that have it open. Only existing lock files are asked about (one lsof for all of them). */
export async function codexLockHolders(lockPaths: string[], opts: { exec?: Exec; platform?: NodeJS.Platform } = {}): Promise<Map<string, number[]>> {
  const existing = lockPaths.filter((p) => existsSync(p));
  const out = new Map<string, number[]>();
  if (!existing.length) return out;
  // lsof and /proc print the resolved path (/private/var on macOS): match both spellings.
  const real = new Map<string, string>();
  for (const p of existing) {
    try {
      real.set(realpathSync(p), p);
    } catch {
      real.set(p, p);
    }
    real.set(p, p);
  }
  const platform = opts.platform ?? process.platform;
  const found =
    platform === "win32"
      ? await windowsHolders([...new Set(real.values())], opts.exec)
      : platform === "linux" && !opts.exec
        ? procFdHolders([...real.keys()])
        : await lsofHolders([...new Set(real.values())], opts.exec);
  for (const [name, pids] of found) {
    const p = real.get(name) ?? name;
    out.set(p, [...new Set([...(out.get(p) ?? []), ...pids])]);
  }
  return out;
}

/** Is the rollout mid-turn? The last `task_started` with no later `task_complete`/`turn_aborted` (§7.3). */
export function codexRolloutBusy(path: string): boolean {
  let fd: number | null = null;
  try {
    const size = statSync(path).size;
    const len = Math.min(size, 256 * 1024);
    fd = openSync(path, "r");
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i]!;
      if (!l.includes('"event_msg"')) continue;
      try {
        const r = JSON.parse(l) as { type?: string; payload?: { type?: string } };
        const t = r.payload?.type;
        if (t === "task_complete" || t === "turn_aborted") return false;
        if (t === "task_started") return true;
      } catch {
        /* partial line */
      }
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

const rolloutCache = new Map<string, { path: string; at: number }>();

/** The rollout file of a Codex thread (newest first; cached). */
export function findCodexRollout(threadId: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const hit = rolloutCache.get(threadId);
  if (hit && existsSync(hit.path)) return hit.path;
  const root = join(codexDir(env), "sessions");
  const walk = (dir: string, depth: number): string | undefined => {
    let names: string[];
    try {
      names = readdirSync(dir).sort().reverse();
    } catch {
      return undefined;
    }
    for (const n of names) {
      const p = join(dir, n);
      if (depth < 3) {
        const r = walk(p, depth + 1);
        if (r) return r;
      } else if (n.includes(threadId) && /\.jsonl(\.zst)?$/.test(n)) return p;
    }
    return undefined;
  };
  const found = walk(root, 0);
  if (found) rolloutCache.set(threadId, { path: found, at: Date.now() });
  return found;
}

export function codexHolder(pids: number[], procs: ProcTable, own: Set<number>, busy: boolean, corePid = process.pid): Holder | null {
  for (const pid of pids) {
    const p = procs.get(pid);
    if (own.has(pid) || pid === corePid || (p && p.ppid === corePid)) continue;
    const app = p ? appOf(pid, procs, corePid) : undefined;
    const label = app === "Codex app" || app === "another Melon" || app === "T3 Code" ? app : `Codex${app ? ` · ${app}` : ""}`;
    return { pid, label: busy ? label : app === "Codex app" ? "Codex app (idle)" : label, since: Date.now(), ...(busy ? { busySince: Date.now() } : {}), confidence: "certain" };
  }
  return null;
}
