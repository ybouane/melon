import { describe, expect, it } from "vitest";
import type { AgentEvent, NativeSessionInfo } from "@melon/types";
import {
  agentTabTitle,
  buildItems,
  buildTurns,
  describeTool,
  duration,
  lineDelta,
  mentionAt,
  mergeSessionPages,
  rowAction,
  heldBadge,
  rowFolder,
  shortPath,
  splitMarkdownBlocks,
  thoughtPreview,
  type ToolItem,
} from "./agentModel.js";

describe("describeTool", () => {
  it("names reads, runs and searches the way a person would", () => {
    expect(describeTool("Read", { file_path: "/p/src/harvest.ts" })).toMatchObject({
      verb: "Read",
      target: "harvest.ts",
    });
    expect(describeTool("Bash", { command: "npm test\n--watch" })).toMatchObject({
      verb: "Ran",
      ask: "run",
      target: "npm test",
    });
    expect(describeTool("Grep", { pattern: "harvest" })).toMatchObject({ verb: "Searched", target: "harvest" });
    expect(describeTool("mcp__fs__read_file", { path: "a.md" })).toMatchObject({ verb: "Read", target: "a.md" });
  });

  it("counts lines for edits, including multi-edits and new files", () => {
    expect(describeTool("Edit", { file_path: "a.ts", old_string: "a\nb", new_string: "a\nc\nd" }).edit).toEqual({
      path: "a.ts",
      add: 2,
      del: 1,
      created: false,
    });
    expect(
      describeTool("MultiEdit", {
        file_path: "a.ts",
        edits: [
          { old_string: "x", new_string: "y" },
          { old_string: "", new_string: "z" },
        ],
      }).edit,
    ).toMatchObject({ add: 2, del: 1 });
    expect(describeTool("Write", { file_path: "n.ts", content: "1\n2\n3" }).edit).toMatchObject({
      add: 3,
      created: true,
    });
  });

  it("falls back to the tool name for unknown tools", () => {
    expect(describeTool("Frobnicate", { x: 1 })).toMatchObject({ icon: "tool", verb: "Frobnicate" });
  });
});

describe("lineDelta", () => {
  it("ignores unchanged lines", () => {
    expect(lineDelta("a\nb\nc", "a\nb\nc")).toEqual({ add: 0, del: 0 });
    expect(lineDelta("", "a")).toEqual({ add: 1, del: 0 });
  });
});

describe("turns", () => {
  const ev: AgentEvent[] = [
    { t: "message", role: "user", text: "fix it" },
    { t: "delta", text: "Looking" },
    { t: "message", role: "assistant", text: "Looking at it." },
    { t: "tool_call", tool: "Read", args: { file_path: "a.ts" }, id: "1" },
    { t: "tool_result", id: "1", result: "ok" },
    { t: "tool_call", tool: "Edit", args: { file_path: "a.ts", old_string: "a", new_string: "b" }, id: "2" },
    { t: "tool_result", id: "2", result: "ok" },
    { t: "tool_call", tool: "Edit", args: { file_path: "a.ts", old_string: "c", new_string: "d\ne" }, id: "3" },
    { t: "tool_result", id: "3", result: "ok" },
    { t: "message", role: "assistant", text: "Done." },
    { t: "message", role: "user", text: "thanks" },
  ];

  it("groups consecutive tool calls into one block of work and sums file changes", () => {
    const turns = buildTurns(buildItems(ev, new Set()).items);
    expect(turns).toHaveLength(2);
    expect(turns[0]!.prompt).toBe("fix it");
    expect(turns[0]!.blocks.map((b) => b.kind)).toEqual(["text", "work", "text"]);
    expect(turns[0]!.files).toEqual([{ path: "a.ts", add: 3, del: 2, created: false }]);
    expect(turns[1]!.blocks).toEqual([]);
  });

  it("doesn't count an edit that is still waiting for approval", () => {
    const items = buildItems(
      [{ t: "tool_call", tool: "Edit", args: { file_path: "a.ts", old_string: "a", new_string: "b" }, id: "e" }],
      new Set(),
    ).items;
    expect(buildTurns(items)[0]!.files).toEqual([]);
  });

  it("drops a resolved permission request", () => {
    const items = buildItems([{ t: "permission_request", id: "p", tool: "Bash", args: {} }], new Set(["p"])).items;
    expect(items).toEqual([]);
  });
});

describe("helpers", () => {
  it("formats durations", () => {
    expect(duration(48_000)).toBe("48s");
    expect(duration(72_000)).toBe("1m 12s");
  });
  it("shortens paths inside the project", () => {
    expect(shortPath("/p/src/a.ts", "/p")).toBe("src/a.ts");
    expect(shortPath("/q/a.ts", "/p")).toBe("/q/a.ts");
  });
  it("finds a mention before the caret", () => {
    expect(mentionAt("look at @src/ha", 15)).toEqual({ start: 8, query: "src/ha" });
    expect(mentionAt("mail me@x", 9)).toBeNull();
  });
});

import { parseUnifiedDiff } from "./agentModel.js";

describe("parseUnifiedDiff", () => {
  it("reads files, counts and creations from a git diff", () => {
    const diff = [
      "diff --git a/a.ts b/a.ts",
      "index 1..2 100644",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1 +1,2 @@",
      "-old",
      "+new",
      "+more",
      "diff --git a/b.ts b/b.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/b.ts",
      "@@ -0,0 +1 @@",
      "+x",
    ].join("\n");
    expect(parseUnifiedDiff(diff)).toEqual([
      { path: "a.ts", add: 2, del: 1, created: false },
      { path: "b.ts", add: 1, del: 0, created: true },
    ]);
  });
});

describe("questions and thinking", () => {
  const q = { id: "q1", question: "Which DB?", options: [{ label: "SQLite" }, { label: "Postgres" }] };
  it("shows an open question and hides it once answered", () => {
    const evs: AgentEvent[] = [
      { t: "message", role: "user", text: "build it" },
      { t: "question", id: "a", questions: [q] },
    ];
    expect(buildTurns(buildItems(evs, new Set()).items)[0]!.blocks.some((b) => b.kind === "ask")).toBe(true);
    expect(buildTurns(buildItems(evs, new Set(["a"])).items)[0]!.blocks.some((b) => b.kind === "ask")).toBe(false);
  });
  it("merges consecutive thinking chunks into one thought", () => {
    const evs: AgentEvent[] = [
      { t: "message", role: "user", text: "hi" },
      { t: "thinking", text: "Let me " },
      { t: "thinking", text: "think." },
    ];
    const blocks = buildTurns(buildItems(evs, new Set()).items)[0]!.blocks;
    expect(blocks).toEqual([{ kind: "work", steps: [{ kind: "thought", text: "Let me think.", at: undefined, endAt: undefined }] }]);
  });
  it("streams reasoning, then lets the complete thought replace it and timestamps it", () => {
    const evs: AgentEvent[] = [
      { t: "message", role: "user", text: "hi", at: 1000 },
      { t: "thinking_delta", text: "Plan", at: 2000 },
      { t: "thinking_delta", text: "ning", at: 2500 },
      { t: "thinking", text: "Planning it.", at: 9000 },
      { t: "tool_call", tool: "Bash", args: { command: "ls" }, id: "1", at: 9100 },
      { t: "tool_result", id: "1", result: "a", at: 9200 },
      { t: "status", state: "done", at: 70000 },
    ];
    const live = buildTurns(buildItems(evs.slice(0, 3), new Set()).items)[0]!;
    expect(live.blocks).toEqual([{ kind: "work", steps: [{ kind: "thought", text: "Planning", at: 1000, streaming: true }] }]);
    const turn = buildTurns(buildItems(evs, new Set()).items)[0]!;
    const work = turn.blocks[0] as Extract<(typeof turn.blocks)[number], { kind: "work" }>;
    expect(work.steps.map((s) => s.kind)).toEqual(["thought", "tool"]);
    expect(work.steps[0]).toMatchObject({ text: "Planning it.", at: 1000, endAt: 9000, streaming: false });
    expect([turn.startedAt, turn.endedAt]).toEqual([1000, 70000]);
  });
  it("keeps tool-result images on the step", () => {
    const evs: AgentEvent[] = [
      { t: "tool_call", tool: "Read", args: { file_path: "/tmp/a.png" }, id: "1" },
      { t: "tool_result", id: "1", result: "", images: [{ mime: "image/png", ref: "1.png" }] },
    ];
    const step = buildItems(evs, new Set()).items[0] as ToolItem;
    expect(step.images).toEqual([{ mime: "image/png", ref: "1.png" }]);
  });
  it("splits markdown into blocks without breaking code fences", () => {
    expect(splitMarkdownBlocks("# A\n\npara one\nline\n\n```js\nx\n\ny\n```\n\nend")).toEqual(["# A", "para one\nline", "```js\nx\n\ny\n```", "end"]);
    expect(thoughtPreview("**Inspecting the repo**\n\nLooking at files")).toBe("Inspecting the repo");
  });
});

describe("usage", () => {
  it("Claude's per-turn counts add up, Codex's thread totals replace, plan windows are kept", () => {
  const claude = buildItems(
    [
      { t: "usage", scope: "turn", inputTokens: 1000, cachedInputTokens: 800, outputTokens: 50, contextTokens: 1000, contextWindow: 200_000, costUsd: 0.01 },
      { t: "usage", scope: "turn", inputTokens: 1500, cachedInputTokens: 1200, outputTokens: 70, contextTokens: 1500, costUsd: 0.02 },
      { t: "rate_limit", status: "allowed", window: "five_hour", utilization: 0.4, resetsAt: 123 },
    ],
    new Set(),
  ).usage!;
  expect(claude.i).toEqual(2500);
  expect(claude.o).toEqual(120);
  expect(claude.cached).toEqual(2000);
  expect(claude.ctx).toEqual(1500);
  expect(claude.win).toEqual(200_000);
  expect(claude.cost).toEqual(0.02);
  expect(claude.limits).toEqual({ five_hour: { used: 0.4, resetsAt: 123, status: "allowed" } });
  const codex = buildItems(
    [
      { t: "usage", scope: "session", inputTokens: 1000, outputTokens: 50, contextTokens: 900, contextWindow: 258_000 },
      { t: "usage", scope: "session", inputTokens: 3000, outputTokens: 90, contextTokens: 1900 },
    ],
    new Set(),
  ).usage!;
  expect(codex.i).toEqual(3000);
  expect(codex.o).toEqual(90);
  expect(codex.ctx).toEqual(1900);
  expect(codex.win).toEqual(258_000);
});
});

import { headlineWindows, planWindows } from "./agentModel.js";

describe("plan windows", () => {
  const now = 1_000_000;
  it("merges the session's and the machine's reports, newest per window, in display order", () => {
    const list = planWindows(
      { seven_day: { used: 0.1, status: "allowed", at: 500 }, five_hour: { used: 0.3, resetsAt: now + 60_000, status: "allowed", at: 900 } },
      [
        { window: "seven_day", used: 0.18, status: "allowed", at: 800 },
        { window: "five_hour", used: 0.2, status: "allowed", at: 100 },
      ],
      now,
    );
    expect(list).toEqual([
      { window: "five_hour", used: 0.3, resetsAt: now + 60_000, status: "allowed", at: 900 },
      { window: "seven_day", used: 0.18, status: "allowed", at: 800 },
    ]);
  });
  it("drops windows past their reset and ones without a number", () => {
    const list = planWindows(
      { five_hour: { used: 0.9, resetsAt: now - 1, status: "allowed_warning" }, overage: { status: "rejected" } },
      [{ window: "seven_day", used: Number.NaN, status: "allowed" }],
      now,
    );
    expect(list).toEqual([]);
    expect(planWindows(undefined, undefined, now)).toEqual([]);
  });
  it("headline = the 5-hour and weekly windows (Codex's primary/secondary as fallbacks)", () => {
    const list = planWindows(undefined, [
      { window: "seven_day_opus", used: 0.5, status: "allowed" },
      { window: "seven_day", used: 0.2, status: "allowed" },
      { window: "five_hour", used: 0.4, status: "allowed" },
    ], now);
    expect(headlineWindows(list).map((w) => w.window)).toEqual(["five_hour", "seven_day"]);
    expect(headlineWindows([{ window: "primary", used: 0.1, status: "allowed" }]).map((w) => w.window)).toEqual(["primary"]);
    expect(headlineWindows([])).toEqual([]);
  });
});

describe("earlier sessions", () => {
  const row = (o: Partial<NativeSessionInfo>): NativeSessionInfo => ({
    provider: "claude",
    sessionId: "s1",
    cwd: "/Users/me/Projects/foo",
    title: "Fix it",
    startedAt: 1,
    updatedAt: 2,
    messageCount: 3,
    ...o,
  });

  it("names the folder only when it's outside the Space's", () => {
    expect(rowFolder(row({ inSpace: true, folder: "~/Projects/foo" }))).toBeUndefined();
    expect(rowFolder(row({ inSpace: false, folder: "~/Projects/foo" }))).toBe("~/Projects/foo");
    expect(rowFolder(row({ inSpace: false }))).toBe("/Users/me/Projects/foo");
    expect(rowFolder(row({}))).toBeUndefined(); // an older Core that doesn't say
  });

  it("picks, moves into the Space's folder, or explains why not", () => {
    expect(rowAction(row({}))).toEqual({ kind: "pick" });
    expect(rowAction(row({ provider: "codex", missing: true, folder: "~/old" }))).toEqual({ kind: "moveToSpace", folder: "~/old" });
    const claude = rowAction(row({ missing: true, folder: "~/old" }));
    expect(claude.kind).toBe("blocked");
    expect(claude.kind === "blocked" && claude.reason).toMatch(/only carry on a session in the folder it ran in/);
    // Open in another Space: not a dead end, it can be moved here.
    expect(rowAction(row({ openIn: "Work" }))).toEqual({ kind: "openElsewhere", space: "Work" });
  });

  it("says when another program has the session open or is running it (and it can still be picked up)", () => {
    expect(heldBadge(row({}))).toBeUndefined();
    const run = heldBadge(row({ availability: { state: "running_external", label: "Claude Code · Terminal" } }));
    expect(run).toMatchObject({ text: "Running in Claude Code · Terminal", running: true });
    const idle = heldBadge(row({ availability: { state: "open_external", label: "Codex app" } }));
    expect(idle).toMatchObject({ text: "Open in Codex app", running: false });
    expect(rowAction(row({ availability: { state: "running_external", label: "Claude Code" } }))).toEqual({ kind: "pick" });
  });

  it("appends pages without repeating a session", () => {
    const a = row({ sessionId: "a" });
    const b = row({ sessionId: "b" });
    const bCodex = row({ sessionId: "b", provider: "codex" });
    expect(mergeSessionPages([a, b], [b, bCodex]).map((n) => `${n.provider}:${n.sessionId}`)).toEqual(["claude:a", "claude:b", "codex:b"]);
  });

  it("labels a session that runs outside the Space in its tab", () => {
    expect(agentTabTitle(null)).toBe("Agent");
    expect(agentTabTitle({ title: "Fix it" })).toBe("Fix it");
    expect(agentTabTitle({ title: "Fix it", imported: { provider: "claude", sessionId: "s", at: 1, folder: "~/Projects/other" } })).toBe("Fix it · in ~/Projects/other");
    expect(agentTabTitle({ title: "", imported: { provider: "codex", sessionId: "s", at: 1, movedFrom: "~/gone" } })).toBe("Agent");
  });
});
