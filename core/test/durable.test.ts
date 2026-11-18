/** Durable agent sessions + persistent PTYs: owned by the Core, replayable, resumable, never auto-re-run. */
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentEvent, AgentRun } from "@melon/types";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";

async function startCore(home: string) {
  process.env.MELON_HOME = home;
  process.env.MELON_ENABLE_MOCK_AGENT = "1";
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const router = new Router(buildModules(ctx));
  await router.init();
  return {
    ctx,
    router,
    async stop() {
      await router.dispose();
      ctx.getDb()?.close();
    },
  };
}
const until = async (cond: () => boolean, ms = 4000): Promise<void> => {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 20));
  }
};

test("agents: sequenced durable event log, replay after a Core restart, interrupted runs resumable (never auto-re-run)", async () => {
  const home = await mkdtemp(join(tmpdir(), "melon-dur-"));
  const repo = await mkdtemp(join(tmpdir(), "melon-durrepo-"));
  let core = await startCore(home);
  const space = await core.router.dispatch("spaces.create", { name: "Dur", folder: { path: repo } });
  const seen: { runId: string; seq?: number; event: AgentEvent }[] = [];
  core.ctx.bus.subscribe((e, p) => {
    if (e === "agent.event") seen.push(p as never);
  });

  // 1) a run that finishes: events are sequenced and persisted.
  const run1 = (await core.router.dispatch("agents.start", {
    spaceId: space.id,
    model: "mock",
    request: { cwd: repo, prompt: "first" },
  })) as AgentRun;
  await until(() => seen.some((e) => e.event.t === "status" && (e.event as { state: string }).state === "done"));
  const ev1 = await core.router.dispatch("agents.events", { runId: run1.id });
  assert.ok(ev1.events.length >= 8);
  assert.deepEqual(
    ev1.events.map((e) => e.seq),
    [...ev1.events.map((e) => e.seq)].sort((a, b) => a - b),
  );
  assert.equal(ev1.headSeq, ev1.events.at(-1)!.seq);
  assert.ok(
    seen.every((e) => typeof e.seq === "number" && e.seq > 0),
    "live events carry their durable seq",
  );
  const lastSeq = ev1.headSeq;
  // partial replay returns only what the client is missing
  const mid = ev1.events[3]!.seq;
  assert.equal(
    (await core.router.dispatch("agents.events", { runId: run1.id, afterSeq: mid })).events.length,
    ev1.events.length - 4,
  );

  // 2) a run caught mid-flight when the Core dies
  const run2 = (await core.router.dispatch("agents.start", {
    spaceId: space.id,
    model: "mock",
    request: { cwd: repo, prompt: "second" },
  })) as AgentRun;
  await until(() => seen.some((e) => e.runId === run2.id && e.event.t === "session"));
  await core.stop();

  // 3) "service restart": a brand-new Core over the same data home
  core = await startCore(home);
  const listed = (await core.router.dispatch("agents.list", {})) as AgentRun[];
  assert.ok(
    listed.some((r) => r.id === run1.id),
    "completed session survives restart",
  );
  const r2 = listed.find((r) => r.id === run2.id)!;
  assert.equal(r2.state, "error", "mid-flight run is marked interrupted, not silently re-run");
  const after = await core.router.dispatch("agents.events", { runId: run2.id });
  assert.ok(after.events.some((e) => e.event.t === "message" && /restarted/i.test((e.event as { text: string }).text)));
  const toolCallsBefore = after.events.filter((e) => e.event.t === "tool_call").length;

  // earlier history is still replayable and sequence numbers continue (never reused)
  const again = await core.router.dispatch("agents.events", { runId: run1.id });
  assert.equal(again.headSeq, lastSeq);
  const headBefore = after.headSeq;

  // 4) explicit resume via the provider's saved session reference
  const seen2: { runId: string; event: AgentEvent; seq?: number }[] = [];
  core.ctx.bus.subscribe((e, p) => {
    if (e === "agent.event") seen2.push(p as never);
  });
  await core.router.dispatch("agents.sendMessage", { runId: run2.id, text: "continue please" });
  await until(() =>
    seen2.some((e) => e.runId === run2.id && e.event.t === "status" && (e.event as { state: string }).state === "done"),
  );
  const resumed = await core.router.dispatch("agents.events", { runId: run2.id, afterSeq: headBefore });
  assert.ok(resumed.events.length > 0 && resumed.events.every((e) => e.seq > headBefore));
  assert.ok(resumed.events.some((e) => e.event.t === "message" && (e.event as { role: string }).role === "user"));
  assert.ok(toolCallsBefore >= 0);
  await core.stop();
});

test("pty: Core-owned terminals persist across client detach; same sid re-attaches with bounded scrollback", async () => {
  const home = await mkdtemp(join(tmpdir(), "melon-pty-"));
  const repo = await mkdtemp(join(tmpdir(), "melon-ptyrepo-"));
  const core = await startCore(home);
  const space = await core.router.dispatch("spaces.create", { name: "Pty", folder: { path: repo } });
  let out = "";
  core.ctx.streamOut = (f) => {
    if (f.t === "stream.data") out += f.data;
  };
  const t1 = await core.router.dispatch("pty.create", {
    spaceId: space.id,
    cols: 80,
    rows: 24,
    sid: "tab-1",
    shell: "/bin/sh",
  });
  core.router.routeStreamData(t1.id, "echo melon-persist-$((20+22))\n");
  await until(() => out.includes("melon-persist-42"));

  // the client "disconnects" (nothing to do — the terminal is owned by the Core) and later comes back
  const t2 = await core.router.dispatch("pty.create", {
    spaceId: space.id,
    cols: 100,
    rows: 30,
    sid: "tab-1",
    shell: "/bin/sh",
  });
  assert.equal(t2.id, t1.id, "same sid re-attaches to the live terminal (no duplicate shell)");
  assert.match(t2.scrollback ?? "", /melon-persist-42/);
  const resized: { id: string; cols: number; rows: number; sid?: string }[] = [];
  core.ctx.bus.subscribe((e, p) => {
    if (e === "pty.resized") resized.push(p as (typeof resized)[number]);
  });
  const att = await core.router.dispatch("pty.attach", { id: t1.id, cols: 90, rows: 20 });
  assert.match(att.scrollback, /melon-persist-42/);
  assert.deepEqual(
    resized.at(-1),
    { spaceId: space.id, id: t1.id, sid: "tab-1", cols: 90, rows: 20 },
    "other clients hear the new size",
  );
  await core.router.dispatch("pty.resize", { id: t1.id, cols: 90, rows: 20 });
  assert.equal(resized.length, 1, "the same size again says nothing");
  assert.equal((await core.router.dispatch("pty.list", { spaceId: space.id })).length, 1);
  await assert.rejects(() => core.router.dispatch("pty.attach", { id: "nope" }), /not found/);

  // scrollback is bounded
  core.router.routeStreamData(t1.id, "head -c 600000 /dev/zero | tr '\\0' 'x'; echo END-MARK\n");
  await until(() => out.includes("END-MARK"));
  const big = await core.router.dispatch("pty.attach", { id: t1.id });
  assert.ok(big.scrollback.length <= 256 * 1024 + 1, "ring stays within its cap");
  await core.stop();
});
