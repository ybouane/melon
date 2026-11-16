/** Real Claude + Codex through the Core's agents.* RPC. Opt-in (uses the user's subscriptions): MELON_LIVE_AGENTS=1. */
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentEvent, AgentRun, PlatformInfo } from "@melon/types";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";

const live = process.env.MELON_LIVE_AGENTS === "1";
// Cheap models by default; override to test others.
const CLAUDE_MODEL = process.env.MELON_LIVE_CLAUDE_MODEL ?? "haiku";
const CODEX_MODEL = process.env.MELON_LIVE_CODEX_MODEL ?? "gpt-5.6-luna";
const until = async (cond: () => boolean, ms: number): Promise<void> => {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 50));
  }
};

async function startCore() {
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-live-"));
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const router = new Router(buildModules(ctx));
  await router.init();
  return { ctx, router };
}

test("agents.platforms detects Claude and Codex with account + live models", { skip: !live }, async () => {
  const { router } = await startCore();
  const ps = (await router.dispatch("agents.platforms", { force: true })) as PlatformInfo[];
  for (const id of ["claude", "codex"]) {
    const p = ps.find((x) => x.id === id);
    assert.ok(p?.available, `${id} should be detected`);
    assert.equal(p.health?.auth, "authenticated", `${id} should be signed in`);
    assert.ok(p.health?.version, `${id} version`);
    assert.ok(p.models.length > 0, `${id} models`);
  }
});

for (const [harness, model] of [
  ["claude", CLAUDE_MODEL],
  ["codex", CODEX_MODEL],
] as const) {
  test(`${harness}: supervised write needs approval, runs after Allow, survives sendMessage`, { skip: !live, timeout: 180_000 }, async () => {
    const { ctx, router } = await startCore();
    const repo = await mkdtemp(join(tmpdir(), `melon-live-${harness}-`));
    const space = await router.dispatch("spaces.create", { name: harness, folder: { path: repo } });
    const seen: AgentEvent[] = [];
    ctx.bus.subscribe((e, p) => {
      if (e === "agent.event") seen.push((p as { event: AgentEvent }).event);
    });
    const run = (await router.dispatch("agents.start", {
      spaceId: space.id,
      model,
      request: { cwd: repo, prompt: "Create a file named out.txt containing exactly the word PINEAPPLE. Nothing else.", extra: { permissionMode: "default", effort: "low" } },
    })) as AgentRun;
    // approve whatever is asked
    let approvals = 0;
    const answered = new Set<string>();
    const done = () => seen.some((e) => e.t === "status" && e.state === "done");
    const t0 = Date.now();
    while (!done()) {
      if (Date.now() - t0 > 150_000) throw new Error(`timeout; events: ${JSON.stringify(seen.slice(-6))}`);
      for (const e of seen) {
        if (e.t === "permission_request" && !answered.has(e.id)) {
          answered.add(e.id);
          approvals++;
          await router.dispatch("agents.permission", { runId: run.id, requestId: e.id, decision: { decision: "allow" } });
        }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(approvals >= 1, "a supervised write must ask first");
    assert.match(await readFile(join(repo, "out.txt"), "utf8"), /PINEAPPLE/i);
    // the durable log recorded session + tool calls, and deltas were coalesced
    const log = await router.dispatch("agents.events", { runId: run.id });
    assert.ok(log.events.some((e) => e.event.t === "session"));
    assert.ok(log.events.some((e) => e.event.t === "tool_call"));
    // follow-up on the same live session
    const before = seen.length;
    await router.dispatch("agents.sendMessage", { runId: run.id, text: "What word is in out.txt? Answer with the word only, no tools." });
    await until(() => seen.slice(before).some((e) => e.t === "status" && e.state === "done"), 90_000);
    const reply = seen.slice(before).filter((e) => e.t === "message" && e.role === "assistant").map((e) => (e as { text: string }).text).join(" ");
    assert.match(reply, /pineapple/i);
    // revert the first turn: the file the agent created goes away
    // The first turn's checkpointed diff (Codex also streams its own diffs mid-turn, without one).
    const ck = seen.slice(0, before).filter((e) => e.t === "diff" && (e as { checkpoint?: string }).checkpoint).pop() as
      | Extract<AgentEvent, { t: "diff" }>
      | undefined;
    assert.ok(ck?.checkpoint, "the turn's diff carries a checkpoint");
    const res = (await router.dispatch("agents.revert", { runId: run.id, checkpoint: ck.checkpoint! })) as { paths: string[] };
    assert.ok(res.paths.includes("out.txt"));
    await assert.rejects(readFile(join(repo, "out.txt"), "utf8"));
    await assert.rejects(router.dispatch("agents.revert", { runId: run.id, checkpoint: "0".repeat(40) }), /isn't available/);
    await router.dispatch("agents.interrupt", { runId: run.id });
  });
}

test("claude: AskUserQuestion surfaces a question and the answer steers the turn", { skip: !live, timeout: 180_000 }, async () => {
  const { ctx, router } = await startCore();
  const repo = await mkdtemp(join(tmpdir(), "melon-live-ask-"));
  const space = await router.dispatch("spaces.create", { name: "ask", folder: { path: repo } });
  const seen: AgentEvent[] = [];
  ctx.bus.subscribe((e, p) => {
    if (e === "agent.event") seen.push((p as { event: AgentEvent }).event);
  });
  const run = (await router.dispatch("agents.start", {
    spaceId: space.id,
    model: CLAUDE_MODEL,
    request: {
      cwd: repo,
      prompt: "Use the AskUserQuestion tool to ask which color I prefer, with exactly two options: Teal and Orange. After I answer, reply with 'You chose <color>' and nothing else. Do not use any other tool.",
      extra: { permissionMode: "default", effort: "low" },
    },
  })) as AgentRun;
  await until(() => seen.some((e) => e.t === "question" || e.t === "status" && e.state === "done"), 120_000);
  assert.ok(seen.some((e) => e.t === "question"), `no question; events: ${JSON.stringify(seen.slice(-8)).slice(0, 1500)}`);
  const q = seen.find((e) => e.t === "question") as Extract<AgentEvent, { t: "question" }>;
  assert.ok(q.questions[0]!.options.some((o) => /teal/i.test(o.label)));
  await router.dispatch("agents.permission", {
    runId: run.id,
    requestId: q.id,
    decision: { decision: "allow", answers: { [q.questions[0]!.id]: ["Teal"] } },
  });
  await until(() => seen.some((e) => e.t === "status" && e.state === "done"), 90_000);
  const reply = seen.filter((e) => e.t === "message" && e.role === "assistant").map((e) => (e as { text: string }).text).join(" ");
  assert.match(reply, /teal/i);
  await router.dispatch("agents.interrupt", { runId: run.id });
});

test("claude: plan mode ends in a plan review, and approving it lets the build run", { skip: !live, timeout: 240_000 }, async () => {
  const { ctx, router } = await startCore();
  const repo = await mkdtemp(join(tmpdir(), "melon-live-plan-"));
  const space = await router.dispatch("spaces.create", { name: "plan", folder: { path: repo } });
  const seen: AgentEvent[] = [];
  ctx.bus.subscribe((e, p) => {
    if (e === "agent.event") seen.push((p as { event: AgentEvent }).event);
  });
  const run = (await router.dispatch("agents.start", {
    spaceId: space.id,
    model: CLAUDE_MODEL,
    request: {
      cwd: repo,
      prompt: "Plan, then (once approved) create plan.txt containing exactly the word APPROVED. Keep the plan to two lines.",
      extra: { permissionMode: "plan", effort: "low" },
    },
  })) as AgentRun;
  const answered = new Set<string>();
  const t0 = Date.now();
  while (!seen.some((e) => e.t === "status" && e.state === "done" && answered.size > 0)) {
    if (Date.now() - t0 > 200_000) throw new Error(`timeout; ${JSON.stringify(seen.slice(-5)).slice(0, 1200)}`);
    for (const e of seen) {
      if (e.t === "permission_request" && !answered.has(e.id)) {
        answered.add(e.id);
        if (e.tool === "ExitPlanMode") assert.ok(String((e.args as { plan?: string }).plan).length > 5, "the plan text is attached");
        await router.dispatch("agents.permission", { runId: run.id, requestId: e.id, decision: { decision: "allow", remember: e.tool === "ExitPlanMode" } });
      }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(seen.some((e) => e.t === "permission_request" && e.tool === "ExitPlanMode"), "plan review was requested");
  assert.match(await readFile(join(repo, "plan.txt"), "utf8"), /APPROVED/);
  await router.dispatch("agents.interrupt", { runId: run.id });
});

for (const [harness, model] of [
  ["claude", CLAUDE_MODEL],
  ["codex", CODEX_MODEL],
] as const) {
  test(`${harness}: a fork carries the conversation into a new session`, { skip: !live, timeout: 240_000 }, async () => {
    const { ctx, router } = await startCore();
    const repo = await mkdtemp(join(tmpdir(), `melon-live-fork-${harness}-`));
    const space = await router.dispatch("spaces.create", { name: "fork", folder: { path: repo } });
    const seen: AgentEvent[] = [];
    ctx.bus.subscribe((e, p) => {
      if (e === "agent.event") seen.push((p as { runId?: string; event: AgentEvent }).event);
    });
    const extra = { permissionMode: "bypassPermissions", effort: "low" };
    const first = (await router.dispatch("agents.start", {
      spaceId: space.id,
      model,
      request: { cwd: repo, prompt: "Remember the secret word KIWI. Reply only with OK. No tools.", extra },
    })) as AgentRun;
    await until(() => seen.some((e) => e.t === "status" && e.state === "done"), 120_000);
    const mark = seen.length;
    const second = (await router.dispatch("agents.start", {
      spaceId: space.id,
      model,
      request: { cwd: repo, prompt: "What was the secret word? Reply with the word only. No tools.", extra: { ...extra, forkFromRunId: first.id } },
    })) as AgentRun;
    assert.notEqual(second.id, first.id);
    await until(() => seen.slice(mark).some((e) => e.t === "status" && e.state === "done"), 120_000);
    const reply = seen.slice(mark).filter((e) => e.t === "message" && e.role === "assistant").map((e) => (e as { text: string }).text).join(" ");
    assert.match(reply, /kiwi/i);
    await router.dispatch("agents.interrupt", { runId: first.id });
    await router.dispatch("agents.interrupt", { runId: second.id });
  });
}
