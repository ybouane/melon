/**
 * The native Codex runtime inside the agents subsystem (docs/AGENT-SESSIONS.md §10.5, WP3): the RuntimeRegistry spawns
 * `CodexRuntime` (against a scripted app-server), Codex's writer-lock refusal becomes `native_session_busy` (the
 * message waits for the session, nothing re-runs), a steer that lost the race with the turn's end is re-queued at the
 * head and delivered as the next message, and the timeline gets typed items. Old clients still get legacy events.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { CodexRpcClient, type CodexLauncher } from "@melon/agent-adapters";
import type { MelonMcpSession } from "@melon/types";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { AgentService } from "../src/agents/service.js";
import { openCodexRuntime } from "../src/agents/codexRuntime.js";
import type { Exec } from "../src/agents/monitor/proc.js";
import { SpaceStore } from "../src/store/spaceStore.js";

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, "..", "..", "packages", "agent-adapters", "test", "fixtures", "fake-codex-app-server.mjs");
const noProcs: Exec = async () => ({ code: 1, stdout: "" });

function fakeLauncher(scenario: unknown): { launcher: CodexLauncher; log(): Array<{ method?: string; params?: any }> } {
  const dir = mkdtempSync(join(tmpdir(), "melon-acx-"));
  const scen = join(dir, "scenario.json");
  writeFileSync(scen, JSON.stringify(scenario));
  const logFile = join(dir, "log.jsonl");
  return {
    launcher: {
      where: "on this Mac",
      local: true,
      resolveCwd: async (c) => c,
      spawn: async (cwd, env) => new CodexRpcClient(process.execPath, { args: [FAKE], cwd, env: { ...env, FAKE_CODEX_SCENARIO: scen, FAKE_CODEX_LOG: logFile } }),
    },
    log: () => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []),
  };
}

async function harness(scenario: unknown, o: { mcp?: MelonMcpSession } = {}) {
  const home = await mkdtemp(join(tmpdir(), "melon-acxh-"));
  const fakeHome = await mkdtemp(join(tmpdir(), "melon-acxhome-"));
  const repo = await mkdtemp(join(tmpdir(), "melon-acxrepo-"));
  process.env.MELON_HOME = home;
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const bus = new EventBus();
  const legacy: Array<{ runId: string; event: { t: string } }> = [];
  bus.subscribe((event, payload) => {
    if (event === "agent.event") legacy.push(payload as never);
  });
  const ctx = createContext(config, bus, new SpaceStore(config));
  const fake = fakeLauncher(scenario);
  let spawns = 0;
  const svc: AgentService = new AgentService(ctx, {
    factory: (spec) => {
      spawns++;
      let keyTypes = svc.legacy.keyTypes.get(spec.thread.threadId);
      if (!keyTypes) svc.legacy.keyTypes.set(spec.thread.threadId, (keyTypes = new Map()));
      return openCodexRuntime(spec.thread, o.mcp ? { ...spec, mcp: o.mcp } : spec, {
        holder: (id) => svc.monitor.check(id),
        launcher: fake.launcher,
        keyTypes,
        onLegacy: (e) => svc.rawLegacy(spec.thread.threadId, e),
      });
    },
    noMonitorLoop: true,
    interruptTimeoutMs: 2000,
    monitorExec: noProcs,
    monitorEnv: { HOME: fakeHome },
    monitorCorePid: 1,
  });
  svc.init();
  const id = randomUUID();
  svc.run({
    type: "thread.create",
    commandId: `create-${id}`,
    thread: { threadId: id, spaceId: "space-1", provider: "codex", title: "T", cwd: repo, permissionMode: "auto", origin: "melon", nativeRef: { nativeId: "019b0000-0000-7000-8000-0000000000aa", strength: "strong" } },
  });
  return {
    svc,
    id,
    fake,
    legacy,
    spawns: () => spawns,
    turns: () => svc.store.turnsWhere(id),
    thread: () => svc.store.getThread(id)!,
    send: (text: string, mode: "auto" | "steer" | "queue" = "auto") => svc.run({ type: "turn.dispatch", commandId: randomUUID(), threadId: id, text, mode }),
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

test("codex: a resumed thread runs a turn into typed items; the runtime is reused for the next turn; old clients get legacy events", async () => {
  const h = await harness({
    turns: [
      [
        { notify: "item/started", params: { threadId: "$thread", turnId: "$turn", item: { type: "commandExecution", id: "c1", command: "ls", cwd: "/w", status: "inProgress" } } },
        { notify: "item/commandExecution/outputDelta", params: { threadId: "$thread", turnId: "$turn", itemId: "c1", delta: "a.ts\n" } },
        { notify: "item/completed", params: { threadId: "$thread", turnId: "$turn", item: { type: "commandExecution", id: "c1", command: "ls", cwd: "/w", status: "completed", exitCode: 0, aggregatedOutput: "a.ts\n", durationMs: 15 } } },
        { notify: "item/started", params: { threadId: "$thread", turnId: "$turn", item: { type: "agentMessage", id: "m1", text: "" } } },
        { notify: "item/agentMessage/delta", params: { threadId: "$thread", turnId: "$turn", itemId: "m1", delta: "Done." } },
        { notify: "item/completed", params: { threadId: "$thread", turnId: "$turn", item: { type: "agentMessage", id: "m1", text: "Done." } } },
        { complete: "completed" },
      ],
      [{ complete: "completed" }],
    ],
  });
  try {
    h.send("List the files");
    await until(() => h.turns()[0]?.status === "completed", 8000, "turn 1 settles");
    const t1 = h.turns()[0]!;
    assert.deepEqual(t1.providerTurnIds, ["turn-1"]);
    const items = h.svc.store.itemsOfTurns(h.id, [t1.turnId]);
    const cmd = items.find((i) => i.type === "command_execution")!;
    assert.equal(cmd.status, "completed");
    assert.equal(cmd.payload.command, "ls");
    assert.equal(cmd.payload.exitCode, 0);
    assert.equal(cmd.payload.durationMs, 15);
    assert.equal(cmd.payload.output, "a.ts\n");
    assert.equal(h.svc.output.read(h.id, cmd.itemId).chunks.map((c) => c.chunk).join(""), "a.ts\n", "live output went to the side channel");
    assert.equal(items.find((i) => i.type === "assistant_message")?.payload.text, "Done.");
    const resume = h.fake.log().find((l) => l.method === "thread/resume")!;
    assert.equal(resume.params.excludeTurns, true);
    assert.equal(h.thread().availability.availability, "melon");

    h.send("Thanks");
    await until(() => h.turns()[1]?.status === "completed", 8000, "turn 2 settles");
    assert.equal(h.spawns(), 1, "one app-server for both turns (attach, never a second process)");
    assert.equal(h.fake.log().filter((l) => l.method === "turn/start").length, 2);
    // The legacy projection still sees the run.
    const kinds = h.legacy.filter((e) => e.runId === h.id).map((e) => e.event.t);
    assert.ok(kinds.includes("tool_call") && kinds.includes("tool_result") && kinds.includes("message"), kinds.join(","));
  } finally {
    await h.stop();
  }
});

test("codex: the app-server's active-writer refusal fails the turn with Codex's reason (T3), nothing queued", async () => {
  const h = await harness({ busy: true, turns: [] });
  try {
    h.send("Hello");
    await until(() => h.turns()[0]?.status === "failed", 8000, "the turn fails");
    const t = h.turns()[0]!;
    assert.equal(t.gate, undefined);
    assert.match(t.failure?.message ?? "", /open in another Codex client.*Quit that client, then send your message again/);
    assert.equal(h.thread().availability.availability, "open_external");
    assert.equal(h.thread().availability.holder?.label, "another Codex client");
    assert.equal(h.fake.log().filter((l) => l.method === "turn/start").length, 0, "nothing ran");
  } finally {
    await h.stop();
  }
});

test("codex: a steer whose expectedTurnId went stale is re-queued at the head and delivered as the next message", async () => {
  const h = await harness({ staleSteer: true, turns: [[{ sleep: 600 }, { complete: "completed" }], [{ complete: "completed" }]] });
  try {
    h.send("Refactor the parser");
    await until(() => h.turns()[0]?.status === "running", 8000, "turn 1 runs");
    h.send("also keep the old API", "steer");
    await until(() => h.turns()[0]?.steers[0]?.status === "unread", 8000, "the steer is unread");
    const t1 = h.turns()[0]!;
    const steer = h.fake.log().find((l) => l.method === "turn/steer")!;
    assert.equal(steer.params.expectedTurnId, "turn-1", "the steer named the turn it was meant for");
    assert.ok(t1.steers[0]!.requeuedAs);
    await until(() => h.turns().length === 2 && h.turns()[1]!.status === "completed", 8000, "the re-queued message runs next");
    const t2 = h.turns()[1]!;
    assert.equal(t2.turnId, t1.steers[0]!.requeuedAs);
    assert.equal(t2.text, "also keep the old API");
    const starts = h.fake.log().filter((l) => l.method === "turn/start");
    assert.equal(starts[1]?.params.input.at(-1).text, "also keep the old API");
  } finally {
    await h.stop();
  }
});

test("codex: the spawn's Melon MCP session (stdio bridge) is registered as mcp_servers.melon; absent, nothing is sent", async () => {
  const stdio = { command: "/opt/melon/melon-mcp", args: [], env: { MELON_MCP_TOKEN_FILE: "/tmp/melon-mcp-token" } };
  const h = await harness({ turns: [[{ complete: "completed" }]] }, { mcp: { name: "melon", stdio } });
  try {
    h.send("hi");
    await until(() => h.turns()[0]?.status === "completed", 8000, "turn settles");
    assert.deepEqual(h.fake.log().find((l) => l.method === "thread/resume")?.params.config, { "mcp_servers.melon": stdio });
  } finally {
    await h.stop();
  }
  const plain = await harness({ turns: [[{ complete: "completed" }]] });
  try {
    plain.send("hi");
    await until(() => plain.turns()[0]?.status === "completed", 8000, "turn settles");
    assert.equal(plain.fake.log().find((l) => l.method === "thread/resume")?.params.config, undefined);
  } finally {
    await plain.stop();
  }
});
