/**
 * Remote filesystem over SSH — backs the Files + Editor tools for REMOTE (ssh) spaces, so you can
 * browse/open/save files on the host (VS Code Remote-SSH / Codex model). Each op is a one-shot ssh
 * command run in the remote login context; OpenSSH handles auth from ~/.ssh/config. The root path is
 * inserted raw so a leading `~` expands in the remote shell; relative paths are shell-quoted.
 */
import { spawn } from "node:child_process";
import { posix } from "node:path";
import { RpcError } from "@melon/rpc-protocol";
import type { FsEntry } from "@melon/types";
import { logWarn } from "../log.js";
import { baseArgs, classifySshError, isSafeSshHost, MAX_SSH_ERRORS, MAX_SSH_OUTPUT, sshBin } from "../remote/ssh.js";
import { sshEnv, withSshPasswordThrowing } from "../remote/sshAuth.js";
import { withRetry } from "../retry.js";

export interface SshOpOptions {
  /** Safe to repeat (reads, `mkdir -p`, overwrite-writes). Only idempotent ops are retried. */
  idempotent?: boolean;
  /** Per-attempt wall-clock limit (default 60s). */
  timeoutMs?: number;
  /** Max attempts for idempotent ops (default 3). */
  attempts?: number;
  /** Test hook. */
  sleep?: (ms: number) => Promise<void>;
}

/** Transient = the ssh transport failed (exit 255 / network) or the attempt timed out. Never a remote command failure. */
export function isTransientSshError(e: unknown): boolean {
  if (!(e instanceof RpcError)) return false;
  if (e.code === "deadline_exceeded") return true;
  return e.code === "unavailable" && (e.details?.kind === "ssh-network" || e.details?.kind === "ssh");
}

/** One ssh attempt: connect timeout, hard per-op timeout, typed errors (RpcError). */
function sshOnce(host: string, command: string, input: string | undefined, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!isSafeSshHost(host)) return reject(new RpcError("invalid_params", "invalid ssh host"));
    const p = spawn(sshBin(), [...baseArgs({}, host), host, command], { stdio: ["pipe", "pipe", "pipe"], env: sshEnv(host) });
    let out = "";
    let err = "";
    let settled = false;
    const done = (fn: () => void) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        fn();
      }
    };
    const timer = setTimeout(() => {
      p.kill("SIGKILL");
      done(() =>
        reject(
          new RpcError("deadline_exceeded", `ssh ${host}: timed out after ${Math.round(timeoutMs / 1000)}s`, {
            kind: "ssh-timeout",
          }),
        ),
      );
    }, timeoutMs);
    p.stdout.setEncoding("utf8");
    p.stderr.setEncoding("utf8");
    p.stdout.on("data", (d) => {
      if (out.length + d.length > MAX_SSH_OUTPUT) {
        p.kill("SIGKILL");
        return done(() => reject(new RpcError("internal", `ssh ${host}: the answer is too big`, { kind: "remote-command" })));
      }
      out += d;
    });
    p.stderr.on("data", (d) => (err = (err + d).slice(-MAX_SSH_ERRORS)));
    p.stdin.on("error", () => {
      /* EPIPE when ssh dies early; the exit handler reports the real cause */
    });
    p.on("error", (e) =>
      done(() => reject(new RpcError("unavailable", `cannot run ssh: ${e.message}`, { kind: "ssh-spawn" }))),
    );
    p.on("exit", (code) =>
      done(() => {
        if (code === 0) return resolve(out);
        // ssh itself exits 255 on transport/auth failures; any other code is the remote command's own failure.
        if (code === 255) return reject(classifySshError(err, host));
        reject(new RpcError("internal", err.trim() || `ssh exit ${code}`, { kind: "remote-command", exitCode: code }));
      }),
    );
    p.stdin.end(input);
  });
}

export async function sshExec(host: string, command: string, input?: string, o: SshOpOptions = {}): Promise<string> {
  const timeoutMs = o.timeoutMs ?? 60_000;
  // A refused sign-in never ran the command, so even a non-idempotent op is safe to run again after a password prompt.
  const once = () => withSshPasswordThrowing(host, () => sshOnce(host, command, input, timeoutMs));
  if (!o.idempotent) return once();
  return withRetry(once, {
    attempts: o.attempts ?? 3,
    isRetryable: isTransientSshError,
    sleep: o.sleep,
    onRetry: (e, n, d) => logWarn("ssh", `retry ${n} for ${host} in ${d}ms`, e),
  });
}

const q = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;

/** Quote a remote root for `cd`, keeping a leading `~` / `~/` expandable by the remote shell (never injectable). */
export function rootArg(root: string): string {
  if (root === "~" || root === "") return "~";
  if (root.startsWith("~/")) return root.length === 2 ? "~" : `~/${q(root.slice(2))}`;
  return q(root);
}

export async function remoteTree(host: string, root: string, dir: string): Promise<FsEntry[]> {
  const d = dir || ".";
  const out = await sshExec(host, `cd ${rootArg(root)} && ls -Ap -- ${q(d)} 2>/dev/null`, undefined, {
    idempotent: true,
  });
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
  sshExec(host, `cd ${rootArg(root)} && cat -- ${q(path)}`, undefined, { idempotent: true });

/// Metadata for one remote path. GNU and BSD `stat` differ, so try both; every line after the kind is best effort.
export async function remoteStat(
  host: string,
  root: string,
  path: string,
): Promise<{ exists: boolean; kind?: "file" | "dir"; size?: number; mtime?: number; writable?: boolean }> {
  const p = q(path);
  const out = await sshExec(
    host,
    `cd ${rootArg(root)} && if [ -e ${p} ]; then ` +
      `if [ -d ${p} ]; then echo dir; else echo file; fi; ` +
      `if [ -w ${p} ]; then echo w; else echo r; fi; ` +
      `if [ -d ${p} ]; then echo; else wc -c < ${p} 2>/dev/null || echo; fi; ` +
      `stat -c %Y -- ${p} 2>/dev/null || stat -f %m -- ${p} 2>/dev/null || echo; ` +
      `else echo missing; fi`,
    undefined,
    { idempotent: true },
  );
  return parseRemoteStat(out);
}

export function parseRemoteStat(out: string): {
  exists: boolean;
  kind?: "file" | "dir";
  size?: number;
  mtime?: number;
  writable?: boolean;
} {
  const [kind, access, size, mtime] = out.split("\n").map((l) => l.trim());
  if (kind !== "file" && kind !== "dir") return { exists: false };
  const num = (s: string | undefined) => (s && /^\d+$/.test(s) ? Number(s) : undefined);
  const seconds = num(mtime);
  return {
    exists: true,
    kind,
    writable: access === "w",
    size: num(size),
    mtime: seconds === undefined ? undefined : seconds * 1000,
  };
}

/** The command behind `remoteResolve`: prints the kind, the root, and where `path` leads (folder, then file name). */
export function remoteResolveCommand(root: string, path: string): string {
  return (
    `cd ${rootArg(root)} && r=$(pwd) && t=${rootArg(path || ".")} && ` +
    `if [ -d "$t" ]; then cd -- "$t" && printf 'dir\\n%s\\n%s\\n' "$r" "$(pwd)"; ` +
    `elif [ -e "$t" ]; then cd -- "$(dirname -- "$t")" && printf 'file\\n%s\\n%s\\n%s\\n' "$r" "$(pwd)" "$(basename -- "$t")"; fi`
  );
}

/** Name what `remoteResolveCommand` printed the way listings do: from the Space's folder, absolute outside it. */
export function parseRemoteResolve(out: string): { path: string; kind: "file" | "dir" } | null {
  const [kind, root, folder, file] = out.split("\n").map((l) => l.replace(/\r$/, ""));
  if ((kind !== "dir" && kind !== "file") || !root || !folder) return null;
  const abs = kind === "dir" ? folder : posix.join(folder, file!);
  const below = root === "/" ? "/" : `${root}/`;
  return { kind, path: abs === root ? "." : abs.startsWith(below) && root !== "/" ? abs.slice(below.length) : abs };
}

export const remoteResolve = async (
  host: string,
  root: string,
  path: string,
): Promise<{ path: string; kind: "file" | "dir" } | null> =>
  parseRemoteResolve(await sshExec(host, remoteResolveCommand(root, path), undefined, { idempotent: true }));

/// Read a (possibly binary) file as base64 — used to preview images/PDFs/media without corrupting bytes.
export const remoteReadBase64 = (host: string, root: string, path: string): Promise<string> =>
  sshExec(host, `cd ${rootArg(root)} && base64 < ${q(path)}`, undefined, { idempotent: true }).then((s) =>
    s.replace(/\s+/g, ""),
  );

/// Part of a (possibly binary) file as base64, plus the file's size: big files go to the phone in chunks (a whole-file
/// read can exceed a session message). `offset`/`length` are clamped by the caller.
export const remoteReadRange = (host: string, root: string, path: string, offset: number, length: number): Promise<{ dataBase64: string; size: number }> =>
  sshExec(
    host,
    `cd ${rootArg(root)} && wc -c < ${q(path)} | tr -d ' ' && tail -c +${offset + 1} -- ${q(path)} | head -c ${length} | base64`,
    undefined,
    { idempotent: true },
  ).then((s) => {
    const nl = s.indexOf("\n");
    const size = Number(s.slice(0, nl).trim());
    return { dataBase64: s.slice(nl + 1).replace(/\s+/g, ""), size: Number.isFinite(size) ? size : 0 };
  });

// Archive a remote folder (recursively) → base64 of a gzip'd tar. tar+gzip+base64 are universally present
// on Linux/macOS hosts (unlike `zip`). The archive is rooted at the folder's basename (we cd into its
// parent first), so extracting yields `<folder>/…` rather than the full remote path.
export const remoteArchiveBase64 = (host: string, root: string, path: string): Promise<string> =>
  sshExec(
    host,
    `cd ${rootArg(root)} && tar -czf - -C "$(dirname -- ${q(path)})" -- "$(basename -- ${q(path)})" | base64`,
    undefined,
    { idempotent: true, timeoutMs: 300_000 },
  ).then((s) => s.replace(/\s+/g, ""));

/** Archive `path` into a temp file on the host (a .tar.gz) and return that file's absolute path. */
export const remoteArchiveToFile = (host: string, root: string, paths: string | string[]): Promise<string> =>
  sshExec(
    host,
    // Each item from its own folder (`-C dir name` per item), so it keeps just its name in the archive.
    `cd ${rootArg(root)} && t=$(mktemp "\${TMPDIR:-/tmp}/melon-download-XXXXXX") && ` +
      `tar -czf "$t" ${(Array.isArray(paths) ? paths : [paths])
        .map((p) => `-C "$(cd ${rootArg(root)} && cd "$(dirname -- ${q(p)})" && pwd)" "$(basename -- ${q(p)})"`)
        .join(" ")} && printf %s "$t"`,
    undefined,
    { idempotent: true, timeoutMs: 600_000 },
  ).then((s) => s.trim());

/** Remove an archive made by `remoteArchiveToFile` (only those: the name is checked). */
export const remoteArchiveRemove = (host: string, file: string): Promise<unknown> =>
  /\/melon-download-[A-Za-z0-9]+$/.test(file) ? sshExec(host, `rm -f -- ${q(file)}`, undefined, { idempotent: true }) : Promise.resolve();

/** The exit status of a command that found something already there (`refuseExisting`). */
const EXISTS_EXIT = 17;

/** Shell: stop with `EXISTS_EXIT` when `path` is taken. */
const refuseExisting = (path: string): string =>
  `if [ -e ${q(path)} ] || [ -L ${q(path)} ]; then echo exists >&2; exit ${EXISTS_EXIT}; fi`;

/** That exit status, as the error every client knows. */
const orExists = (path: string) => (e: unknown): never => {
  if (e instanceof RpcError && e.details?.exitCode === EXISTS_EXIT)
    throw new RpcError("conflict", `“${posix.basename(path)}” already exists.`, { reason: "exists" });
  throw e;
};

/**
 * Shell: what `feed` reads from stdin (`bytes` long) as the whole content of `path`, through a temporary file renamed
 * over it, so a connection that drops mid-way leaves the file that was there. A symlink, a read-only file or a folder
 * that takes no new files is written in place.
 */
function replaceFile(path: string, feed: string, bytes: number): string {
  return [
    `f=${q(path)}`,
    `if [ -L "$f" ] || { [ -e "$f" ] && { [ ! -w "$f" ] || [ ! -f "$f" ]; }; } || [ ! -w "$(dirname -- "$f")" ]; then ${feed} > "$f"; exit; fi`,
    `t="$f.melon-tmp-$$"`,
    `{ [ ! -e "$f" ] || cp -p -- "$f" "$t"; } && ${feed} > "$t" && { [ "$(($(wc -c < "$t")))" -eq ${bytes} ] || { echo "the transfer was cut short" >&2; false; }; } && mv -f -- "$t" "$f" || { rm -f -- "$t"; exit 1; }`,
  ].join("\n");
}

/** `script` run by `sh` in `root`, whatever the account's own shell is. */
const inRoot = (root: string, script: string): string => `cd ${rootArg(root)} && sh -c ${q(script)}`;

/** `exclusive`: only a new file; one that is there already is refused. */
export const remoteWrite = (host: string, root: string, path: string, content: string, exclusive = false): Promise<unknown> => {
  const script = replaceFile(path, "cat", Buffer.byteLength(content, "utf8"));
  // Not retried when exclusive: a first try that got through would make the second one report the file as taken.
  return sshExec(host, inRoot(root, exclusive ? `${refuseExisting(path)}\n${script}` : script), content, {
    idempotent: !exclusive,
  }).catch(orExists(path));
};

export const remoteMkdir = (host: string, root: string, path: string): Promise<unknown> =>
  sshExec(host, `cd ${rootArg(root)} && mkdir -p -- ${q(path)}`, undefined, { idempotent: true });

/** Never over something else (`mv` would replace it). The same file under another spelling (a case-only rename) is fine. */
export const remoteRename = (host: string, root: string, from: string, to: string): Promise<unknown> =>
  sshExec(
    host,
    inRoot(
      root,
      `if { [ -e ${q(to)} ] || [ -L ${q(to)} ]; } && ! { [ ${q(from)} -ef ${q(to)} ] && [ ! -L ${q(to)} ]; }; then echo exists >&2; exit ${EXISTS_EXIT}; fi\nmv -- ${q(from)} ${q(to)}`,
    ),
  ).catch(orExists(to));

/** Removing or copying a big folder takes far longer than a read: the default minute cut it off. */
const TREE_TIMEOUT_MS = 30 * 60_000;

export const remoteDelete = (host: string, root: string, path: string): Promise<unknown> =>
  sshExec(host, `cd ${rootArg(root)} && rm -rf -- ${q(path)}`, undefined, { idempotent: true, timeoutMs: TREE_TIMEOUT_MS });

export const remoteMove = (host: string, root: string, from: string, to: string): Promise<unknown> =>
  sshExec(host, `cd ${rootArg(root)} && mkdir -p -- "$(dirname -- ${q(to)})" && mv -- ${q(from)} ${q(to)}`);

export const remoteCopy = (host: string, root: string, from: string, to: string): Promise<unknown> =>
  sshExec(
    host,
    inRoot(root, `${refuseExisting(to)}\nmkdir -p -- "$(dirname -- ${q(to)})" && cp -R -- ${q(from)} ${q(to)}`),
    undefined,
    { timeoutMs: TREE_TIMEOUT_MS },
  ).catch(orExists(to));

/// Upload bytes (base64) to a remote path — decode on the host so binary files survive.
export const remoteUpload = (host: string, root: string, path: string, base64: string, overwrite = true): Promise<unknown> => {
  const script = `mkdir -p -- "$(dirname -- ${q(path)})" || exit 1\n${replaceFile(path, "base64 -d", Buffer.from(base64, "base64").length)}`;
  return sshExec(host, inRoot(root, overwrite ? script : `${refuseExisting(path)}\n${script}`), base64, {
    idempotent: overwrite,
    timeoutMs: 300_000,
  }).catch(orExists(path));
};

/// One piece of a big upload: appended (or, at offset 0, started afresh) to `<path>.melon-part`, and moved into place
/// with the final piece. Not idempotent (a replayed append would double the piece), so it is never retried.
export const remoteUploadPart = (host: string, root: string, path: string, base64: string, first: boolean, final: boolean, overwrite = true): Promise<unknown> => {
  const script =
    `mkdir -p -- "$(dirname -- ${q(path)})" && base64 -d ${first ? ">" : ">>"} ${q(path + ".melon-part")}` +
    (final ? ` && mv -f -- ${q(path + ".melon-part")} ${q(path)}` : "");
  return sshExec(host, inRoot(root, !overwrite && (first || final) ? `${refuseExisting(path)}\n${script}` : script), base64, {
    idempotent: false,
    timeoutMs: 300_000,
  }).catch(orExists(path));
};

/// Run `git <args>` in the remote repo root over SSH and return stdout.
/// Args are shell-quoted; `root` is inserted raw so a leading `~` expands in the remote login shell —
/// the same convention the rest of remote-fs uses. `input` (if given) is piped to the command's stdin.
export const remoteGit = (host: string, root: string, args: string[], input?: string): Promise<string> =>
  sshExec(host, `cd ${rootArg(root)} && git ${args.map(q).join(" ")}`, input, { idempotent: isReadOnlyGit(args) });

const READ_ONLY_GIT = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "blame",
  "branch",
  "remote",
  "config",
  "cat-file",
  "describe",
  "ls-tree",
  "rev-list",
  "worktree",
]);
/// Retry only for plain read-only subcommands (branch/remote/config/worktree only when listing, i.e. no mutating verbs).
function isReadOnlyGit(args: string[]): boolean {
  // `-c <key=value>` and `-C <dir>` before the subcommand take the next word.
  let at = 0;
  while (args[at] === "-c" || args[at] === "-C") at += 2;
  const sub = args.slice(at).find((a) => !a.startsWith("-"));
  if (!sub || !READ_ONLY_GIT.has(sub)) return false;
  if (["branch", "remote", "config", "worktree"].includes(sub)) {
    const rest = args.slice(args.indexOf(sub) + 1);
    return (
      rest.length === 0 ||
      rest.every((a) =>
        ["list", "-l", "--list", "-a", "-r", "-v", "-vv", "--show-current", "--get", "--get-all", "show"].includes(a),
      )
    );
  }
  return true;
}

/// List all files under the remote root (relative paths) for Quick-Open search — rg if present, else find.
export async function remoteFiles(host: string, root: string): Promise<string[]> {
  const cmd =
    `cd ${rootArg(root)} && { command -v rg >/dev/null 2>&1 && rg --files 2>/dev/null || ` +
    `find . -type f -not -path '*/.git/*' -not -path '*/node_modules/*' 2>/dev/null | sed 's|^\\./||'; } | head -5000`;
  try {
    const out = await sshExec(host, cmd, undefined, { idempotent: true });
    return out
      .split("\n")
      .map((s) => s.replace(/\r$/, ""))
      .filter(Boolean);
  } catch (e) {
    logWarn("remote-fs", `file listing failed for ${host}`, e);
    return [];
  }
}
