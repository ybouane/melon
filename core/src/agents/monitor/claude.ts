/**
 * Claude Code holders (docs/AGENT-SESSIONS.md §7.3). Every running Claude Code process (the CLI, SDK launches, IDE
 * extensions) writes `<CLAUDE_CONFIG_DIR or ~/.claude>/sessions/<pid>.json` with its `sessionId`, `status`
 * (busy | idle) and `procStart`. A holder is such a file whose pid is alive AND whose process started at `procStart`
 * (a reused pid doesn't count), minus Melon's own processes. Older CLIs write no sessions folder: then a session whose
 * file changed in the last 30 s and doesn't end with a turn end counts as running (heuristic).
 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Holder } from "@melon/types";
import { appOf, startedAs, type ProcTable } from "./proc.js";

export interface ClaudeSessionFile {
  pid: number;
  sessionId: string;
  cwd?: string;
  startedAt?: number;
  procStart?: string;
  status?: string;
  statusUpdatedAt?: number;
  kind?: string;
  entrypoint?: string;
}

/** The config folder of the machine this Core runs on (a Melon Server uses its own user's home). */
export const claudeDir = (env: NodeJS.ProcessEnv = process.env): string => env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude");

export function readClaudeSessions(env: NodeJS.ProcessEnv = process.env): ClaudeSessionFile[] | null {
  const dir = join(claudeDir(env), "sessions");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return null; // no sessions folder: an older CLI (or none)
  }
  const out: ClaudeSessionFile[] = [];
  for (const n of names) {
    if (!/^\d+\.json$/.test(n)) continue;
    try {
      const j = JSON.parse(readFileSync(join(dir, n), "utf8")) as Record<string, unknown>;
      const pid = Number(j.pid ?? n.split(".")[0]);
      if (!Number.isInteger(pid) || pid <= 0 || typeof j.sessionId !== "string") continue;
      out.push({
        pid,
        sessionId: j.sessionId,
        ...(typeof j.cwd === "string" ? { cwd: j.cwd } : {}),
        ...(typeof j.startedAt === "number" ? { startedAt: j.startedAt } : {}),
        // Newer Claude Code on Windows names it `procStartFt`.
        ...(typeof j.procStart === "string" ? { procStart: j.procStart } : typeof j.procStartFt === "string" ? { procStart: j.procStartFt } : {}),
        ...(typeof j.status === "string" ? { status: j.status } : {}),
        ...(typeof j.statusUpdatedAt === "number" ? { statusUpdatedAt: j.statusUpdatedAt } : {}),
        ...(typeof j.kind === "string" ? { kind: j.kind } : {}),
        ...(typeof j.entrypoint === "string" ? { entrypoint: j.entrypoint } : {}),
      });
    } catch {
      /* a file being written: next tick */
    }
  }
  return out;
}

export interface ClaudeHolder {
  holder: Holder;
  busy: boolean;
}

/**
 * sessionId → the process holding it (the newest one when several do). `own` = Melon's own provider pids; a direct
 * child of this Core is Melon's too (the SDK spawns Claude Code itself).
 */
export function claudeHolders(files: ClaudeSessionFile[], procs: ProcTable, own: Set<number>, corePid = process.pid): Map<string, ClaudeHolder> {
  const out = new Map<string, ClaudeHolder>();
  for (const f of files) {
    const p = procs.get(f.pid);
    if (!p) continue; // not running
    if (own.has(f.pid) || p.ppid === corePid) continue;
    let confidence: Holder["confidence"] = "certain";
    if (f.procStart) {
      if (!startedAs(p, f.procStart)) continue; // the pid was reused by another process
    } else confidence = "heuristic";
    const app = appOf(f.pid, procs, corePid);
    const sdk = f.entrypoint && f.entrypoint.startsWith("sdk");
    const label = app === "another Melon" ? "another Melon" : `${sdk ? "Claude Agent SDK" : "Claude Code"}${app ? ` · ${app}` : ""}`;
    const busy = f.status === "busy";
    const holder: Holder = {
      pid: f.pid,
      label,
      ...(f.cwd ? { cwd: f.cwd } : {}),
      since: f.startedAt ?? Date.now(),
      ...(busy && f.statusUpdatedAt ? { busySince: f.statusUpdatedAt } : {}),
      confidence,
    };
    const prev = out.get(f.sessionId);
    if (!prev || (prev.holder.since ?? 0) < holder.since) out.set(f.sessionId, { holder, busy });
  }
  return out;
}

/** The jsonl of a Claude session (Claude names its project folder after the cwd). */
export function claudeLogPath(cwd: string, sessionId: string, env: NodeJS.ProcessEnv = process.env): string {
  const at = (dir: string): string => join(claudeDir(env), "projects", dir.replace(/[^a-zA-Z0-9]/g, "-"), `${sessionId}.jsonl`);
  const direct = at(cwd);
  if (existsSync(direct)) return direct;
  // Claude Code names the folder by the resolved path (/private/tmp, not /tmp).
  try {
    const real = at(realpathSync(cwd));
    return existsSync(real) ? real : direct;
  } catch {
    return direct;
  }
}

const projectName = (dir: string): string => dir.replace(/[^a-zA-Z0-9]/g, "-");
const resolved = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};
/** Is `folder` the project folder Claude keeps the sessions of `dir` in? It cuts a very long name short and adds a hash. */
const isProjectOf = (folder: string, dir: string): boolean => folder === projectName(dir) || (folder.length > 200 && projectName(dir).startsWith(folder.slice(0, 200)));

/**
 * Claude Code's `/cd` moves a session: its file goes to the new folder's project folder (a link stays at the old place)
 * and what it writes from then on is stamped with the new folder. Claude carries the session on there, so Melon has to.
 * Returns the folder and the file it moved to, or null when it is still where `cwd` says (or nothing shows where it went).
 */
export function claudeMovedTo(cwd: string, sessionId: string, env: NodeJS.ProcessEnv = process.env): { cwd: string; path: string } | null {
  let file: string | null;
  try {
    file = realpathSync(claudeLogPath(cwd, sessionId, env));
  } catch {
    file = findSession(sessionId, env); // no link was left behind
  }
  if (!file) return null;
  const folder = basename(dirname(file));
  if (isProjectOf(folder, cwd) || isProjectOf(folder, resolved(cwd))) return null;
  // Looked at every couple of seconds: a file that told nothing is only read again once it has changed.
  let stamp: string;
  try {
    const st = statSync(file);
    stamp = `${st.size}:${st.mtimeMs}`;
  } catch {
    return null;
  }
  if (toldNothing.get(file) === stamp) return null;
  const to = lastFolderOf(file, folder);
  if (!to) toldNothing.set(file, stamp);
  return to ? { cwd: to, path: file } : null;
}

const toldNothing = new Map<string, string>();

/** The newest file of a session in any project folder. */
function findSession(sessionId: string, env: NodeJS.ProcessEnv): string | null {
  const projects = join(claudeDir(env), "projects");
  let best: { path: string; at: number } | null = null;
  try {
    for (const d of readdirSync(projects)) {
      try {
        const path = realpathSync(join(projects, d, `${sessionId}.jsonl`));
        const at = statSync(path).mtimeMs;
        if (!best || at > best.at) best = { path, at };
      } catch {
        /* not this project */
      }
    }
  } catch {
    return null;
  }
  return best?.path ?? null;
}

/**
 * The newest folder stamped in the file that its project folder is named after and that exists. Records of subfolders
 * (a `cd` in a command) and of a process still running in the old folder don't count. Reads backwards, at most 64 MB.
 */
function lastFolderOf(path: string, folder: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    let end = statSync(path).size;
    const stop = Math.max(0, end - 64 * 1024 * 1024);
    let rest = Buffer.alloc(0); // the start of the line the last chunk cut
    while (end > stop) {
      const len = Math.min(end - stop, 1024 * 1024);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, end - len);
      end -= len;
      const all = Buffer.concat([buf, rest]);
      const first = end > 0 ? all.indexOf(10) : -1;
      if (end > 0 && first < 0) {
        rest = all;
        continue;
      }
      rest = all.subarray(0, first + 1);
      const lines = all.subarray(first + 1).toString("utf8").split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i]!.includes('"cwd":')) continue;
        try {
          const cwd = (JSON.parse(lines[i]!) as { cwd?: unknown }).cwd;
          if (typeof cwd === "string" && isProjectOf(folder, cwd) && statSync(cwd).isDirectory()) return cwd;
        } catch {
          /* a partial line, or a folder that is gone */
        }
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** The last complete record of a jsonl (reads at most the last 64 KB). */
export function lastRecord(path: string): Record<string, unknown> | null {
  let fd: number | null = null;
  try {
    const size = statSync(path).size;
    const len = Math.min(size, 64 * 1024);
    fd = openSync(path, "r");
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString("utf8").split("\n").filter((l) => l.trim());
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        return JSON.parse(lines[i]!) as Record<string, unknown>;
      } catch {
        /* a partial line */
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Does this record end a turn (an assistant `end_turn`, or a system turn-duration record)? */
export function isTurnEnd(r: Record<string, unknown> | null): boolean {
  if (!r) return true;
  if (r.type === "system" && (r.subtype === "turn_duration" || "durationMs" in r)) return true;
  const m = r.message as { stop_reason?: unknown } | undefined;
  return r.type === "assistant" && m?.stop_reason === "end_turn";
}

/** Heuristic for a CLI without a sessions folder (§7.3 fallback). `fenceSize` = the size at Melon's last fence. */
export function claudeHeuristic(path: string, fenceSize?: number, now = Date.now()): ClaudeHolder | null {
  if (!existsSync(path)) return null;
  const st = statSync(path);
  if (fenceSize !== undefined && st.size === fenceSize) return null; // nothing written since Melon's own turn
  if (now - st.mtimeMs > 30_000) return null;
  if (isTurnEnd(lastRecord(path))) return null;
  return { holder: { label: "Claude Code", since: st.mtimeMs, busySince: st.mtimeMs, confidence: "heuristic" }, busy: true };
}
