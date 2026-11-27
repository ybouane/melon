/**
 * The native Claude runtime (docs/AGENT-SESSIONS.md §10.4, WP2): recorded real SDK streams replayed through it
 * (fixtures/claude/*.jsonl, written with MELON_RECORD_AGENT=1 and sanitized), plus scripted streams for the steer,
 * interrupt, hold and background cases, partial-JSON tool input and the task output tail.
 */
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { ProviderEvent } from "@melon/types";
import { ClaudeRuntime, type ClaudeQuery, type ClaudeRuntimeOptions, type ClaudeSdk } from "../src/claude/runtime.js";
import { parsePartialJson, partialFields } from "../src/claude/partialJson.js";
import { tailTaskOutput } from "../src/claude/taskOutputTail.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Msg = Record<string, any>;
const here = dirname(fileURLToPath(import.meta.url));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, ms = 5000, what = "condition"): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`);
    await sleep(5);
  }
}

/** Collects a runtime's events. */
function collect(rt: ClaudeRuntime): { evs: ProviderEvent[]; done: Promise<void> } {
  const evs: ProviderEvent[] = [];
  const done = (async () => {
    for await (const e of rt.events) evs.push(e);
  })();
  return { evs, done };
}

// ── a query the test drives by hand ────────────────────────────────────────────────────────────────────────────

class ManualQuery implements ClaudeQuery {
  inputs: Msg[] = [];
  out: Msg[] = [];
  private wake: (() => void) | null = null;
  closed = false;
  interrupts: unknown[] = [];
  stopped: string[] = [];
  cancelled: string[] = [];
  /** cancelAsyncMessage's answer per uuid (default: true = it was still queued). */
  cancelAnswer = (_uuid: string): boolean => true;
  constructor(
    readonly prompt: AsyncIterable<unknown>,
    readonly options: Msg,
  ) {
    void (async () => {
      for await (const m of prompt) {
        this.inputs.push(m as Msg);
        this.poke();
      }
    })();
  }
  private poke(): void {
    const w = this.wake;
    this.wake = null;
    w?.();
  }
  push(...m: Msg[]): void {
    this.out.push(...m);
    this.poke();
  }
  async *[Symbol.asyncIterator](): AsyncIterator<Msg> {
    for (;;) {
      while (this.out.length) {
        yield this.out.shift()!;
        await new Promise((r) => setImmediate(r));
      }
      if (this.closed) return;
      await new Promise<void>((r) => (this.wake = r));
    }
  }
  async interrupt(o?: unknown): Promise<unknown> {
    this.interrupts.push(o);
    return { still_queued: [] };
  }
  async stopTask(id: string): Promise<void> {
    this.stopped.push(id);
  }
  async cancelAsyncMessage(uuid: string): Promise<boolean> {
    this.cancelled.push(uuid);
    return this.cancelAnswer(uuid);
  }
  async getContextUsage(): Promise<Msg> {
    return { totalTokens: 1234, maxTokens: 200000, categories: [{ name: "Messages", tokens: 1000, kind: "used" }, { name: "Free space", tokens: 5, kind: "free" }] };
  }
  async setModel(): Promise<void> {}
  async setPermissionMode(): Promise<void> {}
  close(): void {
    this.closed = true;
    this.poke();
  }
  /** Call a hook the runtime registered. */
  hook(name: string, input: Msg = {}): Promise<unknown> {
    const fn = this.options.hooks?.[name]?.[0]?.hooks?.[0];
    return fn ? fn(input, undefined, { signal: new AbortController().signal }) : Promise.resolve({});
  }
}

function manual(opts: Partial<ClaudeRuntimeOptions> = {}): { rt: ClaudeRuntime; q: () => ManualQuery; evs: ProviderEvent[]; done: Promise<void> } {
  let q: ManualQuery | null = null;
  const sdk: ClaudeSdk = { query: ({ prompt, options }) => (q = new ManualQuery(prompt, options)) };
  const rt = new ClaudeRuntime({ cwd: tmpdir(), mode: "start", sdk, startTimeoutMs: 60_000, ...opts });
  const { evs, done } = collect(rt);
  return { rt, q: () => q!, evs, done };
}

const of = <T extends ProviderEvent["t"]>(evs: ProviderEvent[], t: T) => evs.filter((e): e is Extract<ProviderEvent, { t: T }> => e.t === t);
const lifecycle = (uuid: string, state: string): Msg => ({ type: "command_lifecycle", command_uuid: uuid, state, uuid: randomUUID() });
const init = (sid: string, uuids: string[]): Msg => ({ type: "system", subtype: "init", session_id: sid, slash_commands: ["compact"], permissionMode: "default", user_message_uuids: uuids, uuid: randomUUID() });
const text = (msgId: string, t: string, extra: Msg = {}): Msg => ({ type: "assistant", message: { id: msgId, content: [{ type: "text", text: t }] }, parent_tool_use_id: null, uuid: randomUUID(), ...extra });
const result = (uuids: string[], extra: Msg = {}): Msg => ({
  type: "result",
  subtype: "success",
  is_error: false,
  result: "",
  num_turns: 1,
  duration_ms: 10,
  total_cost_usd: 0.01,
  usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 },
  modelUsage: { m: { contextWindow: 200000 } },
  user_message_uuids: uuids,
  uuid: randomUUID(),
  ...extra,
});

// ── replaying recorded streams ─────────────────────────────────────────────────────────────────────────────────

interface Line {
  dir: "in" | "out" | "hook" | "ctl";
  t: number;
  m: Msg;
}

/** Replays a recording: outputs flow until the next recorded input, which waits for the runtime's own offer (its
 *  uuids replace the recorded ones in everything after). Hooks are called as Claude Code called them; a `ctl`
 *  interrupt line waits for the runtime's interrupt. */
class ReplaySdk implements ClaudeSdk {
  q: ReplayQuery | null = null;
  constructor(private lines: Line[]) {}
  query(o: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> }): ClaudeQuery {
    return (this.q = new ReplayQuery(this.lines, o.prompt, o.options));
  }
}
class ReplayQuery extends ManualQuery {
  private map = new Map<string, string>();
  private started = new Set<string>();
  constructor(
    private lines: Line[],
    prompt: AsyncIterable<unknown>,
    options: Msg,
  ) {
    super(prompt, options);
    for (const l of lines) if (l.m?.type === "command_lifecycle" && l.m.state === "started") this.started.add(l.m.command_uuid);
    // A steer the recording never saw started was still queued when Melon withdrew it.
    this.cancelAnswer = (uuid) => {
      const recorded = [...this.map].find(([, v]) => v === uuid)?.[0];
      return !!recorded && !this.started.has(recorded);
    };
  }
  private rewrite<T>(v: T): T {
    let s = JSON.stringify(v);
    for (const [a, b] of this.map) s = s.split(a).join(b);
    return JSON.parse(s) as T;
  }
  override async *[Symbol.asyncIterator](): AsyncIterator<Msg> {
    let k = 0;
    for (const l of this.lines) {
      if (this.closed) return;
      if (l.dir === "in") {
        const i = k++;
        await until(() => this.inputs.length > i || this.closed, 10_000, `input ${i}`);
        if (this.closed) return;
        this.map.set(String(l.m.uuid), String(this.inputs[i]!.uuid));
      } else if (l.dir === "hook") await this.hook(l.m.name, this.rewrite(l.m.input));
      else if (l.dir === "ctl") await until(() => this.interrupts.length > 0 || this.closed, 10_000, "interrupt");
      else {
        yield this.rewrite(l.m);
        await new Promise((r) => setImmediate(r));
      }
    }
    await until(() => this.closed, 30_000, "close");
  }
}

const fixture = (name: string): Line[] =>
  readFileSync(join(here, "fixtures", "claude", name), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Line);

test("fixture tools-steer: Write/Edit/Bash rows, early paths, real turn ids, steer delivered, a late steer unread", async () => {
  const sdk = new ReplaySdk(fixture("tools-steer.jsonl"));
  const rt = new ClaudeRuntime({ cwd: "/tmp/fixture", mode: "start", sessionId: randomUUID(), sdk });
  const { evs, done } = collect(rt);
  const p1 = randomUUID();
  rt.dispatch({ turnId: "T1", promptUuid: p1, text: "write, edit, bash" });
  await until(() => evs.some((e) => e.t === "item.open" && e.payload.tool === "Bash"), 5000, "Bash row");
  const s1 = randomUUID();
  await rt.steer("Also end your reply with the word BANANA.", s1);
  await until(() => of(evs, "turn.settled").length === 1, 5000, "turn 1");
  const p2 = randomUUID();
  rt.dispatch({ turnId: "T2", promptUuid: p2, text: "Reply with just: two" });
  // Sent before Claude even took the prompt: Claude queues it, and the one-step turn ends without reading it.
  const s2 = randomUUID();
  await rt.steer("Also add the word FOUR.", s2);
  await until(() => of(evs, "turn.settled").length === 2, 5000, "turn 2");
  assert.ok(of(evs, "item.append").some((e) => e.kind === "text" && e.text === "two"));
  await rt.release();
  await done;

  // Real turn ids: the prompt uuid, reported when Claude Code took the prompt.
  assert.deepEqual(of(evs, "turn.started").map((e) => e.providerTurnId), [p1, p2]);
  assert.equal(sdk.q!.inputs[0]!.uuid, p1, "the offered prompt carries the turn's uuid");
  assert.equal(sdk.q!.inputs[1]!.priority, "next", "a steer is offered with priority next (now cancels tool calls in flight)");
  assert.equal(of(evs, "native").length, 1);
  // Write: a created file; Edit: exact counts and a diff from the structured patch; the path shows while streaming.
  const opens = of(evs, "item.open");
  const write = opens.find((e) => e.payload.tool === "Write")!;
  const edit = opens.find((e) => e.payload.tool === "Edit")!;
  const updates = of(evs, "item.update");
  const early = updates.find((e) => e.key === write.key && e.payload?.path && !e.payload.output);
  assert.ok(early, "the path is shown before the call is complete");
  assert.ok(evs.indexOf(early!) < evs.findIndex((e) => e.t === "item.open" && e.key === write.key && (e.payload.input as Msg)?.content), "early path comes first");
  const writeDone = updates.find((e) => e.key === write.key && e.payload?.output)!;
  assert.equal(writeDone.payload!.changes![0]!.kind, "create");
  const editDone = updates.find((e) => e.key === edit.key && e.payload?.output)!;
  assert.deepEqual([editDone.payload!.changes![0]!.add, editDone.payload!.changes![0]!.del], [1, 1]);
  assert.match(editDone.payload!.changes![0]!.diff ?? "", /-alpha\n\+beta/);
  assert.equal(editDone.turnId, "T1");
  const bash = opens.find((e) => e.payload.tool === "Bash")!;
  const bashDone = updates.find((e) => e.key === bash.key && e.status === "completed")!;
  assert.equal(bashDone.payload!.exitCode, 0);
  assert.equal(bashDone.payload!.output, "hi");
  assert.equal(opens.find((e) => e.key === bash.key && e.payload.command)?.payload.command, "sleep 3; echo hi");
  assert.ok(of(evs, "item.append").some((e) => e.key === bash.key && e.kind === "tool_input"), "tool input streams");
  // Steers: the first one Claude read (folded into the turn), the second came as the turn ended: unread.
  assert.deepEqual(of(evs, "steer.delivered").map((e) => e.promptUuid), [s1]);
  assert.deepEqual(of(evs, "steer.unread").map((e) => e.promptUuid), [s2]);
  assert.ok(evs.findIndex((e) => e.t === "steer.unread") < evs.lastIndexOf(of(evs, "turn.settled")[1]!), "unread before the turn settles");
  assert.ok(sdk.q!.cancelled.includes(s2), "the late steer was withdrawn from Claude's queue");
  const final = updates.filter((e) => e.status === "completed" && e.payload?.text);
  assert.ok(final.some((e) => e.payload!.text === "OK\n\nBANANA"));
  // Text items get their transcript record uuid.
  assert.ok(opens.some((e) => e.type === "assistant_message" && e.nativeId));
  assert.deepEqual(of(evs, "turn.settled").map((e) => e.outcome), ["completed", "completed"]);
  const usage = of(evs, "usage");
  assert.ok(usage.some((u) => u.usage.inputTokens > 0 && u.context?.window === 1000000));
  assert.ok(usage.some((u) => u.context?.categories?.length), "getContextUsage refines the meter after the turn");
  assert.ok(usage.every((u) => !u.context?.categories?.some((c) => c.name === "Free space")));
});

test("fixture subagent-interrupt: a background agent holds the turn, Stop ends it interrupted and stops the agent", async () => {
  const sdk = new ReplaySdk(fixture("subagent-interrupt.jsonl"));
  const rt = new ClaudeRuntime({ cwd: "/tmp/fixture", mode: "start", sessionId: randomUUID(), sdk });
  const { evs, done } = collect(rt);
  rt.dispatch({ turnId: "T1", promptUuid: randomUUID(), text: "run an agent" });
  const agentKey = () => of(evs, "item.open").find((e) => e.type === "subagent")?.key;
  await until(() => of(evs, "live").some((e) => e.hint === "Waiting for a background agent…"), 5000, "hold");
  assert.equal(of(evs, "turn.settled").length, 0, "the turn stays open while the background agent works");
  assert.equal(rt.hasBackgroundWork(), true);
  const key = agentKey()!;
  const launched = of(evs, "item.update").find((e) => e.key === key && e.payload?.taskId)!;
  assert.equal(launched.payload!.background, true);
  assert.ok(!of(evs, "item.update").some((e) => e.key === key && e.payload?.output), "the async-launch metadata isn't shown as output");
  // Children of the subagent nest under it.
  await until(() => of(evs, "item.open").some((e) => e.parentKey === key), 5000, "child row");
  await rt.interrupt();
  await until(() => of(evs, "turn.settled").length === 1, 5000, "settle");
  assert.equal(of(evs, "turn.settled")[0]!.outcome, "interrupted");
  assert.deepEqual(sdk.q!.stopped, [launched.payload!.taskId]);
  assert.deepEqual(sdk.q!.interrupts, [{ cancelQueued: true }]);
  // The agent's row settles after its turn ended (the update names the turn).
  await until(() => of(evs, "item.update").some((e) => e.key === key && e.status === "interrupted"), 5000, "agent row stopped");
  assert.equal(of(evs, "item.update").find((e) => e.key === key && e.status === "interrupted")!.turnId, "T1");
  await until(() => !rt.hasBackgroundWork(), 5000, "no background work");
  await rt.release();
  await done;
  assert.equal(of(evs, "turn.settled").length, 1, "the wake Claude ran after the stop isn't a second settle");
  const child = of(evs, "item.open").find((e) => e.parentKey === key && e.nativeId)!;
  assert.equal(child.nativeId, `${launched.payload!.taskId}/${child.key}`, "subagent rows: <agentId>/<tool_use id>");
  assert.ok(of(evs, "item.open").some((e) => e.key === key && e.nativeId === key), "a tool call's native id is its tool_use id");
  const prog = of(evs, "item.update").find((e) => e.key === key && e.payload?.toolUses);
  assert.ok(prog && prog.payload!.tokens! > 0 && prog.payload!.lastTool === "Bash", "task progress fills tokens / tool uses / last tool");
});

test("native ids match the importer's (native/types.ts): record uuid(#block), tool_use id, <agentId>/<id> in a subagent", async () => {
  const { rt, q, evs, done } = manual({ extraOptions: () => ({ mcpServers: { melon: { fresh: true } } }) });
  const p = randomUUID();
  rt.dispatch({ turnId: "T1", promptUuid: p, text: "go" });
  await until(() => !!q() && q().inputs.length === 1);
  assert.equal(q().inputs[0]!.uuid, p, "the offered prompt's uuid is the user record's uuid");
  assert.deepEqual(q().options.mcpServers, { melon: { fresh: true } }, "extra options are built per query()");
  const rec = randomUUID();
  const multi = randomUUID();
  const sub = randomUUID();
  q().push(
    lifecycle(p, "started"),
    { type: "assistant", message: { id: "m1", content: [{ type: "text", text: "a" }] }, parent_tool_use_id: null, uuid: rec },
    { type: "assistant", message: { id: "m2", content: [{ type: "thinking", thinking: "t" }, { type: "tool_use", id: "toolu_T", name: "Agent", input: { description: "d" } }] }, parent_tool_use_id: null, uuid: multi },
    { type: "system", subtype: "task_started", task_id: "agent9", tool_use_id: "toolu_T", description: "d", task_type: "local_agent", session_id: "S", uuid: randomUUID() },
    { type: "assistant", message: { id: "m3", content: [{ type: "tool_use", id: "toolu_C", name: "Read", input: { file_path: "/x" } }] }, parent_tool_use_id: "toolu_T", agent_id: "agent9", uuid: sub },
    { type: "assistant", message: { id: "m4", content: [{ type: "text", text: "child" }] }, parent_tool_use_id: "toolu_T", uuid: sub + "x" },
    result([p]),
  );
  await until(() => of(evs, "turn.settled").length === 1);
  const nid = (pred: (e: Extract<ProviderEvent, { t: "item.open" }>) => boolean) => of(evs, "item.open").filter(pred).map((e) => e.nativeId).filter(Boolean);
  assert.deepEqual(nid((e) => e.payload.text === "a"), [rec]);
  assert.deepEqual(nid((e) => e.type === "reasoning"), [`${multi}#0`]);
  assert.deepEqual(nid((e) => e.key === "toolu_T"), ["toolu_T"]);
  assert.deepEqual(nid((e) => e.key === "toolu_C"), ["agent9/toolu_C"], "a subagent's tool call (agent_id on the frame)");
  assert.deepEqual(nid((e) => e.payload.text === "child"), [`agent9/${sub}x`], "a subagent's record (agent from its parent task)");
  await rt.release();
  await done;
});

// ── scripted streams ───────────────────────────────────────────────────────────────────────────────────────────

test("options: chosen session id, hooks, hook events, progress summaries, per-task stop; fork and resume", async () => {
  const sid = randomUUID();
  const a = manual({ sessionId: sid, model: "claude-sonnet-4-6", effort: "low", env: { FOO: "bar" } });
  a.rt.dispatch({ turnId: "T1", promptUuid: randomUUID(), text: "hi" });
  await until(() => !!a.q(), 2000, "query");
  const o = a.q().options;
  assert.equal(o.sessionId, sid);
  assert.equal(o.resume, undefined);
  assert.equal(o.includeHookEvents, true);
  assert.equal(o.agentProgressSummaries, true);
  assert.equal(o.perTaskStopAffordance, true);
  assert.equal(o.includePartialMessages, true);
  assert.ok(o.hooks.Stop && o.hooks.SubagentStart);
  assert.equal(o.env.FOO, "bar");
  assert.equal(typeof o.spawnClaudeCodeProcess, "function");
  assert.deepEqual(o.thinking, { type: "adaptive", display: "summarized" });
  await a.rt.release();

  const f = manual({ mode: "fork", resumeId: "src-session", resumeSessionAt: "rec-uuid", sessionId: sid });
  f.rt.dispatch({ turnId: "T1", promptUuid: randomUUID(), text: "hi" });
  await until(() => !!f.q(), 2000, "query");
  assert.deepEqual([f.q().options.resume, f.q().options.forkSession, f.q().options.resumeSessionAt, f.q().options.sessionId], ["src-session", true, "rec-uuid", sid]);
  await f.rt.release();

  const r = manual({ mode: "resume", resumeId: "s1", sessionId: sid, resumeInterrupted: true });
  r.rt.dispatch({ turnId: "T1", promptUuid: randomUUID(), text: "hi" });
  await until(() => !!r.q(), 2000, "query");
  assert.equal(r.q().options.resume, "s1");
  assert.equal(r.q().options.sessionId, undefined, "resume keeps the session's own id");
  assert.equal(r.q().options.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN, "1");
  await r.rt.release();
});

test("turn.started waits for Claude to take the prompt (command_lifecycle started)", async () => {
  const { rt, q, evs, done } = manual();
  const p = randomUUID();
  rt.dispatch({ turnId: "T1", promptUuid: p, text: "hi" });
  await until(() => !!q() && q().inputs.length === 1, 2000, "offer");
  q().push(lifecycle(p, "queued"));
  await sleep(20);
  assert.equal(of(evs, "turn.started").length, 0, "queued isn't started");
  q().push(lifecycle(p, "started"));
  await until(() => of(evs, "turn.started").length === 1, 2000, "started");
  assert.deepEqual(of(evs, "turn.started")[0], { t: "turn.started", providerTurnId: p, promptUuid: p });
  q().push(init("S", [p]), text("m1", "hello"), result([p]));
  await until(() => of(evs, "turn.settled").length === 1, 2000, "settle");
  assert.equal(of(evs, "native")[0]!.nativeId, "S");
  await rt.release();
  await done;
});

test("steer: echoed in user_message_uuids → delivered; dropped by Claude → unread", async () => {
  const { rt, q, evs, done } = manual();
  const p = randomUUID();
  rt.dispatch({ turnId: "T1", promptUuid: p, text: "hi" });
  await until(() => !!q() && q().inputs.length === 1, 2000, "offer");
  q().push(lifecycle(p, "started"), init("S", [p]));
  await until(() => of(evs, "turn.started").length === 1);
  const s1 = randomUUID();
  const s2 = randomUUID();
  await rt.steer("one", s1);
  await rt.steer("two", s2);
  assert.equal(q().inputs[1]!.uuid, s1);
  assert.equal(q().inputs[1]!.priority, "next");
  q().push({ type: "system", subtype: "status", status: "requesting", user_message_uuids: [p, s1], uuid: randomUUID() });
  await until(() => of(evs, "steer.delivered").length === 1, 2000, "delivered");
  assert.equal(of(evs, "steer.delivered")[0]!.promptUuid, s1);
  q().push(lifecycle(s2, "cancelled"));
  await until(() => of(evs, "steer.unread").length === 1, 2000, "unread");
  assert.equal(of(evs, "steer.unread")[0]!.promptUuid, s2);
  q().push(text("m1", "ok"), result([p, s1]));
  await until(() => of(evs, "turn.settled").length === 1, 2000, "settle");
  assert.equal(q().cancelled.length, 0, "nothing left to withdraw");
  // After the turn: a steer has nothing to go into.
  await assert.rejects(rt.steer("late", randomUUID()), /ended/);
  await rt.release();
  await done;
});

test("steer: still queued at the Stop hook → withdrawn and unread before the turn settles", async () => {
  const { rt, q, evs, done } = manual();
  const p = randomUUID();
  rt.dispatch({ turnId: "T1", promptUuid: p, text: "hi" });
  await until(() => !!q() && q().inputs.length === 1);
  q().push(lifecycle(p, "started"), init("S", [p]), text("m1", "hello"));
  await until(() => of(evs, "turn.started").length === 1);
  const s = randomUUID();
  await rt.steer("too late", s);
  await q().hook("Stop", { hook_event_name: "Stop" });
  assert.deepEqual(q().cancelled, [s]);
  assert.deepEqual(of(evs, "steer.unread").map((e) => e.promptUuid), [s]);
  q().push(result([p]));
  await until(() => of(evs, "turn.settled").length === 1);
  assert.ok(evs.findIndex((e) => e.t === "steer.unread") < evs.findIndex((e) => e.t === "turn.settled"));
  await rt.release();
  await done;
});

test("steer: Claude already took it when the result came → the turn waits for that answer (one settle, two usages)", async () => {
  const { rt, q, evs, done } = manual();
  const p = randomUUID();
  rt.dispatch({ turnId: "T1", promptUuid: p, text: "hi" });
  await until(() => !!q() && q().inputs.length === 1);
  q().cancelAnswer = () => false; // already dequeued: Claude runs it as its next native turn
  q().push(lifecycle(p, "started"), init("S", [p]), text("m1", "first"));
  await until(() => of(evs, "turn.started").length === 1);
  const s = randomUUID();
  await rt.steer("and this", s);
  q().push(result([p]));
  await until(() => of(evs, "live").some((e) => e.hint === "Reading your message…"), 2000, "held");
  assert.equal(of(evs, "turn.settled").length, 0);
  q().push(lifecycle(s, "started"), init("S", [s]), text("m2", "second"), result([s]));
  await until(() => of(evs, "turn.settled").length === 1, 2000, "settle");
  assert.deepEqual(of(evs, "steer.delivered").map((e) => e.promptUuid), [s]);
  assert.equal(of(evs, "steer.unread").length, 0);
  assert.equal(of(evs, "usage").filter((u) => u.usage.inputTokens > 0).length, 2, "each native turn's usage counted once");
  assert.ok(of(evs, "item.open").some((e) => e.payload.text === "second"), "the steer's answer is in the same Melon turn");
  await rt.release();
  await done;
});

test("steer: a held turn whose steer never runs ends after the hold guard", async () => {
  const { rt, q, evs, done } = manual({ steerHoldMs: 80 });
  const p = randomUUID();
  rt.dispatch({ turnId: "T1", promptUuid: p, text: "hi" });
  await until(() => !!q() && q().inputs.length === 1);
  q().cancelAnswer = () => false;
  q().push(lifecycle(p, "started"), text("m1", "first"));
  await until(() => of(evs, "turn.started").length === 1);
  await rt.steer("x", randomUUID());
  q().push(result([p]));
  await until(() => of(evs, "turn.settled").length === 1, 2000, "guard");
  assert.equal(of(evs, "turn.settled")[0]!.outcome, "completed");
  await rt.release();
  await done;
});

test("interrupt while a foreground subagent runs: ends interrupted (never completed), queued work cancelled", async () => {
  const { rt, q, evs, done } = manual();
  const p = randomUUID();
  rt.dispatch({ turnId: "T1", promptUuid: p, text: "go" });
  await until(() => !!q() && q().inputs.length === 1);
  q().push(lifecycle(p, "started"), init("S", [p]), {
    type: "assistant",
    message: { id: "m1", content: [{ type: "tool_use", id: "toolu_A", name: "Agent", input: { description: "Explore", subagent_type: "Explore", prompt: "look" } }] },
    parent_tool_use_id: null,
    uuid: randomUUID(),
  });
  q().push({ type: "system", subtype: "task_started", task_id: "t1", tool_use_id: "toolu_A", description: "Explore", subagent_type: "Explore", task_type: "local_agent", is_backgrounded: false, session_id: "S", uuid: randomUUID() });
  q().push({ type: "system", subtype: "task_progress", task_id: "t1", tool_use_id: "toolu_A", description: "Explore", usage: { total_tokens: 900, tool_uses: 3, duration_ms: 4000 }, last_tool_name: "Read", summary: "Reading the auth module", session_id: "S", uuid: randomUUID() });
  await until(() => of(evs, "item.update").some((e) => e.payload?.summary === "Reading the auth module"), 2000, "progress");
  const prog = of(evs, "item.update").find((e) => e.payload?.summary)!;
  assert.deepEqual([prog.key, prog.payload!.tokens, prog.payload!.toolUses, prog.payload!.elapsedMs, prog.payload!.lastTool], ["toolu_A", 900, 3, 4000, "Read"]);
  assert.equal(rt.hasBackgroundWork(), false, "a foreground agent isn't background work");
  await rt.interrupt();
  assert.deepEqual(q().interrupts, [{ cancelQueued: true }]);
  assert.deepEqual(q().stopped, [], "a foreground agent stops with the interrupt itself");
  q().push({ type: "system", subtype: "task_notification", task_id: "t1", tool_use_id: "toolu_A", status: "stopped", output_file: "", summary: "Explore", session_id: "S", uuid: randomUUID() });
  q().push({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_A", content: "Interrupted", is_error: true }] }, parent_tool_use_id: null, tool_use_result: { interrupted: true }, uuid: randomUUID() });
  q().push(result([p], { subtype: "error_during_execution", is_error: true, errors: ["aborted"] }));
  await until(() => of(evs, "turn.settled").length === 1, 2000, "settle");
  const s = of(evs, "turn.settled")[0]!;
  assert.equal(s.outcome, "interrupted");
  assert.equal(s.failure, undefined);
  assert.equal(of(evs, "item.update").find((e) => e.key === "toolu_A" && e.status)?.status, "interrupted");
  await rt.release();
  await done;
});

test("background Bash: the turn settles with background work; the row settles later with its output file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-bg-"));
  const outFile = join(dir, "b1.output");
  writeFileSync(outFile, "build ok\n");
  const { rt, q, evs, done } = manual();
  const p = randomUUID();
  rt.dispatch({ turnId: "T1", promptUuid: p, text: "go" });
  await until(() => !!q() && q().inputs.length === 1);
  q().push(lifecycle(p, "started"), {
    type: "assistant",
    message: { id: "m1", content: [{ type: "tool_use", id: "toolu_B", name: "Bash", input: { command: "make", run_in_background: true } }] },
    parent_tool_use_id: null,
    uuid: randomUUID(),
  });
  q().push({ type: "system", subtype: "task_started", task_id: "b1", tool_use_id: "toolu_B", description: "make", task_type: "local_bash", is_backgrounded: true, session_id: "S", uuid: randomUUID() });
  q().push({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_B", content: "Command running in background with ID: b1", is_error: false }] }, parent_tool_use_id: null, tool_use_result: { backgroundTaskId: "b1" }, uuid: randomUUID() });
  q().push(text("m2", "started it"), result([p]));
  await until(() => of(evs, "turn.settled").length === 1, 2000, "settle");
  assert.equal(of(evs, "turn.settled")[0]!.backgroundWork, true);
  assert.equal(rt.hasBackgroundWork(), true);
  assert.ok(!of(evs, "item.update").some((e) => e.key === "toolu_B" && e.status), "the row keeps running past its call");
  q().push({ type: "system", subtype: "task_notification", task_id: "b1", tool_use_id: "toolu_B", status: "completed", output_file: outFile, summary: "make", session_id: "S", uuid: randomUUID() });
  await until(() => of(evs, "item.update").some((e) => e.key === "toolu_B" && e.payload?.output === "build ok\n"), 2000, "final output");
  const fin = of(evs, "item.update").find((e) => e.key === "toolu_B" && e.status === "completed")!;
  assert.equal(fin.turnId, "T1");
  assert.equal(rt.hasBackgroundWork(), false);
  await rt.release();
  await done;
});

test("failures, hooks, notices, images, live phases", async () => {
  const stored: string[] = [];
  const { rt, q, evs, done } = manual({ storeImage: (i) => (stored.push(i.mime), { mime: i.mime, ref: "img-1.png" }), env: { SECRET_TOKEN: "sk-verysecretvalue" } });
  const p = randomUUID();
  rt.dispatch({ turnId: "T1", promptUuid: p, text: "go" });
  await until(() => !!q() && q().inputs.length === 1);
  q().push(
    lifecycle(p, "started"),
    { type: "system", subtype: "api_retry", attempt: 1, max_retries: 10, retry_delay_ms: 500, error_status: 529, error: "overloaded", uuid: randomUUID() },
    { type: "system", subtype: "thinking_tokens", estimated_tokens: 1200, estimated_tokens_delta: 10, uuid: randomUUID() },
    { type: "system", subtype: "hook_started", hook_id: "h1", hook_name: "lint", hook_event: "PostToolUse", uuid: randomUUID() },
    { type: "system", subtype: "hook_response", hook_id: "h1", hook_name: "lint", hook_event: "PostToolUse", output: "", stdout: "", stderr: "", outcome: "success", uuid: randomUUID() },
    { type: "system", subtype: "hook_started", hook_id: "h2", hook_name: "lint", hook_event: "PreToolUse", uuid: randomUUID() },
    { type: "system", subtype: "hook_response", hook_id: "h2", hook_name: "lint", hook_event: "PreToolUse", output: "2 errors", stdout: "", stderr: "", exit_code: 1, outcome: "error", uuid: randomUUID() },
    { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 182000, post_tokens: 31000 }, uuid: randomUUID() },
    { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "toolu_S", name: "mcp__shots__take", input: {} }] }, parent_tool_use_id: null, uuid: randomUUID() },
    { type: "tool_progress", tool_use_id: "toolu_S", tool_name: "mcp__shots__take", parent_tool_use_id: null, elapsed_time_seconds: 2.5, uuid: randomUUID() },
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_S", content: [{ type: "text", text: "shot" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }] }] }, parent_tool_use_id: null, uuid: randomUUID() },
    { type: "tool_use_summary", summary: "Took a screenshot", preceding_tool_use_ids: ["toolu_S"], uuid: randomUUID() },
    { type: "system", subtype: "permission_denied", tool_name: "Bash", tool_use_id: "toolu_X", decision_reason: "auto mode", message: "denied", uuid: randomUUID() },
    { type: "assistant", message: { id: "m2", content: [{ type: "text", text: "Not logged in · Please run /login (sk-verysecretvalue)" }] }, parent_tool_use_id: null, error: "authentication_failed", uuid: randomUUID() },
    result([p], { subtype: "success", is_error: true, result: "Not logged in" }),
  );
  await until(() => of(evs, "turn.settled").length === 1, 2000, "settle");
  assert.ok(of(evs, "live").some((e) => e.phase === "retrying" && e.retry?.attempt === 1 && e.retry.max === 10 && e.retry.why === "Overloaded"), "retry from attempt 1");
  assert.ok(of(evs, "live").some((e) => e.thinkingTokens === 1200));
  const hooks = of(evs, "item.open").filter((e) => e.type === "hook");
  assert.equal(hooks.length, 1, "a silent successful hook isn't a row");
  assert.equal(hooks[0]!.status, "failed");
  assert.equal(hooks[0]!.payload.hook?.exitCode, 1);
  const compaction = of(evs, "item.open").find((e) => e.type === "compaction")!;
  assert.equal(compaction.payload.text, "Compacted · 182k → 31k tokens");
  const mcp = of(evs, "item.open").find((e) => e.key === "toolu_S")!;
  assert.deepEqual([mcp.type, mcp.payload.server, mcp.payload.title], ["mcp_tool", "shots", "take"]);
  assert.deepEqual(of(evs, "tool.progress")[0], { t: "tool.progress", key: "toolu_S", elapsedMs: 2500 });
  const shot = of(evs, "item.update").find((e) => e.key === "toolu_S" && e.status === "completed")!;
  assert.deepEqual(shot.payload!.images, [{ mime: "image/png", ref: "img-1.png" }]);
  assert.equal(shot.payload!.output, "shot");
  assert.equal(shot.payload!.elapsedMs, 2500);
  assert.ok(of(evs, "item.update").some((e) => e.key === "toolu_S" && e.payload?.groupLabel === "Took a screenshot"));
  assert.ok(of(evs, "item.open").some((e) => e.type === "system_notice" && e.payload.notice === "denial" && /Not allowed: Bash · auto mode/.test(e.payload.text ?? "")));
  const settled = of(evs, "turn.settled")[0]!;
  assert.equal(settled.outcome, "failed");
  assert.equal(settled.failure?.kind, "signed_out");
  assert.ok(!JSON.stringify(evs).includes("sk-verysecretvalue"), "stored secrets never reach an event");
  await rt.release();
  await done;
});

test("start watchdog: a Claude Code that never answers fails the turn and closes", async () => {
  const { rt, q, evs, done } = manual({ startTimeoutMs: 60 });
  rt.dispatch({ turnId: "T1", promptUuid: randomUUID(), text: "hi" });
  await until(() => of(evs, "turn.settled").length === 1, 2000, "watchdog");
  assert.equal(of(evs, "turn.settled")[0]!.failure?.kind, "start_timeout");
  await done;
  assert.equal(q().closed, true);
  assert.ok(of(evs, "exit").length === 1);
});

test("pid: Melon spawns Claude Code itself (spawnClaudeCodeProcess) and release waits for it to exit", async () => {
  let q: ManualQuery | null = null;
  const sdk: ClaudeSdk = {
    query: ({ prompt, options }) => {
      q = new ManualQuery(prompt, options);
      const spawnIt = options.spawnClaudeCodeProcess as (o: Msg) => { pid?: number };
      spawnIt({ command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], env: { PATH: process.env.PATH }, signal: (options.abortController as AbortController).signal });
      return q;
    },
  };
  const rt = new ClaudeRuntime({ cwd: tmpdir(), mode: "start", sdk });
  const { done } = collect(rt);
  rt.dispatch({ turnId: "T1", promptUuid: randomUUID(), text: "hi" });
  await until(() => rt.pid() !== undefined, 2000, "pid");
  const pid = rt.pid()!;
  assert.doesNotThrow(() => process.kill(pid, 0));
  await rt.release();
  await done;
  assert.throws(() => process.kill(pid, 0), "the child is gone after release");
});

// ── partial JSON and the output tail ───────────────────────────────────────────────────────────────────────────

test("partial JSON: unfinished tool input yields what it names so far", () => {
  assert.deepEqual(parsePartialJson('{"file_path": "/src/a'), { file_path: "/src/a" });
  assert.deepEqual(parsePartialJson('{"command": "echo \\"hi'), { command: 'echo "hi' });
  assert.deepEqual(parsePartialJson('{"a": 1, "b": [1, 2, {"c": tr'), { a: 1, b: [1, 2, { c: null }] });
  assert.deepEqual(parsePartialJson('{"a": "x", "b"'), { a: "x" });
  assert.deepEqual(parsePartialJson('{"a": "x",'), { a: "x" });
  assert.deepEqual(parsePartialJson('{"a": "\\u00'), { a: "" });
  assert.equal(parsePartialJson(""), undefined);
  const f1 = partialFields('{"file_path": "/src/app.ts", "content": "imp');
  assert.equal(f1.fields.file_path, "/src/app.ts");
  assert.ok(f1.complete.has("file_path"));
  const f2 = partialFields('{"command": "npm run te');
  assert.equal(f2.fields.command, "npm run te");
  assert.ok(!f2.complete.has("command"), "a command still streaming isn't complete");
  const f3 = partialFields('{"pattern": "TODO\\\\(", "path": "src"}');
  assert.equal(f3.fields.pattern, "TODO\\(");
  assert.equal(f3.fields.path, "src");
});

test("task output tail: finds the task file under Claude's temp root and streams what is appended", async () => {
  const root = mkdtempSync(join(tmpdir(), "claude-tail-"));
  const file = join(root, "-tmp-proj", "S1", "tasks", "t9.output");
  const chunks: string[] = [];
  const tail = tailTaskOutput({ root, sessionId: "S1", taskId: "t9", onChunk: (c) => chunks.push(c) });
  await sleep(300);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "line1\n");
  await until(() => chunks.join("") === "line1\n", 3000, "first chunk");
  appendFileSync(file, "lïne2\n");
  await until(() => chunks.join("") === "line1\nlïne2\n", 3000, "second chunk");
  appendFileSync(file, "end");
  await tail.stop();
  assert.equal(chunks.join(""), "line1\nlïne2\nend", "stop does one last read");
});

test("an idle session's queued task notification runs first: its result doesn't end the turn, the answer does", async () => {
  const { rt, q, evs, done } = manual();
  const p = randomUUID();
  const note = randomUUID();
  rt.dispatch({ turnId: "T1", promptUuid: p, text: "You may resume now" });
  await until(() => !!q() && q().inputs.length === 1, 2000, "offer");
  // Claude Code handles the notification it had queued, then our prompt.
  q().push(lifecycle(p, "queued"), lifecycle(note, "started"), init("S", []), result([]));
  await sleep(30);
  assert.equal(of(evs, "turn.settled").length, 0, "the notification's result isn't the turn's");
  q().push(lifecycle(note, "completed"), lifecycle(p, "started"), text("m1", "resuming"), result([]));
  await until(() => of(evs, "turn.settled").length === 1, 2000, "settle");
  assert.ok(evs.some((e) => e.t === "item.open" || e.t === "item.update"), "the answer reached the turn");
  await rt.release();
  await done;
});

test("Claude goes on by itself after a background task finished: a turn of its own, its answer in it, ended by its result", async () => {
  const { rt, q, evs, done } = manual();
  const p = randomUUID();
  rt.dispatch({ turnId: "T1", promptUuid: p, text: "Build it; check back when it's done" });
  await until(() => !!q() && q().inputs.length === 1, 2000, "offer");
  q().push(lifecycle(p, "started"), init("S", [p]), text("m1", "Builds are running; I'll check back."), result([p]));
  await until(() => of(evs, "turn.settled").length === 1, 2000, "first turn");
  // Later: the build's notification wakes Claude Code, with no Melon turn open.
  const note = randomUUID();
  q().push(lifecycle(note, "started"), text("m2", "The Linux build finished; all green."), result([]));
  await until(() => of(evs, "turn.settled").length === 2, 2000, "own turn settles");
  const own = of(evs, "turn.own");
  assert.equal(own.length, 1);
  const after = evs.slice(evs.indexOf(own[0]!));
  assert.ok(after.some((e) => e.t === "item.open" && JSON.stringify(e).includes("all green")), "its answer");
  // A prompt from Melon is accepted after it.
  rt.dispatch({ turnId: "T2", promptUuid: randomUUID(), text: "thanks" });
  await rt.release();
  await done;
});

test("background work follows Claude Code's own list (background_tasks_changed): a missed notice can't leave it running", async () => {
  const { rt, q, evs, done } = manual();
  const p = randomUUID();
  rt.dispatch({ turnId: "T1", promptUuid: p, text: "go" });
  await until(() => !!q() && q().inputs.length === 1);
  q().push(lifecycle(p, "started"), {
    type: "assistant",
    message: { id: "m1", content: [{ type: "tool_use", id: "toolu_B", name: "Bash", input: { command: "make", run_in_background: true } }] },
    parent_tool_use_id: null,
    uuid: randomUUID(),
  });
  q().push({ type: "system", subtype: "task_started", task_id: "b1", tool_use_id: "toolu_B", description: "make", task_type: "local_bash", is_backgrounded: true, session_id: "S", uuid: randomUUID() });
  q().push({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1", task_type: "local_bash", description: "make" }, { task_id: "w1", task_type: "monitor", description: "watch", ambient: true }], session_id: "S", uuid: randomUUID() });
  q().push(text("m2", "started it"), result([p]));
  await until(() => of(evs, "turn.settled").length === 1, 2000, "settle");
  assert.equal(rt.hasBackgroundWork(), true, "b1 runs (an ambient watcher doesn't count)");
  // The task's notice never comes (it was killed, or the frame was lost): the list says it's gone.
  q().push({ type: "system", subtype: "background_tasks_changed", tasks: [], session_id: "S", uuid: randomUUID() });
  await until(() => !rt.hasBackgroundWork(), 2000, "no background work once the list is empty");
  // The thread is told each change: the "Waiting on …" line, then nothing.
  const lists = of(evs, "background").map((e) => e.tasks);
  assert.deepEqual(lists[0], [{ id: "b1", kind: "command", label: "make" }]);
  assert.deepEqual(lists.at(-1), []);
  await rt.release();
  await done;
});
