/**
 * A terminal opens with its prompt already there: a spare shell started in a local Space's folder (pty.prewarm, or
 * behind the previous terminal) is taken over by the next terminal there, with what it printed.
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
  while (!f() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  assert.ok(f(), "timed out");
};

test("a warm shell is taken over by the next terminal in its Space, prompt and all", async () => {
  const home = await mkdtemp(join(tmpdir(), "melon-ptywarm-"));
  const folder = await mkdtemp(join(tmpdir(), "melon-ptywarm-proj-"));
  process.env.MELON_HOME = home;
  const prevShell = process.env.SHELL;
  process.env.SHELL = "/bin/sh";
  process.env.ENV = "";
  const config = loadConfig();
  const bus = new EventBus();
  const store = new SpaceStore(config);
  await store.init();
  const ctx = createContext(config, bus, store);
  const router = new Router(buildModules(ctx));
  let out = "";
  ctx.streamOut = (f) => {
    if (f.t === "stream.data") out += f.data;
  };
  try {
    const space = await router.dispatch("spaces.create", { name: "W", folder: { path: folder } });
    const w = await router.dispatch("pty.prewarm", { spaceId: space.id });
    assert.equal(w.warming, true);
    assert.equal((await router.dispatch("pty.prewarm", { spaceId: space.id })).warming, false, "one per Space");
    // Let the spare print something before a terminal opens.
    await new Promise((r) => setTimeout(r, 400));
    const t = await router.dispatch("pty.create", { spaceId: space.id, cols: 100, rows: 30, sid: "warm-1", warm: true });
    assert.equal(t.cwd, folder);
    router.routeStreamData(t.id, "echo warm-$((40+2))\n");
    await until(() => out.includes("warm-42"));
    assert.ok((t.warmOutput ?? "").length > 0, "the waiting shell's prompt comes with it");
    // Another one is already waiting for the next terminal.
    await new Promise((r) => setImmediate(r));
    assert.equal((await router.dispatch("pty.prewarm", { spaceId: space.id })).warming, false, "a new spare is waiting");
    // A client that doesn't ask for a warm shell (an older one) gets a fresh shell and no warm output.
    const plain = await router.dispatch("pty.create", { spaceId: space.id, cols: 80, rows: 24, sid: "plain-1" });
    assert.equal(plain.warmOutput, undefined);
  } finally {
    await router.dispose?.();
    if (prevShell === undefined) delete process.env.SHELL;
    else process.env.SHELL = prevShell;
  }
});
