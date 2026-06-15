/**
 * Remote filesystem over SSH — backs the Files + Editor tools for REMOTE (ssh) spaces, so you can
 * browse/open/save files on the host (VS Code Remote-SSH / Codex model). Each op is a one-shot ssh
 * command run in the remote login context; OpenSSH handles auth from ~/.ssh/config. The root path is
 * inserted raw so a leading `~` expands in the remote shell; relative paths are shell-quoted.
 */
import { spawn } from "node:child_process";
import { posix } from "node:path";
import type { FsEntry } from "@melon/types";

function sshExec(host: string, command: string, input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(
      "ssh",
      ["-o", "BatchMode=yes", "-o", "ConnectTimeout=12", "-o", "ServerAliveInterval=15", host, command],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let out = "";
    let err = "";
    p.stdout.setEncoding("utf8");
    p.stderr.setEncoding("utf8");
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("exit", (code) => (code === 0 ? resolve(out) : reject(new Error(err.trim() || `ssh exit ${code}`))));
    if (input != null) p.stdin.end(input);
    else p.stdin.end();
  });
}

const q = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;

export async function remoteTree(host: string, root: string, dir: string): Promise<FsEntry[]> {
  const d = dir || ".";
  const out = await sshExec(host, `cd ${root} && ls -Ap -- ${q(d)} 2>/dev/null`);
  const entries: FsEntry[] = [];
  for (const raw of out.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (!line) continue;
    const isDir = line.endsWith("/");
    const name = isDir ? line.slice(0, -1) : line;
    if (name === ".git" || name === ".DS_Store" || name === "." || name === "..") continue;
    entries.push({ path: d === "." ? name : posix.join(d, name), name, kind: isDir ? "dir" : "file" });
  }
  entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1));
  return entries;
}

export const remoteRead = (host: string, root: string, path: string): Promise<string> =>
  sshExec(host, `cd ${root} && cat -- ${q(path)}`);

export const remoteWrite = (host: string, root: string, path: string, content: string): Promise<unknown> =>
  sshExec(host, `cd ${root} && cat > ${q(path)}`, content);

export const remoteMkdir = (host: string, root: string, path: string): Promise<unknown> =>
  sshExec(host, `cd ${root} && mkdir -p -- ${q(path)}`);

export const remoteRename = (host: string, root: string, from: string, to: string): Promise<unknown> =>
  sshExec(host, `cd ${root} && mv -- ${q(from)} ${q(to)}`);

export const remoteDelete = (host: string, root: string, path: string): Promise<unknown> =>
  sshExec(host, `cd ${root} && rm -rf -- ${q(path)}`);
