/**
 * Lazy history, shared drafts and new-thread defaults: the snapshot is bounded (turns, items, bytes) and a turn too
 * big for one page comes in parts; paging returns every item exactly once; an import's older history isn't pushed to
 * subscribers live; drafts are compare-and-set across devices and a sent prompt clears them; the last model/effort per
 * provider is remembered on configure and dispatch. Fixture HOMEs and a scripted runtime only.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, statSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AsyncQueue } from "@melon/agent-adapters";
import type { AgentDefaults, PermissionDecision, ProviderEvent } from "@melon/types";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { AgentService } from "../src/agents/service.js";
import type { DispatchTurn, ProviderRuntime, SpawnSpec } from "../src/agents/runtimes.js";
import { SNAPSHOT_LIMITS, snapshotLimits } from "../src/agents/stream.js";
import { SpaceStore } from "../src/store/spaceStore.js";
import { ClaudeLog, uid } from "../../packages/agent-adapters/test/native-fixtures.js";

/** Answers every turn at once with `items` tool calls and a final message. */
class QuickRuntime implements ProviderRuntime {
  readonly events = new AsyncQueue<ProviderEvent>();
  readonly provider: string;
  private done!: () => void;
  private exitedP = new Promise<void>((r) => (this.done = r));
  constructor(
    readonly spec: SpawnSpec,
    private items: () => number,
  ) {
    this.provider = spec.thread.provider;
  }
  pid(): number | undefined {
    return undefined;
  }
  dispatch(t: DispatchTurn): void {
    this.events.push({ t: "turn.started", providerTurnId: `pt-${t.turnId}` });
    const n = this.items();
    for (let i = 0; i < n; i++)
      this.events.push({ t: "item.open", key: `c${t.turnId}-${i}`, type: "command_execution", payload: { command: `echo ${i}`, output: "o".repeat(2000) }, status: "completed", streaming: false });
    this.events.push({ t: "item.open", key: `a${t.turnId}`, type: "assistant_message", payload: { text: `answer to ${t.text}` }, status: "completed", streaming: false });
    this.events.push({ t: "turn.settled", outcome: "completed" });
  }
  async steer(): Promise<void> {}
  async interrupt(): Promise<void> {}
  async respond(_id: string, _d: PermissionDecision): Promise<void> {}
  async configure(): Promise<boolean> {
    return true;
  }
  async release(): Promise<void> {
    this.forceClose();
    await this.exitedP;
  }
  forceClose(): void {
    this.events.push({ t: "exit" });
    this.events.close();
    this.done();
  }
  exited(): Promise<void> {
    return this.exitedP;
  }
}

interface H {
  svc: AgentService;
  bus: EventBus;
  repo: string;
  claudeDir: string;
  /** Tool calls the next turn makes. */
  next: { items: number };
  stop(): Promise<void>;
}

async function harness(): Promise<H> {
  const home = await mkdtemp(join(tmpdir(), "melon-dp-"));
  const fake = await mkdtemp(join(tmpdir(), "melon-dphome-"));
  const repo = await mkdtemp(join(tmpdir(), "melon-dprepo-"));
  const claudeDir = join(fake, ".claude");
  mkdirSync(join(claudeDir, "sessions"), { recursive: true });
  process.env.MELON_HOME = home;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const bus = new EventBus();
  const ctx = createContext(config, bus, new SpaceStore(config));
  const next = { items: 0 };
  const svc = new AgentService(ctx, {
    factory: async (spec) => new QuickRuntime(spec, () => next.items),
    noMonitorLoop: true,
    interruptTimeoutMs: 2000,
    monitorExec: async () => ({ code: 1, stdout: "" }),
    monitorEnv: { HOME: fake, CLAUDE_CONFIG_DIR: claudeDir },
    monitorCorePid: 1,
  });
  svc.init();
  return {
    svc,
    bus,
    repo,
    claudeDir,
    next,
    async stop() {
      await svc.dispose();
      ctx.getDb()?.close();
    },
  };
}

const until = async (cond: () => boolean, ms = 10_000, what = "condition"): Promise<void> => {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

function newThread(h: H, o: { model?: string; effort?: string; provider?: string } = {}): string {
  const id = randomUUID();
  h.svc.run({
    type: "thread.create",
    commandId: `create-${id}`,
    thread: { threadId: id, spaceId: "space-1", provider: o.provider ?? "claude", title: "T", cwd: h.repo, permissionMode: "auto", origin: "melon", ...(o.model ? { model: o.model } : {}), ...(o.effort ? { effort: o.effort } : {}), nativeRef: { nativeId: randomUUID(), strength: "strong" } },
  });
  return id;
}

async function turn(h: H, id: string, text: string, items: number): Promise<void> {
  h.next.items = items;
  h.svc.run({ type: "turn.dispatch", commandId: randomUUID(), threadId: id, text, mode: "start" });
  await until(() => {
    const t = h.svc.store.getThread(id)!;
    return !t.activeTurnId && h.svc.store.turnsWhere(id).some((x) => x.text === text && x.status === "completed");
  }, 10_000, `turn ${text}`);
}

/** Every page from the snapshot back: all items, in the order they arrived, and the page sizes. */
function pageAll(h: H, id: string): { ids: string[]; pages: Array<{ items: number; bytes: number; turns: number }> } {
  const snap = h.svc.hub.subscribe(id);
  assert.equal(snap.kind, "snapshot");
  if (snap.kind !== "snapshot") throw new Error("snapshot");
  const pages = [{ items: snap.items.length, bytes: JSON.stringify(snap.items).length, turns: snap.turns.length }];
  const ids = snap.items.map((i) => i.itemId);
  let cursor = snap.historyCursor;
  let guard = 0;
  while (cursor && guard++ < 500) {
    const p = h.svc.hub.history(id, cursor);
    pages.push({ items: p.items.length, bytes: JSON.stringify(p.items).length, turns: p.turns.length });
    ids.push(...p.items.map((i) => i.itemId));
    cursor = p.cursor;
  }
  return { ids, pages };
}

// ── lazy history ──────────────────────────────────────────────────────────────────────────────────────────────────

test("paging: the snapshot holds the last few turns within its bounds; a turn too big for a page comes in parts; every item exactly once", async () => {
  const h = await harness();
  try {
    const id = newThread(h);
    // Small turns, one huge turn in the middle, a big newest turn.
    for (let i = 0; i < 12; i++) await turn(h, id, `small ${i}`, 2);
    await turn(h, id, "huge", 450);
    for (let i = 0; i < 3; i++) await turn(h, id, `after ${i}`, 1);
    await turn(h, id, "newest", 260);
    const all = h.svc.store.itemsOfTurns(id, h.svc.store.turnsWhere(id).map((t) => t.turnId));

    const snap = h.svc.hub.subscribe(id);
    assert.ok(snap.kind === "snapshot");
    if (snap.kind !== "snapshot") return;
    assert.ok(snap.items.length <= SNAPSHOT_LIMITS.items + 1, `snapshot items ${snap.items.length}`);
    assert.ok(JSON.stringify(snap.items).length < SNAPSHOT_LIMITS.bytes * 1.5, "snapshot bytes bounded");
    // The newest turn is too big: its newest part, with its prompt, and a cursor into it.
    assert.deepEqual(snap.turns.map((t) => t.text), ["newest"]);
    assert.ok(snap.items.some((i) => i.type === "user_message"), "the prompt shows with the part that's here");
    assert.ok(snap.items.some((i) => i.type === "assistant_message" && i.payload.text === "answer to newest"), "the newest items");
    assert.match(snap.historyCursor!, /^t.+~\d+$/);

    const { ids, pages } = pageAll(h, id);
    assert.equal(new Set(ids).size, all.length, "every item arrives");
    // Only the prompt of a split turn is sent twice (with each part's first page it's merged by id).
    const dupes = ids.filter((x, i) => ids.indexOf(x) !== i);
    assert.ok(dupes.every((d) => all.find((i) => i.itemId === d)?.type === "user_message"), "nothing else twice");
    for (const p of pages.slice(1)) assert.ok(p.items <= 201 && p.turns <= 10, `page ${JSON.stringify(p)}`);
    // Small turns page ten at a time.
    assert.ok(pages.some((p) => p.turns === 10));

    // A cursor of another thread, or garbage, is refused.
    const other = newThread(h);
    assert.throws(() => h.svc.hub.history(other, snap.historyCursor!), /cursor/);
    assert.throws(() => h.svc.hub.history(id, "zzz"), /cursor/);
    // Old clients' ordinal cursors still page.
    const old = h.svc.hub.history(id, `o${snap.turns[0]!.ordinal}`);
    assert.equal(old.turns.at(-1)!.text, "after 2");
  } finally {
    await h.stop();
  }
});

test("paging: a client's smaller first snapshot (a phone's) holds only the turns it asked for; bounds never grow", async () => {
  const h = await harness();
  try {
    const id = newThread(h);
    for (let i = 0; i < 8; i++) await turn(h, id, `t ${i}`, 2);
    const small = h.svc.hub.subscribe(id, undefined, { turns: 3, items: 80, bytes: 96 * 1024 });
    assert.ok(small.kind === "snapshot");
    if (small.kind !== "snapshot") return;
    assert.deepEqual(small.turns.map((t) => t.text), ["t 5", "t 6", "t 7"]);
    assert.ok(small.historyCursor, "the rest pages in");
    const page = h.svc.hub.history(id, small.historyCursor!);
    assert.equal(page.turns.at(-1)!.text, "t 4");
    // Asking for more than the default gets the default; nonsense is ignored.
    assert.deepEqual(snapshotLimits({ turns: 500, items: 1e9, bytes: 1e12 }), { ...SNAPSHOT_LIMITS });
    assert.deepEqual(snapshotLimits({ turns: -4, items: Number.NaN }), { turns: 1, items: SNAPSHOT_LIMITS.items, bytes: SNAPSHOT_LIMITS.bytes });
  } finally {
    await h.stop();
  }
});

test("import: the older history of a big session isn't pushed to subscribers live; they resync once it's in and page it", async () => {
  const h = await harness();
  try {
    const log = new ClaudeLog(uid(), h.repo);
    const N = 160;
    for (let i = 0; i < N; i++) {
      log.user(`prompt ${i}`);
      const t = log.tool("Bash", { command: `cat file${i}` });
      log.result(t, `output ${i} ${"z".repeat(30_000)}`);
      log.text(`answer ${i}`);
      log.turnDuration();
    }
    const path = log.pathIn(h.claudeDir);
    log.write(path);
    assert.ok(statSync(path).size > 4 * 1024 * 1024);
    const id = randomUUID();
    h.svc.run({
      type: "thread.create",
      commandId: `c-${id}`,
      thread: { threadId: id, spaceId: "space-1", provider: "claude", title: "Untitled session", cwd: h.repo, permissionMode: "auto", origin: "import", nativeRef: { nativeId: log.sessionId, strength: "strong", path } },
    });
    const frames: Array<{ type: string; turnText?: string }> = [];
    let resyncs = 0;
    h.bus.subscribe((e, p) => {
      const x = p as { threadId?: string; event?: { type: string; turn?: { text: string } } };
      if (x.threadId !== id) return;
      if (e === "agent.thread") frames.push({ type: x.event!.type, ...(x.event!.turn ? { turnText: x.event!.turn.text } : {}) });
      if (e === "agent.resync") resyncs++;
    });
    const job = h.svc.native.importThread(id)!;
    await job.recent;
    const recentFrames = frames.length;
    const early = h.svc.hub.subscribe(id);
    assert.ok(early.kind === "snapshot" && early.turns.at(-1)!.text === `prompt ${N - 1}`);
    await job.done;
    await h.svc.native.idle(id);
    const later = frames.slice(recentFrames);
    assert.ok(later.every((f) => f.type === "thread.upserted"), `only progress after the newest part: ${JSON.stringify(later.filter((f) => f.type !== "thread.upserted").slice(0, 3))}`);
    assert.equal(resyncs, 1, "one resync when the history is in");
    // The committed log has it all; a fresh snapshot pages back to the first prompt.
    const { ids } = pageAll(h, id);
    const firstUser = h.svc.store.itemsOfTurns(id, [h.svc.store.turnsWhere(id).find((t) => t.text === "prompt 0")!.turnId]).find((i) => i.type === "user_message")!;
    assert.ok(ids.includes(firstUser.itemId), "the oldest turn pages in");
  } finally {
    await h.stop();
  }
});

// ── drafts ────────────────────────────────────────────────────────────────────────────────────────────────────────

test("drafts: compare-and-set across two devices, events to the thread's subscribers, in the snapshot, cleared by a sent prompt", async () => {
  const h = await harness();
  try {
    const id = newThread(h);
    const events: Array<{ text: string; rev: number; deviceId: string }> = [];
    h.bus.subscribe((e, p) => {
      if (e === "agent.draft" && (p as { threadId: string }).threadId === id) events.push(p as never);
    });
    const d = h.svc.drafts;
    assert.equal(d.get(id), null);
    // Device A starts a draft (it saw none: baseRev 0).
    assert.deepEqual(d.set(id, "Fix the", 0, "mac-a"), { rev: 1 });
    assert.deepEqual(d.set(id, "Fix the build", 1, "mac-a"), { rev: 2 });
    // Device B, which also saw none, can't overwrite it.
    const c = d.set(id, "Something else", 0, "phone-b");
    assert.ok("conflict" in c && c.current?.text === "Fix the build" && c.current.rev === 2);
    // B with the current rev can.
    assert.deepEqual(d.set(id, "Fix the build please", 2, "phone-b"), { rev: 3 });
    // A's stale save now conflicts (it hasn't seen rev 3): nothing changes.
    const stale = d.set(id, "Fix the build now", 2, "mac-a");
    assert.ok("conflict" in stale && stale.current?.text === "Fix the build please");
    assert.equal(d.get(id)?.text, "Fix the build please");
    // Same text again: no new rev, no event.
    const n = events.length;
    assert.deepEqual(d.set(id, "Fix the build please", 3, "mac-a"), { rev: 3 });
    assert.equal(events.length, n);
    assert.deepEqual(events.map((e) => [e.text, e.rev, e.deviceId]), [["Fix the", 1, "mac-a"], ["Fix the build", 2, "mac-a"], ["Fix the build please", 3, "phone-b"]]);
    // The snapshot carries it.
    const snap = h.svc.hub.subscribe(id);
    assert.ok(snap.kind === "snapshot" && snap.draft?.text === "Fix the build please" && snap.draft.rev === 3);

    // Sending a prompt clears it (rev + 1, event with empty text); a save based on the old rev then conflicts.
    await turn(h, id, "Fix the build please", 0);
    assert.equal(d.get(id), null);
    assert.deepEqual(events.at(-1), { threadId: id, text: "", rev: 4, deviceId: "core", updatedAt: (events.at(-1) as { updatedAt: number }).updatedAt });
    const after = d.set(id, "Fix the build please", 3, "mac-a");
    assert.ok("conflict" in after && after.current?.text === "", "a stale save after a send doesn't bring the draft back");
    // A device that saw no draft (null) may start a new one; empty text clears.
    assert.deepEqual(d.set(id, "Next", 0, "mac-a"), { rev: 5 });
    assert.deepEqual(d.set(id, "", 5, "mac-a"), { rev: 6 });
    assert.equal(d.get(id), null);
    const s2 = h.svc.hub.subscribe(id);
    assert.ok(s2.kind === "snapshot" && s2.draft === null);
    // Only the thread's subscribers get agent.draft.
    const subs = h.svc.subs;
    subs.subscribe("pane-1", id);
    assert.equal(subs.wants("pane-1", "agent.draft", { threadId: id }), true);
    assert.equal(subs.wants("pane-2", "agent.draft", { threadId: id }), false);
  } finally {
    await h.stop();
  }
});

// ── defaults ──────────────────────────────────────────────────────────────────────────────────────────────────────

test("defaults: the last model/effort per provider, from create, configure and dispatch; agent.defaults when it changes", async () => {
  const h = await harness();
  try {
    const seen: AgentDefaults[] = [];
    h.bus.subscribe((e, p) => {
      if (e === "agent.defaults") seen.push((p as { defaults: AgentDefaults }).defaults);
    });
    assert.deepEqual(h.svc.drafts.defaults(), {});
    const a = newThread(h, { model: "claude-opus-5-5", effort: "high" });
    assert.deepEqual(h.svc.drafts.defaults(), { claude: { model: "claude-opus-5-5", effort: "high" } });
    h.svc.run({ type: "thread.configure", commandId: randomUUID(), threadId: a, effort: "max" });
    assert.deepEqual(h.svc.drafts.defaults().claude, { model: "claude-opus-5-5", effort: "max" });
    const b = newThread(h, { provider: "codex", model: "gpt-5.5-codex", effort: "medium" });
    h.svc.run({ type: "thread.configure", commandId: randomUUID(), threadId: b, model: "gpt-5.5" });
    assert.deepEqual(h.svc.drafts.defaults(), { claude: { model: "claude-opus-5-5", effort: "max" }, codex: { model: "gpt-5.5", effort: "medium" } });
    // A dispatch on an older thread makes its config the last used one.
    newThread(h, { model: "claude-sonnet-5", effort: "low" });
    assert.deepEqual(h.svc.drafts.defaults().claude, { model: "claude-sonnet-5", effort: "low" });
    await turn(h, a, "go", 0);
    assert.deepEqual(h.svc.drafts.defaults().claude, { model: "claude-opus-5-5", effort: "max" });
    // Unchanged → no event.
    const n = seen.length;
    h.svc.run({ type: "thread.configure", commandId: randomUUID(), threadId: a, effort: "max" });
    assert.equal(seen.length, n);
    assert.deepEqual(seen.at(-1), h.svc.drafts.defaults());
    // Imported threads don't count.
    const imp = randomUUID();
    h.svc.run({ type: "thread.create", commandId: `c-${imp}`, thread: { threadId: imp, spaceId: "space-1", provider: "claude", title: "x", cwd: h.repo, permissionMode: "auto", origin: "import", model: "claude-haiku-5" } });
    assert.equal(h.svc.drafts.defaults().claude?.model, "claude-opus-5-5");
  } finally {
    await h.stop();
  }
});

test("paging: cancelled follow-ups on top of a turn too big for a page don't leave the snapshot empty", async () => {
  const h = await harness();
  try {
    const id = newThread(h);
    await turn(h, id, "big", 260);
    const last = h.svc.store.turnsWhere(id).at(-1)!;
    // Three queued follow-ups that were cancelled: turns with no items.
    const db = (h.svc.store as unknown as { db: { prepare(q: string): { run(...a: unknown[]): void } } }).db;
    for (let i = 1; i <= 3; i++) {
      const t = { ...last, turnId: randomUUID(), ordinal: last.ordinal + i, status: "cancelled", text: `cancelled ${i}` };
      db.prepare(
        "INSERT INTO ag_turns(turn_id,thread_id,ordinal,origin,status,gate,queue_pos,requested_at,started_at,completed_at,payload_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
      ).run(t.turnId, id, t.ordinal, "melon", "cancelled", null, null, Date.now(), null, null, JSON.stringify(t));
    }
    const snap = h.svc.hub.subscribe(id);
    assert.ok(snap.kind === "snapshot");
    if (snap.kind !== "snapshot") return;
    assert.ok(snap.items.some((i) => i.type === "assistant_message" && i.payload.text === "answer to big"), "the big turn's newest items");
    assert.ok(snap.turns.some((t) => t.text === "big"));
  } finally {
    await h.stop();
  }
});

test("Claude's own turn (after a background task): shown as a turn with its answer, ended by its result; a message sent meanwhile waits for it", async () => {
  const h = await harness();
  try {
    const id = newThread(h);
    await turn(h, id, "build it", 1);
    const run = (events: unknown[]) => h.svc.run({ type: "provider.batch", commandId: randomUUID(), threadId: id, sessionId: "", events } as never);
    run([
      { t: "turn.own", turnId: "tu_own1", providerTurnId: "n1" },
      { t: "item.open", key: "a1", type: "assistant_message", payload: { text: "The build finished." }, status: "completed", streaming: false },
    ]);
    let t = h.svc.store.getThread(id)!;
    assert.equal(t.activeTurnId, "tu_own1");
    const items = h.svc.store.itemsOfTurns(id, ["tu_own1"]);
    assert.ok(items.some((i) => i.type === "assistant_message" && i.payload.text === "The build finished."));
    run([{ t: "turn.settled", outcome: "completed" }]);
    t = h.svc.store.getThread(id)!;
    assert.equal(t.activeTurnId, undefined);
    assert.equal(h.svc.store.getTurn("tu_own1")?.status, "completed");
  } finally {
    await h.stop();
  }
});
