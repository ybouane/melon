/**
 * Launching a provider CLI ON an SSH host for a plain-SSH Space. The adapters keep their full protocol (the Agent SDK's
 * stream-json control channel, Codex's app-server JSON-RPC); only the process is remote.
 *
 * Secrets never touch argv (a remote `ps` would show them): the env to add is sent as the FIRST stdin line (base64 of
 * `export K='v'` lines), read and eval'd by the remote login shell before it execs the CLI.
 */
export function shQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/** `cd` into a remote path, letting the remote shell expand a leading `~` (a quoted `~` is never expanded). */
export function remoteCd(path: string): string {
  if (!path || path === "~") return "cd ~";
  if (path.startsWith("~/")) return `cd ~/${shQuote(path.slice(2))}`;
  return `cd ${shQuote(path)}`;
}

// Env the remote side keeps from its own login shell, even when this process has a different value.
const KEEP_REMOTE =
  /^(PATH|HOME|SHELL|USER|LOGNAME|TMPDIR|PWD|OLDPWD|SHLVL|TERM|LANG|LC_[A-Z]+|SSH_[A-Z_]+|DISPLAY|XPC_[A-Z_]+|__CF[A-Z_]+|DYLD_[A-Z_]+|LD_[A-Z_]+|NODE_OPTIONS|_)$/;

/** Exit codes the remote launcher uses so a failure can be explained precisely. */
export const REMOTE_EXIT = { noEnv: 97, noDir: 96, noBin: 127, ssh: 255 } as const;

export function remoteExitReason(host: string, path: string, bin: string, code: number | null): string | null {
  if (code === REMOTE_EXIT.ssh) return `Lost the SSH connection to ${host}.`;
  if (code === REMOTE_EXIT.noDir) return `The folder ${path} doesn't exist on ${host}.`;
  if (code === REMOTE_EXIT.noBin) return `\`${bin}\` isn't on the login PATH on ${host}. Install it there and sign in.`;
  if (code === REMOTE_EXIT.noEnv) return `Couldn't start the agent on ${host}.`;
  return null;
}

/** How ssh signs in to the host: the BatchMode/prompt options and the process environment (the Core supplies an
 *  askpass helper and the in-memory password when the host was signed in with one). */
export interface SshAuth {
  args(): string[];
  env(): NodeJS.ProcessEnv;
}
export const keyOnlyAuth: SshAuth = { args: () => ["-o", "BatchMode=yes"], env: () => process.env };

export const SSH_OPTS = [
  "-T",
  "-o", "ConnectTimeout=12",
  "-o", "TCPKeepAlive=yes",
  // Survive brief blips / laptop sleep (~2 min) before declaring the connection dead.
  "-o", "ServerAliveInterval=20",
  "-o", "ServerAliveCountMax=6",
];

/** The ssh argv + the stdin preamble that start `bin args…` in `path` on `host`, with `env`'s additions exported. */
export function sshLaunch(
  host: string,
  path: string,
  bin: string,
  args: string[],
  env: Record<string, string | undefined> = {},
  auth: SshAuth = keyOnlyAuth,
): { sshArgs: string[]; preamble: string } {
  // Forward only what was added on top of this process's own env (stored secrets, SDK markers).
  const lines: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (v == null || v === process.env[k] || KEEP_REMOTE.test(k) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue;
    lines.push(`export ${k}=${shQuote(v)}`);
  }
  const script =
    `IFS= read -r __m || exit ${REMOTE_EXIT.noEnv}; eval "$(printf %s "$__m" | base64 -d)"; unset __m; ` +
    `${remoteCd(path)} 2>/dev/null || exit ${REMOTE_EXIT.noDir}; ` +
    `command -v ${bin} >/dev/null 2>&1 || exit ${REMOTE_EXIT.noBin}; ` +
    `exec ${bin} ${args.map(shQuote).join(" ")}`;
  return {
    sshArgs: [...SSH_OPTS, ...auth.args(), host, `bash -lc ${shQuote(script)}`],
    preamble: Buffer.from(lines.join("\n"), "utf8").toString("base64") + "\n",
  };
}
