/**
 * Recorded-style fixture threads for the agent pane (docs/AGENT-SESSIONS.md §18 WP6: "develops against a
 * recorded-fixture stream server"). Each scene is a v2 snapshot, or for `legacy` today's event log, covering one state
 * the screenshot audit needs: working, thinking, a live command, subagents, needs you, following an external session,
 * queued for when it's free, a paused queue, a settled turn.
 */
import type { AgentEvent, AgentRun, NativeSessionInfo } from "@melon/types";
import type { ThreadItem, ThreadTurn, ViewSnapshot as SnapshotResult } from "../threadTypes.js";

export const SPACE = "sp-fixture";
export const RUN = "run-fixture";
const T0 = Date.UTC(2026, 10, 23, 15, 0, 0);
export const now = (): number => Date.now();

const turn = (n: number, text: string, extra: Partial<ThreadTurn> = {}): ThreadTurn => ({
  turnId: `t${n}`,
  ordinal: n,
  origin: "user",
  status: "completed",
  text,
  requestedAt: T0 + n * 600_000,
  startedAt: T0 + n * 600_000,
  completedAt: T0 + n * 600_000 + 125_000,
  ...extra,
});

let ord = 0;
const item = (
  turnId: string,
  type: ThreadItem["type"],
  payload: ThreadItem["payload"],
  extra: Partial<ThreadItem> = {},
): ThreadItem => ({
  itemId: `${turnId}-i${ord}`,
  turnId,
  ordinal: ord++,
  type,
  status: "completed",
  payload,
  ...extra,
});

const ANSI_OUT = [
  "\x1b[1m> melon@0.0.1 test\x1b[22m",
  "\x1b[2m> vitest run\x1b[22m",
  "",
  " \x1b[32m✓\x1b[39m src/panes/agentModel.test.ts \x1b[2m(42 tests)\x1b[22m 9ms",
  " \x1b[32m✓\x1b[39m src/panes/agents/presentation.test.ts \x1b[2m(18 tests)\x1b[22m 6ms",
  " \x1b[33m❯\x1b[39m src/panes/agents/threadClient.test.ts \x1b[2m(12 tests)\x1b[22m",
  "   \x1b[31m×\x1b[39m dedupes a replay that overlaps the live stream",
  "",
].join("\n");

const SETTLED_REPLY = `Fixed. The login form sent the password field twice, so the Core rejected the second copy.

- \`src/auth/form.ts\` now builds the body once.
- Added a regression test in \`src/auth/form.test.ts\`.

\`\`\`ts
const body = new URLSearchParams({ user, password });
await fetch("/login", { method: "POST", body });
\`\`\`

Run \`npm test\` to check it.`;

function settledTurn(n: number): { t: ThreadTurn; items: ThreadItem[] } {
  const t = turn(n, "The login form fails on the second try. Find out why and fix it.");
  const id = t.turnId;
  const items: ThreadItem[] = [
    item(id, "user_message", { text: t.text }),
    item(
      id,
      "reasoning",
      { text: "**Looking at the form submit**\nThe second request carries the password twice." },
      { startedAt: t.startedAt! + 1000, completedAt: t.startedAt! + 13_000 },
    ),
    item(id, "file_read", {
      tool: "Read",
      input: { file_path: "/Users/me/proj/src/auth/form.ts" },
      path: "/Users/me/proj/src/auth/form.ts",
    }),
    item(id, "file_search", { tool: "Grep", input: { pattern: "password" }, query: "password" }),
    item(id, "command_execution", {
      tool: "Bash",
      command: "npm test -- src/auth",
      exitCode: 1,
      durationMs: 8200,
      output: ANSI_OUT,
    }),
    item(id, "file_change", {
      tool: "Edit",
      path: "/Users/me/proj/src/auth/form.ts",
      changes: [{ path: "/Users/me/proj/src/auth/form.ts", add: 3, del: 5, kind: "modify" }],
      input: {
        file_path: "/Users/me/proj/src/auth/form.ts",
        old_string: 'body.append("password", p);\nbody.append("password", p);',
        new_string: "const body = new URLSearchParams({ user, password });",
      },
    }),
    item(id, "file_change", {
      tool: "Write",
      path: "/Users/me/proj/src/auth/form.test.ts",
      changes: [{ path: "/Users/me/proj/src/auth/form.test.ts", add: 24, del: 0, kind: "create" }],
    }),
    item(id, "command_execution", {
      tool: "Bash",
      command: "npm test -- src/auth",
      exitCode: 0,
      durationMs: 7400,
      output: "\x1b[32m✓\x1b[39m 2 passed",
    }),
    item(id, "assistant_message", { text: SETTLED_REPLY }),
    item(id, "checkpoint", {
      checkpoint: "abc123",
      diff: 'diff --git a/src/auth/form.ts b/src/auth/form.ts\n--- a/src/auth/form.ts\n+++ b/src/auth/form.ts\n@@ -10,7 +10,5 @@\n-body.append("password", p);\n-body.append("password", p);\n+const body = new URLSearchParams({ user, password });\n',
      changes: [
        { path: "/Users/me/proj/src/auth/form.ts", add: 3, del: 5, kind: "modify" },
        { path: "/Users/me/proj/src/auth/form.test.ts", add: 24, del: 0, kind: "create" },
      ],
    }),
  ];
  return { t, items };
}

const thread = (extra: Partial<SnapshotResult["thread"]> = {}): SnapshotResult["thread"] => ({
  threadId: RUN as never,
  spaceId: SPACE as never,
  provider: "claude",
  title: "Fix the login form",
  cwd: "/Users/me/proj",
  model: "claude-opus-5-5",
  effort: "high",
  permissionMode: "auto",
  availability: { availability: "melon", sub: "ready", checkedAt: 0 },
  usage: { inputTokens: 182_000, outputTokens: 9_400 },
  context: { tokens: 64_000, window: 200_000 },
  ...extra,
});

/** A running turn: work so far, a running command with live output, a todo list and a subagent. */
function workingTurn(n: number, opts: { thinking?: boolean } = {}): { t: ThreadTurn; items: ThreadItem[] } {
  const start = now() - 65_000;
  const t = turn(
    n,
    "Now add a **rate limit** to the login route:\n\n- 5 tries a minute\n- then a 429 with `Retry-After`",
    { status: "running", startedAt: start, completedAt: null },
  );
  const id = t.turnId;
  const items: ThreadItem[] = [
    item(id, "user_message", { text: t.text }),
    item(id, "todo_list", {
      steps: [
        { text: "Find the login route", status: "completed" },
        { text: "Add the limiter middleware", status: "completed" },
        { text: "Return 429 with Retry-After", status: "in_progress" },
        { text: "Write the tests", status: "pending" },
        { text: "Run the suite", status: "pending" },
      ],
    }),
    item(
      id,
      "reasoning",
      { text: "**Planning the limiter**\nA sliding window per user keeps it fair." },
      { startedAt: start + 1000, completedAt: start + 9000 },
    ),
    item(id, "file_read", {
      tool: "Read",
      path: "/Users/me/proj/src/server/routes.ts",
      input: { file_path: "/Users/me/proj/src/server/routes.ts" },
    }),
    item(id, "file_change", {
      tool: "Edit",
      path: "/Users/me/proj/src/server/limit.ts",
      changes: [{ path: "/Users/me/proj/src/server/limit.ts", add: 31, del: 0, kind: "create" }],
    }),
    item(
      id,
      "subagent",
      {
        subagentType: "Explorer",
        description: "Find every caller of login()",
        summary: "Reading the auth module",
        toolUses: 14,
        tokens: 18_400,
      },
      { status: "running", startedAt: now() - 62_000 },
    ),
  ];
  if (opts.thinking) {
    items.push(
      item(
        id,
        "reasoning",
        {
          text: "**Choosing the response**\nThe client retries on 429 if Retry-After is set.\nThe header takes seconds, not a date, for simplicity.\nThe middleware must run before the body parser.\nTests should fake the clock instead of sleeping.",
        },
        { status: "running", streaming: true, startedAt: now() - 12_000 },
      ),
    );
  } else {
    items.push(
      item(
        id,
        "command_execution",
        { tool: "Bash", command: "npm test -- src/server", output: ANSI_OUT, background: false },
        { status: "running", startedAt: now() - 12_000 },
      ),
    );
  }
  return { t, items };
}

export type SceneName =
  | "working"
  | "thinking"
  | "needs"
  | "external"
  | "queued"
  | "paused"
  | "settled"
  | "background"
  | "images"
  | "legacy"
  | "composer"
  | "imported"
  | "sessions"
  | "long";

export interface Scene {
  v2: boolean;
  snapshot?: SnapshotResult;
  legacyEvents?: AgentEvent[];
  run: AgentRun;
  draft?: string;
  creating?: boolean;
  /** "Earlier sessions" rows (`agents.searchSessions`). */
  sessions?: NativeSessionInfo[];
  /** A long thread: every turn, oldest first; the snapshot holds the newest few and `agents.historyPage` the rest. */
  history?: { turns: ThreadTurn[]; items: ThreadItem[] };
  /** The thread's shared draft (`agents.draft`). */
  sharedDraft?: { text: string; rev: number; deviceId: string };
}

const run = (extra: Partial<AgentRun> = {}): AgentRun => ({
  id: RUN as AgentRun["id"],
  spaceId: SPACE as AgentRun["spaceId"],
  adapter: "claude",
  model: "claude-opus-5-5",
  permissionMode: "auto",
  effort: "high",
  cwd: "/Users/me/proj",
  state: "done",
  title: "Fix the login form",
  startedAt: T0,
  transcriptPath: "",
  ...extra,
});

export function scene(name: SceneName): Scene {
  ord = 0;
  const a = settledTurn(1);
  switch (name) {
    case "settled":
      return {
        v2: true,
        run: run(),
        snapshot: { kind: "snapshot", seq: 40, thread: thread(), turns: [a.t], items: a.items },
      };
    case "background":
      // The turn ended; the suites it started in the background still run (the agent comes back when they finish).
      return {
        v2: true,
        run: run({ state: "running" }),
        snapshot: {
          kind: "snapshot",
          seq: 40,
          thread: thread({
            background: {
              since: now() - 185_000,
              tasks: [
                { id: "bg9kigz9n", kind: "command", label: "Run the first 44 browser suites" },
                { id: "a1b2c3", kind: "agent", label: "Check the GPU parity results" },
              ],
            },
          } as never),
          turns: [a.t],
          items: a.items,
        },
      };
    case "images": {
      // Images everywhere they can come from: an attached one, a screenshot the agent read, a chart it wrote (the folded
      // group shows both), and a file its reply names.
      const t = turn(1, "Here is how it looks now. Make the header match the mockup.\n\n[Attached image: .melon/attachments/1795-mockup.png]");
      const id = t.turnId;
      const items: ThreadItem[] = [
        item(id, "user_message", { text: t.text }),
        // As Claude's Read of a picture comes back: the image itself (a stored copy) besides the path it read.
        item(id, "file_read", {
          tool: "Read",
          input: { file_path: "/tmp/melon/before.png" },
          path: "/tmp/melon/before.png",
          images: [{ mime: "image/svg+xml", ref: "before.png" }],
        }),
        item(id, "command_execution", { tool: "Bash", command: "npm run build", exitCode: 0, durationMs: 4200, output: "built in 4.1s" }),
        item(id, "file_change", {
          tool: "Write",
          path: "/Users/me/proj/docs/header.svg",
          changes: [{ path: "/Users/me/proj/docs/header.svg", add: 12, del: 0, kind: "create" }],
        }),
        item(id, "assistant_message", {
          text: "Done: the header now uses the mockup's spacing and type. The new screenshot is at `/tmp/melon/after.png`, and the diagram in `docs/header.svg`.",
        }),
      ];
      return { v2: true, run: run(), snapshot: { kind: "snapshot", seq: 20, thread: thread(), turns: [t], items } };
    }
    case "working":
    case "thinking": {
      const b = workingTurn(2, { thinking: name === "thinking" });
      return {
        v2: true,
        run: run({ state: name === "thinking" ? "thinking" : "running", turnStartedAt: b.t.startedAt! }),
        snapshot: {
          kind: "snapshot",
          seq: 80,
          thread: thread({
            availability: { availability: "melon", sub: "turn_running", checkedAt: 0 },
            activeTurnId: b.t.turnId,
          }),
          turns: [a.t, b.t],
          items: [...a.items, ...b.items],
          live:
            name === "thinking"
              ? { phase: "thinking", since: now() - 12_000, thinkingTokens: 1200 }
              : { phase: "tool", since: now() - 12_000 },
        },
      };
    }
    case "needs": {
      const b = workingTurn(2);
      b.t.status = "waiting";
      const cmd = b.items.pop()!;
      void cmd;
      b.items.push(
        item(
          "t2",
          "approval_request",
          {
            requestId: "req-1",
            tool: "Bash",
            input: { command: "npm install express-rate-limit" },
            text: "Installs a new dependency",
          },
          { status: "pending" },
        ),
      );
      return {
        v2: true,
        run: run({ state: "waiting", turnStartedAt: b.t.startedAt! }),
        snapshot: {
          kind: "snapshot",
          seq: 81,
          thread: thread({ availability: { availability: "melon", sub: "waiting_on_you", checkedAt: 0 } }),
          turns: [a.t, b.t],
          items: [...a.items, ...b.items],
          requests: [
            {
              requestId: "req-1",
              turnId: "t2",
              kind: "approval",
              status: "pending",
              resumable: false,
              createdAt: now() - 4000,
              payload: {
                tool: "Bash",
                args: { command: "npm install express-rate-limit" },
                reason: "Installs a new dependency",
              },
            },
          ],
          live: { phase: "waiting_on_you", since: now() - 4000 },
        },
      };
    }
    case "external": {
      const ext = turn(2, "also update the README", { origin: "external", externalLabel: "Claude Code (Terminal)" });
      const extItems = [
        item("t2", "user_message", { text: "also update the README" }),
        item("t2", "assistant_message", { text: "Updated the README's **Login** section with the new limits." }),
      ];
      return {
        v2: true,
        run: run(),
        snapshot: {
          kind: "snapshot",
          seq: 90,
          thread: thread({
            availability: {
              availability: "running_external",
              holder: {
                label: "Claude Code (Terminal)",
                pid: 4242,
                since: now() - 300_000,
                busySince: now() - 40_000,
                confidence: "certain",
              },
              checkedAt: now(),
            },
          }),
          turns: [
            a.t,
            ext,
            {
              turnId: "q1",
              ordinal: 3,
              status: "queued",
              gate: "external_free",
              queuePos: 1,
              text: "Then bump the version and tag a release.",
            },
          ],
          items: [...a.items, ...extItems],
        },
      };
    }
    case "queued":
    case "paused": {
      const b = workingTurn(2);
      return {
        v2: true,
        run: run({ state: name === "paused" ? "done" : "running", turnStartedAt: b.t.startedAt! }),
        snapshot: {
          kind: "snapshot",
          seq: 95,
          thread: thread(
            name === "paused" ? { queuePaused: { reason: "core_restart" as const, since: now() - 30_000 } } : {},
          ),
          turns: [
            a.t,
            ...(name === "paused" ? [{ ...b.t, status: "interrupted" as const, completedAt: now() - 30_000 }] : [b.t]),
            {
              turnId: "q1",
              ordinal: 3,
              status: "queued",
              gate: null,
              queuePos: 1,
              text: "Add the limiter to /signup too.",
            },
            {
              turnId: "q2",
              ordinal: 4,
              status: "queued",
              gate: "manual",
              queuePos: 2,
              text: "Write a short changelog entry.",
            },
          ],
          items: [
            ...a.items,
            ...(name === "paused"
              ? b.items.map((i) => (i.status === "running" ? { ...i, status: "interrupted" as const } : i))
              : b.items),
            ...(name === "paused"
              ? [item("t2", "divider", { text: "Melon restarted while this was running. Nothing was re-run." })]
              : []),
          ],
          live: name === "paused" ? null : { phase: "tool", since: now() - 10_000 },
        },
      };
    }
    case "imported": {
      // A picked-up session still reading its history, rewound once in the CLI, then continued there.
      const t2 = turn(2, "Use a token bucket instead", { origin: "import" });
      const t3 = turn(3, "Actually, keep the sliding window but log the misses", { origin: "import" });
      const t4 = turn(4, "Add a metric for the misses too", { origin: "external", externalLabel: "Claude Code · Terminal" });
      const sup = { superseded: true };
      const items2 = [
        item("t2", "user_message", { text: t2.text, ...sup }),
        item("t2", "command_execution", { tool: "Bash", command: "npm i token-bucket", ...sup }),
        item("t2", "assistant_message", { text: "Switched the limiter to a token bucket.", ...sup }),
      ];
      const items3 = [
        item("t3", "user_message", { text: t3.text }),
        item("t3", "file_change", {
          tool: "Edit",
          path: "/Users/me/proj/src/server/limit.ts",
          changes: [{ path: "/Users/me/proj/src/server/limit.ts", add: 6, del: 1 }],
        }),
        item("t3", "assistant_message", { text: "Kept the sliding window; misses are logged at `warn`." }),
      ];
      const items4 = [
        item("t4", "divider", { divider: "external", text: "2 messages added in Claude Code · Terminal · 3:42 PM" }, { ordinal: -1 }),
        item("t4", "user_message", { text: t4.text }),
        item("t4", "assistant_message", { text: "Added `login_limit_misses_total`." }),
      ];
      return {
        v2: true,
        run: run(),
        snapshot: {
          kind: "snapshot",
          seq: 120,
          thread: thread({
            availability: { availability: "idle", checkedAt: now() },
            origin: "import",
            importProgress: { phase: "history", bytesDone: 41_000_000, bytesTotal: 92_000_000, startedAt: now() - 4000 },
          }),
          turns: [{ ...a.t, origin: "import" }, t2, t3, t4],
          items: [...a.items, ...items2, ...items3, ...items4],
        },
      };
    }
    case "sessions":
      return {
        v2: true,
        run: run(),
        creating: true,
        sessions: [
          {
            provider: "claude",
            sessionId: "11111111-1111-4111-8111-111111111111",
            cwd: "/Users/me/proj",
            title: "Speed up the test suite",
            startedAt: now() - 3_600_000,
            updatedAt: now() - 20_000,
            messageCount: 42,
            sourceLabel: "Claude Code",
            inSpace: true,
            availability: { state: "running_external", label: "Claude Code · Terminal" },
          },
          {
            provider: "codex",
            sessionId: "01a1aaaa-bbbb-7ccc-8ddd-eeeeffff0002",
            cwd: "/Users/me/proj",
            title: "Draft the release notes",
            startedAt: now() - 86_400_000,
            updatedAt: now() - 7_200_000,
            messageCount: 12,
            sourceLabel: "Codex app",
            inSpace: true,
            availability: { state: "open_external", label: "Codex app" },
          },
          {
            provider: "claude",
            sessionId: "22222222-2222-4222-8222-222222222222",
            cwd: "/Users/me/proj",
            title: "Fix the flaky upload test",
            startedAt: now() - 3 * 86_400_000,
            updatedAt: now() - 2 * 86_400_000,
            messageCount: 18,
            sourceLabel: "Claude Code",
            inSpace: true,
          },
        ],
      };
    case "long": {
      // 80 settled turns: the pane opens on the newest four and pages the rest in as you scroll up.
      const turns: ThreadTurn[] = [];
      const items: ThreadItem[] = [];
      for (let n = 1; n <= 80; n++) {
        const t = turn(n, `Step ${n}: tighten the limiter for route ${n} and explain what changed.`);
        turns.push(t);
        items.push(
          item(t.turnId, "user_message", { text: t.text }),
          item(t.turnId, "file_read", { tool: "Read", path: `/Users/me/proj/src/routes/r${n}.ts`, input: { file_path: `/Users/me/proj/src/routes/r${n}.ts` } }),
          item(t.turnId, "command_execution", { tool: "Bash", command: `npm test -- r${n}`, output: "ok" }),
          item(t.turnId, "assistant_message", {
            text: `Route ${n} now allows 5 tries a minute.\n\n- The window slides per user.\n- \`Retry-After\` is in seconds.\n\nTurn ${n} of 80.`,
          }),
        );
      }
      const newest = turns.slice(-4);
      const ids = new Set(newest.map((t) => t.turnId));
      return {
        v2: true,
        run: run(),
        history: { turns, items },
        sharedDraft: { text: "Also add a test for the **Retry-After** header", rev: 3, deviceId: "iphone-1" },
        snapshot: {
          kind: "snapshot",
          seq: 900,
          thread: thread(),
          turns: newest,
          items: items.filter((i) => ids.has(i.turnId)),
          historyCursor: `t${newest[0]!.turnId}`,
          draft: { text: "Also add a test for the **Retry-After** header", rev: 3, deviceId: "iphone-1" },
        },
      };
    }
    case "composer":
      return {
        v2: true,
        run: run(),
        creating: true,
        draft:
          '## Rate limit the login route\n\nUse **express-rate-limit** and keep `Retry-After` in seconds:\n\n- 5 tries a minute\n  - per user, not per IP\n- [x] find the route\n- [ ] add the tests\n\n```ts\napp.use("/login", limiter({ max: 5, windowMs: 60_000 }));\n```\n> Ask before adding new dependencies.',
      };
    case "legacy": {
      const at = (k: number): number => T0 + k * 1000;
      const ev: AgentEvent[] = [
        { t: "message", role: "user", text: "Why does the login form fail on the second try?", at: at(0) },
        { t: "thinking", text: "**Checking the submit handler**\nIt appends the password twice.", at: at(9) },
        { t: "tool_call", tool: "Read", args: { file_path: "/Users/me/proj/src/auth/form.ts" }, id: "c1", at: at(10) },
        { t: "tool_result", id: "c1", result: "…", at: at(11) },
        { t: "tool_call", tool: "Bash", args: { command: "npm test -- src/auth" }, id: "c2", at: at(12) },
        { t: "tool_result", id: "c2", result: ANSI_OUT, isError: true, at: at(20) },
        {
          t: "tool_call",
          tool: "Edit",
          args: { file_path: "/Users/me/proj/src/auth/form.ts", old_string: "a\nb", new_string: "c" },
          id: "c3",
          at: at(30),
        },
        { t: "tool_result", id: "c3", result: "ok", at: at(31) },
        { t: "message", role: "assistant", text: SETTLED_REPLY, at: at(40) },
        {
          t: "usage",
          inputTokens: 120_000,
          outputTokens: 4_000,
          contextTokens: 52_000,
          contextWindow: 200_000,
          scope: "turn",
          at: at(41),
        },
        { t: "status", state: "done", at: at(125) },
      ];
      return { v2: false, run: run(), legacyEvents: ev };
    }
  }
}


/** A real thread exported to `thread.json` (not committed): `json` opens like the Core's snapshot (newest turns, the
 *  rest paged in), `jsonall` with every item loaded (a pane left open for hours). For measuring the pane on long threads. */
export function jsonScene(data: { thread: SnapshotResult["thread"]; turns: ThreadTurn[]; items: ThreadItem[] }, all: boolean): Scene {
  const turns = [...data.turns].sort((a, b) => a.ordinal - b.ordinal);
  const shown = all ? turns : turns.slice(-10);
  const ids = new Set(shown.map((t) => t.turnId));
  return {
    v2: true,
    run: run({ id: data.thread.threadId as AgentRun["id"] }),
    history: { turns, items: data.items },
    snapshot: {
      kind: "snapshot",
      seq: 10_000,
      thread: { ...data.thread, threadId: RUN as SnapshotResult["thread"]["threadId"] },
      turns: shown,
      items: data.items.filter((i) => ids.has(i.turnId)),
      historyCursor: all ? null : `t${shown[0]!.turnId}`,
    },
  };
}
