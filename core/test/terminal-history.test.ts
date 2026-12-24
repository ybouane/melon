/** Terminal output that couldn't be written to disk is not marked as saved: it is written once that works again. */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";

test("a failed save is tried again", { skip: process.platform === "win32" }, async () => {
  const home = (process.env.MELON_HOME = mkdtempSync(join(tmpdir(), "melon-history-")));
  process.env.SHELL = "/bin/sh";
  process.env.ENV = "";
  const config = loadConfig();
  const store = new SpaceStore(config);
  await store.init();
  const ctx = createContext(config, new EventBus(), store);
  ctx.streamOut = () => {};
  const router = new Router(buildModules(ctx));
  const until = async (f: () => boolean | Promise<boolean>, what: string) => {
    for (const end = Date.now() + 8000; !(await f()); await new Promise((r) => setTimeout(r, 50))) assert.ok(Date.now() < end, what);
  };
  const blocked = join(home, "terminals");
  writeFileSync(blocked, "in the way of the folder");
  const warnings: string[] = [];
  const warn = console.warn;
  const error = console.error;
  console.warn = console.error = (...a: unknown[]) => void warnings.push(a.join(" "));
  try {
    const space = await router.dispatch("spaces.create", { name: "W", folder: { path: home } });
    const t = await router.dispatch("pty.create", { spaceId: space.id, cols: 80, rows: 24, sid: "keep-1" });
    router.routeStreamData(t.id, "echo kept-$((40+2))\n");
    await until(() => warnings.some((w) => w.includes("could not persist")), "the save fails first");
    rmSync(blocked);
    await until(() => existsSync(join(blocked, "keep-1.log")), "saved without more output");
  } finally {
    console.warn = warn;
    console.error = error;
    await router.dispose();
  }
});
