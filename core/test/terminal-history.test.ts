/**
 * A terminal's output: batched to the views without losing or reordering any of it, and all of it there when the same
 * terminal is opened again at once.
 */
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";

const until = async (f: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await new Promise((r) => setTimeout(r, 2));
  assert.ok(f(), "timed out");
};

test("output arrives whole and in order, and a terminal reopened right after closing shows its last lines", async () => {
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-ptyhist-"));
  const folder = await mkdtemp(join(tmpdir(), "melon-ptyhist-proj-"));
  const prevShell = process.env.SHELL;
  process.env.SHELL = "/bin/sh";
  process.env.ENV = "";
  const config = loadConfig();
  const store = new SpaceStore(config);
  await store.init();
  const ctx = createContext(config, new EventBus(), store);
  const router = new Router(buildModules(ctx));
  const out = new Map<string, string>();
  const closed: string[] = [];
  ctx.streamOut = (f) => {
    if (f.t === "stream.data") {
      assert.ok(!closed.includes(f.streamId), "nothing after the close");
      out.set(f.streamId, (out.get(f.streamId) ?? "") + f.data);
    } else if (f.t === "stream.close") closed.push(f.streamId);
  };
  try {
    const space = await router.dispatch("spaces.create", { name: "H", folder: { path: folder } });
    const open = () => router.dispatch("pty.create", { spaceId: space.id, cols: 100, rows: 30, sid: "hist-1" });
    const first = await open();
    router.routeStreamData(first.id, "i=0; while [ $i -lt 3000 ]; do echo line-$i; i=$((i+1)); done; echo the-$((40+2))-end\n");
    await until(() => (out.get(first.id) ?? "").includes("the-42-end"));
    const numbers = [...out.get(first.id)!.matchAll(/^line-(\d+)\r?$/gm)].map((m) => Number(m[1]));
    assert.deepEqual(numbers, Array.from({ length: 3000 }, (_, i) => i));
    // Closed and opened again before the history's own save has run.
    await router.dispatch("pty.kill", { id: first.id });
    const again = await open();
    assert.ok(again.scrollback?.includes("the-42-end"), "the last lines are there");
    await router.dispatch("pty.kill", { id: again.id });
    await until(() => closed.includes(again.id));
  } finally {
    await router.dispose?.();
    if (prevShell === undefined) delete process.env.SHELL;
    else process.env.SHELL = prevShell;
  }
});
