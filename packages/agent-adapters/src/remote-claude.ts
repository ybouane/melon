/**
 * Remote Claude adapter — the SAME Agent SDK session as the local ClaudeAdapter, with the Claude Code process spawned
 * ON the host over SSH (`spawnClaudeCodeProcess`). The SDK's stream-json control protocol rides the ssh pipe, so
 * approvals, questions, interrupt, live model/permission switching, partial-message streaming and `--resume` all work
 * exactly as they do locally. `claude` must be on the host's login-shell PATH.
 */
import { spawn } from "node:child_process";
import { ClaudeAdapter, type RemoteSpawn } from "./claude.js";
import { keyOnlyAuth, remoteExitReason, sshLaunch, type SshAuth } from "./remote-ssh.js";

export class RemoteClaudeAdapter extends ClaudeAdapter {
  private lastExit: number | null = null;

  constructor(
    private readonly host: string,
    private readonly remotePath: string,
    private readonly auth: SshAuth = keyOnlyAuth,
  ) {
    super();
  }

  protected override remote(): RemoteSpawn {
    return {
      host: this.host,
      path: this.remotePath,
      explain: (code) => remoteExitReason(this.host, this.remotePath, "claude", code),
      exitCode: () => this.lastExit,
      spawn: (o, onStderr) => {
        const { sshArgs, preamble } = sshLaunch(this.host, this.remotePath, "claude", o.args, o.env, this.auth);
        const child = spawn("ssh", sshArgs, {
          cwd: process.env.HOME ?? ".",
          env: this.auth.env(),
          stdio: ["pipe", "pipe", "pipe"],
          signal: o.signal,
        });
        this.lastExit = null;
        child.on("exit", (code) => (this.lastExit = code));
        child.on("error", () => {}); // surfaced through the SDK's own exit handling
        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (d: string) => {
          if (!/^Warning: Permanently added/.test(d)) onStderr(d);
        });
        child.stdin?.on("error", () => {});
        child.stdin?.write(preamble);
        return child;
      },
    };
  }
}
