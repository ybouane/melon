import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentRun } from "@melon/types";
import { legacyThread, legacyToolType } from "./legacy.js";
import { buildTimeline } from "./presentation.js";

const run = (state: AgentRun["state"], extra: Partial<AgentRun> = {}): AgentRun =>
  ({
    id: "r1",
    spaceId: "s",
    adapter: "claude",
    cwd: "/p",
    state,
    title: "t",
    startedAt: 0,
    transcriptPath: "",
    ...extra,
  }) as AgentRun;

const ev: AgentEvent[] = [
  { t: "message", role: "user", text: "fix it", at: 1000 },
  { t: "thinking", text: "hm", at: 3000 },
  { t: "tool_call", tool: "Bash", args: { command: "npm test" }, id: "c1", at: 4000 },
  { t: "tool_result", id: "c1", result: "ok", at: 5000 },
  {
    t: "tool_call",
    tool: "Edit",
    args: { file_path: "/p/a.ts", old_string: "a", new_string: "b\nc" },
    id: "c2",
    at: 6000,
  },
  { t: "tool_result", id: "c2", result: "ok", at: 7000 },
  { t: "message", role: "assistant", text: "Done.", at: 8000 },
  { t: "status", state: "done", at: 9000 },
];

describe("legacy event log → thread", () => {
  it("maps tools to item types", () => {
    expect(legacyToolType("Bash")).toBe("command_execution");
    expect(legacyToolType("Edit")).toBe("file_change");
    expect(legacyToolType("Read")).toBe("file_read");
    expect(legacyToolType("Grep")).toBe("file_search");
    expect(legacyToolType("WebSearch")).toBe("web_search");
    expect(legacyToolType("WebFetch")).toBe("web_fetch");
    expect(legacyToolType("Task")).toBe("subagent");
    expect(legacyToolType("mcp__github__list")).toBe("mcp_tool");
    expect(legacyToolType("Frobnicate")).toBe("dynamic_tool");
  });

  it("a finished run renders like a v2 thread: folded work, the reply, the files", () => {
    const { state } = legacyThread(ev, run("done"), new Set());
    const rows = buildTimeline(state, { cwd: "/p" });
    expect(rows.map((r) => r.kind)).toEqual(["user", "work", "assistant", "files"]);
    const work = rows[1] as Extract<(typeof rows)[number], { kind: "work" }>;
    expect(work.summary).toBe("Ran 1 command, edited 1 file");
    expect(work.tookMs).toBe(8000);
  });

  it("a running run keeps its last turn live, with the queue as queued turns", () => {
    const { state } = legacyThread(
      ev.slice(0, 5),
      run("running", { turnStartedAt: 1000, queued: [{ id: "q1", text: "next", at: 1 }] }),
      new Set(),
    );
    const rows = buildTimeline(state, { cwd: "/p" });
    expect(rows.map((r) => r.kind)).toEqual(["user", "work", "live", "working"]);
    expect(rows.find((r) => r.kind === "live")).toMatchObject({ action: { label: "Editing a.ts" } });
    expect(
      Object.values(state.turns)
        .filter((t) => t.status === "queued")
        .map((t) => t.text),
    ).toEqual(["next"]);
  });

  it("answered approvals don't come back", () => {
    const log: AgentEvent[] = [
      { t: "message", role: "user", text: "x" },
      { t: "permission_request", id: "p1", tool: "Bash", args: { command: "rm -rf build" } },
    ];
    expect(buildTimeline(legacyThread(log, run("waiting"), new Set()).state).some((r) => r.kind === "approval")).toBe(
      true,
    );
    expect(
      buildTimeline(legacyThread(log, run("waiting"), new Set(["p1"])).state).some((r) => r.kind === "approval"),
    ).toBe(false);
  });
});
