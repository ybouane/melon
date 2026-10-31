/**
 * OpenCode adapter — provider-agnostic, lowest ToS risk (PLAN.md §7.1, §7.4), a good
 * default. Here we drive the CLI in machine-readable mode; the richer path is
 * `opencode serve` + @opencode-ai/sdk (HTTP), which can replace this without changing
 * the normalized AgentEvent stream.
 */
import type { AdapterCaps, AdapterId, AgentEvent, AgentRequest } from "@melon/types";
import { BaseCliAdapter, type CommandSpec } from "./base.js";

interface OpenCodeLine {
  type?: string;
  role?: string;
  text?: string;
  part?: { type?: string; text?: string; tool?: string; input?: unknown; output?: unknown };
  tokens?: { input?: number; output?: number };
  cost?: number;
}

export class OpenCodeAdapter extends BaseCliAdapter {
  readonly id: AdapterId = "opencode";

  override capabilities(): AdapterCaps {
    return { mcp: true, subagents: false, streaming: true, permissions: false, resume: false };
  }

  protected command(req: AgentRequest): CommandSpec {
    const args = ["run", "--print-logs", req.prompt];
    if (req.model) args.push("--model", req.model);
    return { bin: "opencode", args };
  }

  protected parseLine(line: string): AgentEvent[] {
    // OpenCode `run` may emit plain text; try JSON first, fall back to text.
    let obj: OpenCodeLine | null = null;
    try {
      obj = JSON.parse(line) as OpenCodeLine;
    } catch {
      return [{ t: "message", role: "assistant", text: line }];
    }
    const out: AgentEvent[] = [];
    const partType = obj.part?.type ?? obj.type ?? "";
    if (partType.includes("text") && (obj.part?.text ?? obj.text)) {
      out.push({ t: "message", role: "assistant", text: obj.part?.text ?? obj.text ?? "" });
    } else if (partType.includes("tool")) {
      if (obj.part?.output !== undefined) {
        out.push({ t: "tool_result", id: "", result: obj.part.output });
      } else {
        out.push({ t: "tool_call", tool: obj.part?.tool ?? "tool", args: obj.part?.input, id: "" });
      }
    }
    if (obj.tokens) {
      out.push({
        t: "usage",
        inputTokens: obj.tokens.input ?? 0,
        outputTokens: obj.tokens.output ?? 0,
        costUsd: obj.cost,
      });
    }
    return out;
  }
}
