import { describe, expect, it } from "vitest";
import {
  buildTimeline,
  importStatus,
  phaseHint,
  presentTense,
  summarizeWork,
  thoughtTail,
  threadNowLine,
  todoSummary,
  type TimelineRow,
} from "./presentation.js";
import { emptyThreadState, reduceThread } from "./threadClient.js";
import type { ThreadItem, ThreadTurn } from "./threadTypes.js";

let n = 0;
const it_ = (
  type: ThreadItem["type"],
  payload: ThreadItem["payload"] = {},
  extra: Partial<ThreadItem> = {},
): ThreadItem => ({
  itemId: `i${++n}`,
  turnId: "t1",
  ordinal: n,
  type,
  status: "completed",
  payload,
  ...extra,
});
const cmd = (command: string, extra: Partial<ThreadItem> = {}) => it_("command_execution", { command }, extra);
const edit = (path: string, add = 1, del = 0) => it_("file_change", { changes: [{ path, add, del }] });

describe("work summaries", () => {
  it("counts commands and distinct edited files, changes first", () => {
    expect(
      summarizeWork([cmd("npm test"), edit("a.ts"), edit("b.ts"), edit("a.ts"), cmd("npm run build"), edit("c.ts")]),
    ).toBe("Ran 2 commands, edited 3 files");
  });
  it("lists up to three kinds, then counts the rest", () => {
    const items = [
      it_("file_read", { path: "x" }),
      it_("web_search", { query: "q" }),
      cmd("ls"),
      edit("a"),
      it_("subagent", {}),
      it_("file_search", { query: "y" }),
    ];
    expect(summarizeWork(items)).toBe("Ran 1 command, edited 1 file, delegated to 1 subagent, 3 other steps");
  });
  it("reasoning alone is a thought", () => {
    expect(summarizeWork([it_("reasoning", { text: "x" })])).toBe("Thought");
    expect(summarizeWork([it_("reasoning"), it_("reasoning")])).toBe("Thought 2 times");
  });
  it("searched the web, read files", () => {
    expect(summarizeWork([it_("web_search", { query: "a" })])).toBe("Searched the web");
    expect(
      summarizeWork([
        it_("file_read", { path: "a" }),
        it_("file_read", { path: "b" }),
        it_("web_search", { query: "a" }),
      ]),
    ).toBe("Read 2 files, searched the web");
  });
  it("Claude's own tool_use_summary wins", () => {
    expect(summarizeWork([cmd("x", { payload: { command: "x", groupLabel: "Checked the build" } })])).toBe(
      "Checked the build",
    );
  });
});

describe("present tense", () => {
  it("says what is happening now", () => {
    expect(presentTense(cmd("npm test"))).toBe("Running npm test");
    expect(presentTense(it_("file_change", { tool: "Edit", input: { file_path: "/p/src/x.ts" } }), "/p")).toBe(
      "Editing src/x.ts",
    );
    expect(presentTense(it_("file_read", { path: "/p/a/b.ts" }), "/p")).toBe("Reading a/b.ts");
    expect(presentTense(it_("web_search", { query: "rate limits" }))).toBe("Searching the web for rate limits");
    expect(
      presentTense(it_("file_change", { tool: "Write", input: { file_path: "/p/new.ts", content: "x" } }), "/p"),
    ).toBe("Writing new.ts");
    // A Core that sends the command beside the tool name, without the input.
    expect(presentTense(it_("command_execution", { tool: "Bash", command: "make" }))).toBe("Running make");
  });
});

describe("live bits", () => {
  it("the last four lines of the latest thought, markdown stripped", () => {
    expect(thoughtTail("**Plan**\n\n- one\n- two `x`\n3. three\nfour\nfive")).toEqual([
      "two x",
      "three",
      "four",
      "five",
    ]);
  });
  it("phase hints", () => {
    expect(phaseHint({ phase: "retrying", retry: { attempt: 2, max: 10, delayMs: 8000, why: "Overloaded" } })).toBe(
      "Overloaded · Retrying 2/10 in 8s",
    );
    expect(phaseHint({ phase: "compacting" })).toBe("Compacting context");
    expect(phaseHint({ phase: "thinking", thinkingTokens: 1234 })).toBe("Thinking · ~1.2k tokens");
    expect(phaseHint({ phase: "tool", hint: "Waiting for input in `npm init`" })).toBe(
      "Waiting for input in `npm init`",
    );
    expect(phaseHint(null)).toBeUndefined();
  });
  it("todo progress", () => {
    expect(
      todoSummary([
        { text: "a", status: "completed" },
        { text: "b", status: "in_progress" },
        { text: "c", status: "pending" },
      ]),
    ).toEqual({ done: 1, total: 3, current: "b" });
    expect(todoSummary([{ text: "a", status: "completed" }])).toEqual({ done: 1, total: 1 });
  });
});

const turn = (
  id: string,
  ordinal: number,
  status: ThreadTurn["status"],
  extra: Partial<ThreadTurn> = {},
): ThreadTurn => ({
  turnId: id,
  ordinal,
  status,
  startedAt: 1000,
  completedAt: status === "completed" ? 126_000 : null,
  ...extra,
});

function state(turns: ThreadTurn[], items: ThreadItem[], extra: Record<string, unknown> = {}) {
  return reduceThread(emptyThreadState(), {
    kind: "subscribe",
    result: { kind: "snapshot", seq: 1, thread: { threadId: "th" as never }, turns, items, ...extra } as never,
  });
}
const kinds = (rows: TimelineRow[]) => rows.map((r) => r.kind);

describe("the timeline", () => {
  it("a settled turn folds its work into one row and ends with its files", () => {
    const items = [
      it_("user_message", { text: "fix it" }),
      it_("reasoning", { text: "hm" }),
      cmd("npm test"),
      edit("a.ts", 3, 1),
      it_("assistant_message", { text: "Done." }),
      it_("checkpoint", { checkpoint: "t", diff: "d", changes: [{ path: "a.ts", add: 3, del: 1 }] }),
    ];
    const rows = buildTimeline(state([turn("t1", 1, "completed")], items));
    expect(kinds(rows)).toEqual(["user", "work", "assistant", "files"]);
    const work = rows[1] as Extract<TimelineRow, { kind: "work" }>;
    expect(work.folded).toBe(true);
    expect(work.tookMs).toBe(125_000);
    expect(work.summary).toBe("Ran 1 command, edited a.ts");
    expect(work.items).toHaveLength(3);
  });

  it("a message sent into the running turn sits where it landed, splitting the work around it", () => {
    const items = [
      it_("user_message", { text: "go" }),
      cmd("make"),
      it_("user_message", { text: "also the tint", steer: { uuid: "s1", status: "delivered" } }),
      it_("user_message", { text: "and the docs", steer: { uuid: "s2", status: "delivered" } }),
      edit("a.ts"),
      cmd("npm test", { status: "running", startedAt: 5000 }),
    ];
    const t = { ...turn("t1", 1, "running"), steers: [
      { uuid: "s1", text: "also the tint", status: "delivered" as const, at: 1 },
      { uuid: "s3", text: "not placed yet", status: "sent" as const, at: 2 },
    ] };
    const rows = buildTimeline(state([t], items, { live: { phase: "tool" } }));
    expect(kinds(rows).slice(0, 5)).toEqual(["user", "work", "steer", "steer", "work"]);
    const [a, b] = [rows[2], rows[3]] as Extract<TimelineRow, { kind: "steer" }>[];
    expect([a!.text, a!.first, b!.text, b!.first]).toEqual(["also the tint", true, "and the docs", false]);
    // The prompt's chips keep only the steer that has no row of its own.
    expect((rows[0] as Extract<TimelineRow, { kind: "user" }>).inline).toEqual(["s1", "s2"]);
  });

  it("a settled turn with background work still running ends with 'Waiting on N background tasks'", () => {
    const tasks = [{ id: "bg9", kind: "command", label: "Run the browser suites" }, { id: "a1", kind: "agent", label: "Explore" }];
    const s = reduceThread(emptyThreadState(), {
      kind: "subscribe",
      result: { kind: "snapshot", seq: 1, thread: { threadId: "th", background: { tasks, since: 7000 } } as never, turns: [turn("t1", 1, "completed")], items: [it_("user_message", { text: "go" })] } as never,
    });
    const rows = buildTimeline(s);
    const last = rows.at(-1) as Extract<TimelineRow, { kind: "waiting" }>;
    expect(last.kind).toBe("waiting");
    expect(last.tasks.map((t) => t.label)).toEqual(["Run the browser suites", "Explore"]);
    expect(last.since).toBe(7000);
  });

  it("a running turn keeps its groups open and shows what's happening and for how long", () => {
    const items = [
      it_("user_message", { text: "go" }),
      edit("a.ts"),
      cmd("npm test", { status: "running", startedAt: 5000 }),
    ];
    const s = state([turn("t1", 1, "running")], items, { live: { phase: "tool" } });
    const rows = buildTimeline(s);
    expect(kinds(rows)).toEqual(["user", "work", "live", "working"]);
    expect((rows[1] as Extract<TimelineRow, { kind: "work" }>).live).toBe(true);
    expect((rows[1] as Extract<TimelineRow, { kind: "work" }>).summary).toBe("Edited a.ts, ran 1 command, 1 still running");
    expect((rows[2] as Extract<TimelineRow, { kind: "live" }>).action?.label).toBe("Running npm test");
    expect((rows[3] as Extract<TimelineRow, { kind: "working" }>).since).toBe(1000);
  });

  it("a streaming thought is the live row, with its last lines", () => {
    const items = [
      it_("user_message", { text: "go" }),
      it_("reasoning", { text: "a\nb\nc\nd\ne" }, { status: "running", streaming: true, startedAt: 2000 }),
    ];
    const rows = buildTimeline(state([turn("t1", 1, "running")], items, { live: { phase: "thinking" } }));
    const live = rows.find((r) => r.kind === "live") as Extract<TimelineRow, { kind: "live" }>;
    expect(live.action).toBeUndefined();
    expect(live.thought).toEqual({ lines: ["b", "c", "d", "e"], startedAt: 2000, live: true });
  });

  it("assistant text splits work into groups while live", () => {
    const items = [
      it_("user_message", { text: "go" }),
      cmd("a"),
      it_("assistant_message", { text: "Now the tests." }),
      cmd("b", { status: "running" }),
    ];
    const rows = buildTimeline(state([turn("t1", 1, "running")], items));
    expect(kinds(rows)).toEqual(["user", "work", "assistant", "work", "live", "working"]);
  });

  it("only pending tool approvals show; questions stay once answered (with their answers)", () => {
    const pending = it_("approval_request", { requestId: "r1", tool: "Bash" }, { status: "pending" });
    const answered = it_("approval_request", { requestId: "r2", tool: "Bash" }, { status: "completed" });
    const q = it_("user_input_request", { requestId: "r3" }, { status: "pending" });
    const rows = buildTimeline(
      state([turn("t1", 1, "waiting")], [pending, answered, q], {
        requests: [{ requestId: "r3", turnId: "t1", kind: "question", status: "answered", payload: {} }],
      }),
    );
    expect(kinds(rows).filter((k) => k === "approval" || k === "question")).toEqual(["approval", "question"]);
  });

  it("plan reviews and todo lists get their own rows", () => {
    const rows = buildTimeline(
      state(
        [turn("t1", 1, "completed")],
        [
          it_("todo_list", { steps: [{ text: "a", status: "completed" }] }),
          it_(
            "approval_request",
            { requestId: "p", tool: "ExitPlanMode", input: { plan: "1. x" } },
            { status: "pending" },
          ),
        ],
      ),
    );
    expect(kinds(rows)).toEqual(["todo", "plan"]);
  });

  it("external turns get a divider, compaction a label", () => {
    const rows = buildTimeline(
      state(
        [turn("t1", 1, "completed", { origin: "external", externalLabel: "Claude Code (Terminal)" })],
        [
          it_("user_message", { text: "x" }),
          it_("assistant_message", { text: "y" }),
          it_("compaction", { preTokens: 182_000, postTokens: 31_000 }),
        ],
      ),
    );
    expect(rows[0]).toMatchObject({ kind: "external", label: "Claude Code (Terminal)", count: 2 });
    expect(rows.find((r) => r.kind === "divider")).toMatchObject({ text: "Compacted · 182k → 31k tokens" });
  });

  it("queued turns stay out of the timeline", () => {
    const rows = buildTimeline(
      state([turn("t1", 1, "completed", { text: "a" }), turn("q", 2, "queued", { text: "later" })], []),
    );
    expect(rows.map((r) => r.kind === "user" && r.text)).toEqual(["a"]);
  });
});

describe("ThreadNow", () => {
  it("needs you first, then background work; another app holding the session shows nothing (T3)", () => {
    const needs = state([turn("t1", 1, "waiting")], [], {
      requests: [
        {
          requestId: "r",
          turnId: "t1",
          kind: "approval",
          status: "pending",
          payload: { tool: "Bash", args: { command: "npm install" } },
        },
      ],
    });
    expect(threadNowLine(needs)).toEqual({ tone: "needs", text: "Needs you: run npm install" });
    const ext = state([], [], {
      thread: {
        threadId: "th",
        availability: {
          availability: "open_external",
          holder: { label: "Codex app", since: 0, confidence: "certain" },
          checkedAt: 0,
        },
      },
    });
    expect(threadNowLine(ext)).toBeNull();
    const bg = state([turn("t1", 1, "completed")], [it_("background_task", { command: "dev" }, { status: "running" })], {
      thread: { threadId: "th", background: { tasks: [{ id: "b1", kind: "command" }], since: 0 } } as never,
    });
    expect(threadNowLine(bg)).toEqual({ tone: "busy", text: "1 background task running" });
    // The thread says nothing runs in the background any more: a row still marked running missed its end.
    const stale = state([turn("t1", 1, "completed")], [it_("background_task", { command: "dev" }, { status: "running" })], {
      thread: { threadId: "th" } as never,
    });
    expect(threadNowLine(stale)).toBeNull();
    expect(threadNowLine(state([], []))).toBeNull();
  });
});

describe("native sessions (WP4): imports, external turns, rewinds", () => {
  const msg = (turnId: string, type: "user_message" | "assistant_message", text: string, extra: Partial<ThreadItem> = {}) =>
    it_(type, { text }, { turnId, ...extra });

  it("an external turn shows the Core's own divider once, before its prompt (no second, made-up one)", () => {
    const rows = buildTimeline(
      state(
        [
          turn("t1", 1, "completed", { text: "a" }),
          turn("t2", 2, "completed", { origin: "external", externalLabel: "Claude Code · Terminal" }),
          turn("t3", 3, "completed", { origin: "external", externalLabel: "Claude Code · Terminal" }),
        ],
        [
          msg("t1", "user_message", "a"),
          it_("divider", { divider: "external", text: "4 messages added in Claude Code · Terminal · 10:42" }, { turnId: "t2", ordinal: 0 }),
          msg("t2", "user_message", "b"),
          msg("t2", "assistant_message", "B"),
          msg("t3", "user_message", "c"),
          msg("t3", "assistant_message", "C"),
        ],
      ),
    );
    const ext = rows.filter((r) => r.kind === "external");
    expect(ext).toHaveLength(1);
    expect(ext[0]).toMatchObject({ text: "4 messages added in Claude Code · Terminal · 10:42" });
    const at = rows.indexOf(ext[0]!);
    expect(rows[at + 1]).toMatchObject({ kind: "user", text: "b" });
    expect(rows.some((r) => r.kind === "divider")).toBe(false);
  });

  it("a run of external turns with no Core divider gets one made-up divider counting the whole run", () => {
    const rows = buildTimeline(
      state(
        [
          turn("t1", 1, "completed", { origin: "external", externalLabel: "Codex app" }),
          turn("t2", 2, "completed", { origin: "external", externalLabel: "Codex app" }),
        ],
        [msg("t1", "user_message", "x"), msg("t1", "assistant_message", "y"), msg("t2", "user_message", "z")],
      ),
    );
    expect(rows.filter((r) => r.kind === "external")).toEqual([
      expect.objectContaining({ kind: "external", label: "Codex app", count: 3 }),
    ]);
  });

  it("what a /rewind superseded folds into one 'Earlier attempt' row between the kept turn and the new branch", () => {
    const sup = { superseded: true };
    const rows = buildTimeline(
      state(
        [turn("t1", 1, "completed", { text: "first" }), turn("t2", 2, "completed", { text: "second" }), turn("t3", 3, "completed", { text: "second, again" })],
        [
          msg("t1", "user_message", "first"),
          msg("t1", "assistant_message", "one"),
          it_("command_execution", { command: "ls", ...sup }, { turnId: "t1" }),
          it_("user_message", { text: "second", ...sup }, { turnId: "t2" }),
          it_("command_execution", { command: "npm test", ...sup }, { turnId: "t2" }),
          it_("assistant_message", { text: "two", ...sup }, { turnId: "t2" }),
          msg("t3", "user_message", "second, again"),
          msg("t3", "assistant_message", "two, again"),
        ],
      ),
    );
    const texts = rows.map((r) => (r.kind === "user" || r.kind === "assistant" ? r.text : r.kind));
    expect(texts).toEqual(["first", "one", "earlier", "second, again", "two, again"]);
    const e = rows.find((r) => r.kind === "earlier") as Extract<TimelineRow, { kind: "earlier" }>;
    expect(e.items).toHaveLength(4);
    expect(e.turns).toBe(2);
    expect(e.summary).toBe("Earlier attempt · 2 messages, ran 2 commands");
  });

  it("a superseded prompt never reappears from the turn's own text", () => {
    const rows = buildTimeline(
      state(
        [turn("t1", 1, "completed", { text: "kept" }), turn("t2", 2, "completed", { text: "gone" })],
        [msg("t1", "user_message", "kept"), it_("user_message", { text: "gone", superseded: true }, { turnId: "t2" })],
      ),
    );
    expect(rows.some((r) => r.kind === "user" && r.text === "gone")).toBe(false);
    expect(rows.at(-1)).toMatchObject({ kind: "earlier", summary: "Earlier attempt · 1 message" });
  });

  it("import progress: phases, percent, unknown size, error, done", () => {
    const p = (o: Record<string, unknown>) => ({ importProgress: { phase: "history", bytesDone: 0, bytesTotal: 0, startedAt: 0, ...o } as never });
    expect(importStatus(p({ phase: "recent", bytesDone: 1, bytesTotal: 4 }))).toEqual({ text: "Importing history · newest messages first", fraction: 0.25 });
    expect(importStatus(p({ bytesDone: 41, bytesTotal: 92 }))).toMatchObject({ text: "Importing earlier history · 45%" });
    expect(importStatus(p({}))).toEqual({ text: "Importing earlier history" });
    expect(importStatus(p({ phase: "subagents" }))).toEqual({ text: "Importing subagent transcripts", fraction: 1 });
    expect(importStatus(p({ error: "The session's file is no longer there." }))).toMatchObject({ error: "The session's file is no longer there." });
    expect(importStatus({})).toBeNull();
    expect(importStatus(undefined)).toBeNull();
  });
});

describe("message times", () => {
  it("the last answer of a settled turn carries the time the turn finished", async () => {
    const { buildTimeline } = await import("./presentation.js");
    const { emptyThreadState } = await import("./threadClient.js");
    const s = emptyThreadState();
    s.thread = { threadId: "th" } as never;
    s.turns = {
      t1: { turnId: "t1", threadId: "th", ordinal: 1, origin: "user", status: "completed", requestedAt: 1000, completedAt: 9000, text: "hi", mode: "auto", providerTurnIds: [], steers: [] } as never,
    };
    s.items = {
      a: { itemId: "a", threadId: "th", turnId: "t1", ordinal: 1, type: "assistant_message", status: "completed", payload: { text: "first" } } as never,
      b: { itemId: "b", threadId: "th", turnId: "t1", ordinal: 2, type: "assistant_message", status: "completed", payload: { text: "last" } } as never,
    };
    const rows = buildTimeline(s);
    const answers = rows.filter((r) => r.kind === "assistant") as Array<{ text: string; at?: number }>;
    expect(answers.map((r) => [r.text, r.at])).toEqual([["first", undefined], ["last", 9000]]);
  });

  it("labels times by day", async () => {
    const { stampLabel } = await import("./timeline/rows.js");
    const now = new Date(2026, 10, 24, 15, 0).getTime();
    const today = new Date(2026, 10, 24, 9, 5).getTime();
    const yesterday = new Date(2026, 10, 23, 9, 5).getTime();
    const older = new Date(2025, 2, 3, 9, 5).getTime();
    expect(stampLabel(today, now)).not.toMatch(/Yesterday|,/);
    expect(stampLabel(yesterday, now)).toMatch(/^Yesterday /);
    expect(stampLabel(older, now)).toMatch(/2025/);
  });
});

describe("incremental timeline", () => {
  const mk = async () => {
    const { emptyThreadState } = await import("./threadClient.js");
    const s = emptyThreadState();
    s.thread = { threadId: "th" } as never;
    const turn = (id: string, ordinal: number, status: string) =>
      ({ turnId: id, threadId: "th", ordinal, origin: "user", status, text: `q${ordinal}`, mode: "auto", providerTurnIds: [], steers: [] }) as never;
    const msg = (id: string, turnId: string, text: string, extra = {}) =>
      ({ itemId: id, threadId: "th", turnId, ordinal: 1, type: "assistant_message", status: "completed", payload: { text }, ...extra }) as never;
    s.turns = { t1: turn("t1", 1, "completed"), t2: turn("t2", 2, "running") };
    s.items = { a: msg("a", "t1", "done"), b: msg("b", "t2", "work", { status: "running", streaming: true }) };
    return { s, turn, msg };
  };

  it("gives back a settled turn's row objects while the running turn changes", async () => {
    const { buildTimeline, newTimelineCache } = await import("./presentation.js");
    const { s, msg } = await mk();
    const cache = newTimelineCache();
    const first = buildTimeline(s, { cache });
    const next = buildTimeline({ ...s, items: { ...s.items, b: msg("b", "t2", "working more", { status: "running", streaming: true }) } }, { cache });
    const settled = (rows: TimelineRow[]) => rows.filter((r) => r.key.startsWith("t1:") || r.key === "item:a");
    expect(settled(next).length).toBe(2);
    settled(next).forEach((r, i) => expect(r).toBe(settled(first)[i]));
    expect(next.find((r) => r.key === "item:b")).not.toBe(first.find((r) => r.key === "item:b"));
  });

  it("rebuilds a settled turn when one of its items changes, and matches a fresh build", async () => {
    const { buildTimeline, newTimelineCache } = await import("./presentation.js");
    const { s, msg } = await mk();
    const cache = newTimelineCache();
    const before = buildTimeline(s, { cache });
    const s2 = { ...s, items: { ...s.items, a: msg("a", "t1", "edited") } };
    const after = buildTimeline(s2, { cache });
    expect(after.find((r) => r.key === "item:a")).not.toBe(before.find((r) => r.key === "item:a"));
    expect(after).toEqual(buildTimeline(s2));
  });
});

describe("find in the conversation", () => {
  it("finds every occurrence in reading order, across prompts, answers and folded work", async () => {
    const { findInRows } = await import("./presentation.js");
    const rows = [
      { kind: "user", key: "u", text: "Fix the Login bug", turn: {} },
      { kind: "work", key: "w", turnId: "t", items: [cmd("grep login src")], summary: "Ran 1 command", live: false, failed: 0, folded: true },
      { kind: "assistant", key: "a", text: "login works; login tested", streaming: false, item: {} },
    ] as unknown as TimelineRow[];
    expect(findInRows(rows, "LOGIN")).toEqual([
      { row: 0, nth: 0 },
      { row: 1, nth: 0 },
      { row: 2, nth: 0 },
      { row: 2, nth: 1 },
    ]);
    expect(findInRows(rows, "  ")).toEqual([]);
  });
});
