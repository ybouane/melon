/**
 * Forking a thread: the history up to one reply is copied, the native fork point is pinned per provider, the two threads
 * stay independent, and providers without a native fork are refused.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { claudeTurnEnd } from "../src/agents/fork.js";
import { spawnSpec } from "../src/agents/runtimes.js";
import { AgentService } from "../src/agents/service.js";
import { SpaceStore } from "../src/store/spaceStore.js";

async function start() {
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-fork-"));
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  // No provider process: turns stay where the commands below put them.
  const svc = new AgentService(ctx, {
    factory: async () => new Promise<never>(() => {}),
    noMonitorLoop: true,
    monitorExec: async () => ({ code: 1, stdout: "" }),
    monitorEnv: { HOME: await mkdtemp(join(tmpdir(), "melon-forkhome-")) },
    monitorCorePid: 1,
  });
  svc.init();
  return { svc, stop: async () => (await svc.dispose(), ctx.getDb()?.close()) };
}

/** A thread with two finished turns read from a session file (`turns` → items with native ids). */
function seed(svc: AgentService, provider: string) {
  const id = randomUUID();
  const nativeId = randomUUID();
  svc.run({
    type: "thread.create",
    commandId: `c-${id}`,
    thread: { threadId: id, spaceId: "s1", provider, title: "Parser", cwd: "/tmp", permissionMode: "auto", origin: "melon", nativeRef: { nativeId, strength: "strong" } },
  });
  for (const n of [1, 2]) {
    svc.run({
      type: "native.apply",
      commandId: "",
      threadId: id,
      origin: "external",
      events: [
        { t: "turn", turn: `p${n}`, text: `ask ${n}`, nativeId: `p${n}` },
        { t: "item", turn: `p${n}`, id: `a${n}`, type: "assistant_message", status: "completed", payload: { text: `answer ${n}` } },
        { t: "end", turn: `p${n}`, outcome: "completed" },
      ],
    });
  }
  return { id, nativeId };
}

const texts = (svc: AgentService, id: string) =>
  svc.store.itemsOfTurns(id, svc.store.turnsWhere(id).map((t) => t.turnId)).filter((i) => i.type !== "divider").map((i) => i.payload.text).sort();
const itemSaying = (svc: AgentService, id: string, text: string) =>
  svc.store.itemsOfTurns(id, svc.store.turnsWhere(id).map((t) => t.turnId)).find((i) => i.payload.text === text)!;
const forkAt = (svc: AgentService, threadId: string, atItemId?: string, atNativeId?: string) => {
  const newThreadId = randomUUID();
  svc.run({ type: "thread.fork", commandId: randomUUID(), threadId, newThreadId, ...(atItemId ? { atItemId } : {}), ...(atNativeId ? { atNativeId } : {}) });
  return svc.store.getThread(newThreadId)!;
};

test("fork at a reply: the history up to it is copied under new ids, the original is untouched, Codex is pinned to that turn", async () => {
  const { svc, stop } = await start();
  try {
    const src = seed(svc, "codex");
    const before = JSON.stringify([svc.store.turnsWhere(src.id), texts(svc, src.id)]);
    const fork = forkAt(svc, src.id, itemSaying(svc, src.id, "answer 1").itemId);
    assert.deepEqual(texts(svc, fork.threadId), ["answer 1", "ask 1"]);
    assert.equal(fork.title, "Parser (fork)");
    assert.equal(fork.origin, "fork");
    assert.equal(fork.parentThreadId, src.id);
    assert.equal(fork.counts.turns, 1);
    assert.equal(fork.lastTurnStatus, "completed");
    assert.equal(svc.store.getRef(fork.threadId), undefined, "Codex names the new thread itself");
    const spec = spawnSpec(fork, undefined, "turn");
    assert.deepEqual([spec.mode, spec.resumeId, spec.atNativeId], ["fork", src.nativeId, "p1"]);
    assert.equal(JSON.stringify([svc.store.turnsWhere(src.id), texts(svc, src.id)]), before);
    assert.ok(svc.store.itemsOfTurns(fork.threadId, svc.store.turnsWhere(fork.threadId).map((t) => t.turnId)).some((i) => i.payload.divider === "fork"));

    // The end of the conversation is pinned too: what the original does next stays out of the fork.
    assert.equal(spawnSpec(forkAt(svc, src.id), undefined, "turn").atNativeId, "p2");

    // A fork of a fork that hasn't been written to starts from the same native session.
    const again = forkAt(svc, fork.threadId);
    assert.equal(again.internal?.forkFrom?.nativeId, src.nativeId);
    assert.equal(again.internal?.forkFrom?.atNativeId, "p1");
    assert.equal(again.title, "Parser (fork)");
  } finally {
    await stop();
  }
});

test("fork: Claude needs the record to resume at unless it forks the latest reply; other providers are refused", async () => {
  const { svc, stop } = await start();
  try {
    const src = seed(svc, "claude");
    const first = itemSaying(svc, src.id, "answer 1").itemId;
    assert.throws(() => forkAt(svc, src.id, first), /can't fork at that message/);
    const fork = forkAt(svc, src.id, first, "record-7");
    assert.equal(fork.internal?.forkFrom?.atNativeId, "record-7");
    for (const provider of ["cursor", "antigravity"]) {
      const other = seed(svc, provider);
      assert.throws(() => forkAt(svc, other.id), /can't fork a session/);
    }
    assert.throws(() => forkAt(svc, src.id, "nope"), /isn't in this session/);
  } finally {
    await stop();
  }
});

test("claudeTurnEnd: the last record hanging from the turn's prompt (tools and steers included), not the next turn's", async () => {
  const dir = await mkdtemp(join(tmpdir(), "melon-forklog-"));
  const path = join(dir, "s.jsonl");
  const rec = (uuid: string, parentUuid: string | null, extra: Record<string, unknown> = {}) => JSON.stringify({ type: "x", uuid, parentUuid, ...extra });
  await writeFile(
    path,
    [
      rec("p1", null),
      rec("a1", "p1"),
      rec("tool", "a1"),
      rec("side", "tool", { isSidechain: true }),
      rec("steer", "tool"),
      rec("end1", "steer"),
      JSON.stringify({ type: "queue-operation" }),
      rec("p2", "end1"),
      rec("a2", "p2"),
      rec("boundary", null, { subtype: "compact_boundary", logicalParentUuid: "a2" }),
    ].join("\n"),
  );
  assert.equal(await claudeTurnEnd(path, "p1", new Set(["p2"])), "end1");
  assert.equal(await claudeTurnEnd(path, "p2", new Set(["p1"])), "boundary");
  assert.equal(await claudeTurnEnd(path, "p2", new Set(["p1"]), { stopAtCompaction: true }), "a2");
  assert.equal(await claudeTurnEnd(path, "missing", new Set()), undefined);
});
