/**
 * Remote Codex adapter — the same `codex app-server` JSON-RPC session as the local CodexAdapter, with the app-server
 * started ON the host over SSH. Approvals, questions, steering and thread resume behave exactly as they do locally.
 */
import { execFile } from "node:child_process";
import type { AgentRequest } from "@melon/types";
import { CodexAdapter } from "./codex.js";
import { CodexRpcClient } from "./codexRpc.js";
import { SSH_OPTS, keyOnlyAuth, remoteCd, remoteExitReason, sshLaunch, type SshAuth } from "./remote-ssh.js";

export class RemoteCodexAdapter extends CodexAdapter {
  constructor(
    private readonly host: string,
    private readonly remotePath: string,
    private readonly auth: SshAuth = keyOnlyAuth,
  ) {
    super();
  }

  protected override where(): string {
    return `on ${this.host}`;
  }

  protected override exitReason(code: number | null): string | null {
    return remoteExitReason(this.host, this.remotePath, "codex", code);
  }

  /** The app-server takes an absolute cwd: ask the host what the (possibly `~`-relative) path resolves to. */
  protected override resolveCwd(_req: AgentRequest): Promise<string> {
    return new Promise((resolve, reject) => {
      const args = [...SSH_OPTS, ...this.auth.args(), this.host, `${remoteCd(this.remotePath)} && pwd -P`];
      execFile("ssh", args, { timeout: 20_000, env: this.auth.env() }, (err, out) => {
        const dir = String(out ?? "").trim().split("\n").pop() ?? "";
        if (err || !dir.startsWith("/")) reject(new Error(`The folder ${this.remotePath} isn't reachable on ${this.host}.`));
        else resolve(dir);
      });
    });
  }

  protected override async spawnClient(req: AgentRequest): Promise<CodexRpcClient> {
    const env = (req.extra?.env as Record<string, string> | undefined) ?? {};
    const { sshArgs, preamble } = sshLaunch(this.host, req.cwd, "codex", ["app-server"], env, this.auth);
    return new CodexRpcClient("ssh", { args: sshArgs, preamble, cwd: process.env.HOME ?? ".", env: this.auth.env() });
  }
}
