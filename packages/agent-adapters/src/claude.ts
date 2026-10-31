/**
 * Claude adapter — the Claude Code harness via @ybouane/dash-p (PLAN.md §7.1). dash-p drives the
 * real, authenticated `claude` TUI and re-exposes a `query()` shaped like the Claude Agent SDK.
 *
 * dash-p has no resume-by-id, so a session is ONE long-lived `query()` whose prompt is an
 * AsyncIterable<SDKUserMessage> we feed turn-by-turn (`send`). Control is live: `setModel`,
 * `setPermissionMode`, `interrupt`, and an `onPermission` callback we surface to the UI as a
 * permission_request and resolve via `respondToPermission`. Status comes from
 * `system/session_state_changed` and drives the tab favicon.
 */
import { randomUUID } from "node:crypto";
import type { AdapterCaps, AdapterId, AgentAdapter, AgentEvent, AgentRequest, PermissionDecision } from "@melon/types";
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
  state?: "idle" | "running" | "requires_action";
  session_id?: string;
  result?: string;
  total_cost_usd?: number | null;
  usage?: { input_tokens?: number; output_tokens?: number };
  message?: { role?: string; content?: AnthropicBlock[] | string };
  event?: { type?: string; delta?: { type?: string; text?: string } };
  model?: string;
}

/** A SDKUserMessage envelope dash-p accepts as a turn. */
function userTurn(text: string): unknown {
  return { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null };
}

/** Map one dash-p / Claude Agent SDK message to normalized AgentEvents. */
export function mapClaudeMessage(raw: unknown): AgentEvent[] {
  const msg = raw as SdkMessage;
  const out: AgentEvent[] = [];

  switch (msg.type) {
    case "system":
      if (msg.subtype === "init" && msg.session_id) out.push({ t: "session", sessionId: msg.session_id });
      // The authoritative turn-state signal → favicon + composer enable/disable.
      if (msg.subtype === "session_state_changed") {
        if (msg.state === "running") out.push({ t: "status", state: "running" });
        else if (msg.state === "requires_action") out.push({ t: "status", state: "waiting" });
        else if (msg.state === "idle") out.push({ t: "status", state: "done" });
      }
      break;
    case "stream_event":
      // Token streaming (premium). Only text deltas are surfaced.
      if (msg.event?.type === "content_block_delta" && msg.event.delta?.type === "text_delta" && msg.event.delta.text) {
        out.push({ t: "delta", text: msg.event.delta.text });
      }
      break;
    case "assistant": {
      const content = msg.message?.content;
      if (typeof content === "string") {
        if (content) out.push({ t: "message", role: "assistant", text: content });
      } else {
        for (const b of content ?? []) {
          if (b.type === "text" && b.text) out.push({ t: "message", role: "assistant", text: b.text });
          else if (b.type === "tool_use")
            out.push({ t: "tool_call", tool: b.name ?? "tool", args: b.input, id: b.id ?? "" });
        }
      }
      break;
    }
    case "user": {
      const content = msg.message?.content;
      if (Array.isArray(content)) {
        for (const b of content) {
          if (b.type === "tool_result")
            out.push({ t: "tool_result", id: b.tool_use_id ?? "", result: b.content, isError: b.is_error });
        }
      }
      break;
    }
    case "result":
      out.push({
        t: "usage",
        inputTokens: msg.usage?.input_tokens ?? 0,
        outputTokens: msg.usage?.output_tokens ?? 0,
        costUsd: msg.total_cost_usd ?? undefined,
      });
      // `result` is the authoritative END-OF-TURN for the OFFICIAL SDK (the default backend), which does
      // NOT send dash-p's `session_state_changed/idle`. Without this the run was stuck on "thinking"
      // forever after responding. (dash-p also emits result → harmless duplicate "done".)
      out.push({ t: "status", state: msg.subtype && msg.subtype !== "success" ? "error" : "done" });
      break;
    default:
      break;
  }
  return out;
}

export class ClaudeAdapter implements AgentAdapter {
  readonly id: AdapterId = "claude";
  private input = new AsyncQueue<unknown>(); // the AsyncIterable<SDKUserMessage> prompt
  private out = new AsyncQueue<AgentEvent>();
  private abort = new AbortController();
  // Live query handle (interrupt/setModel/setPermissionMode), resolved once the query starts.
  private query: {
    interrupt(): Promise<void>;
    setModel(m?: string): Promise<void>;
    setPermissionMode(m: string): Promise<void>;
  } | null = null;
  // Pending permission resolvers keyed by the request id we surfaced to the UI. The closure already
  // knows how to phrase the answer for whichever backend created it (string vs PermissionResult).
  private perms = new Map<string, (allow: boolean) => void>();
  private started = false;

  capabilities(): AdapterCaps {
    return { mcp: true, subagents: true, streaming: true, permissions: true, resume: false };
  }

  start(req: AgentRequest): AsyncIterable<AgentEvent> {
    if (this.started) return this.out;
    this.started = true;
    this.input.push(userTurn(req.prompt)); // first turn
    // Backend: the official @anthropic-ai/claude-agent-sdk by default; dash-p (the PTY TUI scraper)
    // only when explicitly requested. Both expose the same query()/Query shape + SDKMessage stream, so
    // only the import + the permission callback differ.
    const useDashp = req.extra?.["backend"] === "dashp";
    const permissionMode =
      typeof req.extra?.["permissionMode"] === "string" ? (req.extra["permissionMode"] as string) : "default";
    void (async () => {
      try {
        this.out.push({ t: "status", state: "thinking" });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const mod: any = useDashp ? await import("@ybouane/dash-p") : await import("@anthropic-ai/claude-agent-sdk");
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const options: any = {
          model: req.model,
          cwd: req.cwd,
          includePartialMessages: true,
          abortController: this.abort,
          permissionMode,
        };
        // Extended-thinking budget from the UI's Thinking toggle + Effort level (best-effort; the SDK
        // ignores it if unsupported). Off → no thinking; effort scales the budget.
        const thinkingOn = req.extra?.["thinking"] !== false;
        const effort = typeof req.extra?.["effort"] === "string" ? (req.extra["effort"] as string) : "high";
        options.maxThinkingTokens = thinkingOn
          ? (({ low: 4000, medium: 10000, high: 24000, max: 48000 } as Record<string, number>)[effort] ?? 24000)
          : 0;
        if (useDashp) {
          options.onPermission = (question: string, opts: string[]) =>
            new Promise<"allow" | "deny" | "abort">((resolve) => {
              const id = randomUUID();
              this.perms.set(id, (allow) => resolve(allow ? "allow" : "deny"));
              this.out.push({ t: "permission_request", id, tool: question, args: opts });
            });
        } else {
          // Official SDK: canUseTool returns a PermissionResult. (It spawns the logged-in `claude`
          // binary, so it uses the same OAuth login as the CLI — no API key needed.)
          options.canUseTool = (toolName: string, toolInput: Record<string, unknown>) =>
            new Promise((resolve) => {
              const id = randomUUID();
              this.perms.set(id, (allow) =>
                resolve(
                  allow
                    ? { behavior: "allow", updatedInput: toolInput }
                    : { behavior: "deny", message: "Denied by user" },
                ),
              );
              this.out.push({ t: "permission_request", id, tool: toolName, args: toolInput });
            });
        }
        const q = mod.query({ prompt: this.input, options });
        this.query = q;
        for await (const msg of q) {
          if (this.abort.signal.aborted) break;
          for (const ev of mapClaudeMessage(msg)) this.out.push(ev);
        }
      } catch (err) {
        const which = useDashp ? "dash-p" : "official SDK";
        this.out.push({ t: "message", role: "system", text: `Claude (${which}) failed: ${String(err)}` });
        this.out.push({ t: "status", state: "error" });
      } finally {
        this.out.close();
      }
    })();
    return this.out;
  }

  send(text: string): void {
    // A follow-up turn → reflect processing immediately (the official SDK has no per-turn "start" signal,
    // so without this the UI stayed on "done" while the next turn was actually running).
    this.out.push({ t: "status", state: "thinking" });
    this.input.push(userTurn(text));
  }

  setModel(model: string): void {
    void this.query?.setModel(model);
  }

  setPermissionMode(mode: string): void {
    void this.query?.setPermissionMode(mode);
  }

  respondToPermission(id: string, decision: PermissionDecision): void {
    const resolve = this.perms.get(id);
    if (!resolve) return;
    this.perms.delete(id);
    resolve(decision.decision === "allow");
  }

  interrupt(): void {
    if (this.query) void this.query.interrupt();
    else this.abort.abort();
  }
}
