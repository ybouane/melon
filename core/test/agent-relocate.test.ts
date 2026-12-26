/** Claude's `/cd` moves a session to another folder: Melon carries it on there (agents/monitor/claude.ts). */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { claudeMovedTo } from "../src/agents/monitor/claude.js";
import { AgentService } from "../src/agents/service.js";
import { SpaceStore } from "../src/store/spaceStore.js";

const slug = (d: string): string => d.replace(/[^a-zA-Z0-9]/g, "-");

/** Two folders and a session that ran in the first, then (when `move`) was moved to the second the way `/cd` does it. */
function setup(o: { link?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "melon-cd-")));
  const from = join(root, "old");
  const to = join(root, "new");
  mkdirSync(join(to, "sub"), { recursive: true });
  mkdirSync(from);
  const env = { HOME: root, CLAUDE_CONFIG_DIR: join(root, ".claude") };
  const id = randomUUID();
  const file = (cwd: string): string => {
    const dir = join(env.CLAUDE_CONFIG_DIR, "projects", slug(cwd));
    mkdirSync(dir, { recursive: true });
    return join(dir, `${id}.jsonl`);
  };
  const line = (cwd: string): string => `${JSON.stringify({ type: "system", cwd })}\n`;
  return {
    from,
    to,
    env,
    id,
    stay: () => writeFileSync(file(from), line(from)),
    move: (lines = line(from) + line(to) + line(join(to, "sub")) + line(from) + JSON.stringify({ type: "cost-state" }) + "\n") => {
      writeFileSync(file(to), lines);
      if (o.link !== false) symlinkSync(file(to), file(from));
    },
    line,
    path: () => file(to),
  };
}

test("a session still in its folder hasn't moved", () => {
  const s = setup();
  s.stay();
  assert.equal(claudeMovedTo(s.from, s.id, s.env), null);
});

test("a moved session is found, past subfolders, the old process's records and a long tail, with or without the link", () => {
  for (const link of [true, false]) {
    const s = setup({ link });
    const filler = `${JSON.stringify({ type: "x", text: "y".repeat(3 * 1024 * 1024) })}\n`;
    s.move(s.line(s.from) + s.line(s.to) + s.line(join(s.to, "sub")) + filler + s.line(s.from));
    assert.deepEqual(claudeMovedTo(s.from, s.id, s.env), { cwd: s.to, path: s.path() });
    assert.equal(claudeMovedTo(s.to, s.id, s.env), null);
  }
});

test("the thread follows the session to its new folder", async () => {
  const s = setup();
  s.move();
  process.env.MELON_HOME = mkdtempSync(join(tmpdir(), "melon-cdh-"));
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  const svc = new AgentService(ctx, {
    factory: async () => {
      throw new Error("not spawned here");
    },
    noMonitorLoop: true,
    monitorExec: async () => ({ code: 1, stdout: "" }),
    monitorEnv: s.env,
    monitorCorePid: 1,
  });
  try {
    svc.init();
    const threadId = randomUUID();
    svc.run({ type: "thread.create", commandId: `c-${threadId}`, thread: { threadId, spaceId: "space-1", provider: "claude", title: "T", cwd: s.from, permissionMode: "auto", origin: "import", nativeRef: { nativeId: s.id, strength: "strong" } } });
    await svc.monitor.check(threadId);
    assert.equal(svc.store.getThread(threadId)!.cwd, s.to);
    assert.equal(svc.store.getRef(threadId)!.path, s.path());
  } finally {
    await svc.dispose();
    ctx.getDb()?.close();
  }
});
