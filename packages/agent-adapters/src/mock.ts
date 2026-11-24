/**
 * Mock adapter — deterministic, no external binary. Emits a scripted normalized stream so
 * the Core, the apps, and CI can be exercised end-to-end without Claude/Codex/OpenCode
 * installed (and as the golden-transcript baseline, PLAN.md §20).
 */
import type { AdapterCaps, AdapterId, AgentAdapter, AgentEvent, AgentRequest, PermissionDecision } from "@melon/types";
import { AsyncQueue } from "./util.js";

export class MockAdapter implements AgentAdapter {
  readonly id: AdapterId = "mock";
  private interrupted = false;

  capabilities(): AdapterCaps {
    return { mcp: false, subagents: false, streaming: true, permissions: true, resume: false };
  }

  start(req: AgentRequest): AsyncIterable<AgentEvent> {
    const q = new AsyncQueue<AgentEvent>();
    const steps: { ev: AgentEvent; delay: number }[] = [
      { ev: { t: "session", sessionId: "mock-session" }, delay: 0 },
      { ev: { t: "status", state: "thinking" }, delay: 10 },
      { ev: { t: "message", role: "assistant", text: `Working on: ${req.prompt}` }, delay: 30 },
      { ev: { t: "status", state: "running" }, delay: 10 },
      { ev: { t: "tool_call", tool: "Read", args: { path: "README.md" }, id: "t1" }, delay: 20 },
      { ev: { t: "tool_result", id: "t1", result: "ok" }, delay: 20 },
      { ev: { t: "file_changed", path: "src/example.ts", kind: "modify" }, delay: 20 },
      { ev: { t: "message", role: "assistant", text: "Done — applied the change." }, delay: 20 },
      { ev: { t: "usage", inputTokens: 1200, outputTokens: 340, costUsd: 0.012 }, delay: 10 },
      { ev: { t: "status", state: "done" }, delay: 10 },
    ];

    void (async () => {
      // MELON_MOCK_DELAY_SCALE slows the scripted turn down (UI checks of a running turn).
      const scale = Number(process.env.MELON_MOCK_DELAY_SCALE) || 1;
      for (const step of steps) {
        if (this.interrupted) break;
        await new Promise((r) => setTimeout(r, step.delay * scale));
        q.push(step.ev);
      }
      if (this.interrupted) q.push({ t: "status", state: "error" });
      q.close();
    })();

    return q;
  }

  respondToPermission(_id: string, _decision: PermissionDecision): void {
    /* mock auto-allows */
  }

  interrupt(): void {
    this.interrupted = true;
  }
}
