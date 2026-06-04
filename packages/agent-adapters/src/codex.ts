/**
 * Codex adapter — `codex exec --json "<prompt>"` (JSONL events) per PLAN.md §7.1.
 * Event names verified-loosely; map common shapes, fall back to system messages.
 */
import type { AdapterCaps, AdapterId, AgentEvent, AgentRequest } from "@commander/types";
import { BaseCliAdapter, type CommandSpec } from "./base.js";

interface CodexLine {
  type?: string;
  msg?: { type?: string; text?: string; [k: string]: unknown };
  text?: string;
  delta?: string;
  call_id?: string;
  name?: string;
  arguments?: unknown;
  output?: unknown;
  usage?: { input_tokens?: number; output_tokens?: number };
  session_id?: string;
}

export class CodexAdapter extends BaseCliAdapter {
  readonly id: AdapterId = "codex";

  override capabilities(): AdapterCaps {
    return { mcp: true, subagents: false, streaming: true, permissions: false, resume: true };
  }

  protected command(req: AgentRequest): CommandSpec {
    const args = ["exec", "--json", req.prompt];
    if (req.model) args.push("-m", req.model);
    return { bin: "codex", args };
  }

  protected parseLine(line: string): AgentEvent[] {
    const obj = JSON.parse(line) as CodexLine;
    const out: AgentEvent[] = [];
    const kind = obj.type ?? obj.msg?.type ?? "";

    if (obj.session_id) out.push({ t: "session", sessionId: obj.session_id });

    if (kind.includes("message") || kind.includes("agent_message")) {
      const text = obj.text ?? obj.delta ?? obj.msg?.text;
      if (text) out.push({ t: "message", role: "assistant", text });
    } else if (kind.includes("tool") && kind.includes("call")) {
      out.push({ t: "tool_call", tool: obj.name ?? "tool", args: obj.arguments, id: obj.call_id ?? "" });
    } else if (kind.includes("tool") && (kind.includes("output") || kind.includes("result"))) {
      out.push({ t: "tool_result", id: obj.call_id ?? "", result: obj.output });
    } else if (kind.includes("usage") || obj.usage) {
      out.push({
        t: "usage",
        inputTokens: obj.usage?.input_tokens ?? 0,
        outputTokens: obj.usage?.output_tokens ?? 0,
      });
    } else if (kind.includes("complete") || kind.includes("done")) {
      out.push({ t: "status", state: "done" });
    } else if (obj.text) {
      out.push({ t: "message", role: "assistant", text: obj.text });
    }
    return out;
  }
}
