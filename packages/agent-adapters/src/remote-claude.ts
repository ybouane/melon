/**
 * Remote Claude adapter — runs the agent ON a remote host over SSH (the Codex remote model). It pipes
 * the real `claude` CLI's stream-json protocol through `ssh`: SDKUserMessages in on stdin, SDKMessages
 * out on stdout. `claude` must be on the remote login shell's PATH (we launch via `bash -lc`); OpenSSH
 * handles auth from ~/.ssh/config. The same `mapClaudeMessage` normalizes the stream as the local SDK.
 *
 * Robustness: ServerAlive keepalives + ConnectTimeout surface a dropped/unreachable host promptly as a
 * clean error event instead of a silent hang; a non-zero ssh exit is reported as a system message.
 */
import { randomUUID } from "node:crypto";
import type { AdapterCaps, AdapterId, AgentAdapter, AgentEvent, AgentRequest, PermissionDecision } from "@melon/types";
import { mapClaudeMessage } from "./claude.js";
import { AsyncQueue, spawnLines, type SpawnedProc } from "./util.js";

function userTurn(text: string): string {
  return JSON.stringify({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null }) + "\n";
}
function shQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

export class RemoteClaudeAdapter implements AgentAdapter {
  readonly id: AdapterId = "claude";
  private proc: SpawnedProc | null = null;
  private out = new AsyncQueue<AgentEvent>();
  private started = false;

  capabilities(): AdapterCaps {
    return { mcp: true, subagents: true, streaming: true, permissions: false, resume: false };
  }

  start(req: AgentRequest): AsyncIterable<AgentEvent> {
    if (this.started) return this.out;
    this.started = true;
    const host = String(req.extra?.["ssh"] ?? "");
    const path = String(req.extra?.["remotePath"] ?? req.cwd ?? "~");
    if (!host) {
      this.out.push({ t: "message", role: "system", text: "Remote agent: no SSH host configured for this space." });
      this.out.push({ t: "status", state: "error" });
      this.out.close();
      return this.out;
    }
    // Interactive per-tool prompts aren't carried over the plain ssh pipe, so a remote session runs
    // non-interactively: "ask"/default → acceptEdits. Plan / Full pass through.
    const rawMode =
      typeof req.extra?.["permissionMode"] === "string" ? (req.extra["permissionMode"] as string) : "default";
    const mode = rawMode === "default" ? "acceptEdits" : rawMode;
    const model = req.model;

    // Inject stored secrets as env on the remote process for its lifetime only — never written to the
    // remote disk (PLAN.md §7.4). `env K=V … cmd` scopes them to this one command.
    const envMap = (req.extra?.env as Record<string, string> | undefined) ?? {};
    const envPrefix = Object.entries(envMap)
      .map(([k, v]) => `${k}=${shQuote(v)}`)
      .join(" ");
    const envClause = envPrefix ? `env ${envPrefix} ` : "";

    let remoteCmd = `cd ${shQuote(path)} && ${envClause}claude -p --input-format stream-json --output-format stream-json --verbose --permission-mode ${mode}`;
    if (model) remoteCmd += ` --model ${model}`;

    const sshArgs = [
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=12",
      "-o",
      "TCPKeepAlive=yes",
      // Keep the long-lived agent session alive through NAT/idle; tolerate ~2 min of unresponsiveness
      // (brief network blips / laptop sleep) before declaring the connection dead.
      "-o",
      "ServerAliveInterval=20",
      "-o",
      "ServerAliveCountMax=6",
      host,
      `bash -lc ${shQuote(remoteCmd)}`,
    ];

    this.out.push({ t: "status", state: "thinking" });
    this.out.push({ t: "message", role: "system", text: `Connecting to ${host} (running agent on the remote host)…` });

    this.proc = spawnLines(
      "ssh",
      sshArgs,
      { cwd: process.env.HOME ?? "." },
      {
        onStdout: (line) => {
          try {
            const msg = JSON.parse(line);
            for (const ev of mapClaudeMessage(msg)) this.out.push(ev);
          } catch {
            /* non-JSON banner line from the remote shell — ignore */
          }
        },
        onStderr: (line) => {
          const t = line.trim();
          if (t && !/^Warning: Permanently added/.test(t)) this.out.push({ t: "message", role: "system", text: t });
        },
        onExit: (code) => {
          if (code !== 0) {
            this.out.push({
              t: "message",
              role: "system",
              text:
                code == null
                  ? `Remote session to ${host} was interrupted.`
                  : `Remote session to ${host} ended (ssh exit ${code}). Check the host is reachable and \`claude\` is on its PATH.`,
            });
            this.out.push({ t: "status", state: "error" });
          } else {
            this.out.push({ t: "status", state: "done" });
          }
          this.out.close();
        },
        onError: (err) => {
          this.out.push({ t: "message", role: "system", text: `ssh failed: ${String(err)}` });
          this.out.push({ t: "status", state: "error" });
          this.out.close();
        },
      },
    );

    this.proc.write(userTurn(req.prompt)); // first turn
    return this.out;
  }

  send(text: string): void {
    this.proc?.write(userTurn(text));
  }

  // Live model / permission switching isn't supported over the remote pipe (set at session start).
  setModel(_model: string): void {}
  setPermissionMode(_mode: string): void {}
  respondToPermission(_id: string, _decision: PermissionDecision): void {}

  interrupt(): void {
    // STOP the current turn WITHOUT killing the session: send the stream-json interrupt control request
    // to the remote `claude` (what the SDK's interrupt() does). The old SIGINT killed ssh → disconnect.
    this.proc?.write(
      JSON.stringify({ type: "control_request", request_id: randomUUID(), request: { subtype: "interrupt" } }) + "\n",
    );
  }
}
