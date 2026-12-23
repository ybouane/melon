/** Work several views ask for at the same moment is done once, and never answers with something older than the question. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";

let router: Router;
let repo: string;
let log: string;
let spaceId: never;
const PATH = process.env.PATH;
before(async () => {
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-shared-"));
  repo = await mkdtemp(join(tmpdir(), "melon-shared-repo-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  // A git that says when it is asked for the status, and takes a moment.
  const bin = await mkdtemp(join(tmpdir(), "melon-shared-bin-"));
  log = join(bin, "log");
  await writeFile(log, "");
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  await writeFile(
    join(bin, "git"),
    `#!/bin/sh\ncase " $* " in *" status "*) echo x >> "${log}"; "${real}" "$@"; r=$?; sleep 0.2; exit $r;; esac\nexec "${real}" "$@"\n`,
  );
  await chmod(join(bin, "git"), 0o755);
  process.env.PATH = `${bin}:${PATH}`;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  router = new Router(buildModules(ctx));
  await router.init();
  spaceId = (await router.dispatch("spaces.create", { name: "G", folder: { path: repo } })).id as never;
});
after(async () => {
  process.env.PATH = PATH;
  await router.dispose();
});
const runs = async () => (await readFile(log, "utf8")).length / 2;

test("ten views asking for the status run git twice at most, and see a change made before they asked", async () => {
  const first = router.dispatch("git.status", { spaceId });
  await new Promise((r) => setTimeout(r, 120)); // git has looked by now
  await writeFile(join(repo, "new.txt"), "x");
  const rest = await Promise.all(Array.from({ length: 10 }, () => router.dispatch("git.status", { spaceId })));
  await first;
  assert.ok(rest.every((s) => s.files.some((f) => f.path === "new.txt")));
  assert.equal(await runs(), 2);
  await router.dispatch("git.status", { spaceId });
  assert.equal(await runs(), 3);
});
