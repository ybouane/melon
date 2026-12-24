/**
 * Agent threads (docs/AGENT-SESSIONS.md, WP1): the thread store and its migration from today's runs, idempotent
 * commands, dispatch modes and the queue, interrupt gating, wait, ownership detection (Claude sessions files, Codex
 * writer locks), the RuntimeRegistry guard, client streaming bounds and startup recovery. Everything runs with a
 * scripted FakeRuntime; detection uses a fake HOME (and a fake `lsof` where noted).
 */
import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { AsyncQueue } from "@melon/agent-adapters";
import type { PermissionDecision, ProviderEvent, ThreadEvent, ThreadLiveFrame } from "@melon/types";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { AgentService, type AgentServiceOptions } from "../src/agents/service.js";
import type { DispatchTurn, ProviderRuntime, SpawnSpec } from "../src/agents/runtimes.js";
import type { Exec } from "../src/agents/monitor/proc.js";
import { AgentSubscriptions } from "../src/agents/subscriptions.js";
import { CONTINUE_PROMPT } from "../src/agents/model.js";
import { SpaceStore } from "../src/store/spaceStore.js";
import { AgentStore } from "../src/remote/agentStore.js";

const here = dirname(fileURLToPath(import.meta.url));

class FakeRuntime implements ProviderRuntime {
  readonly events = new AsyncQueue<ProviderEvent>();
  readonly provider: string;
  dispatched: DispatchTurn[] = [];
  steers: string[] = [];
  interrupts: (string | undefined)[] = [];
  responses: Array<{ id: string; d: PermissionDecision }> = [];
  configured: unknown[] = [];
  released = false;
  forced = false;
  autoStart = true;
  confirmInterrupt = true;
  steerFails = false;
  /** Steers are taken but never read (the turn ends first). */
  steerHolds = false;
  private n = 0;
  private closed = false;
  private resolveDone!: () => void;
  private done = new Promise<void>((r) => (this.resolveDone = r));
  constructor(
    readonly spec: SpawnSpec,
    private _pid?: number,
  ) {
    this.provider = spec.thread.provider;
  }
  pid(): number | undefined {
    return this._pid;
  }
  emit(e: ProviderEvent): void {
    this.events.push(e);
  }
  dispatch(t: DispatchTurn): void {
    this.dispatched.push(t);
    if (this.autoStart) this.start();
  }
  start(): void {
    this.emit({ t: "turn.started", providerTurnId: `pt-${++this.n}` });
  }
  settle(outcome: "completed" | "failed" | "interrupted" = "completed", text?: string): void {
    if (text) this.emit({ t: "item.open", key: `a${this.n}`, type: "assistant_message", payload: { text }, status: "completed", streaming: false });
    this.emit({ t: "turn.settled", outcome });
  }
  async steer(text: string, uuid: string): Promise<void> {
    if (this.steerFails) throw new Error("turn ended");
    this.steers.push(text);
    if (!this.steerHolds) this.emit({ t: "steer.delivered", promptUuid: uuid });
  }
  async interrupt(id?: string): Promise<void> {
    this.interrupts.push(id);
    if (this.confirmInterrupt) this.emit({ t: "turn.settled", outcome: "interrupted" });
  }
  async respond(id: string, d: PermissionDecision): Promise<void> {
    this.responses.push({ id, d });
  }
  async configure(o: unknown): Promise<boolean> {
    this.configured.push(o);
    return true;
  }
  async release(): Promise<void> {
    this.released = true;
    this.exit();
    await this.done;
  }
  forceClose(): void {
    this.forced = true;
    this.exit();
  }
  exit(): void {
    if (this.closed) return;
    this.closed = true;
    this.events.push({ t: "exit" });
    this.events.close();
    this.resolveDone();
  }
  exited(): Promise<void> {
    return this.done;
  }
}

const noProcs: Exec = async () => ({ code: 1, stdout: "" });

interface Harness {
  svc: AgentService;
  fakes: FakeRuntime[];
  home: string;
  fakeHome: string;
  repo: string;
  bus: EventBus;
  events: Array<{ event: string; payload: unknown }>;
  stop(): Promise<void>;
}

async function harness(o: Partial<AgentServiceOptions> & { home?: string; fakeHome?: string; makeFake?: (spec: SpawnSpec) => FakeRuntime | Promise<FakeRuntime> } = {}): Promise<Harness> {
  const home = o.home ?? (await mkdtemp(join(tmpdir(), "melon-ath-")));
  const fakeHome = o.fakeHome ?? (await mkdtemp(join(tmpdir(), "melon-athhome-")));
  const repo = await mkdtemp(join(tmpdir(), "melon-athrepo-"));
  process.env.MELON_HOME = home;
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const bus = new EventBus();
  const events: Harness["events"] = [];
  bus.subscribe((event, payload) => events.push({ event, payload }));
  const ctx = createContext(config, bus, new SpaceStore(config));
  const fakes: FakeRuntime[] = [];
  const svc = new AgentService(ctx, {
    factory: async (spec) => {
      const f = await (o.makeFake?.(spec) ?? new FakeRuntime(spec));
      fakes.push(f);
      return f;
    },
    noMonitorLoop: true,
    interruptTimeoutMs: 2000,
    monitorExec: noProcs,
    monitorEnv: { HOME: fakeHome },
    monitorCorePid: 1,
    ...o,
  });
  svc.init();
  return {
    svc,
    fakes,
    home,
    fakeHome,
    repo,
    bus,
    events,
    async stop() {
      await svc.dispose();
      ctx.getDb()?.close();
    },
  };
}

const until = async (cond: () => boolean, ms = 8000, what = "condition"): Promise<void> => {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function newThread(h: Harness, o: { provider?: string; nativeId?: string | null; prompt?: string; cwd?: string } = {}): string {
  const id = randomUUID();
  h.svc.run({
    type: "thread.create",
    commandId: `create-${id}`,
    thread: {
      threadId: id,
      spaceId: "space-1",
      provider: o.provider ?? "claude",
      title: "T",
      cwd: o.cwd ?? h.repo,
      permissionMode: "auto",
      origin: "melon",
      ...(o.nativeId === null ? {} : { nativeRef: { nativeId: o.nativeId ?? randomUUID(), strength: "strong" as const } }),
    },
    ...(o.prompt ? { prompt: { text: o.prompt } } : {}),
  });
  return id;
}
const turnsOf = (h: Harness, id: string) => h.svc.store.turnsWhere(id);
const thread = (h: Harness, id: string) => h.svc.store.getThread(id)!;
const send = (h: Harness, id: string, text: string, mode: "auto" | "start" | "queue" | "steer" | "restart" | "defer" = "auto", commandId = randomUUID(), extra: Record<string, unknown> = {}) =>
  h.svc.run({ type: "turn.dispatch", commandId, threadId: id, text, mode, ...extra });
const running = (h: Harness, id: string) => () => turnsOf(h, id).some((t) => t.status === "running");

// ── store + migration ─────────────────────────────────────────────────────────────────────────────────────────────

test("migration: an old-format (v5) state.db becomes threads with the same ids, native refs and folded history; nothing is lost", async () => {
  const home = await mkdtemp(join(tmpdir(), "melon-athmig-"));
  mkdirSync(join(home, "environment"), { recursive: true });
  copyFileSync(join(here, "fixtures", "agents-v5.db"), join(home, "environment", "state.db"));
  const h = await harness({ home });
  try {
    const db = (h.svc.store as unknown as { db: { prepare(s: string): { get(...a: unknown[]): any; all(...a: unknown[]): any[] } } }).db;
    assert.equal(db.prepare("SELECT value FROM meta WHERE key='schema'").get().value, "6");
    const ids = ["11111111-aaaa-4bbb-8ccc-000000000001", "22222222-aaaa-4bbb-8ccc-000000000002", "33333333-aaaa-4bbb-8ccc-000000000003", "44444444-aaaa-4bbb-8ccc-000000000004"];
    assert.deepEqual(h.svc.store.listThreads().map((t) => t.threadId).sort(), ids);
    // Native refs from provider_session / imported.
    assert.equal(h.svc.store.getRef(ids[0]!)?.nativeId, "aaaaaaaa-1111-4222-8333-444444444444");
    assert.equal(h.svc.store.getRef(ids[0]!)?.strength, "strong");
    assert.equal(h.svc.store.getRef(ids[1]!)?.nativeId, "019a0000-0000-7000-8000-000000000002");
    assert.equal(thread(h, ids[1]!).origin, "import");
    assert.equal(h.svc.store.getRef(ids[3]!), undefined, "a run without a provider session has no ref");

    // The finished run folds into two turns with typed items.
    h.svc.ensureFolded(ids[0]!);
    const turns = turnsOf(h, ids[0]!);
    assert.deepEqual(turns.map((t) => [t.text, t.status]), [["Raise the upload limit", "completed"], ["Thanks, now document it", "completed"]]);
    const items = h.svc.store.itemsOfTurns(ids[0]!, [turns[0]!.turnId]);
    const types = items.map((i) => i.type);
    assert.deepEqual(types, ["user_message", "reasoning", "file_read", "command_execution", "todo_list", "assistant_message", "checkpoint"]);
    assert.equal(items.find((i) => i.type === "reasoning")!.payload.text, "Looking at the config.");
    assert.equal(items.find((i) => i.type === "command_execution")!.status, "failed");
    assert.equal(items.find((i) => i.type === "command_execution")!.payload.command, "npm test");
    assert.equal(items.find((i) => i.type === "assistant_message")!.payload.text, "Raised to 2 GB.");
    assert.equal(items.find((i) => i.type === "checkpoint")!.payload.checkpoint, "abc123");
    assert.ok(items.every((i) => !i.streaming));

    // The mid-flight run: its turn was cut off, the open approval expired, the JSON queue became a held queued turn.
    h.svc.ensureFolded(ids[2]!);
    const mid = turnsOf(h, ids[2]!);
    assert.deepEqual(mid.map((t) => [t.text, t.status, t.ordinal]), [["Refactor the parser", "interrupted", 1], ["Also add tests", "queued", 2]]);
    assert.equal(thread(h, ids[2]!).queuePaused?.reason, "core_restart");
    assert.equal(h.svc.store.requestsOf(ids[2]!)[0]?.status, "expired");
    assert.equal(h.fakes.length, 0, "nothing re-ran");

    // The legacy projection is untouched: old clients still read the same events.
    const legacy = new AgentStore(db as never).events(ids[0]!);
    assert.equal(legacy.events.length, 20);
    // Old-client view of the threads.
    assert.equal(h.svc.legacy.refreshRun(ids[2]!, false)!.state, "error");
    assert.deepEqual(h.svc.legacy.refreshRun(ids[2]!, false)!.queued?.map((q) => q.text), ["Also add tests"]);
    await h.stop();

    // A second start doesn't carry anything over twice.
    const h2 = await harness({ home });
    assert.equal(h2.svc.store.listThreads().length, 4);
    assert.equal(turnsOf(h2, ids[0]!).length, 2);
    await h2.stop();
  } catch (e) {
    await h.stop().catch(() => {});
    throw e;
  }
});

test("store: one transaction per command — a crash mid-commit leaves no partial state (no turn, event, effect or receipt)", async () => {
  const h = await harness();
  try {
    const id = newThread(h);
    const before = { events: h.svc.store.eventCount(), turns: turnsOf(h, id).length };
    h.svc.store.failAfterWrites = 2;
    assert.throws(() => send(h, id, "hello", "start", "cmd-crash"), /failpoint/);
    assert.equal(h.svc.store.eventCount(), before.events);
    assert.equal(turnsOf(h, id).length, before.turns);
    assert.equal(h.svc.store.effectsWhere(["pending", "running"]).length, 0);
    assert.equal(h.svc.store.getReceipt("cmd-crash"), undefined);
    // The same command id then works (it never happened).
    const r = send(h, id, "hello", "start", "cmd-crash");
    assert.equal(r.outcome, "started");
  } finally {
    await h.stop();
  }
});

test("commands: a retried commandId returns the first result (no duplicate turn); a rejection is remembered; reuse for another command conflicts", async () => {
  const h = await harness();
  try {
    const id = newThread(h);
    const a = send(h, id, "first", "queue", "c1");
    const b = send(h, id, "first", "queue", "c1");
    assert.equal(b.duplicate, true);
    assert.equal(b.turnId, a.turnId);
    await until(running(h, id), 8000, "first turn running");
    const q1 = send(h, id, "second", "queue", "c2");
    send(h, id, "second", "queue", "c2");
    assert.equal(turnsOf(h, id).filter((t) => t.status === "queued").length, 1);
    assert.equal(q1.outcome, "queued");
    // `start` while a turn runs is rejected with busy — and the retry gets the same rejection.
    assert.throws(() => send(h, id, "x", "start", "c3"), (e: { code?: string }) => e.code === "busy");
    assert.throws(() => send(h, id, "x", "start", "c3"), (e: { code?: string }) => e.code === "busy");
    assert.throws(() => h.svc.run({ type: "turn.interrupt", commandId: "c1", threadId: id }), (e: { code?: string }) => e.code === "conflict");
  } finally {
    await h.stop();
  }
});

// ── dispatch modes, queue, steer ──────────────────────────────────────────────────────────────────────────────────

test("dispatch: start / queue / steer / restart / defer / auto, and the queue drains in order with gates", async () => {
  const h = await harness();
  try {
    const id = newThread(h);
    assert.equal(send(h, id, "one", "auto").outcome, "started");
    await until(running(h, id));
    const fake = h.fakes[0]!;
    assert.equal(fake.dispatched[0]!.text, "one");
    // auto while running = the follow-up setting (queue by default; steer when asked)
    assert.equal(send(h, id, "two", "auto").outcome, "queued");
    assert.equal(send(h, id, "steered in", "auto", randomUUID(), { followUp: "steer" }).outcome, "steered");
    await until(() => fake.steers.length === 1);
    const active = h.svc.store.getTurn(thread(h, id).activeTurnId!)!;
    await until(() => h.svc.store.getTurn(active.turnId)!.steers[0]?.status === "delivered");
    // steer at a turn that is no longer active
    assert.throws(() => send(h, id, "late", "steer", randomUUID(), { targetTurnId: "tu_old" }), (e: { code?: string }) => e.code === "conflict");
    assert.equal(send(h, id, "parked", "defer").outcome, "deferred");
    assert.equal(send(h, id, "three", "queue").outcome, "queued");
    const order = () => h.svc.hub.queue(id).map((t) => t.text);
    assert.deepEqual(order(), ["two", "parked", "three"]);

    // settle → "two" starts (lowest position), "parked" (manual gate) is skipped, then "three"
    fake.settle("completed", "done one");
    await until(() => fake.dispatched.length === 2);
    assert.equal(fake.dispatched[1]!.text, "two");
    fake.settle();
    await until(() => fake.dispatched.length === 3);
    assert.equal(fake.dispatched[2]!.text, "three");
    assert.deepEqual(order(), ["parked"]);

    // restart: the active turn is interrupted and the new message goes first
    const r = send(h, id, "instead", "restart");
    assert.equal(r.outcome, "restarting");
    await until(() => fake.dispatched.length === 4, 8000, "restart dispatched");
    assert.equal(fake.dispatched[3]!.text, "instead");
    const third = turnsOf(h, id).find((t) => t.text === "three")!;
    assert.equal(third.status, "interrupted", "an accepted interrupt never ends as completed");
    fake.settle();
    await until(() => !thread(h, id).activeTurnId);
    assert.deepEqual(order(), ["parked"], "a deferred message waits until it is sent");
  } finally {
    await h.stop();
  }
});

test("queue: edit, reorder, cancel, promote_to_steer, send_now; writes fail once a turn isn't queued; Stop holds the queue until the user sends", async () => {
  const h = await harness();
  try {
    const id = newThread(h);
    send(h, id, "run", "start");
    await until(running(h, id));
    const fake = h.fakes[0]!;
    const a = send(h, id, "a", "queue").turnId!;
    const b = send(h, id, "b", "queue").turnId!;
    const c = send(h, id, "c", "queue").turnId!;
    const q = (action: "edit" | "cancel" | "reorder" | "promote_to_steer" | "send_now" | "resume", turnId?: string, extra: Record<string, unknown> = {}) =>
      h.svc.run({ type: "queue", commandId: randomUUID(), threadId: id, action, ...(turnId ? { turnId } : {}), ...extra });
    q("edit", b, { text: "b2" });
    q("reorder", c, { beforeTurnId: a });
    assert.deepEqual(h.svc.hub.queue(id).map((t) => t.text), ["c", "a", "b2"]);
    q("reorder", c, { beforeTurnId: null });
    assert.deepEqual(h.svc.hub.queue(id).map((t) => t.text), ["a", "b2", "c"]);
    q("cancel", a);
    assert.throws(() => q("edit", a, { text: "nope" }), (e: { code?: string }) => e.code === "conflict");
    // promote: into the running turn
    q("promote_to_steer", c);
    await until(() => fake.steers.includes("c"));
    assert.equal(h.svc.store.getTurn(c)!.steeredInto, thread(h, id).activeTurnId);
    // send_now while running → next in line
    const d = send(h, id, "d", "queue").turnId!;
    q("send_now", d);
    assert.deepEqual(h.svc.hub.queue(id).map((t) => t.text), ["d", "b2"]);
    // Stop: the turn is interrupted and the queue is held (T3 ThreadStop)
    h.svc.run({ type: "turn.interrupt", commandId: randomUUID(), threadId: id });
    await until(() => !thread(h, id).activeTurnId);
    assert.equal(thread(h, id).queuePaused?.reason, "stopped");
    await sleep(100);
    assert.equal(fake.dispatched.length, 1, "nothing drained after Stop");
    // a message the user sends releases it: it starts, then the queue continues
    send(h, id, "go on", "auto");
    await until(() => fake.dispatched.length === 2);
    assert.equal(fake.dispatched[1]!.text, "go on");
    fake.settle();
    await until(() => fake.dispatched.length === 3);
    assert.equal(fake.dispatched[2]!.text, "d");
  } finally {
    await h.stop();
  }
});

test("steer: a steer the provider couldn't take becomes the next queued turn (head of the queue)", async () => {
  const h = await harness();
  try {
    const id = newThread(h);
    send(h, id, "run", "start");
    await until(running(h, id));
    const fake = h.fakes[0]!;
    send(h, id, "later", "queue");
    fake.steerFails = true;
    send(h, id, "now please", "steer");
    await until(() => h.svc.hub.queue(id).length === 2);
    assert.deepEqual(h.svc.hub.queue(id).map((t) => t.text), ["now please", "later"]);
    const active = h.svc.store.getTurn(thread(h, id).activeTurnId!)!;
    assert.equal(active.steers[0]!.status, "unread");
  } finally {
    await h.stop();
  }
});

test("steer: unread steers run next in the order they were sent, and the transcript lists turns in the order they ran", async () => {
  const h = await harness();
  try {
    const id = newThread(h);
    send(h, id, "run", "start");
    await until(running(h, id));
    const fake = h.fakes[0]!;
    send(h, id, "later", "queue");
    fake.steerHolds = true;
    for (const t of ["s1", "s2", "s3"]) send(h, id, t, "steer");
    await until(() => fake.steers.length === 3);
    fake.settle();
    await until(() => fake.dispatched.length === 2);
    assert.deepEqual(h.svc.hub.queue(id).map((t) => t.text), ["s2", "s3", "later"]);
    for (let n = 3; n <= 5; n++) {
      fake.settle();
      await until(() => fake.dispatched.length === n);
    }
    assert.deepEqual(fake.dispatched.map((t) => t.text), ["run", "s1", "s2", "s3", "later"]);
    const listed = h.svc.store.turnsWhere(id, ["starting", "running", "completed"]).sort((a, b) => a.ordinal - b.ordinal);
    assert.deepEqual(listed.map((t) => t.text), ["run", "s1", "s2", "s3", "later"]);
  } finally {
    await h.stop();
  }
});

// ── interrupt gating ──────────────────────────────────────────────────────────────────────────────────────────────

test("interrupt: before the provider has the turn it ends at once and the start effect does nothing", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const h = await harness({ makeFake: async (spec) => (await gate, new FakeRuntime(spec)) });
  try {
    const id = newThread(h);
    const r = send(h, id, "slow start", "start");
    await sleep(50); // the start effect is inside acquire (spawning)
    const i = h.svc.run({ type: "turn.interrupt", commandId: randomUUID(), threadId: id });
    assert.equal(i.outcome, "interrupted");
    assert.equal(h.svc.store.getTurn(r.turnId!)!.status, "interrupted");
    assert.equal(h.svc.store.getTurn(r.turnId!)!.failure?.cause, "interrupted_before_start");
    release();
    await until(() => h.fakes.length === 1);
    await h.svc.worker.idle();
    await sleep(50);
    assert.equal(h.fakes[0]!.dispatched.length, 0, "the provider never got the turn");
  } finally {
    await h.stop();
  }
});

test("interrupt: gated until the provider turn started, then sent; a provider 'completed' after it still ends interrupted", async () => {
  const h = await harness({ makeFake: (spec) => Object.assign(new FakeRuntime(spec), { autoStart: false, confirmInterrupt: false }) });
  try {
    const id = newThread(h);
    const r = send(h, id, "work", "start");
    await until(() => !!h.svc.store.getTurn(r.turnId!)!.dispatchedAt);
    const fake = h.fakes[0]!;
    h.svc.run({ type: "turn.interrupt", commandId: randomUUID(), threadId: id });
    assert.equal(h.svc.store.getTurn(r.turnId!)!.status, "interrupting");
    await sleep(200);
    assert.equal(fake.interrupts.length, 0, "no interrupt before the provider reported the turn");
    fake.start();
    await until(() => fake.interrupts.length === 1);
    assert.equal(fake.interrupts[0], "pt-1");
    fake.settle("completed");
    await until(() => h.svc.store.getTurn(r.turnId!)!.status !== "interrupting");
    assert.equal(h.svc.store.getTurn(r.turnId!)!.status, "interrupted");
  } finally {
    await h.stop();
  }
});

test("interrupt: never confirmed → after the timeout the process is closed and the turn ends interrupted", async () => {
  const h = await harness({ interruptTimeoutMs: 250, makeFake: (spec) => Object.assign(new FakeRuntime(spec), { confirmInterrupt: false }) });
  try {
    const id = newThread(h);
    const r = send(h, id, "work", "start");
    await until(running(h, id));
    h.svc.run({ type: "turn.interrupt", commandId: randomUUID(), threadId: id });
    await until(() => h.svc.store.getTurn(r.turnId!)!.status === "interrupted", 5000);
    assert.equal(h.svc.store.getTurn(r.turnId!)!.failure?.cause, "interrupt_timeout");
    assert.ok(h.fakes[0]!.forced);
    await until(() => thread(h, id).availability.availability === "idle");
  } finally {
    await h.stop();
  }
});

// ── wait ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test("wait: returns at once when settled, wakes on settle with the last assistant text, times out, and stops at needs_input", async () => {
  const h = await harness();
  try {
    const id = newThread(h);
    const r = send(h, id, "work", "start");
    await until(running(h, id));
    const fake = h.fakes[0]!;
    const timed = await h.svc.orch.wait(id, { timeoutMs: 50 });
    assert.equal(timed.timedOut, true);
    assert.equal(timed.status, "running");
    const w = h.svc.orch.wait(id, { until: "settled", timeoutMs: 5000 });
    fake.settle("completed", "All done.");
    const res = await w;
    assert.equal(res.timedOut, false);
    assert.equal(res.status, "completed");
    assert.equal(res.turn?.turnId, r.turnId);
    assert.equal(res.lastAssistantText, "All done.");
    const again = await h.svc.orch.wait(id, { turnId: r.turnId! });
    assert.equal(again.timedOut, false);
    // needs_input
    send(h, id, "next", "start");
    await until(running(h, id));
    const wi = h.svc.orch.wait(id, { until: "needs_input", timeoutMs: 5000 });
    fake.emit({ t: "request", requestId: "toolu_7", kind: "approval", resumable: false, payload: { tool: "Bash", args: { command: "rm -rf build" } } });
    const ri = await wi;
    assert.equal(ri.status, "waiting");
    assert.equal(ri.pendingRequests.length, 1);
    // answer it: the first answer wins, a second gets conflict
    const reqId = ri.pendingRequests[0]!.requestId;
    h.svc.run({ type: "request.respond", commandId: randomUUID(), threadId: id, requestId: reqId, decision: { decision: "allow" } });
    assert.throws(() => h.svc.run({ type: "request.respond", commandId: randomUUID(), threadId: id, requestId: reqId, decision: { decision: "deny" } }), (e: { code?: string }) => e.code === "conflict");
    await until(() => fake.responses.length === 1);
    assert.equal(fake.responses[0]!.id, "toolu_7");
    assert.equal(h.svc.store.getTurn(thread(h, id).activeTurnId!)!.status, "running");
  } finally {
    await h.stop();
  }
});

// ── ownership detection ───────────────────────────────────────────────────────────────────────────────────────────

function lstartOf(pid: number): string {
  return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { env: { ...process.env, TZ: "UTC", LC_ALL: "C" } }).toString().trim().replace(/\s+/g, " ");
}
function sleeper(): ChildProcess {
  return spawn("sleep", ["60"], { stdio: "ignore" });
}
function sessionFile(fakeHome: string, pid: number, sessionId: string, o: Record<string, unknown> = {}): void {
  const dir = join(fakeHome, ".claude", "sessions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${pid}.json`), JSON.stringify({ pid, sessionId, cwd: "/tmp", startedAt: Date.now() - 1000, status: "idle", kind: "interactive", entrypoint: "cli", version: "2.1.330", ...o }));
}

test("detection (Claude): a live pid with a matching procStart holds the session; a reused pid, a dead pid and Melon's own process don't (fake HOME)", async () => {
  const fakeHome = await mkdtemp(join(tmpdir(), "melon-athcl-"));
  const h = await harness({ fakeHome, monitorExec: undefined });
  const kids: ChildProcess[] = [];
  try {
    const live = sleeper();
    kids.push(live);
    await until(() => !!live.pid);
    await sleep(100);
    const sid = randomUUID();
    const id = newThread(h, { nativeId: sid });
    sessionFile(fakeHome, live.pid!, sid, { procStart: lstartOf(live.pid!) });
    let o = await h.svc.monitor.check(id);
    assert.equal(o.state, "open_external");
    assert.equal(o.holder?.pid, live.pid);
    assert.equal(o.holder?.confidence, "certain");
    assert.equal(thread(h, id).availability.availability, "open_external");
    sessionFile(fakeHome, live.pid!, sid, { procStart: lstartOf(live.pid!), status: "busy", statusUpdatedAt: Date.now() });
    o = await h.svc.monitor.check(id);
    assert.equal(o.state, "running_external");
    assert.equal(thread(h, id).availability.availability, "running_external");

    // A reused pid: the same pid, another start time.
    sessionFile(fakeHome, live.pid!, sid, { procStart: "Mon Jan  1 00:00:00 2001" });
    o = await h.svc.monitor.check(id);
    assert.equal(o.state, "none");
    assert.equal(thread(h, id).availability.availability, "idle", "the holder is gone: idle again");

    // A dead pid.
    const dead = sleeper();
    await until(() => !!dead.pid);
    const deadPid = dead.pid!;
    const start = lstartOf(deadPid);
    dead.kill("SIGKILL");
    await new Promise((r) => dead.once("exit", r));
    sessionFile(fakeHome, deadPid, sid, { procStart: start });
    assert.equal((await h.svc.monitor.check(id)).state, "none");
  } finally {
    for (const k of kids) k.kill("SIGKILL");
    await h.stop();
  }
  // Melon's own process: a direct child of the Core (here: of this test process) is never an external holder.
  const fakeHome2 = await mkdtemp(join(tmpdir(), "melon-athcl2-"));
  const h2 = await harness({ fakeHome: fakeHome2, monitorExec: undefined, monitorCorePid: process.pid });
  const own = sleeper();
  try {
    await until(() => !!own.pid);
    await sleep(100);
    const sid = randomUUID();
    const id = newThread(h2, { nativeId: sid });
    sessionFile(fakeHome2, own.pid!, sid, { procStart: lstartOf(own.pid!), entrypoint: "sdk-ts", status: "busy" });
    assert.equal((await h2.svc.monitor.check(id)).state, "none");
  } finally {
    own.kill("SIGKILL");
    await h2.stop();
  }
});

test("detection (Codex): a process with the writer lock open holds the thread (fake lsof); busy from the rollout tail; a leftover lock file alone means nothing", async () => {
  const fakeHome = await mkdtemp(join(tmpdir(), "melon-athcx-"));
  const tid = "019a1111-2222-7333-8444-555555555555";
  const lock = join(fakeHome, ".codex", "thread-writer-locks", `${tid}.lock`);
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, "");
  const rollout = join(fakeHome, ".codex", "sessions", "2026", "11", "23", `rollout-2026-11-23T10-00-00-${tid}.jsonl`);
  mkdirSync(dirname(rollout), { recursive: true });
  writeFileSync(rollout, JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }) + "\n");
  let holderOpen = true;
  const calls: string[][] = [];
  const exec: Exec = async (bin, args) => {
    calls.push([bin, ...args]);
    if (bin === "ps") return { code: 0, stdout: "  777     1 Mon Nov 23 10:00:00 2026 /Applications/ChatGPT.app/Contents/MacOS/ChatGPT\n 4242   777 Mon Nov 23 10:00:01 2026 codex\n" };
    if (bin === "lsof") return holderOpen ? { code: 0, stdout: `p4242\nn${lock}\n` } : { code: 1, stdout: "" };
    return { code: 1, stdout: "" };
  };
  const h = await harness({ fakeHome, monitorExec: exec, platform: "darwin" });
  try {
    const id = newThread(h, { provider: "codex", nativeId: tid });
    let o = await h.svc.monitor.check(id);
    assert.equal(o.state, "running_external");
    assert.equal(o.holder?.pid, 4242);
    assert.equal(o.holder?.label, "Codex app");
    assert.ok(!calls.some((c) => c.includes("-k") || c[0] === "lockf"), "never probes by taking the lock");
    appendFileSync(rollout, JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } }) + "\n");
    o = await h.svc.monitor.check(id);
    assert.equal(o.state, "open_external");
    assert.equal(o.holder?.label, "Codex app (idle)");
    // Holder gone: the lock file is still there, but nobody has it open.
    holderOpen = false;
    o = await h.svc.monitor.check(id);
    assert.equal(o.state, "none");
    assert.equal(thread(h, id).availability.availability, "idle");
  } finally {
    await h.stop();
  }
});

test("detection (Codex, real lsof): a child holding the lock file open is found", { skip: process.platform !== "darwin" && process.platform !== "linux" }, async () => {
  const fakeHome = await mkdtemp(join(tmpdir(), "melon-athcxr-"));
  const tid = "019a9999-2222-7333-8444-555555555555";
  const lock = join(fakeHome, ".codex", "thread-writer-locks", `${tid}.lock`);
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, "");
  const holder = spawn(process.execPath, ["-e", `require("fs").openSync(${JSON.stringify(lock)}, "r"); setInterval(() => {}, 1000)`], { stdio: "ignore" });
  const h = await harness({ fakeHome, monitorExec: undefined });
  try {
    const id = newThread(h, { provider: "codex", nativeId: tid });
    let o = await h.svc.monitor.check(id);
    for (let i = 0; i < 40 && o.state === "none"; i++) {
      await sleep(250);
      o = await h.svc.monitor.check(id);
    }
    assert.equal(o.state, "open_external");
    assert.equal(o.holder?.pid, holder.pid);
  } finally {
    holder.kill("SIGKILL");
    await h.stop();
  }
});

// ── the guard ─────────────────────────────────────────────────────────────────────────────────────────────────────

test("a refused sign-in closes the process, so the next message starts one with the new login", async () => {
  const h = await harness({ monitorExec: undefined });
  try {
    const id = newThread(h);
    send(h, id, "hi", "auto");
    await until(() => h.fakes.length === 1 && h.fakes[0]!.dispatched.length === 1);
    h.fakes[0]!.emit({ t: "turn.settled", outcome: "failed", message: "sign in again", failure: { kind: "auth_expired", action: "signin" } });
    await until(() => h.fakes[0]!.released && !h.svc.registry.has(id) && !thread(h, id).activeTurnId);
    send(h, id, "hi again", "auto");
    await until(() => h.fakes.length === 2 && h.fakes[1]!.dispatched.length === 1);
    assert.equal(h.svc.registry.spawns, 2);
  } finally {
    await h.stop();
  }
});

test("guard: another app holding a Claude session doesn't stop a send (T3): it resumes from the file; one spawn per session", async () => {
  const fakeHome = await mkdtemp(join(tmpdir(), "melon-athg-"));
  const h = await harness({ fakeHome, monitorExec: undefined });
  const holder = sleeper();
  try {
    await until(() => !!holder.pid);
    await sleep(100);
    const sid = randomUUID();
    const id = newThread(h, { nativeId: sid });
    sessionFile(fakeHome, holder.pid!, sid, { procStart: lstartOf(holder.pid!), status: "idle" });
    await h.svc.precheck(id);
    assert.equal(thread(h, id).availability.availability, "open_external");
    // Sent at once, no refusal and no queue: Claude resumes the session from its file.
    const r = send(h, id, "hi", "auto");
    assert.equal(r.outcome, "started");
    await until(() => h.fakes.length === 1 && h.fakes[0]!.dispatched.length === 1);
    assert.equal(h.fakes[0]!.dispatched[0]!.text, "hi");
    assert.equal(h.fakes[0]!.spec.mode, "resume");
    assert.equal(h.fakes[0]!.spec.resumeId, sid);
    assert.equal(h.svc.registry.spawns, 1);
    // Concurrent acquires share one spawn.
    const id3 = newThread(h);
    const [x, y] = await Promise.all([h.svc.registry.acquire(id3, "a"), h.svc.registry.acquire(id3, "b")]);
    assert.equal(x, y);
    assert.equal(h.svc.registry.spawns, 2);
  } finally {
    holder.kill("SIGKILL");
    await h.stop();
  }
});

test("two writers (Claude, as T3): Melon's process stays when another one opens the session; the next message uses it", async () => {
  const fakeHome = await mkdtemp(join(tmpdir(), "melon-athtw-"));
  const h = await harness({ fakeHome, monitorExec: undefined });
  const ext = sleeper();
  try {
    await until(() => !!ext.pid);
    await sleep(100);
    // An idle Melon process, then another process opens the same session (a terminal's `claude --resume`).
    const sidA = randomUUID();
    const a = newThread(h, { nativeId: sidA });
    send(h, a, "one", "start");
    await until(running(h, a));
    h.fakes[0]!.settle();
    await until(() => thread(h, a).availability.sub === "ready");
    sessionFile(fakeHome, ext.pid!, sidA, { procStart: lstartOf(ext.pid!) });
    await h.svc.monitor.check(a);
    await sleep(200);
    assert.equal(h.fakes[0]!.released, false, "Melon's process is kept");
    assert.equal(thread(h, a).availability.availability, "melon");
    assert.equal(thread(h, a).availability.conflict?.pid, ext.pid, "noted who else has it open");
    // The next message goes to the same process: no new spawn.
    send(h, a, "two", "auto");
    await until(() => h.fakes[0]!.dispatched.length === 2);
    assert.equal(h.fakes.length, 1);
    // A Melon turn running when another process opens it: kept through the turn and after it.
    const sidB = randomUUID();
    const b = newThread(h, { nativeId: sidB });
    send(h, b, "long", "start");
    await until(running(h, b));
    sessionFile(fakeHome, ext.pid!, sidB, { procStart: lstartOf(ext.pid!) });
    await h.svc.monitor.check(b);
    assert.equal(thread(h, b).availability.conflict?.pid, ext.pid);
    h.fakes[1]!.settle();
    await until(() => !thread(h, b).activeTurnId);
    await sleep(200);
    assert.equal(h.fakes[1]!.released, false, "not released at settle");
    assert.equal(thread(h, b).availability.availability, "melon");
  } finally {
    ext.kill("SIGKILL");
    await h.stop();
  }
});

// ── streaming ─────────────────────────────────────────────────────────────────────────────────────────────────────

test("streaming: bounded replay (128 events / 1 MiB) else a snapshot; pruned or foreign seqs get a snapshot; history pages; live frames and per-subscriber fan-out", async () => {
  const h = await harness();
  try {
    const id = newThread(h);
    const base = thread(h, id).lastSeq;
    // A small gap replays.
    for (let i = 0; i < 3; i++) send(h, id, `q${i}`, "defer");
    let r = h.svc.hub.subscribe(id, base);
    assert.equal(r.kind, "replay");
    assert.ok(r.kind === "replay" && r.events.length > 0 && r.events.every((e: ThreadEvent) => e.seq > base && e.threadId === id));
    assert.equal(r.seq, thread(h, id).lastSeq);
    // Nothing new: an empty replay.
    r = h.svc.hub.subscribe(id, thread(h, id).lastSeq);
    assert.equal(r.kind, "replay");
    assert.equal(r.kind === "replay" && r.events.length, 0);
    // More than 128 events: a snapshot.
    for (let i = 0; i < 70; i++) send(h, id, `more${i}`, "defer");
    r = h.svc.hub.subscribe(id, base);
    assert.equal(r.kind, "snapshot");
    // A seq from another store: a snapshot.
    assert.equal(h.svc.hub.subscribe(id, thread(h, id).lastSeq + 1000).kind, "snapshot");
    // Over 1 MiB in few events: a snapshot.
    const id2 = newThread(h);
    const frames: ThreadLiveFrame[] = [];
    h.bus.subscribe((e, p) => {
      if (e === "agent.live" && (p as { threadId: string }).threadId === id2) frames.push((p as { frame: ThreadLiveFrame }).frame);
    });
    send(h, id2, "big", "start");
    await until(running(h, id2));
    const s0 = thread(h, id2).lastSeq;
    h.fakes[0]!.emit({ t: "item.open", key: "big1", type: "assistant_message", payload: { text: "x".repeat(700_000) }, status: "completed", streaming: false });
    h.fakes[0]!.emit({ t: "item.open", key: "big2", type: "assistant_message", payload: { text: "y".repeat(700_000) }, status: "completed", streaming: false });
    await until(() => h.svc.store.itemsOfTurns(id2, [thread(h, id2).activeTurnId!]).length >= 3);
    h.svc.ingest.flushAll();
    assert.equal(h.svc.hub.subscribe(id2, s0).kind, "snapshot");
    // Pruned history: a snapshot.
    const id3 = newThread(h);
    const s3 = thread(h, id3).lastSeq;
    const t3 = send(h, id3, "x", "defer").turnId!;
    h.svc.run({ type: "queue", commandId: randomUUID(), threadId: id3, action: "edit", turnId: t3, text: "y" });
    assert.ok(h.svc.store.prune(0, Date.now() + 10) > 0);
    assert.equal(h.svc.hub.subscribe(id3, s3).kind, "snapshot");

    // Live frames: streamed text with offsets, the live phase; the snapshot carries the text so far.
    h.fakes[0]!.emit({ t: "item.open", key: "s", type: "assistant_message", payload: { text: "" }, streaming: true });
    h.fakes[0]!.emit({ t: "item.append", key: "s", kind: "text", text: "Hello " });
    await until(() => frames.some((f) => f.type === "item.append"));
    h.fakes[0]!.emit({ t: "item.append", key: "s", kind: "text", text: "world" });
    await until(() => frames.filter((f) => f.type === "item.append").length === 2);
    const appends = frames.filter((f): f is Extract<ThreadLiveFrame, { type: "item.append" }> => f.type === "item.append");
    assert.deepEqual(appends.map((f) => [f.from, f.text]), [[0, "Hello "], [6, "world"]]);
    assert.ok(frames.some((f) => f.type === "thread.live" && f.live?.phase === "streaming"));
    const snap = h.svc.hub.subscribe(id2);
    assert.equal(snap.kind, "snapshot");
    if (snap.kind === "snapshot") {
      assert.equal(snap.items.find((i) => i.itemId === appends[0]!.itemId)?.payload.text, "Hello world");
      assert.equal(snap.live?.phase, "streaming");
    }

    // History paging: 10 turns per page, oldest pages by cursor.
    const id4 = newThread(h);
    for (let i = 0; i < 23; i++) {
      send(h, id4, `turn ${i}`, "start");
      await until(() => h.fakes.some((f) => f.spec.thread.threadId === id4 && f.dispatched.length === i + 1));
      h.fakes.find((f) => f.spec.thread.threadId === id4)!.settle();
      await until(() => !thread(h, id4).activeTurnId);
    }
    const page1 = h.svc.hub.subscribe(id4);
    assert.ok(page1.kind === "snapshot");
    if (page1.kind !== "snapshot") return;
    assert.equal(page1.turns.length, 10);
    assert.equal(page1.turns.at(-1)!.text, "turn 22");
    const page2 = h.svc.hub.history(id4, page1.historyCursor!);
    assert.deepEqual([page2.turns[0]!.text, page2.turns.at(-1)!.text], ["turn 3", "turn 12"]);
    const page3 = h.svc.hub.history(id4, page2.cursor!);
    assert.equal(page3.turns.length, 3);
    assert.equal(page3.cursor, null);
  } finally {
    await h.stop();
  }
});

test("subscriptions: thread frames reach only the subscribed downlinks; shell summaries by Space", () => {
  const s = new AgentSubscriptions();
  s.subscribe("tab1", "th1");
  s.subscribeSpace("tab2", "sp1");
  s.watchOutput("tab3", "th1", "it1");
  const frame = { threadId: "th1", seq: 1, event: {} };
  assert.equal(s.wants("tab1", "agent.thread", frame), true);
  assert.equal(s.wants("tab2", "agent.thread", frame), false);
  assert.equal(s.wants(undefined, "agent.thread", frame), false);
  assert.equal(s.wants(undefined, "agent.event", {}), true, "other events are not filtered");
  assert.equal(s.wants("tab2", "agent.shell", { summary: { spaceId: "sp1" } }), true);
  assert.equal(s.wants("tab2", "agent.shell", { summary: { spaceId: "sp2" } }), false);
  assert.equal(s.wants("tab2", "agent.shell", { summary: { spaceId: "sp2" }, movedFrom: "sp1" }), true, "the Space a thread left hears it left");
  assert.equal(s.wants("tab3", "agent.commandOutput", { threadId: "th1", chunk: { itemId: "it1" } }), true);
  assert.equal(s.wants("tab3", "agent.commandOutput", { threadId: "th1", chunk: { itemId: "it2" } }), false);
  assert.equal(s.wanted("th1", "tab1"), false);
  s.subscribe("tab4", "th1");
  assert.equal(s.wanted("th1", "tab1"), true);
  s.drop("tab4");
  assert.deepEqual([...s.openThreads()], ["th1"]);
});

// ── recovery ──────────────────────────────────────────────────────────────────────────────────────────────────────

test("recovery: after a Core restart nothing re-runs — the turn ends interrupted with a divider, approvals expire, the queue holds, Continue resumes", async () => {
  const home = await mkdtemp(join(tmpdir(), "melon-athrec-"));
  const h = await harness({ home });
  const sid = randomUUID();
  const id = newThread(h, { nativeId: sid });
  const r = send(h, id, "long job", "start");
  await until(running(h, id));
  h.fakes[0]!.emit({ t: "request", requestId: "toolu_x", kind: "approval", resumable: false, payload: { tool: "Bash" } });
  await until(() => h.svc.store.requestsOf(id, "pending").length === 1);
  send(h, id, "after that", "queue");
  // A process-bound effect and a replay-safe one still pending when the Core dies.
  h.svc.store.transact((tx) => {
    tx.addEffect(id, "request.respond", { requestId: "x", providerRequestId: "x", decision: { decision: "allow" } }, { availableAt: Date.now() + 3_600_000 });
    tx.addEffect(id, "native.fence", {}, { availableAt: Date.now() + 3_600_000 });
  });
  await h.stop(); // a shutdown commits nothing: like a crash

  const h2 = await harness({ home });
  try {
    const turn = h2.svc.store.getTurn(r.turnId!)!;
    assert.equal(turn.status, "interrupted");
    assert.equal(turn.failure?.cause, "core_restart");
    assert.ok(h2.svc.store.itemsOfTurns(id, [turn.turnId]).some((i) => i.type === "divider" && i.payload.divider === "restart"));
    assert.equal(h2.svc.store.requestsOf(id)[0]!.status, "expired");
    assert.equal(thread(h2, id).queuePaused?.reason, "core_restart");
    assert.equal(thread(h2, id).availability.availability, "idle");
    const effects = h2.svc.store.effectsWhere(["failed"], id).map((e) => e.type);
    assert.ok(effects.includes("request.respond"), "process-bound effects fail");
    assert.ok(h2.svc.store.effectsWhere(["pending"], id).some((e) => e.type === "native.fence"), "replay-safe effects run again");
    await sleep(150);
    assert.equal(h2.fakes.length, 0, "nothing re-ran by itself");
    // Continue: the continuation prompt, resumed with the interrupted-turn flag.
    h2.svc.run({ type: "turn.dispatch", commandId: randomUUID(), threadId: id, text: CONTINUE_PROMPT, mode: "start", origin: "continuation", continues: turn.turnId });
    await until(() => h2.fakes.length === 1 && h2.fakes[0]!.dispatched.length === 1);
    assert.equal(h2.fakes[0]!.spec.mode, "resume");
    assert.equal(h2.fakes[0]!.spec.resumeId, sid);
    assert.equal(h2.fakes[0]!.spec.resumeInterrupted, true);
    const cont = h2.svc.store.getTurn(thread(h2, id).activeTurnId!)!;
    assert.equal(cont.origin, "continuation");
    assert.equal(cont.continues, turn.turnId);
  } finally {
    await h2.stop();
  }
});

test("ownership: release hands the session over (resume command), take over arms until the holder exits", async () => {
  const fakeHome = await mkdtemp(join(tmpdir(), "melon-athrel-"));
  const h = await harness({ fakeHome, monitorExec: undefined });
  const ext = sleeper();
  try {
    await until(() => !!ext.pid);
    await sleep(100);
    const sid = randomUUID();
    const id = newThread(h, { nativeId: sid });
    send(h, id, "one", "start");
    await until(running(h, id));
    assert.throws(() => h.svc.run({ type: "thread.release", commandId: randomUUID(), threadId: id }), (e: { code?: string }) => e.code === "busy");
    h.fakes[0]!.settle();
    await until(() => !thread(h, id).activeTurnId);
    const rel = h.svc.run({ type: "thread.release", commandId: randomUUID(), threadId: id });
    assert.equal(rel.outcome, "released");
    assert.deepEqual(rel.resumeCommand, { command: `claude --resume ${sid}`, cwd: h.repo });
    await until(() => h.fakes[0]!.released);
    assert.equal(thread(h, id).availability.availability, "released");
    // The CLI picks it up; Melon arms Take over.
    sessionFile(fakeHome, ext.pid!, sid, { procStart: lstartOf(ext.pid!) });
    await h.svc.monitor.check(id);
    assert.equal(thread(h, id).availability.availability, "open_external");
    assert.equal(h.svc.run({ type: "thread.takeOver", commandId: randomUUID(), threadId: id, arm: true }).outcome, "armed");
    ext.kill("SIGKILL");
    await new Promise((r) => ext.once("exit", r));
    await h.svc.monitor.check(id);
    await until(() => h.fakes.length === 2, 5000, "taken over");
    assert.equal(thread(h, id).availability.availability, "melon");
    assert.equal(thread(h, id).takeOverArmed, undefined);
  } finally {
    ext.kill("SIGKILL");
    await h.stop();
  }
});

// ── command output side channel ───────────────────────────────────────────────────────────────────────────────────

test("command output: live chunks go to the item's subscribers only and are kept in a bounded ring (not persisted)", async () => {
  const h = await harness();
  try {
    const id = newThread(h);
    send(h, id, "build it", "start");
    await until(running(h, id));
    const fake = h.fakes[0]!;
    fake.emit({ t: "item.open", key: "cmd1", type: "command_execution", payload: { command: "npm run build" } });
    await until(() => h.svc.store.itemsOfTurns(id, [thread(h, id).activeTurnId!]).some((i) => i.type === "command_execution"));
    const itemId = `${thread(h, id).activeTurnId}:cmd1`;
    fake.emit({ t: "command.output", key: "cmd1", chunk: "compiling…\n" });
    fake.emit({ t: "command.output", key: "cmd1", chunk: "x".repeat(300 * 1024) });
    fake.emit({ t: "command.output", key: "cmd1", chunk: "done\n" });
    await until(() => h.events.filter((e) => e.event === "agent.commandOutput").length === 3);
    const ring = h.svc.output.read(id, itemId);
    assert.equal(ring.chunks.at(-1)!.chunk, "done\n");
    assert.ok(ring.chunks.reduce((n, c) => n + c.chunk.length, 0) <= 256 * 1024 + 8, "ring stays within 256 KB");
    assert.deepEqual(h.svc.output.read(id, itemId, ring.chunks.at(-1)!.seq - 1).chunks.map((c) => c.chunk), ["done\n"]);
    const subs = new AgentSubscriptions();
    subs.watchOutput("tab", id, itemId);
    const frames = h.events.filter((e) => e.event === "agent.commandOutput");
    assert.ok(frames.every((f) => subs.wants("tab", f.event, f.payload)));
    assert.ok(frames.every((f) => !subs.wants("other", f.event, f.payload)));
    // Nothing of it is in the event log.
    assert.ok(!JSON.stringify(h.svc.store.eventsAfter(id, 0, 1000)).includes("compiling"));
  } finally {
    await h.stop();
  }
});

// ── the RPC layer and its old-client shims ────────────────────────────────────────────────────────────────────────

test("rpc: old clients keep agents.start / sendMessage (queue) / queued / list / events; new clients get dispatch, queue, subscribe and wait", async () => {
  const { buildModules, Router } = await import("../src/router.js");
  const home = await mkdtemp(join(tmpdir(), "melon-athrpc-"));
  const repo = await mkdtemp(join(tmpdir(), "melon-athrpcrepo-"));
  process.env.MELON_HOME = home;
  process.env.MELON_ENABLE_MOCK_AGENT = "1";
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const bus = new EventBus();
  const seen: Array<{ event: string; payload: any }> = [];
  bus.subscribe((event, payload) => seen.push({ event, payload }));
  const ctx = createContext(config, bus, new SpaceStore(config));
  await ctx.store.init();
  const router = new Router(buildModules(ctx));
  await router.init();
  try {
    const space = await router.dispatch("spaces.create", { name: "Rpc", folder: { path: repo } });
    const run = await router.dispatch("agents.start", { spaceId: space.id, model: "mock", request: { cwd: repo, prompt: "first" } });
    assert.equal(run.state, "thinking");
    // A folder picked for a session: the session runs there (a sub-folder or any other one); one that isn't there is refused.
    await mkdir(join(repo, "sub"), { recursive: true });
    const inSub = await router.dispatch("agents.start", { spaceId: space.id, model: "mock", request: { cwd: "sub", prompt: "in sub" } });
    assert.equal(inSub.cwd, join(repo, "sub"));
    const elsewhere = await mkdtemp(join(tmpdir(), "melon-athrpcelse-"));
    const out = await router.dispatch("agents.start", { spaceId: space.id, model: "mock", request: { cwd: elsewhere, prompt: "out" } });
    assert.equal(out.cwd, elsewhere);
    await assert.rejects(router.dispatch("agents.start", { spaceId: space.id, model: "mock", request: { cwd: join(repo, "nope"), prompt: "x" } }), /No such folder/);
    // While it runs, an old client's follow-up waits in the run's queue.
    await router.dispatch("agents.sendMessage", { runId: run.id, text: "second" });
    let listed = (await router.dispatch("agents.list", { spaceId: space.id })).find((r) => r.id === run.id)!;
    assert.deepEqual(listed.queued?.map((q) => q.text), ["second"]);
    await router.dispatch("agents.sendMessage", { runId: run.id, text: "third" });
    listed = (await router.dispatch("agents.list", { spaceId: space.id })).find((r) => r.id === run.id)!;
    await router.dispatch("agents.queued", { runId: run.id, id: listed.queued![1]!.id, action: "remove" });
    listed = (await router.dispatch("agents.list", { spaceId: space.id })).find((r) => r.id === run.id)!;
    assert.deepEqual(listed.queued?.map((q) => q.text), ["second"]);
    // The new API on the same thread: wait for the turn, then subscribe.
    const w = await router.dispatch("agents.wait", { threadId: run.id, until: "settled", timeoutMs: 10_000 });
    assert.equal(w.timedOut, false);
    const sub = await router.dispatch("agents.subscribe", { threadId: run.id, subscriberId: "tab-1" });
    assert.equal(sub.kind, "snapshot");
    if (sub.kind === "snapshot") {
      assert.equal(sub.thread.threadId, run.id);
      assert.ok(sub.turns.length >= 1);
      assert.equal(sub.turns[0]!.text, "first");
    }
    assert.ok(ctx.runtime.agentSubs.wants("tab-1", "agent.thread", { threadId: run.id }));
    // Legacy log: the user messages and the adapter's own events, sequenced.
    const ev = await router.dispatch("agents.events", { runId: run.id });
    assert.ok(ev.events.some((e) => e.event.t === "message" && (e.event as { role: string }).role === "user" && (e.event as { text: string }).text === "first"));
    // dispatch is idempotent by commandId; a bad mode is invalid_params.
    await assert.rejects(router.dispatch("agents.dispatch", { commandId: "x1", threadId: run.id, text: "hi", mode: "sideways" as never }), (e: { code?: string }) => e.code === "invalid_params");
    await assert.rejects(router.dispatch("agents.dispatch", { threadId: run.id, text: "hi", mode: "queue" } as never), (e: { code?: string }) => e.code === "invalid_params");
    const d1 = await router.dispatch("agents.dispatch", { commandId: "x2", threadId: run.id, text: "parked", mode: "defer" });
    const d2 = await router.dispatch("agents.dispatch", { commandId: "x2", threadId: run.id, text: "parked", mode: "defer" });
    assert.equal(d2.duplicate, true);
    assert.equal(d1.turnId, d2.turnId);
    const q = await router.dispatch("agents.queue", { threadId: run.id, action: "list" });
    assert.ok(q.queue!.some((t) => t.text === "parked"));
    // Old clients still get agent.updated with AgentRun shapes; new ones get agent.thread events.
    assert.ok(seen.some((e) => e.event === "agent.updated" && e.payload.run.id === run.id));
    assert.ok(seen.some((e) => e.event === "agent.thread" && e.payload.threadId === run.id));
  } finally {
    await router.dispose();
    ctx.getDb()?.close();
  }
});

test("rename: the person's title is kept, trimmed and collapsed", async () => {
  const h = await harness();
  try {
    const id = newThread(h);
    const r = h.svc.run({ type: "thread.rename", commandId: randomUUID(), threadId: id, title: "  Fix   the login  " });
    assert.equal(r.outcome, "renamed");
    assert.equal(thread(h, id).title, "Fix the login");
    assert.equal(h.svc.run({ type: "thread.rename", commandId: randomUUID(), threadId: id, title: "Fix the login" }).outcome, "noop");
    assert.throws(() => h.svc.run({ type: "thread.rename", commandId: randomUUID(), threadId: id, title: "   " }));
  } finally {
    await h.stop();
  }
});

const bgTasks = [{ id: "bg9", kind: "command" as const, label: "Run the browser suites" }, { id: "a1", kind: "agent" as const, label: "Explore the parser" }];

class BgFake extends FakeRuntime {
  bg = true;
  hasBackgroundWork(): boolean {
    return this.bg;
  }
}

/** A turn that ends with background work still running (Claude: "I'll check when they finish"). */
async function waitingAgent(h: Harness): Promise<string> {
  const id = newThread(h);
  send(h, id, "run the suites in the background", "start");
  await until(running(h, id));
  h.fakes[0]!.emit({ t: "background", tasks: bgTasks });
  h.fakes[0]!.settle("completed", "The suites are running; I'll check when they finish.");
  await until(() => !thread(h, id).activeTurnId && !!thread(h, id).background);
  return id;
}

test("background work shows on the thread (Waiting on 2 background tasks), and updates count it as busy", async () => {
  const h = await harness({ makeFake: (spec) => new BgFake(spec) });
  try {
    const id = await waitingAgent(h);
    assert.deepEqual(thread(h, id).background!.tasks.map((t) => t.id), ["bg9", "a1"]);
    assert.deepEqual(h.svc.registry.withBackgroundWork(), [id], "its turn ended but its process still has work");
    h.fakes[0]!.emit({ t: "background", tasks: [] });
    await until(() => !thread(h, id).background, 8000, "the list empties");
  } finally {
    await h.stop();
  }
});

test("a background row whose own notice never came is done once nothing runs in the background (no subagent 'running' forever)", async () => {
  const h = await harness({ makeFake: (spec) => new BgFake(spec) });
  try {
    const id = newThread(h);
    send(h, id, "explore in the background", "start");
    await until(running(h, id));
    const f = h.fakes[0]!;
    f.emit({ t: "item.open", key: "sub", type: "subagent", payload: { background: true, subagentType: "general-purpose", description: "Checking redraw gating" }, status: "running" });
    f.emit({ t: "background", tasks: bgTasks });
    f.settle("completed", "Started; I'll report back.");
    await until(() => !thread(h, id).activeTurnId && !!thread(h, id).background);
    const sub = () => h.svc.store.itemsOfTurns(id, turnsOf(h, id).map((t) => t.turnId)).find((i) => i.type === "subagent")!;
    assert.equal(sub().status, "running", "a background subagent outlives its turn");
    f.emit({ t: "background", tasks: [] }); // its notice never arrives: the list just empties
    await until(() => sub().status === "completed", 8000, "the subagent row settles");
  } finally {
    await h.stop();
  }
});

test("Melon restarting while an agent waits on background work: a notice, then the agent is asked to pick it back up", async () => {
  const h = await harness({ makeFake: (spec) => new BgFake(spec) });
  const home = h.home;
  const id = await waitingAgent(h);
  await h.stop(); // the process (and its background work) dies with Melon
  const h2 = await harness({ home });
  try {
    await until(() => turnsOf(h2, id).some((t) => t.origin === "continuation"), 8000, "a continuation turn");
    const cont = turnsOf(h2, id).find((t) => t.origin === "continuation")!;
    assert.match(cont.text, /Melon restarted while you were waiting on background work/);
    assert.match(cont.text, /Run the browser suites: background command bg9/);
    assert.match(cont.text, /SendMessage to 'a1'/);
    const all = h2.svc.store.itemsOfTurns(id, turnsOf(h2, id).map((t) => t.turnId));
    assert.ok(all.some((i) => i.type === "system_notice" && /Melon restarted while the agent waited on background work/.test(String(i.payload.text))));
    assert.equal(thread(h2, id).background, undefined);
  } finally {
    await h2.stop();
  }
});

test("the agent's process dying while background work runs asks it to pick the work back up; a release doesn't", async () => {
  const h = await harness({ makeFake: (spec) => new BgFake(spec) });
  try {
    const id = await waitingAgent(h);
    h.fakes[0]!.exit(); // crashed
    await until(() => turnsOf(h, id).some((t) => t.origin === "continuation"), 8000, "a continuation turn");
    assert.match(turnsOf(h, id).find((t) => t.origin === "continuation")!.text, /The agent's process exited/);

    const id2 = await (async () => {
      const t = newThread(h);
      send(h, t, "again in the background", "start");
      await until(running(h, t), 8000, "the second thread runs");
      const f = [...h.fakes].reverse().find((x) => x.spec.thread.threadId === t)!;
      f.emit({ t: "background", tasks: bgTasks });
      f.settle("completed");
      await until(() => !!thread(h, t).background);
      return t;
    })();
    await h.svc.registry.release(id2); // the person handed it back: nothing to resume
    await until(() => !thread(h, id2).background, 8000, "the list cleared");
    assert.ok(!turnsOf(h, id2).some((t) => t.origin === "continuation"));
  } finally {
    await h.stop();
  }
});

test("recovery: the continuation a restart sends for lost background work is the thread's active turn, and its answer shows", async () => {
  const home = await mkdtemp(join(tmpdir(), "melon-athlost-"));
  const h = await harness({ home, makeFake: (spec) => new BgFake(spec) });
  const id = await waitingAgent(h);
  await h.stop();

  const h2 = await harness({ home });
  try {
    await until(() => h2.fakes.length === 1 && h2.fakes[0]!.dispatched.length === 1);
    const turnId = h2.fakes[0]!.dispatched[0]!.turnId;
    assert.equal(thread(h2, id).activeTurnId, turnId, "recovery's own save must not erase the active turn");
    await until(() => h2.svc.store.getTurn(turnId)!.status === "running");
    h2.fakes[0]!.settle("completed", "picked it back up");
    await until(() => h2.svc.store.getTurn(turnId)!.status === "completed");
    assert.ok(h2.svc.store.itemsOfTurns(id, [turnId]).some((i) => i.payload.text === "picked it back up"));
  } finally {
    await h2.stop();
  }
});

test("a running turn the thread no longer counts as active: Stop ends it", async () => {
  const h = await harness();
  try {
    const id = newThread(h);
    const r = send(h, id, "go", "start");
    await until(running(h, id));
    // As left behind by the restart bug: the thread forgot its active turn.
    h.svc.run({ type: "thread.touch", commandId: "", threadId: id, patch: { activeTurnId: undefined } });
    h.svc.run({ type: "turn.interrupt", commandId: randomUUID(), threadId: id, turnId: r.turnId! });
    assert.equal(h.svc.store.getTurn(r.turnId!)!.status, "interrupted");
  } finally {
    await h.stop();
  }
});

test("a runtime still busy with a turn the thread doesn't know is replaced, and the message goes through", async () => {
  class Stuck extends FakeRuntime {
    busy = false;
    override dispatch(t: DispatchTurn): void {
      if (this.busy) throw Object.assign(new Error("A turn is already running in this Claude session."), { code: "busy" });
      super.dispatch(t);
    }
  }
  const h = await harness({ makeFake: (spec) => new Stuck(spec) });
  try {
    const id = newThread(h);
    send(h, id, "one", "start");
    await until(running(h, id));
    h.fakes[0]!.settle();
    await until(() => !thread(h, id).activeTurnId);
    (h.fakes[0] as Stuck).busy = true;
    const r = send(h, id, "two", "start");
    await until(() => h.svc.store.getTurn(r.turnId!)!.status === "running");
    assert.equal(h.fakes.length, 2);
    assert.equal(h.fakes[0]!.forced, true);
  } finally {
    await h.stop();
  }
});
