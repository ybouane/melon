/** Sessions started outside Melon (claude / codex in a terminal) listed per Space and picked up into Melon. */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentEvent, AgentRun, NativeSessionInfo } from "@melon/types";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";

test("agents: a terminal Claude session is listed for its Space, picked up once, and linked for resume", async () => {
  const home = await mkdtemp(join(tmpdir(), "melon-nat-"));
  const repo = await mkdtemp(join(tmpdir(), "melon-natrepo-")); // /var/… saved; Claude records /private/var/…
  const claude = await mkdtemp(join(tmpdir(), "melon-natclaude-"));
  const real = await realpath(repo);
  const sid = "0f0f0f0f-1111-4222-8333-444444444444";
  const dir = join(claude, "projects", real.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  const at = new Date().toISOString();
  writeFileSync(
    join(dir, `${sid}.jsonl`),
    [
      { type: "user", sessionId: sid, cwd: real, timestamp: at, message: { role: "user", content: "Raise the upload limit" } },
      { type: "assistant", sessionId: sid, cwd: real, timestamp: at, message: { role: "assistant", model: "claude-sonnet-4-6", content: [{ type: "text", text: "Raised to 2 GB." }] } },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n") + "\n",
  );

  process.env.MELON_HOME = home;
  process.env.CLAUDE_CONFIG_DIR = claude;
  process.env.CODEX_HOME = join(claude, "no-codex");
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const router = new Router(buildModules(ctx));
  await router.init();
  try {
    const space = await router.dispatch("spaces.create", { name: "Nat", folder: { path: repo } });
    const list = (await router.dispatch("agents.nativeSessions", { spaceId: space.id })) as NativeSessionInfo[];
    assert.equal(list.length, 1);
    assert.equal(list[0]!.sessionId, sid);
    assert.equal(list[0]!.runId, undefined);

    const { runId } = await router.dispatch("agents.importSession", { spaceId: space.id, provider: "claude", sessionId: sid });
    const runs = (await router.dispatch("agents.list", { spaceId: space.id })) as AgentRun[];
    const run = runs.find((r) => r.id === runId)!;
    assert.equal(run.adapter, "claude");
    assert.equal(run.model, "claude-sonnet-4-6");
    assert.equal(run.cwd, real);
    assert.equal(run.permissionMode, "auto");
    assert.equal(run.imported?.sessionId, sid);

    const ev = await router.dispatch("agents.events", { runId });
    assert.deepEqual(
      ev.events.map((e: { event: AgentEvent }) => (e.event.t === "message" ? [e.event.role, e.event.text] : e.event.t)),
      [
        ["user", "Raise the upload limit"],
        ["assistant", "Raised to 2 GB."],
      ],
    );

    // Listed as picked up now; picking it up again opens the same session.
    const again = (await router.dispatch("agents.nativeSessions", { spaceId: space.id })) as NativeSessionInfo[];
    assert.equal(again[0]!.runId, runId);
    const second = await router.dispatch("agents.importSession", { spaceId: space.id, provider: "claude", sessionId: sid });
    assert.equal(second.runId, runId);
    // The link the next message resumes from is stored with the run.
    const row = ctx.getDb()!.prepare("SELECT provider_session AS p FROM agent_sessions WHERE run_id=?").get(runId) as { p: string };
    assert.equal(row.p, sid);
  } finally {
    await router.dispose();
    ctx.getDb()?.close();
  }
});
