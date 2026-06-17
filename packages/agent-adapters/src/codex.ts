/**
 * Codex adapter — GPT models via @openai/codex-sdk (PLAN.md §7.1). The SDK wraps the `codex`
 * CLI, exchanging JSONL events; runStreamed() yields structured items + turn usage. Used for
 * GPT-5 / o-series models.
 */
import type {
  AdapterCaps,
  AdapterId,
  AgentAdapter,
  AgentEvent,
  AgentRequest,
  PermissionDecision,
} from "@melon/types";
import { AsyncQueue } from "./util.js";

interface CodexItem {
  type?: string;
  text?: string;
  command?: string;
  aggregated_output?: string;
  output?: unknown;
  path?: string;
  changes?: unknown;
  message?: string;
  [k: string]: unknown;
}
interface CodexEvent {
  type?: string;
  item?: CodexItem;
  usage?: { input_tokens?: number; output_tokens?: number };
}

/** Map one codex-sdk streamed event to normalized AgentEvents. */
export function mapCodexEvent(event: CodexEvent): AgentEvent[] {
  const out: AgentEvent[] = [];
  if (event.type === "item.completed" && event.item) {
    const it = event.item;
    switch (it.type) {
      case "agent_message":
      case "assistant_message":
        if (it.text) out.push({ t: "message", role: "assistant", text: it.text });
        break;
      case "reasoning":
        if (it.text) out.push({ t: "message", role: "system", text: it.text });
        break;
      case "command_execution":
        out.push({ t: "tool_call", tool: "shell", args: { command: it.command }, id: "" });
        if (it.aggregated_output !== undefined) out.push({ t: "tool_result", id: "", result: it.aggregated_output });
        break;
      case "mcp_tool_call":
        out.push({ t: "tool_call", tool: String(it["server"] ?? "mcp"), args: it["arguments"], id: "" });
        if (it.output !== undefined) out.push({ t: "tool_result", id: "", result: it.output });
        break;
      case "file_change":
        out.push({ t: "file_changed", path: it.path ?? "(unknown)", kind: "modify" });
        break;
      case "error":
        out.push({ t: "message", role: "system", text: it.message ?? "error" });
        break;
      default:
        break;
    }
  } else if (event.type === "turn.completed") {
    out.push({
      t: "usage",
      inputTokens: event.usage?.input_tokens ?? 0,
      outputTokens: event.usage?.output_tokens ?? 0,
    });
  } else if (event.type === "turn.failed") {
    out.push({ t: "status", state: "error" });
  }
  return out;
}

export class CodexAdapter implements AgentAdapter {
  readonly id: AdapterId = "codex";
  private aborted = false;

  capabilities(): AdapterCaps {
    return { mcp: true, subagents: false, streaming: true, permissions: false, resume: true };
  }

  start(req: AgentRequest): AsyncIterable<AgentEvent> {
    const q = new AsyncQueue<AgentEvent>();
    void (async () => {
      try {
        const { Codex } = await import("@openai/codex-sdk");
        // Reasoning effort is a real Codex/GPT-5 knob — pass it through from the UI. Codex tops out at
        // "high", so the UI's "max" maps to "high".
        const rawEffort = typeof req.extra?.["effort"] === "string" ? (req.extra["effort"] as string) : undefined;
        const effort = rawEffort === "max" ? "high" : rawEffort;
        const config: Record<string, string> = {};
        if (req.model) config["model"] = req.model;
        if (effort) config["model_reasoning_effort"] = effort;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const codex = new Codex(Object.keys(config).length ? ({ config } as any) : {});
        const thread = codex.startThread({ workingDirectory: req.cwd, skipGitRepoCheck: true });
        q.push({ t: "status", state: "thinking" });
        q.push({ t: "status", state: "running" });
        const { events } = await thread.runStreamed(req.prompt);
        for await (const event of events) {
          if (this.aborted) break;
          for (const ev of mapCodexEvent(event as CodexEvent)) q.push(ev);
        }
        q.push({ t: "status", state: "done" });
      } catch (err) {
        q.push({ t: "message", role: "system", text: `codex failed: ${String(err)}` });
        q.push({ t: "status", state: "error" });
      } finally {
        q.close();
      }
    })();
    return q;
  }

  respondToPermission(_id: string, _d: PermissionDecision): void {}

  interrupt(): void {
    this.aborted = true;
  }
}
