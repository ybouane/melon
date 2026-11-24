/**
 * Process facts for holder detection (docs/AGENT-SESSIONS.md §7.3): one `ps` per check gives liveness, start times
 * (to tell a reused pid from the original) and ancestry (to label "Terminal", "VS Code", "Codex app"…).
 */
import { execFile } from "node:child_process";
import { readdirSync, readlinkSync } from "node:fs";
import { basename } from "node:path";

export interface ProcInfo {
  pid: number;
  ppid: number;
  /** `ps -o lstart=` in UTC (`TZ=UTC`), e.g. "Mon Nov 23 21:47:33 2026" — Claude Code's `procStart` format. */
  lstart: string;
  comm: string;
}

export type ProcTable = Map<number, ProcInfo>;

/** Runs a program and returns its stdout ("" on a non-zero exit with no output). Injectable for tests. */
export type Exec = (bin: string, args: string[], env?: NodeJS.ProcessEnv) => Promise<{ code: number; stdout: string }>;

export const realExec: Exec = (bin, args, env) =>
  new Promise((resolve) => {
    execFile(bin, args, { timeout: 10_000, maxBuffer: 16 * 1024 * 1024, env: env ?? process.env }, (err, stdout) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1) : 0;
      resolve({ code, stdout: String(stdout ?? "") });
    });
  });

/** Every process (pid, ppid, UTC start time, command). */
export async function listProcesses(exec: Exec = realExec): Promise<ProcTable> {
  const r = await exec("ps", ["-A", "-o", "pid=,ppid=,lstart=,comm="], { ...process.env, TZ: "UTC", LC_ALL: "C" });
  return parsePs(r.stdout);
}

export function parsePs(out: string): ProcTable {
  const table: ProcTable = new Map();
  for (const line of out.split("\n")) {
    // pid ppid Dow Mon DD HH:MM:SS YYYY comm…
    const m = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/.exec(line);
    if (!m) continue;
    table.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), lstart: normStart(m[3]!), comm: m[4]!.trim() });
  }
  return table;
}

export const normStart = (s: string): string => s.trim().replace(/\s+/g, " ");

/** A process is alive (EPERM: alive, someone else's). */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The apps that hold sessions, by a process name in the holder's ancestry. */
const APPS: Array<[RegExp, string]> = [
  [/^Melon( Helper.*)?$/i, "another Melon"],
  [/^(ChatGPT|Codex)$/, "Codex app"],
  [/^Claude( Helper.*)?$/, "Claude app"],
  [/^Code( Helper.*)?$|^Electron$|^code$/, "VS Code"],
  [/^Cursor( Helper.*)?$/i, "Cursor"],
  [/^Windsurf/i, "Windsurf"],
  [/^Zed$/i, "Zed"],
  [/^T3 ?Code/i, "T3 Code"],
  [/^iTerm2?$/i, "iTerm2"],
  [/^Terminal$/, "Terminal"],
  [/^Warp/i, "Warp"],
  [/^Ghostty$/i, "Ghostty"],
  [/^(kitty|alacritty|wezterm-gui|WezTerm)$/i, "Terminal"],
  [/^tmux/, "tmux"],
  [/^screen$/i, "screen"],
  [/^sshd/, "SSH session"],
];

/** The app a process runs under ("Terminal", "VS Code", …), walking up its parents. */
export function appOf(pid: number, table: ProcTable, corePid = process.pid): string | undefined {
  let cur = table.get(pid);
  for (let depth = 0; cur && depth < 12; depth++) {
    if (cur.pid === corePid) return "Melon terminal";
    const name = basename(cur.comm);
    for (const [re, label] of APPS) if (re.test(name)) return label;
    if (cur.ppid <= 1) break;
    cur = table.get(cur.ppid);
  }
  return undefined;
}

/** Linux: which processes have `paths` open, from /proc/<pid>/fd (no lsof needed). */
export function procFdHolders(paths: string[]): Map<string, number[]> {
  const want = new Set(paths);
  const out = new Map<string, number[]>();
  let pids: string[] = [];
  try {
    pids = readdirSync("/proc").filter((d) => /^\d+$/.test(d));
  } catch {
    return out;
  }
  for (const pid of pids) {
    let fds: string[];
    try {
      fds = readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      let target: string;
      try {
        target = readlinkSync(`/proc/${pid}/fd/${fd}`);
      } catch {
        continue;
      }
      if (!want.has(target)) continue;
      const l = out.get(target) ?? [];
      if (!l.includes(Number(pid))) l.push(Number(pid));
      out.set(target, l);
    }
  }
  return out;
}

/** macOS (and Linux with lsof): `lsof -F pn -- <paths…>` → path → pids. Never takes the lock itself (§7.3). */
export async function lsofHolders(paths: string[], exec: Exec = realExec): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>();
  if (!paths.length) return out;
  const r = await exec("lsof", ["-F", "pn", "--", ...paths]);
  let pid = 0;
  for (const line of r.stdout.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid) {
      const name = line.slice(1);
      const l = out.get(name) ?? [];
      if (!l.includes(pid)) l.push(pid);
      out.set(name, l);
    }
  }
  return out;
}
