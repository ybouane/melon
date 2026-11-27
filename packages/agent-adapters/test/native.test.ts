/**
 * Native session parsers (docs/AGENT-SESSIONS.md §9.2, WP4): the byte-offset reader (partial last lines, zstd, cursor
 * checks, inode swaps), the Claude log parser (tool calls, results, compaction, sidechains and subagent files,
 * `/rewind` branches, titles) checked against the Agent SDK's own `getSessionMessages()` / `getSubagentMessages()`,
 * and the Codex rollout parser (response items vs ThreadItems, turn boundaries, aborts, compaction, zstd).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { cursorStatus, fileId, readLines, streamNative, tailHash, type NativeEvent } from "../src/native/index.js";
import { findNativeSessions } from "../src/sessions.js";
import { ClaudeLog, CodexLog, uid, writeSubagent } from "./native-fixtures.js";

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

async function events(provider: "claude" | "codex", path: string, from = 0, state?: unknown): Promise<{ events: NativeEvent[]; end: number; state: unknown; open?: string }> {
  const out: NativeEvent[] = [];
  let end = from;
  let st: unknown = state;
  let open: string | undefined;
  for await (const b of streamNative(provider, path, { from, state })) {
    out.push(...b.events);
    end = b.end;
    st = b.state;
    open = b.open;
  }
  return { events: out, end, state: st, ...(open ? { open } : {}) };
}
const items = (evs: NativeEvent[]) => evs.filter((e): e is Extract<NativeEvent, { t: "item" }> => e.t === "item");

// ── the reader ────────────────────────────────────────────────────────────────────────────────────────────────────

test("tail: byte offsets (multi-byte text), a truncated last line waits, then comes exactly once", async () => {
  const dir = tmp("melon-nat-");
  const p = join(dir, "a.jsonl");
  const l1 = JSON.stringify({ a: "héllo — ✓" });
  const l2 = JSON.stringify({ b: 2 });
  writeFileSync(p, `${l1}\n${l2}\n{"c":`);
  const got = [];
  for await (const l of readLines(p)) got.push(l);
  assert.deepEqual(got.map((l) => l.text), [l1, l2]);
  assert.equal(got[0]!.offset, 0);
  assert.equal(got[1]!.offset, Buffer.byteLength(l1) + 1);
  const end = got[1]!.end;
  assert.equal(end, Buffer.byteLength(`${l1}\n${l2}\n`));
  // The rest of the torn line arrives.
  appendFileSync(p, `3}\n{"d":4}\n`);
  const more = [];
  for await (const l of readLines(p, { from: end })) more.push(l.text);
  assert.deepEqual(more, [`{"c":3}`, `{"d":4}`]);
  // A finished file without a final newline: only when asked.
  writeFileSync(p, `${l1}\n${l2}`);
  const strict = [];
  for await (const l of readLines(p)) strict.push(l.text);
  const lax = [];
  for await (const l of readLines(p, { acceptUnterminated: true })) lax.push(l.text);
  assert.deepEqual(strict, [l1]);
  assert.deepEqual(lax, [l1, l2]);
});

test("tail: a zstd file reads with the same (decompressed) offsets; cursor checks: unchanged, append, rewrite, inode swap", async () => {
  const dir = tmp("melon-nat-");
  const p = join(dir, "r.jsonl");
  const body = Array.from({ length: 200 }, (_, i) => JSON.stringify({ i, pad: "x".repeat(i % 50) })).join("\n") + "\n";
  writeFileSync(p, body);
  const z = join(dir, "r.jsonl.zst");
  writeFileSync(z, (zlib as unknown as { zstdCompressSync(b: Buffer): Buffer }).zstdCompressSync(Buffer.from(body)));
  const plain: Array<[number, string]> = [];
  for await (const l of readLines(p)) plain.push([l.offset, l.text]);
  const comp: Array<[number, string]> = [];
  for await (const l of readLines(z)) comp.push([l.offset, l.text]);
  assert.deepEqual(comp, plain);
  const mid = plain[100]![0];
  const fromMid: number[] = [];
  for await (const l of readLines(z, { from: mid })) fromMid.push(l.offset);
  assert.equal(fromMid[0], mid);
  assert.equal(await tailHash(z, mid), await tailHash(p, mid));

  const id = fileId(p)!;
  const c = { dev: id.dev, ino: id.ino, size: id.size, mtimeMs: id.mtimeMs, offset: id.size, lastLineHash: (await tailHash(p, id.size))! };
  assert.equal((await cursorStatus(p, c)).status, "unchanged");
  assert.equal((await cursorStatus(p, undefined)).status, "new");
  appendFileSync(p, `{"more":1}\n`);
  assert.equal((await cursorStatus(p, c)).status, "append");
  // An atomic replace with the same prefix (another inode): still an append.
  const copy = join(dir, "copy.jsonl");
  copyFileSync(p, copy);
  appendFileSync(copy, `{"more":2}\n`);
  renameSync(copy, p);
  assert.notEqual(fileId(p)!.ino, id.ino);
  assert.equal((await cursorStatus(p, c)).status, "append");
  // Replaced with other bytes: a rewrite. So is a shrunk file.
  writeFileSync(copy, body.replace(`"i":3,`, `"i":33,`) + `{"more":3}\n`);
  renameSync(copy, p);
  assert.equal((await cursorStatus(p, c)).status, "rewrite");
  writeFileSync(p, body.slice(0, 100));
  assert.equal((await cursorStatus(p, c)).status, "rewrite");
  // The rollout was compressed (path moved): same bytes, so carry on.
  writeFileSync(p, body);
  assert.equal((await cursorStatus(z, c)).status, "append");
});

// ── Claude ────────────────────────────────────────────────────────────────────────────────────────────────────────

function claudeSession(cwd: string) {
  const log = new ClaudeLog(uid(), cwd);
  log.customTitle("Fix the build");
  const t1 = log.turn("Why does the build fail?", "Because of a missing import.");
  log.user("Fix it please");
  log.thinking("I'll edit the file.");
  const edit = log.tool("Edit", { file_path: `${cwd}/a.ts`, old_string: "a", new_string: "b" });
  log.result(edit, "The file has been updated.");
  const task = log.tool("Task", { subagent_type: "Explore", description: "Find usages", prompt: "Look for usages of a" });
  // Inline sidechain records (older CLIs).
  log.assistant([{ type: "text", text: "Searching…" }], "tool_use", { sidechain: true });
  const sideTool = log.tool("Grep", { pattern: "a" }, undefined, { sidechain: true });
  log.result(sideTool, "a.ts:1", { sidechain: true });
  log.result(task, "Found 1 usage.", { extra: { agentId: "agent1" } });
  log.text("Fixed.", "end_turn");
  log.turnDuration();
  log.compact(180_000, 31_000, "We fixed the build.");
  log.user("Now run the tests");
  const failing = log.tool("Bash", { command: "npm test" });
  log.result(failing, "1 failing", { isError: true, image: true });
  log.interrupted();
  log.aiTitle("Build fix and tests");
  return { log, t1 };
}

test("claude: turns, items, tool results, compaction (summary folded), inline sidechains, interrupts and titles", async () => {
  const dir = tmp("melon-natc-");
  const { log, t1 } = claudeSession("/tmp/proj");
  const p = log.pathIn(dir);
  log.write(p);
  const { events: evs, open } = await events("claude", p);
  const turns = evs.filter((e) => e.t === "turn");
  assert.deepEqual(turns.map((e) => (e as { text: string }).text), ["Why does the build fail?", "Fix it please", "Now run the tests"]);
  assert.equal((turns[0] as { nativeId?: string }).nativeId, t1.user);
  const ends = evs.filter((e): e is Extract<NativeEvent, { t: "end" }> => e.t === "end");
  assert.deepEqual(ends.map((e) => e.outcome), ["completed", "completed", "interrupted"]);
  assert.equal(open, undefined);
  const its = items(evs);
  const bash = its.find((i) => i.id === t1.tool)!;
  assert.equal(bash.type, "command_execution");
  assert.equal(bash.payload.command, `echo ${"Why does the build fail?".length}`);
  const upd = evs.find((e) => e.t === "update" && e.id === t1.tool) as Extract<NativeEvent, { t: "update" }>;
  assert.equal(upd.status, "completed");
  assert.match(String(upd.payload?.output), /^\d+/);
  assert.ok(its.some((i) => i.type === "reasoning" && i.payload.text === "Thinking about Why does the build fail?"));
  assert.ok(its.some((i) => i.type === "file_change" && i.payload.path === "/tmp/proj/a.ts"));
  const sub = its.find((i) => i.type === "subagent")!;
  assert.equal(sub.payload.subagentType, "Explore");
  const children = its.filter((i) => i.parent === sub.id);
  assert.deepEqual(children.map((c) => c.type), ["assistant_message", "file_search"]);
  assert.ok(evs.some((e) => e.t === "update" && e.id === `sc/${children[1]!.id.slice(3)}`));
  assert.ok(evs.some((e) => e.t === "update" && e.id === sub.id && e.payload?.taskId === "agent1"));
  const comp = its.find((i) => i.type === "compaction")!;
  assert.equal(comp.payload.preTokens, 180_000);
  assert.ok(evs.some((e) => e.t === "update" && e.id === comp.id && /We fixed the build/.test(String(e.payload?.summary))));
  const failed = evs.find((e) => e.t === "update" && e.status === "failed") as Extract<NativeEvent, { t: "update" }>;
  assert.equal(failed.payload?.isError, true);
  assert.ok(!JSON.stringify(evs).includes("iVBORw0KGgo"), "image data is never copied");
  const titles = evs.filter((e) => e.t === "meta" && e.title).map((e) => [(e as { titleKind?: string }).titleKind, (e as { title?: string }).title]);
  assert.deepEqual(titles, [["custom", "Fix the build"], ["ai", "Build fix and tests"]]);
  // No user item for the compact summary or a meta line, and no turn for the interrupt line.
  assert.ok(!turns.some((t) => /continued from a previous/.test((t as { text: string }).text)));
});

test("claude: parsing in slices (state carried between offsets) gives the same events as one pass", async () => {
  const dir = tmp("melon-natc-");
  const { log } = claudeSession("/tmp/proj2");
  const p = log.pathIn(dir);
  log.write(p);
  const whole = await events("claude", p);
  const offsets: number[] = [];
  for await (const l of readLines(p)) offsets.push(l.offset);
  for (const cut of [offsets[3]!, offsets[9]!, offsets[17]!]) {
    const a = await events("claude", p, 0);
    void a;
    const first: NativeEvent[] = [];
    let st: unknown;
    for await (const b of streamNative("claude", p, { to: cut })) {
      first.push(...b.events);
      st = b.state;
    }
    const second = await events("claude", p, cut, st);
    assert.deepEqual([...first, ...second.events], whole.events, `cut at ${cut}`);
  }
});

test("claude: /rewind — a turn hanging off an earlier record is a branch after that record; parallel tool results are not", async () => {
  const dir = tmp("melon-natc-");
  const log = new ClaudeLog(uid(), "/tmp/rw");
  const a = log.turn("first", "one");
  log.turn("second", "two");
  // Parallel tool calls: both results hang off their own call records (not a branch).
  log.user("third");
  const x = log.tool("Read", { file_path: "/a" });
  const xRec = log.last;
  const y = log.tool("Read", { file_path: "/b" });
  log.result(x, "A");
  const r2 = log.rec({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: y, content: "B" }] } }, { parent: xRec });
  void r2;
  log.text("done", "end_turn");
  // The rewind: back to just after the first answer, a new prompt.
  log.user("second, take two", { parent: a.answer });
  log.text("two again", "end_turn");
  const p = log.pathIn(dir);
  log.write(p);
  const { events: evs } = await events("claude", p);
  const branches = evs.filter((e): e is Extract<NativeEvent, { t: "branch" }> => e.t === "branch");
  assert.equal(branches.length, 1);
  assert.equal(branches[0]!.parent, a.answer);
  assert.equal(branches[0]!.after, a.answer);
});

test("claude: the parser agrees with the Agent SDK's getSessionMessages() and getSubagentMessages()", async () => {
  let sdk: typeof import("@anthropic-ai/claude-agent-sdk");
  try {
    sdk = await import("@anthropic-ai/claude-agent-sdk");
  } catch {
    return; // SDK not installed
  }
  const cfg = tmp("melon-natsdk-");
  const prev = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = cfg;
  try {
    const cwd = "/tmp/melon-sdk-oracle";
    const log = new ClaudeLog(uid(), cwd);
    const a = log.turn("first question", "first answer");
    log.turn("second question", "second answer");
    const task = log.tool("Agent", { subagent_type: "Explore", description: "Scan", prompt: "Scan the repo" });
    log.result(task, "Scanned.", { extra: { agentId: "a1b2c3" } });
    log.text("All done.", "end_turn");
    log.user("rewound question", { parent: a.answer });
    log.text("rewound answer", "end_turn");
    const p = log.pathIn(cfg);
    log.write(p);
    const agent = writeSubagent(p, "a1b2c3", task, log.sessionId, cwd, (s) => {
      s.user("Scan the repo");
      const g = s.tool("Glob", { pattern: "**/*.ts" });
      s.result(g, "a.ts\nb.ts");
      s.text("Two files.", "end_turn");
    });
    const { events: evs } = await events("claude", p);
    // Mine: the main chain's message ids, minus what the rewind superseded (everything after the branch point).
    const order: string[] = [];
    let cut = -1;
    for (const e of evs) {
      if (e.t === "branch") cut = order.lastIndexOf(e.after!) + 1;
      if (e.t === "branch" && cut > 0) order.splice(cut);
      if (e.t === "turn" && e.nativeId) order.push(e.nativeId);
      if (e.t === "item" && !e.parent) order.push(e.id.replace(/#\d+$/, ""));
    }
    const msgs = await sdk.getSessionMessages(log.sessionId, { dir: cwd });
    const want: string[] = [];
    for (const m of msgs) {
      const c = (m.message as { content?: unknown }).content;
      const blocks = (Array.isArray(c) ? c : [{ type: "text", text: c }]) as Array<Record<string, unknown>>;
      if (m.type === "assistant")
        for (const b of blocks) {
          if (b.type === "tool_use") want.push(String(b.id));
          else if ((b.type === "text" && String(b.text).trim()) || (b.type === "thinking" && String(b.thinking).trim())) want.push(m.uuid);
        }
      if (m.type === "user" && !blocks.some((b) => b.type === "tool_result")) want.push(m.uuid);
    }
    assert.ok(msgs.length > 0, "the SDK found the fixture session");
    assert.deepEqual(order, want);
    // Subagent transcript: the SDK's messages are the children Melon reads.
    const subMsgs = await sdk.getSubagentMessages(log.sessionId, "a1b2c3", { dir: cwd });
    const subWant = subMsgs.filter((m) => m.type === "assistant").flatMap((m) => ((m.message as { content: Array<Record<string, unknown>> }).content ?? []).map((b) => (b.type === "tool_use" ? `a1b2c3/${String(b.id)}` : `a1b2c3/${m.uuid}`)));
    const mine: string[] = [];
    const { streamSubagent } = await import("../src/native/index.js");
    for await (const b of streamSubagent({ agentId: "a1b2c3", path: agent, toolUseId: task })) for (const e of b.events) if (e.t === "item") mine.push(e.id);
    assert.ok(subMsgs.length > 0, "the SDK found the subagent transcript");
    assert.deepEqual(mine, subWant);
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prev;
  }
});

// ── Codex ─────────────────────────────────────────────────────────────────────────────────────────────────────────

test("codex: ThreadItem rollouts take tools from ThreadItems, messages dedupe across both record kinds; aborts and compaction", async () => {
  const dir = tmp("melon-natx-");
  const log = new CodexLog(uid(), "/tmp/cx", true);
  log.turn("t1", "List the files", "Two files.", { command: "ls -la" });
  log.compacted();
  log.turn("t2", "Stop that", "", { abort: true });
  const p = log.pathIn(dir);
  log.write(p);
  const { events: evs } = await events("codex", p);
  assert.deepEqual(evs.filter((e) => e.t === "turn").map((e) => (e as { turn: string }).turn), ["t1", "t2"]);
  assert.deepEqual(evs.filter((e) => e.t === "end").map((e) => (e as { outcome: string }).outcome), ["completed", "interrupted"]);
  const its = items(evs);
  // (The compaction record follows the turn it compacted.)
  assert.deepEqual(its.filter((i) => i.turn === "t1").map((i) => i.type), ["user_message", "reasoning", "command_execution", "assistant_message", "compaction"]);
  assert.equal(new Set(its.map((i) => i.id)).size, its.length, "one item per native id");
  const cmd = its.find((i) => i.type === "command_execution")!;
  assert.equal(cmd.payload.command, "ls -la");
  assert.equal(cmd.payload.cwd, "/tmp/cx");
  assert.equal(cmd.payload.exitCode, 0);
  assert.equal(cmd.payload.durationMs, 1000);
  assert.ok(its.some((i) => i.type === "compaction"));
  const end = evs.find((e) => e.t === "end") as Extract<NativeEvent, { t: "end" }>;
  assert.equal(end.usage?.inputTokens, 100);
});

test("codex: older rollouts (response items only, and no task events at all) and zstd", async () => {
  const dir = tmp("melon-natx-");
  const log = new CodexLog(uid(), "/tmp/cx2", false);
  log.turn("t1", "Run it", "Ran.");
  log.turn("t2", "Again", "Ran again.");
  const p = log.pathIn(dir);
  log.write(p);
  const { events: evs } = await events("codex", p);
  const its = items(evs);
  assert.deepEqual(its.filter((i) => i.turn === "t1").map((i) => i.type), ["user_message", "reasoning", "command_execution", "assistant_message"]);
  assert.ok(evs.some((e) => e.t === "update" && e.status === "completed" && e.payload?.exitCode === 0));
  // The same rollout compressed: identical events.
  const z = p + ".zst";
  writeFileSync(z, (zlib as unknown as { zstdCompressSync(b: Buffer): Buffer }).zstdCompressSync(Buffer.from(log.body())));
  assert.deepEqual((await events("codex", z)).events, evs);
  // No task events (the oldest rollouts): every user message is a turn.
  const legacy = join(dir, "legacy.jsonl");
  writeFileSync(
    legacy,
    [
      { type: "session_meta", payload: { id: "x", cwd: "/tmp/old" } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] } },
      { type: "event_msg", payload: { type: "user_message", message: "hi" } },
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "hello" }] } },
      { type: "event_msg", payload: { type: "agent_message", message: "hello" } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "bye" }] } },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n") + "\n",
  );
  const old = await events("codex", legacy);
  assert.deepEqual(old.events.filter((e) => e.t === "turn").length, 2);
  assert.deepEqual(items(old.events).map((i) => `${i.type}:${i.payload.text}`), ["user_message:hi", "assistant_message:hello", "user_message:bye"]);
});

test("listing: compressed Codex rollouts are listed (and searchable) like plain ones", async () => {
  const home = tmp("melon-natl-");
  const log = new CodexLog("01a1aaaa-bbbb-7ccc-8ddd-eeeeffff0001", "/tmp/zst-proj", true);
  log.turn("t1", "Compressed session prompt", "ok");
  const p = log.pathIn(home);
  log.write(p);
  writeFileSync(p + ".zst", (zlib as unknown as { zstdCompressSync(b: Buffer): Buffer }).zstdCompressSync(Buffer.from(log.body())));
  const { unlinkSync } = await import("node:fs");
  unlinkSync(p);
  const r = await findNativeSessions({ env: { CODEX_HOME: home, CLAUDE_CONFIG_DIR: join(home, "none") }, query: "compressed" });
  assert.equal(r.sessions.length, 1);
  assert.equal(r.sessions[0]!.sessionId, log.threadId);
});

test("claude: interleaved chains (a background continuation) are not a rewind: a prompt off the other chain's leaf supersedes nothing", async () => {
  const dir = tmp("melon-natc-");
  const log = new ClaudeLog(uid(), "/tmp/il");
  log.turn("first", "one");
  log.user("second");
  const a = log.tool("Bash", { command: "sleep 1" });
  const chainA = log.last;
  // Two chains progress at once: the tool result continues chain A while chain B (another continuation) answers.
  const b = log.text("B says hi", null);
  log.rec({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: a, content: "ok" }] } }, { parent: chainA });
  log.text("A finished", "end_turn");
  log.turnDuration();
  // The next prompt hangs off chain B's leaf.
  log.user("third", { parent: b });
  log.text("three");
  const p = log.pathIn(dir);
  log.write(p);
  const { events: evs } = await events("claude", p);
  assert.equal(evs.filter((e) => e.t === "branch").length, 0);
});

test("claude: a message sent while a turn runs (a queued_command attachment) is a user message in that turn", async () => {
  const dir = tmp("melon-natc-");
  const log = new ClaudeLog(uid(), "/tmp/q");
  log.turn("first", "one");
  log.user("go");
  log.tool("Bash", { command: "make" });
  log.rec({ type: "attachment", attachment: { type: "queued_command", prompt: "also fix the tint", source_uuid: "s-1", commandMode: "prompt", origin: { kind: "human" } } });
  // Not the person's words: other attachments, and commands queued by something else.
  log.rec({ type: "attachment", attachment: { type: "queued_command", prompt: "<task-notification>done</task-notification>", origin: { kind: "task-notification" } } });
  log.rec({ type: "attachment", attachment: { type: "edited_text_file", filename: "a.ts" } });
  log.text("done", "end_turn");
  const p = log.pathIn(dir);
  log.write(p);
  const { events: evs } = await events("claude", p);
  const users = items(evs).filter((i) => i.type === "user_message");
  assert.equal(users.length, 1);
  assert.equal(users[0]!.payload.text, "also fix the tint");
  assert.deepEqual(users[0]!.payload.steer, { uuid: "s-1", status: "delivered" });
  const turns = evs.filter((e) => e.t === "turn");
  assert.equal(users[0]!.turn, turns[turns.length - 1]!.turn, "it stays in the running turn");
  assert.equal(turns.length, 2, "it starts no turn of its own");
});

test("claude: AskUserQuestion is a question with its answers (from the tool result), not a raw tool call", async () => {
  const dir = tmp("melon-natq-");
  const log = new ClaudeLog(uid(), "/tmp/q");
  log.turn("first", "one");
  log.user("ask me");
  const qs = [{ question: "Which color?", header: "Color", options: [{ label: "Red" }, { label: "Blue", description: "calm" }], multiSelect: true }];
  const id = log.tool("AskUserQuestion", { questions: qs });
  log.result(id, 'User has answered your questions: "Which color?"="Red, Blue".', { extra: { questions: qs, answers: { "Which color?": "Red, Blue" } } });
  log.text("ok", "end_turn");
  const p = log.pathIn(dir);
  log.write(p);
  const { events: evs } = await events("claude", p);
  const q = items(evs).find((i) => i.type === "user_input_request")!;
  assert.ok(q, "a question item");
  assert.equal(q.payload.questions?.[0]?.question, "Which color?");
  assert.equal(q.payload.questions?.[0]?.options[1]?.description, "calm");
  assert.equal(q.payload.questions?.[0]?.multiSelect, true);
  const upd = evs.find((e) => e.t === "update" && (e as { id: string }).id === id) as Extract<NativeEvent, { t: "update" }>;
  assert.deepEqual(upd.payload?.answers, { "Which color?": ["Red", "Blue"] });
});

test("codex: request_user_input is a question with its answers, in rich and older rollouts", async () => {
  for (const rich of [true, false]) {
    const dir = tmp("melon-natxq-");
    const log = new CodexLog(uid(), "/tmp/cx", rich);
    log.turn("t1", "Plan it", "Here is the plan.");
    const questions = [{ id: "scope", header: "Scope", question: "How far?", options: [{ label: "Small", description: "" }, { label: "Big", description: "" }], isOther: true }];
    log.rec("response_item", { type: "function_call", name: "request_user_input", arguments: JSON.stringify({ questions }), call_id: "call_q" });
    log.rec("response_item", { type: "function_call_output", call_id: "call_q", output: JSON.stringify({ answers: { scope: { answers: ["Small"] } } }) });
    const p = log.pathIn(dir);
    log.write(p);
    const { events: evs } = await events("codex", p);
    const q = items(evs).find((i) => i.type === "user_input_request");
    assert.ok(q, `a question item (rich=${rich})`);
    assert.equal(q!.payload.questions?.[0]?.id, "scope");
    const upd = evs.find((e) => e.t === "update" && (e as { id: string }).id === "call_q") as Extract<NativeEvent, { t: "update" }>;
    assert.deepEqual(upd.payload?.answers, { scope: ["Small"] }, `answers (rich=${rich})`);
  }
});

test("claude: after Melon's turn (fenced), a background task's notice starts a continuation turn of its own", async () => {
  const dir = tmp("melon-natcont-");
  const log = new ClaudeLog(uid(), "/tmp/cont");
  log.turn("an old external question", "an old answer");
  const p = log.pathIn(dir);
  log.write(p);
  // Read up to here (the old turn is the parser's last), then Melon ran a turn of its own: the fence closes the turn.
  const before = await events("claude", p);
  const fenced = { ...(before.state as Record<string, unknown>), open: false, fenced: true };
  const from = before.end;
  log.user("<task-notification>\n<task-id>bg9</task-id>\n<status>completed</status>\n</task-notification>");
  log.text("The first suites passed. Starting the rest now.");
  log.write(p);
  const after = await events("claude", p, from, fenced);
  const turnEv = after.events.find((e) => e.t === "turn") as Extract<NativeEvent, { t: "turn" }> | undefined;
  assert.ok(turnEv?.continuation, "a continuation turn");
  const oldTurn = before.events.find((e) => e.t === "turn") as Extract<NativeEvent, { t: "turn" }>;
  const item = after.events.find((e) => e.t === "item") as { turn: string } | undefined;
  assert.equal(item?.turn, turnEv!.turn, "Claude's reply is in the new turn");
  assert.notEqual(item?.turn, oldTurn.turn, "not filed under the old one");
});

test("claude: records with no prompt of their own after Melon's turn start a new turn, never the old one", async () => {
  const dir = tmp("melon-natfence-");
  const log = new ClaudeLog(uid(), "/tmp/fence");
  log.turn("an old external question", "an old answer");
  const p = log.pathIn(dir);
  log.write(p);
  const before = await events("claude", p);
  const oldTurn = (before.events.find((e) => e.t === "turn") as { turn: string }).turn;
  log.text("Something Claude wrote with no user record before it.");
  log.write(p);
  const after = await events("claude", p, before.end, { ...(before.state as Record<string, unknown>), open: false, fenced: true });
  const item = after.events.find((e) => e.t === "item") as { turn: string } | undefined;
  assert.ok(item && item.turn !== oldTurn, "a new turn, not the fenced one");
});
