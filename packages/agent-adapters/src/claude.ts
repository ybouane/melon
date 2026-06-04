/**
 * Claude adapter — Claude Code CLI in headless stream-json mode (PLAN.md §7.1).
 * `claude -p "<prompt>" --output-format stream-json --verbose`. Richest today: streaming,
 * tools, MCP, permissions, subagents. (Flags/format should be re-verified at build time —
 * PLAN.md §7.4 / "Open items".)
 */
import type { AdapterCaps, AdapterId, AgentEvent, AgentRequest } from "@commander/types";
import { BaseCliAdapter, type CommandSpec } from "./base.js";

interface ClaudeContentBlock {
  type: string;
  text?: string;
  name?: string;
  input?: unknown;
  id?: string;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

interface ClaudeStreamLine {
  type: string;
  subtype?: string;
  session_id?: string;
  message?: { role: string; content: ClaudeContentBlock[] };
  total_cost_usd?: number;
  usage?: { input_tokens?: number; output_tokens?: number };
}

export class ClaudeAdapter extends BaseCliAdapter {
  readonly id: AdapterId = "claude";

  override capabilities(): AdapterCaps {
    return { mcp: true, subagents: true, streaming: true, permissions: true, resume: true };
  }

  protected command(req: AgentRequest): CommandSpec {
    const args = ["-p", req.prompt, "--output-format", "stream-json", "--verbose"];
    if (req.model) args.push("--model", req.model);
    if (req.resumeSessionId) args.push("--resume", req.resumeSessionId);
    return { bin: "claude", args };
  }

  protected parseLine(line: string): AgentEvent[] {
    const obj = JSON.parse(line) as ClaudeStreamLine;
    const out: AgentEvent[] = [];

    if (obj.session_id) out.push({ t: "session", sessionId: obj.session_id });

    switch (obj.type) {
      case "assistant": {
        for (const block of obj.message?.content ?? []) {
          if (block.type === "text" && block.text) {
            out.push({ t: "message", role: "assistant", text: block.text });
          } else if (block.type === "tool_use") {
            out.push({ t: "tool_call", tool: block.name ?? "tool", args: block.input, id: block.id ?? "" });
          }
        }
        out.push({ t: "status", state: "running" });
        break;
      }
      case "user": {
        for (const block of obj.message?.content ?? []) {
          if (block.type === "tool_result") {
            out.push({
              t: "tool_result",
              id: block.tool_use_id ?? "",
              result: block.content,
              isError: block.is_error,
            });
          }
        }
        break;
      }
      case "result": {
        out.push({
          t: "usage",
          inputTokens: obj.usage?.input_tokens ?? 0,
          outputTokens: obj.usage?.output_tokens ?? 0,
          costUsd: obj.total_cost_usd,
        });
        out.push({ t: "status", state: obj.subtype === "success" ? "done" : "error" });
        break;
      }
      case "system": {
        if (obj.subtype !== "init") out.push({ t: "message", role: "system", text: line });
        break;
      }
      default:
        break;
    }
    return out;
  }
}
