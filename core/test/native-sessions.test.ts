/** Sessions started outside Melon (claude / codex in a terminal) listed per Space and picked up into Melon. */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentEvent, AgentRun, NativeSessionInfo, NativeSessionPage } from "@melon/types";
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

async function until(cond: () => boolean, ms = 5000, what = "condition"): Promise<void> {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const fromSecondTitle = (page: NativeSessionPage): string | undefined => page.sessions.find((s) => s.sessionId === "2b2b2b2b-1111-4222-8333-444444444444")?.title;

test("agents: sessions from other folders are found, searched, and picked up in their own folder", async () => {
  const home = await mkdtemp(join(tmpdir(), "melon-nat2-"));
  const repo = await realpath(await mkdtemp(join(tmpdir(), "melon-nat2repo-")));
  const other = await realpath(await mkdtemp(join(tmpdir(), "melon-nat2other-")));
  const gone = join(tmpdir(), "melon-nat2-gone-" + Date.now()); // never created: a deleted project
  const claude = await mkdtemp(join(tmpdir(), "melon-nat2claude-"));
  const codex = join(claude, "codex");
  const at = new Date().toISOString();
  const write = (cwd: string, sid: string, text: string) => {
    const dir = join(claude, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `${sid}.jsonl`),
      [
        { type: "user", sessionId: sid, cwd, timestamp: at, message: { role: "user", content: text } },
        { type: "assistant", sessionId: sid, cwd, timestamp: at, message: { role: "assistant", model: "claude-sonnet-4-6", content: [{ type: "text", text: "On it." }] } },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
    );
  };
  const here = "1a1a1a1a-1111-4222-8333-444444444444";
  const there = "2b2b2b2b-1111-4222-8333-444444444444";
  const lost = "3c3c3c3c-1111-4222-8333-444444444444";
  write(repo, here, "Fix the build here");
  write(other, there, "Tune the cache over there");
  write(gone, lost, "Something in a deleted folder");
  const d = new Date();
  const day = join(codex, "sessions", String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0"));
  mkdirSync(day, { recursive: true });
  const tid = "019a0000-0000-7000-8000-0000000000aa";
  writeFileSync(
    join(day, `rollout-2026-11-20T10-00-00-${tid}.jsonl`),
    [
      { timestamp: at, type: "session_meta", payload: { id: tid, cwd: gone, timestamp: at, originator: "codex_cli_rs" } },
      { timestamp: at, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Codex in a deleted folder" }] } },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n") + "\n",
  );

  process.env.MELON_HOME = home;
  process.env.CLAUDE_CONFIG_DIR = claude;
  process.env.CODEX_HOME = codex;
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const router = new Router(buildModules(ctx));
  await router.init();
  const rejects = async (p: Promise<unknown>, code: string, re?: RegExp) =>
    assert.rejects(p, (e: { code?: string; message: string }) => e.code === code && (!re || re.test(e.message)));
  try {
    const space = await router.dispatch("spaces.create", { name: "Nat2", folder: { path: repo } });
    const search = (p: Record<string, unknown>) => router.dispatch("agents.searchSessions", { spaceId: space.id, ...p } as never) as Promise<NativeSessionPage>;

    // This folder (the default): only the Space's own.
    const mine = await search({});
    assert.deepEqual(mine.sessions.map((s) => s.sessionId), [here]);
    assert.equal(mine.sessions[0]!.inSpace, true);

    // All folders: every one, each naming its folder; the deleted ones say so.
    const all = await search({ scope: "all" });
    assert.deepEqual(all.sessions.map((s) => s.sessionId).sort(), [here, there, lost, tid].sort());
    const t = all.sessions.find((s) => s.sessionId === there)!;
    assert.equal(t.inSpace, false);
    assert.equal(t.folder, other);
    assert.equal(t.firstPrompt, "Tune the cache over there");
    assert.equal(t.missing, undefined);
    assert.equal(all.sessions.find((s) => s.sessionId === lost)!.missing, true);
    assert.equal(all.sessions.find((s) => s.sessionId === tid)!.missing, true);
    assert.equal(all.complete, true);

    // Search and pages.
    assert.deepEqual((await search({ scope: "all", query: "cache" })).sessions.map((s) => s.sessionId), [there]);
    assert.deepEqual((await search({ scope: "all", query: "deleted codex" })).sessions.map((s) => s.sessionId), [tid]);
    assert.deepEqual((await search({ query: "cache" })).sessions, []); // not in this folder
    const p1 = await search({ scope: "all", limit: 2 });
    assert.equal(p1.sessions.length, 2);
    assert.equal(p1.hasMore, true);
    const p2 = await search({ scope: "all", limit: 2, offset: 2 });
    assert.equal(p2.hasMore, false);
    assert.deepEqual([...p1.sessions, ...p2.sessions].map((s) => s.sessionId).sort(), all.sessions.map((s) => s.sessionId).sort());

    // Picked up from another folder: it runs in its own folder, and says so.
    const { runId } = await router.dispatch("agents.importSession", { spaceId: space.id, provider: "claude", sessionId: there, scope: "all" });
    const run = ((await router.dispatch("agents.list", { spaceId: space.id })) as AgentRun[]).find((r) => r.id === runId)!;
    assert.equal(run.cwd, other);
    assert.equal(run.imported?.folder, other);
    assert.equal(run.spaceId, space.id);
    // Now open here: left out of the listing, and picking it up again opens the same session.
    assert.ok(!(await search({ scope: "all" })).sessions.some((s) => s.sessionId === there));
    assert.equal((await router.dispatch("agents.importSession", { spaceId: space.id, provider: "claude", sessionId: there, scope: "all" })).runId, runId);
    // From another Space it's "open in Nat2", and can't be taken over.
    const second = await router.dispatch("spaces.create", { name: "Elsewhere", folder: { path: other } });
    const fromSecond = (await router.dispatch("agents.searchSessions", { spaceId: second.id, scope: "all" })) as NativeSessionPage;
    assert.equal(fromSecond.sessions.find((s) => s.sessionId === there)?.openIn, "Nat2");
    await rejects(router.dispatch("agents.importSession", { spaceId: second.id, provider: "claude", sessionId: there, scope: "all" }), "conflict", /Nat2/);
    // Renamed in Melon: Claude Code's session file says so too (its /resume list), and the listing shows the name.
    await router.dispatch("agents.rename", { threadId: runId, title: "Cache work", commandId: "rename-1" } as never);
    const file = join(claude, "projects", other.replace(/[^a-zA-Z0-9]/g, "-"), `${there}.jsonl`);
    await until(() => readFileSync(file, "utf8").includes('"custom-title"'), 5000, "the custom-title line");
    const titled = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((r) => r.type === "custom-title");
    assert.deepEqual(titled, { type: "custom-title", customTitle: "Cache work", sessionId: there });
    assert.equal(fromSecondTitle(await router.dispatch("agents.searchSessions", { spaceId: second.id, scope: "all" })), "Cache work");
    // Open in another Space: brought here on purpose, it moves (the same conversation).
    const movedHere = await router.dispatch("agents.importSession", { spaceId: second.id, provider: "claude", sessionId: there, scope: "all", moveHere: true });
    assert.equal(movedHere.runId, runId);
    assert.ok(((await router.dispatch("agents.list", { spaceId: second.id })) as AgentRun[]).some((r) => r.id === runId));
    // Its Space deleted: nowhere to carry it on, so opening it anywhere brings it there.
    await router.dispatch("spaces.delete", { id: second.id });
    assert.equal(((await router.dispatch("agents.searchSessions", { spaceId: space.id, scope: "all" })) as NativeSessionPage).sessions.find((s) => s.sessionId === there)?.openIn, undefined);
    assert.equal((await router.dispatch("agents.importSession", { spaceId: space.id, provider: "claude", sessionId: there, scope: "all" })).runId, runId);
    // Its tab moved to another Space: the conversation goes too (its badge, lists and activity follow it), and back.
    const third = await router.dispatch("spaces.create", { name: "Third", folder: { path: other } });
    const seen: string[] = [];
    const left: string[] = [];
    ctx.bus.subscribe((e, p: any) => {
      if (e === "agent.updated" && p.run?.id === runId) seen.push(p.run.spaceId);
      if (e === "agent.shell" && p.summary?.threadId === runId && p.movedFrom) left.push(`${p.movedFrom}>${p.summary.spaceId}`);
    });
    assert.equal((await router.dispatch("agents.move", { threadId: runId, spaceId: third.id, commandId: "move-1" } as never)).outcome, "moved");
    assert.ok(((await router.dispatch("agents.list", { spaceId: third.id })) as AgentRun[]).some((r) => r.id === runId));
    assert.ok(!((await router.dispatch("agents.list", { spaceId: space.id })) as AgentRun[]).some((r) => r.id === runId));
    assert.equal(ctx.runtime.agentRuns.get(runId)?.spaceId, third.id);
    await until(() => seen.includes(third.id), 5000, "agent.updated in the new Space");
    await until(() => left.includes(`${space.id}>${third.id}`), 5000, "the shell summary telling the old Space");
    await rejects(router.dispatch("agents.move", { threadId: runId, spaceId: "nope", commandId: "move-2" } as never), "not_found");
    assert.equal((await router.dispatch("agents.move", { threadId: runId, spaceId: space.id, commandId: "move-3" } as never)).outcome, "moved");
    assert.equal(ctx.runtime.agentRuns.get(runId)?.spaceId, space.id);
    // Not in this folder's scope without asking for all of them.
    await rejects(router.dispatch("agents.importSession", { spaceId: space.id, provider: "claude", sessionId: lost }), "not_found");

    // A deleted folder: Claude can't carry on anywhere else; Codex can, in the Space's folder.
    await rejects(router.dispatch("agents.importSession", { spaceId: space.id, provider: "claude", sessionId: lost, scope: "all" }), "not_found", /no longer exists/);
    await rejects(
      router.dispatch("agents.importSession", { spaceId: space.id, provider: "claude", sessionId: lost, scope: "all", inSpaceFolder: true }),
      "invalid_params",
      /only carry on a session in the folder it ran in/,
    );
    await rejects(router.dispatch("agents.importSession", { spaceId: space.id, provider: "codex", sessionId: tid, scope: "all" }), "not_found", /this Space's folder instead/);
    const moved = await router.dispatch("agents.importSession", { spaceId: space.id, provider: "codex", sessionId: tid, scope: "all", inSpaceFolder: true });
    const mrun = ((await router.dispatch("agents.list", { spaceId: space.id })) as AgentRun[]).find((r) => r.id === moved.runId)!;
    assert.equal(mrun.cwd, ctx.spaceRoot(space));
    assert.equal(mrun.imported?.movedFrom, gone);
    assert.equal(mrun.imported?.folder, undefined);

    // Params are checked: no paths, no odd scopes or sizes.
    await rejects(search({ scope: "everything" }), "invalid_params");
    await rejects(search({ limit: 0 }), "invalid_params");
    await rejects(search({ limit: 1000 }), "invalid_params");
    await rejects(search({ offset: -1 }), "invalid_params");
    await rejects(search({ query: "x".repeat(201) }), "invalid_params");
    await rejects(search({ query: 42 }), "invalid_params");
    for (const sessionId of ["../../etc/passwd", "/etc/passwd", "a/b", "", "x".repeat(200)])
      await rejects(router.dispatch("agents.importSession", { spaceId: space.id, provider: "claude", sessionId, scope: "all" }), "invalid_params");
    await rejects(router.dispatch("agents.importSession", { spaceId: space.id, provider: "cursor" as never, sessionId: here }), "invalid_params");
    await rejects(router.dispatch("agents.importSession", { spaceId: space.id, provider: "claude", sessionId: here, inSpaceFolder: "yes" as never }), "invalid_params");
  } finally {
    await router.dispose();
    ctx.getDb()?.close();
  }
});
