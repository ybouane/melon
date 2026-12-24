/**
 * Base class factoring out the AgentAdapter plumbing shared by the CLI-backed adapters
 *. Subclasses implement `command()` and `parseLine()`.
 */
import type { AdapterCaps, AdapterId, AgentAdapter, AgentEvent, AgentRequest, PermissionDecision } from "@melon/types";
import { isAbsolute, resolve } from "node:path";
import { AsyncQueue, envPath, findWindowsProgram, spawnLines, which, withCliPath, type SpawnedProc } from "./util.js";

export interface CommandSpec {
  bin: string;
  args: string[];
  /** Optional stdin to write once after spawn (e.g. the prompt as JSON). */
  stdin?: string;
  env?: NodeJS.ProcessEnv;
}

export abstract class BaseCliAdapter implements AgentAdapter {
  abstract readonly id: AdapterId;
  protected proc: SpawnedProc | null = null;
  protected queue: AsyncQueue<AgentEvent> | null = null;

  /** Build the command/args for a request. Subclass-specific. */
  protected abstract command(req: AgentRequest): CommandSpec;

  /** Parse one stdout line into zero or more normalized events. */
  protected abstract parseLine(line: string): AgentEvent[];

  /** Default capabilities; subclasses override. */
  capabilities(): AdapterCaps {
    return { mcp: true, subagents: false, streaming: true, permissions: false, resume: false };
  }

  /** Whether the underlying CLI is installed and runnable. */
  async available(): Promise<boolean> {
    return (await which(this.command({ cwd: ".", prompt: "" }).bin)) !== null;
  }

  start(req: AgentRequest): AsyncIterable<AgentEvent> {
    const queue = new AsyncQueue<AgentEvent>();
    this.queue = queue;
    const spec = this.command(req);

    queue.push({ t: "status", state: "thinking" });
    // Merge injected secrets (req.extra.env, from the Core's secret store) on top of the adapter's own
    // env — inheriting the Core's process.env when the adapter didn't set a full env.
    const extraEnv = req.extra?.env as Record<string, string> | undefined;
    const base = { ...(spec.env ?? process.env), ...(extraEnv ?? {}) };
    // A GUI-launched Core has a minimal PATH: add where these CLIs usually install (detection already looks there).
    const env = withCliPath(base);
    // Windows looks a bare name up in the working folder first, which here is somebody's project.
    const bin =
      process.platform === "win32" && !isAbsolute(spec.bin) && !/[\\/]/.test(spec.bin)
        ? (findWindowsProgram(spec.bin, envPath(env)) ?? resolve("/melon-missing", spec.bin))
        : spec.bin;
    this.proc = spawnLines(
      bin,
      spec.args,
      { cwd: req.cwd, env },
      {
        onStdout: (line) => {
          for (const ev of this.parseLineSafe(line)) queue.push(ev);
        },
        onStderr: (line) => {
          // Surface stderr as system messages; many tools log progress there.
          if (line.trim()) queue.push({ t: "message", role: "system", text: line });
        },
        onExit: (code) => {
          queue.push({ t: "status", state: code === 0 ? "done" : "error" });
          queue.close();
          this.proc = null;
        },
        onError: (err) => {
          queue.push({ t: "message", role: "system", text: `failed to start ${spec.bin}: ${err.message}` });
          queue.push({ t: "status", state: "error" });
          queue.close();
          this.proc = null;
        },
      },
    );
    if (spec.stdin) this.proc.write(spec.stdin);
    return queue;
  }

  respondToPermission(_id: string, _decision: PermissionDecision): void {
    // CLI adapters that support inline permissions override this. The integration-first
    // stance means most tools own their own permission prompts.
  }

  interrupt(): void {
    this.proc?.kill("SIGINT");
  }

  private parseLineSafe(line: string): AgentEvent[] {
    try {
      return this.parseLine(line);
    } catch {
      return [{ t: "message", role: "system", text: line }];
    }
  }
}
