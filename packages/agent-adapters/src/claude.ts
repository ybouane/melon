/**
 * Claude adapter — Claude Code harness via @ybouane/dash-p (PLAN.md §7.1). dash-p exposes a
 * `query()` matching the Claude Agent SDK shape and drives the real, authenticated `claude` CLI,
 * so we get streaming, tools, MCP, and subagents without reimplementing anything.
 */
import type {
  AdapterCaps,
  AdapterId,
  AgentAdapter,
  AgentEvent,
  AgentRequest,
  PermissionDecision,
} from "@commander/types";
import { AsyncQueue } from "./util.js";

interface AnthropicBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}
interface SdkMessage {
  type: string;
  subtype?: string;
  session_id?: string;
  result?: string;
  total_cost_usd?: number;
  usage?: { input_tokens?: number; output_tokens?: number };
  message?: { role?: string; content?: AnthropicBlock[] };
}

/** Map one Claude Agent SDK message to normalized AgentEvents. */
export function mapClaudeMessage(raw: unknown): AgentEvent[] {
  const msg = raw as SdkMessage;
  const out: AgentEvent[] = [];
  if (msg.session_id) out.push({ t: "session", sessionId: msg.session_id });

  switch (msg.type) {
    case "assistant":
      for (const b of msg.message?.content ?? []) {
        if (b.type === "text" && b.text) out.push({ t: "message", role: "assistant", text: b.text });
        else if (b.type === "tool_use") out.push({ t: "tool_call", tool: b.name ?? "tool", args: b.input, id: b.id ?? "" });
      }
      out.push({ t: "status", state: "running" });
      break;
    case "user":
      for (const b of msg.message?.content ?? []) {
        if (b.type === "tool_result") {
          out.push({ t: "tool_result", id: b.tool_use_id ?? "", result: b.content, isError: b.is_error });
        }
      }
      break;
    case "result":
      out.push({
        t: "usage",
        inputTokens: msg.usage?.input_tokens ?? 0,
        outputTokens: msg.usage?.output_tokens ?? 0,
        costUsd: msg.total_cost_usd,
      });
      out.push({ t: "status", state: msg.subtype === "success" ? "done" : "error" });
      break;
    default:
      break;
  }
  return out;
}

export class ClaudeAdapter implements AgentAdapter {
  readonly id: AdapterId = "claude";
  private aborted = false;

  capabilities(): AdapterCaps {
    return { mcp: true, subagents: true, streaming: true, permissions: true, resume: true };
  }

  start(req: AgentRequest): AsyncIterable<AgentEvent> {
    const q = new AsyncQueue<AgentEvent>();
    void (async () => {
      try {
        const { query } = await import("@ybouane/dash-p");
        q.push({ t: "status", state: "thinking" });
        const iter = query({
          prompt: req.prompt,
          options: {
            model: req.model,
            cwd: req.cwd,
            ...(req.resumeSessionId ? { resume: req.resumeSessionId } : {}),
            ...(typeof req.extra?.["permissionMode"] === "string"
              ? { permissionMode: req.extra["permissionMode"] as string }
              : {}),
          },
        });
        for await (const msg of iter) {
          if (this.aborted) break;
          for (const ev of mapClaudeMessage(msg)) q.push(ev);
        }
      } catch (err) {
        q.push({ t: "message", role: "system", text: `claude (dash-p) failed: ${String(err)}` });
        q.push({ t: "status", state: "error" });
      } finally {
        q.close();
      }
    })();
    return q;
  }

  respondToPermission(_id: string, _d: PermissionDecision): void {
    // Permissions are owned by the Claude harness (PLAN.md §7.2); set permissionMode via request.
  }

  interrupt(): void {
    this.aborted = true;
  }
}
