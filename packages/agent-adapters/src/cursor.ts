/**
 * Cursor adapter — cursor-agent CLI in headless stream-json mode (PLAN.md §7.1):
 * `cursor-agent --print --output-format stream-json --model <m> "<prompt>"`. NDJSON events:
 * system/init · assistant · tool_call(started|completed) · result.
 */
import type { AdapterCaps, AdapterId, AgentEvent, AgentRequest } from "@commander/types";
import { BaseCliAdapter, type CommandSpec } from "./base.js";

interface CursorContentBlock {
  type?: string;
  text?: string;
}
interface CursorLine {
  type?: string;
  subtype?: string;
  session_id?: string;
  model?: string;
  message?: { role?: string; content?: CursorContentBlock[] };
  call_id?: string;
  tool_call?: Record<string, { args?: unknown; result?: unknown }>;
  result?: string;
  is_error?: boolean;
}

export class CursorAdapter extends BaseCliAdapter {
  readonly id: AdapterId = "cursor";

  override capabilities(): AdapterCaps {
    return { mcp: false, subagents: false, streaming: true, permissions: false, resume: true };
  }

  protected command(req: AgentRequest): CommandSpec {
    const args = ["--print", "--output-format", "stream-json"];
    if (req.model) args.push("--model", req.model);
    if (req.resumeSessionId) args.push("--resume", req.resumeSessionId);
    args.push(req.prompt);
    return { bin: "cursor-agent", args };
  }

  protected parseLine(line: string): AgentEvent[] {
    const obj = JSON.parse(line) as CursorLine;
    const out: AgentEvent[] = [];
    if (obj.session_id && obj.type === "system") out.push({ t: "session", sessionId: obj.session_id });

    switch (obj.type) {
      case "assistant":
        for (const b of obj.message?.content ?? []) {
          if ((b.type ?? "text") === "text" && b.text) out.push({ t: "message", role: "assistant", text: b.text });
        }
        out.push({ t: "status", state: "running" });
        break;
      case "tool_call": {
        const tc = obj.tool_call ?? {};
        const key = Object.keys(tc)[0];
        const tool = key ? key.replace(/ToolCall$/, "") : "tool";
        if (obj.subtype === "completed") {
          out.push({ t: "tool_result", id: obj.call_id ?? "", result: key ? tc[key]?.result : undefined });
        } else {
          out.push({ t: "tool_call", tool, args: key ? tc[key]?.args : undefined, id: obj.call_id ?? "" });
        }
        break;
      }
      case "result":
        out.push({ t: "status", state: obj.is_error ? "error" : "done" });
        break;
      default:
        break;
    }
    return out;
  }
}
