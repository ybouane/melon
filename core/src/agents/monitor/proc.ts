/**
 * Process facts for holder detection (docs/AGENT-SESSIONS.md §7.3): one `ps` per check gives liveness, start times
 * (to tell a reused pid from the original) and ancestry (to label "Terminal", "VS Code", "Codex app"…).
 */
import { execFile } from "node:child_process";
import { readdirSync, readlinkSync } from "node:fs";
import { basename, win32 } from "node:path";

export interface ProcInfo {
  pid: number;
  ppid: number;
  /** `ps -o lstart=` in UTC (`TZ=UTC`), e.g. "Mon Nov 23 21:47:33 2026" — Claude Code's `procStart` format. */
  lstart: string;
  comm: string;
  /** Windows: the start time as Claude Code may write it (.NET local-time ticks, or a UTC FILETIME), both in 100 ns. */
  starts?: string[];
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

/**
 * Fixed text: nothing is put into it. Melon on Windows runs as chrome.exe, so one from a Melon folder is named Melon.
 */
const WINDOWS_LIST = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
  "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name,ExecutablePath | ForEach-Object {",
  "  $name = $_.Name; if ($name -eq 'chrome.exe' -and $_.ExecutablePath -like '*\\Melon*\\chrome.exe') { $name = 'Melon.exe' }",
  "  $t = $_.CreationDate; $ticks = 0; $ft = 0; if ($t) { $ticks = $t.Ticks; $ft = $t.ToFileTimeUtc() }",
  "  [string]::Join([char]9, @($_.ProcessId, $_.ParentProcessId, $ticks, $ft, $name)) }",
].join("\n");

/** Windows PowerShell, by its full path: a bare name would be looked up in the working folder. */
export const powershellPath = (env: NodeJS.ProcessEnv = process.env): string =>
  win32.join(env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

export const powershellArgs = (script: string): string[] => ["-NoProfile", "-NonInteractive", "-Command", script];

/** Every process (pid, ppid, start time, command). */
export async function listProcesses(exec: Exec = realExec, platform: NodeJS.Platform = process.platform): Promise<ProcTable> {
  if (platform === "win32") return parseWindowsList((await exec(powershellPath(), powershellArgs(WINDOWS_LIST))).stdout);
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

/** `pid ppid ticks filetime name`, tab separated. */
export function parseWindowsList(out: string): ProcTable {
  const table: ProcTable = new Map();
  for (const line of out.split("\n")) {
    const m = /^\uFEFF?(\d+)\t(\d+)\t(\d+)\t(\d+)\t(.*?)\r?$/.exec(line);
    if (!m) continue;
    table.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), lstart: m[3]!, comm: m[5]!.trim(), starts: [m[3]!, m[4]!] });
  }
  return table;
}

/** Is `p` the process that started at `procStart`, as Claude Code recorded it (not a later one with the same pid)? */
export function startedAs(p: ProcInfo, procStart: string): boolean {
  if (!p.starts) return normStart(procStart) === p.lstart;
  if (!/^\d+$/.test(procStart.trim())) return false;
  const want = BigInt(procStart.trim());
  // Windows reports the creation time to the microsecond, the process itself may to 100 ns: within a second.
  return p.starts.some((s) => {
    const d = BigInt(s) - want;
    return s !== "0" && d < 10_000_000n && d > -10_000_000n;
  });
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
  [/^WindowsTerminal$/i, "Terminal"],
];

/** The app a process runs under ("Terminal", "VS Code", …), walking up its parents. */
export function appOf(pid: number, table: ProcTable, corePid = process.pid): string | undefined {
  let cur = table.get(pid);
  for (let depth = 0; cur && depth < 12; depth++) {
    if (cur.pid === corePid) return "Melon terminal";
    const name = basename(cur.comm).replace(/\.exe$/i, "");
    for (const [re, label] of APPS) if (re.test(name)) return label;
    if (cur.ppid <= 1) break;
    const parent = table.get(cur.ppid);
    // Windows keeps a dead parent's pid, which a newer, unrelated process may have now.
    if (parent?.starts && cur.starts && BigInt(parent.starts[1]!) > BigInt(cur.starts[1]!)) break;
    cur = parent;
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

/**
 * Windows: the processes that have each file open, asked of the Restart Manager (which only reports; nothing is closed
 * or stopped). The paths go in through the environment, never into the script.
 */
const WINDOWS_HOLDERS = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
  "Add-Type -TypeDefinition @'",
  "using System; using System.Runtime.InteropServices; using System.Text;",
  "public static class MelonRm {",
  "  [StructLayout(LayoutKind.Sequential)] struct Id { public int Pid; public System.Runtime.InteropServices.ComTypes.FILETIME Start; }",
  "  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct Info { public Id Process;",
  "    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string App; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string Service;",
  "    public int Type; public uint Status; public uint Session; [MarshalAs(UnmanagedType.Bool)] public bool Restartable; }",
  "  [DllImport(\"rstrtmgr.dll\", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint h, int flags, StringBuilder key);",
  "  [DllImport(\"rstrtmgr.dll\", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint h, uint n, string[] files, uint a, Id[] apps, uint s, string[] services);",
  "  [DllImport(\"rstrtmgr.dll\")] static extern int RmGetList(uint h, out uint needed, ref uint count, [In, Out] Info[] info, ref uint reasons);",
  "  [DllImport(\"rstrtmgr.dll\")] static extern int RmEndSession(uint h);",
  "  public static int[] Holders(string file) {",
  "    uint h; if (RmStartSession(out h, 0, new StringBuilder(64)) != 0) return new int[0];",
  "    try {",
  "      if (RmRegisterResources(h, 1, new string[] { file }, 0, null, 0, null) != 0) return new int[0];",
  "      uint needed, count = 16, reasons = 0; Info[] list = new Info[count];",
  "      if (RmGetList(h, out needed, ref count, list, ref reasons) != 0) return new int[0];",
  "      int[] pids = new int[count]; for (int i = 0; i < count; i++) pids[i] = list[i].Process.Pid; return pids;",
  "    } finally { RmEndSession(h); }",
  "  }",
  "}",
  "'@",
  "foreach ($file in ($env:MELON_HELD_FILES -split \"`n\")) { foreach ($id in [MelonRm]::Holders($file)) { [string]::Join([char]9, @($id, $file)) } }",
].join("\n");

export async function windowsHolders(paths: string[], exec: Exec = realExec): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>();
  const asked = new Set(paths.filter((p) => !/[\r\n]/.test(p)));
  if (!asked.size) return out;
  // In groups: one environment variable holds at most 32,767 characters, and lock files stay after they are released.
  const all = [...asked];
  for (let at = 0; at < all.length; at += 100) {
    const r = await exec(powershellPath(), powershellArgs(WINDOWS_HOLDERS), { ...process.env, MELON_HELD_FILES: all.slice(at, at + 100).join("\n") });
    for (const line of r.stdout.split("\n")) {
      const m = /^\uFEFF?(\d+)\t(.*?)\r?$/.exec(line);
      if (!m || !asked.has(m[2]!)) continue;
      out.set(m[2]!, [...(out.get(m[2]!) ?? []), Number(m[1])]);
    }
  }
  return out;
}
