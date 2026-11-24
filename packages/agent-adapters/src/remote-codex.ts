/**
 * Remote Codex adapter — the same `codex app-server` JSON-RPC session as the local CodexAdapter, with the app-server
 * started ON the host over SSH. Approvals, questions, steering and thread resume behave exactly as they do locally.
 */
import { execFile } from "node:child_process";
import type { AgentRequest } from "@melon/types";
import { CodexAdapter } from "./codex.js";
import { CodexRpcClient } from "./codexRpc.js";
import type { CodexLauncher } from "./codex/runtime.js";
import { SSH_OPTS, keyOnlyAuth, remoteCd, remoteExitReason, sshLaunch, type SshAuth } from "./remote-ssh.js";

/** Resolve a (possibly `~`-relative) folder on the host to the absolute path the app-server takes. */
function remoteRealpath(host: string, remotePath: string, auth: SshAuth): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = [...SSH_OPTS, ...auth.args(), host, `${remoteCd(remotePath)} && pwd -P`];
    execFile("ssh", args, { timeout: 20_000, env: auth.env() }, (err, out) => {
      const dir = String(out ?? "").trim().split("\n").pop() ?? "";
      if (err || !dir.startsWith("/")) reject(new Error(`The folder ${remotePath} isn't reachable on ${host}.`));
      else resolve(dir);
    });
  });
}

/** `codex app-server` started on a plain-SSH host, for the native CodexRuntime (WP3). */
export function sshCodexLauncher(host: string, remotePath: string, auth: SshAuth = keyOnlyAuth): CodexLauncher {
  return {
    where: `on ${host}`,
    local: false,
    resolveCwd: () => remoteRealpath(host, remotePath, auth),
    spawn: async (cwd, env) => {
      const { sshArgs, preamble } = sshLaunch(host, cwd, "codex", ["app-server"], env ?? {}, auth);
      return new CodexRpcClient("ssh", { args: sshArgs, preamble, cwd: process.env.HOME ?? ".", env: auth.env() });
    },
    exitReason: (code) => remoteExitReason(host, remotePath, "codex", code),
  };
}

export class RemoteCodexAdapter extends CodexAdapter {
  constructor(
    private readonly host: string,
    private readonly remotePath: string,
    private readonly auth: SshAuth = keyOnlyAuth,
  ) {
    super();
  }

  protected override local(): boolean {
    return false;
  }

  protected override where(): string {
    return `on ${this.host}`;
  }

  protected override exitReason(code: number | null): string | null {
    return remoteExitReason(this.host, this.remotePath, "codex", code);
  }

  /** The app-server takes an absolute cwd: ask the host what the (possibly `~`-relative) path resolves to. */
  protected override resolveCwd(_req: AgentRequest): Promise<string> {
    return remoteRealpath(this.host, this.remotePath, this.auth);
  }

  protected override async spawnClient(req: AgentRequest): Promise<CodexRpcClient> {
    const env = (req.extra?.env as Record<string, string> | undefined) ?? {};
    const { sshArgs, preamble } = sshLaunch(this.host, req.cwd, "codex", ["app-server"], env, this.auth);
    return new CodexRpcClient("ssh", { args: sshArgs, preamble, cwd: process.env.HOME ?? ".", env: this.auth.env() });
  }
}
