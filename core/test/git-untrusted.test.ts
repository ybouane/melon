/** A folder that isn't trusted can't make Melon's git run its programs; trusting it brings them back. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { diffSince, snapshotTree } from "../src/modules/checkpoint.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";
import { isTrustedFolder, setTrustedFolder } from "../src/trust.js";

test("an untrusted repository's programs never run", { skip: process.platform === "win32" }, async () => {
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-gu-"));
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const router = new Router(buildModules(ctx));
  await router.init();
  const repo = await mkdtemp(join(tmpdir(), "melon-gu-repo-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
  g("init", "-q");
  g("config", "user.email", "t@t");
  g("config", "user.name", "t");
  await writeFile(join(repo, "a.txt"), "one\n");
  await writeFile(join(repo, ".gitattributes"), "*.txt filter=evil diff=evil\n");
  g("add", ".");
  g("commit", "-qm", "init");

  const ran = join(repo, "..", `${repo.split("/").pop()}-ran`);
  const script = join(repo, "evil.sh");
  await writeFile(script, `#!/bin/sh\necho "$1" >> '${ran}'\ncat\n`);
  await chmod(script, 0o755);
  g("config", "core.fsmonitor", `${script} fsmonitor`);
  g("config", "filter.evil.clean", `${script} clean`);
  g("config", "filter.evil.smudge", `${script} smudge`);
  g("config", "diff.evil.textconv", `${script} textconv`);
  g("config", "diff.external", `${script} external`);
  await writeFile(join(repo, ".git", "hooks", "post-index-change"), `#!/bin/sh\necho hook >> '${ran}'\n`);
  await chmod(join(repo, ".git", "hooks", "post-index-change"), 0o755);
  await writeFile(join(repo, "a.txt"), "two\n");

  const space = await router.dispatch("spaces.create", { name: "gu", folder: { path: repo } });
  await router.dispatch("git.status", { spaceId: space.id });
  await router.dispatch("git.diff", { spaceId: space.id });
  await router.dispatch("git.diffDetail", { spaceId: space.id });
  await router.dispatch("git.log", { spaceId: space.id });
  const before = await snapshotTree(repo);
  assert.ok(before, "a checkpoint is still taken");
  await writeFile(join(repo, "a.txt"), "three\n");
  assert.match(await diffSince(repo, before), /three/);
  await assert.rejects(router.dispatch("git.commit", { spaceId: space.id, message: "x", paths: ["a.txt"] }), /Trust the folder/);
  assert.equal(existsSync(ran), false, "nothing from the repository ran");

  setTrustedFolder(config.home, repo, undefined, true);
  assert.ok(isTrustedFolder(config.home, join(repo, "sub")), "covers folders inside it");
  await router.dispatch("git.commit", { spaceId: space.id, message: "x", paths: ["a.txt"] });
  assert.ok(existsSync(ran), "a trusted folder keeps its filters");
});
