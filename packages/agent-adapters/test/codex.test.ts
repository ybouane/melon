import { test } from "node:test";
import assert from "node:assert/strict";
import { codexPolicyFor, mapCodexItem, unwrapShell } from "../src/codex.js";

test("unwrapShell strips the login-shell wrapper", () => {
  assert.equal(unwrapShell('/bin/zsh -lc "printf \'hi\' > a.txt\nls"'), "printf 'hi' > a.txt\nls");
  assert.equal(unwrapShell("/bin/bash -lc 'echo \"x\"'"), 'echo "x"');
  assert.equal(unwrapShell("git status"), "git status");
});

test("permission modes map to approval policy + sandbox", () => {
  assert.equal(codexPolicyFor("default").approvalPolicy, "untrusted");
  assert.equal(codexPolicyFor("plan").sandbox, "read-only");
  assert.equal(codexPolicyFor("bypassPermissions").sandbox, "danger-full-access");
});

test("file changes become Edit/Write tool calls the UI already understands", () => {
  const item = { id: "p1", type: "fileChange", changes: [{ path: "/w/a.ts", kind: { type: "update" }, diff: "@@\n-old\n+new1\n+new2\n" }] };
  const [call] = mapCodexItem(item, "started");
  assert.deepEqual(call, { t: "tool_call", tool: "Edit", args: { file_path: "/w/a.ts", old_string: "old", new_string: "new1\nnew2" }, id: "p1" });
  const done = mapCodexItem({ ...item, status: "completed" }, "completed");
  assert.deepEqual(done.map((e) => e.t), ["tool_result", "file_changed"]);
});

test("a failed command is flagged as an error result", () => {
  const [r] = mapCodexItem({ id: "c", type: "commandExecution", exitCode: 2, aggregatedOutput: "boom", status: "completed" }, "completed");
  assert.equal((r as { isError?: boolean }).isError, true);
});

import { ClaudePlanTracker, mapClaudeMessage } from "../src/claude.js";

test("Claude task tools fold into one plan", () => {
  const t = new ClaudePlanTracker();
  t.observe({ t: "tool_call", tool: "TaskCreate", args: { subject: "A" }, id: "1" });
  const p = t.observe({ t: "tool_call", tool: "TaskCreate", args: { subject: "B" }, id: "2" });
  assert.deepEqual(p?.steps.map((s) => s.text), ["A", "B"]);
  const u = t.observe({ t: "tool_call", tool: "TaskUpdate", args: { taskId: "1", status: "completed" }, id: "3" });
  assert.equal(u?.steps[0]?.status, "completed");
});

test("Claude thinking blocks and failed results are surfaced", () => {
  const th = mapClaudeMessage({ type: "assistant", message: { content: [{ type: "thinking", thinking: "hmm" }] } });
  assert.deepEqual(th, [{ t: "thinking", text: "hmm" }]);
  const r = mapClaudeMessage({ type: "result", subtype: "error_max_turns" });
  assert.equal(r[0]?.t, "message");
  assert.deepEqual(r.at(-1), { t: "status", state: "error" });
});

// ── the native runtime (WP3): fixture streams through a scripted app-server ───────────────────────────────────────

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderEvent } from "@melon/types";
import { CodexRpcClient } from "../src/codexRpc.js";
import { CodexMapper } from "../src/codex/map.js";
import { CodexRuntime, CodexThreadBusyError, localCodexLauncher, type CodexLauncher, type CodexRuntimeOptions } from "../src/codex/runtime.js";
import { findCodexBinary } from "../src/detect.js";

const FAKE = fileURLToPath(new URL("./fixtures/fake-codex-app-server.mjs", import.meta.url));

const until = async (cond: () => boolean, ms = 8000, what = "condition"): Promise<void> => {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

interface Fake {
  rt: CodexRuntime;
  events: ProviderEvent[];
  log(): Array<{ method?: string; params?: any; answer?: any }>;
  of<T extends ProviderEvent["t"]>(t: T): Array<Extract<ProviderEvent, { t: T }>>;
  done: Promise<void>;
}

function fakeLauncher(scenario: unknown): { launcher: CodexLauncher; logFile: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "melon-fcx-"));
  const scen = join(dir, "scenario.json");
  writeFileSync(scen, JSON.stringify(scenario));
  const logFile = join(dir, "log.jsonl");
  const launcher: CodexLauncher = {
    where: "on this Mac",
    local: true,
    resolveCwd: async (c) => c,
    spawn: async (cwd, env) => new CodexRpcClient(process.execPath, { args: [FAKE], cwd, env: { ...env, FAKE_CODEX_SCENARIO: scen, FAKE_CODEX_LOG: logFile } }),
  };
  return { launcher, logFile, dir };
}

async function fake(scenario: unknown, o: Partial<CodexRuntimeOptions> = {}): Promise<Fake> {
  const { launcher, logFile, dir } = fakeLauncher(scenario);
  const rt = await CodexRuntime.open({ mode: "start", cwd: dir, launcher, ...o });
  const events: ProviderEvent[] = [];
  const done = (async () => {
    for await (const e of rt.events) events.push(e);
  })();
  return {
    rt,
    events,
    done,
    log: () => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []),
    of: (t) => events.filter((e) => e.t === t) as never,
  };
}

const settled = (f: Fake) => until(() => f.of("turn.settled").length > 0, 8000, "turn.settled");

test("runtime: a turn's stream becomes typed items — reasoning, text, command (live output, exit, duration), patch (live, add/del), plan, diff, hook, usage", async () => {
  const cmd = { type: "commandExecution", id: "c1", command: "/bin/zsh -lc 'npm test'", cwd: "/w", status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null };
  const change = { path: "/w/a.ts", kind: { type: "update", move_path: null }, diff: "@@\n-a\n+b\n+c\n" };
  const f = await fake({
    turns: [
      [
        { notify: "item/started", params: { threadId: "$thread", turnId: "$turn", item: { type: "reasoning", id: "r1", summary: [], content: [] } } },
        { notify: "item/reasoning/summaryTextDelta", params: { threadId: "$thread", turnId: "$turn", itemId: "r1", delta: "Looking", summaryIndex: 0 } },
        { notify: "item/reasoning/summaryPartAdded", params: { threadId: "$thread", turnId: "$turn", itemId: "r1", summaryIndex: 1 } },
        { notify: "item/reasoning/summaryTextDelta", params: { threadId: "$thread", turnId: "$turn", itemId: "r1", delta: "Checking", summaryIndex: 1 } },
        { notify: "item/completed", params: { threadId: "$thread", turnId: "$turn", item: { type: "reasoning", id: "r1", summary: ["Looking", "Checking"], content: [] } } },
        { notify: "item/started", params: { threadId: "$thread", turnId: "$turn", item: cmd } },
        { notify: "item/commandExecution/outputDelta", params: { threadId: "$thread", turnId: "$turn", itemId: "c1", delta: "ok\n" } },
        { notify: "item/completed", params: { threadId: "$thread", turnId: "$turn", item: { ...cmd, status: "completed", exitCode: 0, aggregatedOutput: "ok\n", durationMs: 812 } } },
        { notify: "item/started", params: { threadId: "$thread", turnId: "$turn", item: { type: "fileChange", id: "f1", changes: [], status: "inProgress" } } },
        { notify: "item/fileChange/patchUpdated", params: { threadId: "$thread", turnId: "$turn", itemId: "f1", changes: [change] } },
        { notify: "item/completed", params: { threadId: "$thread", turnId: "$turn", item: { type: "fileChange", id: "f1", changes: [change], status: "completed" } } },
        { notify: "turn/plan/updated", params: { threadId: "$thread", turnId: "$turn", explanation: "Two steps", plan: [{ step: "A", status: "completed" }, { step: "B", status: "inProgress" }] } },
        { notify: "turn/diff/updated", params: { threadId: "$thread", turnId: "$turn", diff: "diff --git a/a.ts b/a.ts\n@@\n-a\n+b\n+c\n" } },
        { notify: "hook/started", params: { threadId: "$thread", turnId: "$turn", run: { id: "h1", eventName: "preToolUse", sourcePath: "/h/lint.sh", handlerType: "command", status: "running", entries: [] } } },
        { notify: "hook/completed", params: { threadId: "$thread", turnId: "$turn", run: { id: "h1", eventName: "preToolUse", sourcePath: "/h/lint.sh", handlerType: "command", status: "completed", durationMs: 30, entries: [{ kind: "feedback", text: "fine" }] } } },
        { notify: "item/started", params: { threadId: "$thread", turnId: "$turn", item: { type: "agentMessage", id: "m1", text: "", phase: null } } },
        { notify: "item/agentMessage/delta", params: { threadId: "$thread", turnId: "$turn", itemId: "m1", delta: "Hel" } },
        { notify: "item/agentMessage/delta", params: { threadId: "$thread", turnId: "$turn", itemId: "m1", delta: "lo" } },
        { notify: "item/completed", params: { threadId: "$thread", turnId: "$turn", item: { type: "agentMessage", id: "m1", text: "Hello", phase: null } } },
        {
          notify: "thread/tokenUsage/updated",
          params: {
            threadId: "$thread",
            turnId: "$turn",
            tokenUsage: {
              total: { totalTokens: 9000, inputTokens: 8000, cachedInputTokens: 500, outputTokens: 900, reasoningOutputTokens: 100 },
              last: { totalTokens: 5000, inputTokens: 4000, cachedInputTokens: 100, outputTokens: 200, reasoningOutputTokens: 50 },
              modelContextWindow: 200000,
            },
          },
        },
        { complete: "completed", durationMs: 4321 },
      ],
    ],
  });
  try {
    assert.equal(f.of("native")[0]?.nativeId, "019b0000-0000-7000-8000-00000000c0de");
    f.rt.dispatch({ turnId: "t1", text: "Fix it", promptUuid: "p-1" });
    await settled(f);
    const started = f.of("turn.started");
    assert.equal(started.length, 1, "one turn.started for the provider turn");
    assert.deepEqual(started[0], { t: "turn.started", providerTurnId: "turn-1", promptUuid: "p-1" });
    const start = f.log().find((l) => l.method === "turn/start")!;
    assert.equal(start.params.clientUserMessageId, "p-1");
    assert.equal(start.params.input.at(-1).text, "Fix it");

    const opened = new Map(f.of("item.open").map((e) => [e.key, e]));
    assert.equal(opened.get("r1")?.type, "reasoning");
    assert.deepEqual(f.of("item.append").filter((e) => e.key === "r1").map((e) => e.text), ["Looking", "\n\n", "Checking"]);
    assert.equal(opened.get("c1")?.type, "command_execution");
    assert.equal(opened.get("c1")?.payload.command, "npm test");
    assert.deepEqual(f.of("command.output"), [{ t: "command.output", key: "c1", chunk: "ok\n" }]);
    const cDone = f.of("item.update").find((e) => e.key === "c1" && e.status)!;
    assert.equal(cDone.status, "completed");
    assert.equal(cDone.payload?.exitCode, 0);
    assert.equal(cDone.payload?.durationMs, 812);
    assert.equal(cDone.payload?.output, "ok\n");

    const live = f.of("item.update").find((e) => e.key === "f1" && !e.status)!;
    assert.deepEqual(live.payload?.changes?.[0], { path: "/w/a.ts", kind: "modify", add: 2, del: 1, diff: change.diff }, "the live patch carries add/del");
    const fDone = f.of("item.update").find((e) => e.key === "f1" && e.status)!;
    assert.equal(fDone.status, "completed");
    assert.equal(fDone.payload?.tool, "Edit");
    assert.equal(fDone.payload?.path, "/w/a.ts");

    assert.deepEqual(opened.get("plan")?.payload.steps, [{ text: "A", status: "completed" }, { text: "B", status: "in_progress" }]);
    assert.equal(opened.get("plan")?.status, "running");
    assert.equal(opened.get("diff")?.type, "checkpoint");
    assert.deepEqual([opened.get("diff")?.payload.live, opened.get("diff")?.payload.files, opened.get("diff")?.payload.added, opened.get("diff")?.payload.removed], [true, 1, 2, 1]);
    assert.equal(opened.get("hook-h1")?.type, "hook");
    const hDone = f.of("item.update").find((e) => e.key === "hook-h1")!;
    assert.deepEqual(hDone.payload?.hook, { name: "lint.sh", event: "preToolUse", outcome: "completed", output: "fine" });
    assert.equal(opened.get("m1")?.type, "assistant_message");
    assert.equal(f.of("item.update").find((e) => e.key === "m1")?.payload?.text, "Hello");

    const usage = f.of("usage")[0]!;
    assert.equal(usage.usage.scope, "session");
    assert.equal(usage.usage.inputTokens, 8000);
    assert.deepEqual(usage.context, { tokens: 5000, window: 200000 });
    assert.deepEqual(await f.rt.contextUsage(), { tokens: 5000, window: 200000 });
    const s = f.of("turn.settled")[0]!;
    assert.equal(s.outcome, "completed");
    assert.equal(s.providerTurnId, "turn-1");
    assert.deepEqual(s.usage, { inputTokens: 4000, outputTokens: 200, cachedInputTokens: 100, reasoningTokens: 50, scope: "turn", durationMs: 4321 });
    assert.ok(f.of("limits").some((e) => e.limit.window === "five_hour" && e.limit.used === 0.42), "the plan windows are read at start");
  } finally {
    await f.rt.release();
  }
});

test("runtime: approvals become requests answered through respond; Codex settling one itself (serverRequest/resolved) resolves it", async () => {
  const f = await fake({
    turns: [
      [
        { request: "item/commandExecution/requestApproval", params: { threadId: "$thread", turnId: "$turn", itemId: "c9", command: "/bin/zsh -lc 'rm -rf build'", cwd: "/w", reason: "cleanup", startedAtMs: 1, environmentId: null, kind: "command" } },
        { request: "item/tool/requestUserInput", noWait: true, params: { threadId: "$thread", turnId: "$turn", itemId: "q1", isBlocking: true, autoResolutionMs: null, questions: [{ id: "color", header: "Pick", question: "Which?", isOther: false, isSecret: false, options: [{ label: "Red" }] }] } },
        { sleep: 50 },
        { resolve: true },
        { complete: "completed" },
      ],
    ],
  });
  try {
    f.rt.dispatch({ turnId: "t1", text: "clean", promptUuid: "p" });
    await until(() => f.of("request").length === 1, 8000, "the approval");
    const r = f.of("request")[0]!;
    assert.equal(r.kind, "approval");
    assert.deepEqual(r.payload, { tool: "Bash", args: { command: "rm -rf build", cwd: "/w" }, reason: "cleanup" });
    assert.equal(r.resumable, false);
    await f.rt.respond(r.requestId, { decision: "allow", remember: true });
    await until(() => f.of("request").length === 2, 8000, "the question");
    const q = f.of("request")[1]!;
    assert.equal(q.kind, "question");
    assert.equal(q.payload.questions?.[0]?.options[0]?.label, "Red");
    await until(() => f.of("request.resolved").length === 1, 8000, "request.resolved");
    assert.deepEqual(f.of("request.resolved")[0], { t: "request.resolved", requestId: q.requestId, by: "provider" });
    await settled(f);
    const answer = f.log().find((l) => l.method === "item/commandExecution/requestApproval")!;
    assert.deepEqual(answer.answer, { decision: "acceptForSession" });
    // The settled request isn't answered again.
    await f.rt.respond(q.requestId, { decision: "allow", answers: { color: ["Red"] } });
    assert.notEqual(r.requestId.split(".")[0], "", "request ids are namespaced per process (JSON-RPC ids restart)");
  } finally {
    await f.rt.release();
  }
});

test("runtime: steer goes into the running turn with expectedTurnId; a stale id is refused (the Core re-queues it)", async () => {
  const f = await fake({ turns: [[{ hold: true }, { complete: "completed" }]] });
  try {
    f.rt.dispatch({ turnId: "t1", text: "go", promptUuid: "p" });
    await until(() => f.of("turn.started").length === 1);
    await assert.rejects(f.rt.steer("late", "s-stale", "turn-999"), /expected active turn/);
    assert.equal(f.of("steer.delivered").length, 0);
    await f.rt.steer("more", "s-1", "turn-1");
    const steer = f.log().find((l) => l.method === "turn/steer" && l.params.expectedTurnId === "turn-1")!;
    assert.equal(steer.params.clientUserMessageId, "s-1");
    assert.equal(steer.params.input.at(-1).text, "more");
    await settled(f);
    assert.ok(f.of("steer.delivered").every((e) => e.promptUuid === "s-1") && f.of("steer.delivered").length >= 1);
    // After the turn ended there is nothing to steer into.
    await assert.rejects(f.rt.steer("after", "s-2"), /No turn is running/);
  } finally {
    await f.rt.release();
  }
});

test("runtime: interrupt goes to the provider turn and the turn settles interrupted", async () => {
  const f = await fake({ turns: [[{ hold: true }]] });
  try {
    f.rt.dispatch({ turnId: "t1", text: "go", promptUuid: "p" });
    await until(() => f.of("turn.started").length === 1);
    await f.rt.interrupt("turn-1");
    await settled(f);
    assert.equal(f.of("turn.settled")[0]?.outcome, "interrupted");
    assert.deepEqual(f.log().find((l) => l.method === "turn/interrupt")?.params, { threadId: "019b0000-0000-7000-8000-00000000c0de", turnId: "turn-1" });
  } finally {
    await f.rt.release();
  }
});

test("runtime: resume skips the history (excludeTurns); release unsubscribes, ends the process and reports the exit", async () => {
  const f = await fake({ turns: [] }, { mode: "resume", resumeId: "019b0000-0000-7000-8000-0000000000aa" });
  const resume = f.log().find((l) => l.method === "thread/resume")!;
  assert.equal(resume.params.threadId, "019b0000-0000-7000-8000-0000000000aa");
  assert.equal(resume.params.excludeTurns, true);
  assert.equal(f.of("native")[0]?.nativeId, "019b0000-0000-7000-8000-0000000000aa");
  assert.ok(f.rt.pid(), "a local app-server reports its pid");
  await f.rt.release();
  await f.done;
  assert.ok(f.log().some((l) => l.method === "thread/unsubscribe"), "release unsubscribes first");
  assert.equal(f.events.at(-1)?.t, "exit");
});

test("runtime: Melon's MCP bridge goes to Codex as an mcp_servers.<name> override on start, resume and fork; none without it", async () => {
  const melon = { command: "/opt/melon/melon-mcp", args: ["--stdio"], env: { MELON_MCP_TOKEN_FILE: "/tmp/tok" } };
  for (const mode of ["start", "resume", "fork"] as const) {
    const f = await fake({ turns: [] }, { mode, ...(mode === "start" ? {} : { resumeId: "019b-src" }), mcpServers: { melon } });
    const method = mode === "start" ? "thread/start" : `thread/${mode}`;
    assert.deepEqual(f.log().find((l) => l.method === method)?.params.config, { "mcp_servers.melon": melon }, method);
    await f.rt.release();
  }
  const plain = await fake({ turns: [] });
  assert.equal("config" in (plain.log().find((l) => l.method === "thread/start")?.params ?? {}), false, "no config without MCP");
  await plain.rt.release();
});

test("runtime: Codex's active-writer refusal is a typed CodexThreadBusyError at open (never a half-started runtime)", async () => {
  const { launcher } = fakeLauncher({ busy: true, turns: [] });
  await assert.rejects(CodexRuntime.open({ mode: "resume", resumeId: "019b-held", cwd: tmpdir(), launcher }), (e: unknown) => e instanceof CodexThreadBusyError && e.code === "native_session_busy" && e.nativeId === "019b-held");
});

test("runtime: the app-server dying mid-turn fails the turn with a plain reason, then exits", async () => {
  const f = await fake({ turns: [[{ sleep: 30 }, { crash: 3 }]] });
  f.rt.dispatch({ turnId: "t1", text: "go", promptUuid: "p" });
  await f.done;
  const s = f.of("turn.settled")[0]!;
  assert.equal(s.outcome, "failed");
  assert.match(s.message ?? "", /exited unexpectedly \(3\)/);
  assert.equal(f.events.at(-1)?.t, "exit");
  assert.throws(() => f.rt.dispatch({ turnId: "t2", text: "again", promptUuid: "p2" }), /isn't running/);
});

test("mapper: a subagent thread's items nest under the spawning call, and its turn ending doesn't settle Melon's turn", () => {
  const m = new CodexMapper({ where: "on this Mac", now: () => 1000 });
  m.threadId = "main";
  assert.equal(m.turnStarted("t1").length, 1);
  const spawnCall = { type: "collabAgentToolCall", id: "k1", tool: "spawnAgent", status: "inProgress", senderThreadId: "main", receiverThreadIds: ["child"], prompt: "Explore the parser\nin depth", model: null, reasoningEffort: null, agentsStates: {} };
  const [open] = m.notification("item/started", { threadId: "main", turnId: "t1", item: spawnCall });
  assert.equal(open?.t === "item.open" && open.type, "subagent");
  assert.equal(open?.t === "item.open" && open.payload.description, "Explore the parser");
  const child = m.notification("item/started", { threadId: "child", turnId: "ct", item: { type: "commandExecution", id: "x", command: "ls", cwd: "/w", status: "inProgress" } });
  assert.deepEqual(child.map((e) => e.t === "item.open" && [e.key, e.parentKey]), [["child/x", "k1"]]);
  assert.deepEqual(m.notification("turn/completed", { threadId: "child", turn: { id: "ct", status: "completed" } }), []);
  assert.deepEqual(m.notification("item/started", { threadId: "stranger", turnId: "z", item: { type: "agentMessage", id: "q", text: "" } }), [], "threads it didn't spawn are ignored");
  const done = m.notification("item/completed", { threadId: "main", turnId: "t1", item: { ...spawnCall, status: "completed", agentsStates: { child: { status: "completed", message: "Found 3 parsers" } } } });
  assert.equal(done[0]?.t === "item.update" && done[0].payload?.summary, "Found 3 parsers");
  const end = m.notification("turn/completed", { threadId: "main", turn: { id: "t1", status: "failed", error: { message: "You've hit your usage limit. Try again later." } } });
  const s = end.find((e) => e.t === "turn.settled");
  assert.equal(s?.t === "turn.settled" && s.outcome, "failed");
  assert.equal(s?.t === "turn.settled" && s.failure?.kind, "usage_limit");
  assert.ok(end.some((e) => e.t === "item.open" && e.type === "error"), "the failure is a row in the turn too");
});

test("mapper: a command still running when its turn completes keeps reporting into that turn (background terminal)", () => {
  const m = new CodexMapper({ where: "on this Mac" });
  m.threadId = "main";
  m.pendingTurn = "melon-turn-1";
  m.turnStarted("t1");
  m.notification("item/started", { threadId: "main", turnId: "t1", item: { type: "commandExecution", id: "srv", command: "npm run dev", cwd: "/w", status: "inProgress" } });
  const end = m.notification("turn/completed", { threadId: "main", turn: { id: "t1", status: "completed" } });
  assert.deepEqual(end.filter((e) => e.t === "item.update"), [{ t: "item.update", key: "srv", payload: { background: true } }]);
  assert.deepEqual(m.notification("item/commandExecution/outputDelta", { threadId: "main", turnId: "t1", itemId: "srv", delta: "ready\n" }), [{ t: "command.output", key: "srv", chunk: "ready\n", turnId: "melon-turn-1" }]);
  const done = m.notification("item/completed", { threadId: "main", turnId: "t1", item: { type: "commandExecution", id: "srv", command: "npm run dev", cwd: "/w", status: "completed", exitCode: 0, aggregatedOutput: "ready\n", durationMs: 9000 } });
  assert.equal(done[0]?.t === "item.update" && done[0].turnId, "melon-turn-1");
  assert.equal(done[0]?.t === "item.update" && done[0].status, "completed");
});

test("mapper: retried errors are a live retry banner; warnings and reroutes are notices; file approvals preview the patch", () => {
  const m = new CodexMapper({ where: "on this Mac" });
  m.threadId = "main";
  m.turnStarted("t1");
  const r = m.notification("error", { threadId: "main", turnId: "t1", willRetry: true, error: { message: "stream disconnected" } });
  assert.deepEqual(r, [{ t: "live", phase: "retrying", retry: { attempt: 1, why: "stream disconnected" } }]);
  const rr = m.notification("model/rerouted", { threadId: "main", turnId: "t1", fromModel: "gpt-a", toModel: "gpt-b", reason: "x" });
  assert.equal(rr[0]?.t === "item.open" && rr[0].payload.notice, "reroute");
  m.notification("item/started", { threadId: "main", turnId: "t1", item: { type: "fileChange", id: "f", status: "inProgress", changes: [{ path: "/w/new.ts", kind: { type: "add" }, diff: "+x\n+y\n" }] } });
  const req = m.request("item/fileChange/requestApproval", { threadId: "main", turnId: "t1", itemId: "f", reason: "write" });
  assert.equal(req?.payload.tool, "Write");
  assert.equal((req?.payload.args as { file_path: string }).file_path, "/w/new.ts");
  assert.deepEqual(req?.answer({ decision: "deny" }), { decision: "decline" });
  assert.deepEqual(req?.cancel(), { decision: "cancel" });
  // An added file's `diff` is its content: every line counts as added.
  const done = m.notification("item/completed", { threadId: "main", turnId: "t1", item: { type: "fileChange", id: "f", status: "completed", changes: [{ path: "/w/new.ts", kind: { type: "add" }, diff: "x\n\n- y\n" }] } });
  assert.deepEqual(done[0]?.t === "item.update" && done[0].payload?.changes?.map((c) => [c.kind, c.add, c.del]), [["create", 3, 0]]);
  // Subagent threads announced with thread/started never replace the native ref.
  assert.deepEqual(m.notification("thread/started", { thread: { id: "child-2", path: "/x" } }), []);
});

// ── the real app-server: Codex's writer lock (temp CODEX_HOME; never the owner's ~/.codex) ────────────────────────

test("real codex: a second app-server can't take a thread the first holds (native_session_busy); after release it can", { timeout: 120_000 }, async (t) => {
  const bin = process.env.MELON_SKIP_CODEX_BIN ? null : await findCodexBinary();
  if (!bin) return t.skip("codex isn't installed");
  const home = mkdtempSync(join(tmpdir(), "melon-cxhome-"));
  const cwd = mkdtempSync(join(tmpdir(), "melon-cxcwd-"));
  const env = { CODEX_HOME: home };
  const a = await CodexRuntime.open({ mode: "start", cwd, env, launcher: localCodexLauncher(bin) });
  const events: ProviderEvent[] = [];
  void (async () => {
    for await (const e of a.events) events.push(e);
  })();
  try {
    // Codex writes the rollout with the first turn (signed out here, so the turn fails; the thread exists).
    a.dispatch({ turnId: "t", text: "hi", promptUuid: "p" });
    const sessions = join(home, "sessions");
    const rollout = (): boolean => {
      const walk = (d: string): boolean => existsSync(d) && readdirSync(d, { withFileTypes: true }).some((x) => (x.isDirectory() ? walk(join(d, x.name)) : x.name.endsWith(".jsonl")));
      return walk(sessions);
    };
    await until(rollout, 30_000, "the rollout file");
    const started = events.find((e) => e.t === "turn.started");
    if (started?.t === "turn.started") await a.interrupt(started.providerTurnId).catch(() => {});
    const id = a.nativeId!;
    await assert.rejects(CodexRuntime.open({ mode: "resume", resumeId: id, cwd, env, launcher: localCodexLauncher(bin) }), (e: unknown) => e instanceof CodexThreadBusyError);
    await a.release();
    const b = await CodexRuntime.open({ mode: "resume", resumeId: id, cwd, env, launcher: localCodexLauncher(bin) });
    assert.equal(b.nativeId, id, "the released thread resumes in the second app-server");
    await b.release();
  } finally {
    a.forceClose();
    await a.exited();
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

// ── live (opt-in): a real Codex turn, then a resume of the same thread ────────────────────────────────────────────

test("live codex (MELON_LIVE_AGENTS=1): start, answer, release, resume the same thread, answer again", { timeout: 240_000 }, async (t) => {
  if (process.env.MELON_LIVE_AGENTS !== "1") return t.skip("set MELON_LIVE_AGENTS=1");
  const bin = await findCodexBinary();
  if (!bin) return t.skip("codex isn't installed");
  const cwd = mkdtempSync(join(tmpdir(), "melon-cxlive-"));
  const turn = async (rt: CodexRuntime, text: string): Promise<{ text: string; settled: Extract<ProviderEvent, { t: "turn.settled" }> }> => {
    const evs: ProviderEvent[] = [];
    const it = rt.events[Symbol.asyncIterator]();
    rt.dispatch({ turnId: text, text, promptUuid: `p-${text.length}` });
    for (;;) {
      const n = await it.next();
      if (n.done) throw new Error("exited");
      evs.push(n.value);
      if (n.value.t === "turn.settled") {
        const msg = evs.filter((e) => e.t === "item.update" && e.payload?.text !== undefined).map((e) => (e.t === "item.update" ? e.payload?.text : "")).join("");
        return { text: msg, settled: n.value };
      }
    }
  };
  const a = await CodexRuntime.open({ mode: "start", cwd, permissionMode: "default", launcher: localCodexLauncher(bin) });
  const one = await turn(a, "Reply with exactly the word: melon");
  assert.equal(one.settled.outcome, "completed", one.settled.message);
  assert.match(one.text, /melon/i);
  const id = a.nativeId!;
  await a.release();
  const b = await CodexRuntime.open({ mode: "resume", resumeId: id, cwd, permissionMode: "default", launcher: localCodexLauncher(bin) });
  const two = await turn(b, "What word did you reply with? Answer with just that word.");
  assert.equal(two.settled.outcome, "completed", two.settled.message);
  assert.match(two.text, /melon/i);
  await b.release();
});

// ── native ids: what the live stream records = what the rollout parser reads back (WP4 dedupe) ───────────────────

import { CodexRolloutParser } from "../src/native/codexRollout.js";
import type { NativeEvent } from "../src/native/types.js";

test("native ids: live items and the provider turn carry the ids the rollout parser produces for the same records", () => {
  const thread = "01a20ae0-8ac5-7661-8f7a-b3328c442ff5";
  const turn = "01a20ae0-8b4e-7321-be20-a506b5c2451a";
  // The app-server's view (live notifications) …
  const live = [
    { type: "userMessage", id: "01a20ae0-9405-7210-a4c4-3fadd0c4b638", clientId: null, content: [{ type: "text", text: "do it" }] },
    { type: "reasoning", id: "rs_0c2c01", summary: ["Planning the change"], content: [] },
    { type: "agentMessage", id: "msg_0c2c42d45bf730b8016b04d525b92487d1ace09432aec1be99", text: "I'll run it." },
    { type: "commandExecution", id: "exec-1d00c438-2ac8-4216-ba6a-d0fa1a68f090", command: "/bin/zsh -lc 'echo hi'", cwd: "/w", status: "completed", exitCode: 0, aggregatedOutput: "hi\n", durationMs: 9 },
    { type: "fileChange", id: "exec-c5e015c2-a739-4fb1-8f1c-5a5530c352e0", status: "completed", changes: [{ path: "/w/note.txt", kind: { type: "add" }, diff: "x\n" }] },
    { type: "mcpToolCall", id: "call_mcp_77", server: "github", tool: "search", status: "completed", arguments: {}, result: { content: [] } },
    { type: "webSearch", id: "ws_0c2c99", query: "melon" },
    { type: "agentMessage", id: "msg_0c2c42d45bf730b8016b04d52e0fb487d1ae0ee22163d740f1", text: "ok" },
  ];
  const m = new CodexMapper({ where: "on this Mac" });
  m.threadId = thread;
  const evs: ProviderEvent[] = [...m.notification("turn/started", { threadId: thread, turn: { id: turn } })];
  for (const item of live) {
    evs.push(...m.notification("item/started", { threadId: thread, turnId: turn, item }));
    evs.push(...m.notification("item/completed", { threadId: thread, turnId: turn, item }));
  }
  evs.push(...m.notification("turn/completed", { threadId: thread, turn: { id: turn, status: "completed" } }));

  // … and the same records as the rollout file has them (a rich rollout: item_completed ThreadItems).
  const rec = (type: string, payload: unknown) => JSON.stringify({ timestamp: "2026-11-24T00:07:00.000Z", type, payload });
  const done = (item: unknown) => rec("event_msg", { type: "item_completed", thread_id: thread, turn_id: turn, item });
  const lines = [
    rec("session_meta", { id: thread, cwd: "/w", originator: "melon" }),
    rec("event_msg", { type: "task_started", turn_id: turn }),
    rec("response_item", { type: "message", id: "msg_user_1", role: "user", content: [{ type: "input_text", text: "do it" }] }),
    done({ type: "UserMessage", id: live[0]!.id, content: [{ type: "Text", text: "do it" }] }),
    rec("response_item", { type: "reasoning", id: "rs_0c2c01", summary: [{ type: "summary_text", text: "Planning the change" }] }),
    done({ type: "AgentMessage", id: live[2]!.id, content: [{ type: "Text", text: "I'll run it." }], phase: "commentary" }),
    rec("response_item", { type: "message", id: live[2]!.id, role: "assistant", content: [{ type: "output_text", text: "I'll run it." }] }),
    rec("response_item", { type: "custom_tool_call", id: "ctc_1", call_id: "call_ecba", name: "exec", input: "echo hi" }),
    done({ type: "CommandExecution", id: live[3]!.id, command: ["/bin/zsh", "-lc", "echo hi"], cwd: "file:///w", status: "completed", aggregated_output: "hi\n", exit_code: 0 }),
    rec("response_item", { type: "custom_tool_call_output", id: "ctco_1", call_id: "call_ecba", output: "hi" }),
    done({ type: "FileChange", id: live[4]!.id, changes: { "/w/note.txt": { type: "add", content: "x\n" } }, status: "completed" }),
    done({ type: "McpToolCall", id: "call_mcp_77", server: "github", tool: "search", status: "completed", arguments: {} }),
    done({ type: "WebSearch", id: "ws_0c2c99", query: "melon" }),
    done({ type: "AgentMessage", id: live[7]!.id, content: [{ type: "Text", text: "ok" }], phase: "final_answer" }),
    rec("event_msg", { type: "task_complete", turn_id: turn }),
  ];
  const parser = new CodexRolloutParser(undefined, true);
  const parsed: NativeEvent[] = [];
  let offset = 0;
  for (const text of lines) {
    parser.line({ offset, end: offset + text.length + 1, text }, parsed);
    offset += text.length + 1;
  }

  // The turn: Melon's own turn is matched by its provider turn id.
  const started = evs.find((e) => e.t === "turn.started");
  assert.deepEqual(parsed.filter((e) => e.t === "turn").map((e) => (e.t === "turn" ? e.turn : "")), [started?.t === "turn.started" ? started.providerTurnId : "?"]);
  // Every item: the same native id, with the same item type (Melon's own user message is the turn's user item).
  const fromLive = new Map(evs.flatMap((e) => (e.t === "item.open" && e.nativeId ? [[e.nativeId, e.type] as const] : [])));
  const fromFile = new Map(parsed.flatMap((e) => (e.t === "item" && e.type !== "user_message" ? [[e.id, e.type] as const] : [])));
  assert.deepEqual([...fromLive].sort(), [...fromFile].sort());
  assert.equal(fromLive.size, 7);
});
