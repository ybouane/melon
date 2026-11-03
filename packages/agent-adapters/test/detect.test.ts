import assert from "node:assert/strict";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { probeCursor, probeOpenCode } from "../src/detect.js";

async function fakeBin(dir: string, name: string, script: string): Promise<void> {
  const p = join(dir, name);
  await writeFile(p, `#!/bin/sh\n${script}\n`);
  await chmod(p, 0o755);
}

test("cursor probe reads version and sign-in from the CLI", async () => {
  const dir = await mkdtemp(join(tmpdir(), "melon-bin-"));
  await fakeBin(dir, "cursor-agent", 'case "$1" in --version) echo "2025.11.06-abc";; status) echo "Not logged in";; esac');
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, CURSOR_API_KEY: "" };
  const out = await probeCursor(env);
  assert.equal(out.health.installed, true);
  assert.equal(out.health.version, "2025.11.06-abc");
  assert.equal(out.health.auth, "unauthenticated");
  assert.equal(out.health.status, "warning");
  assert.equal((await probeCursor({ ...env, CURSOR_API_KEY: "k" })).health.auth, "authenticated");
});

test("opencode probe: credentials mean signed in, silence never blocks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "melon-bin-"));
  await fakeBin(dir, "opencode", 'case "$1" in --version) echo "0.15.3";; auth) echo "2 credentials";; esac');
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
  const ok = await probeOpenCode(env);
  assert.equal(ok.health.version, "0.15.3");
  assert.equal(ok.health.auth, "authenticated");
  const dir2 = await mkdtemp(join(tmpdir(), "melon-bin-"));
  await fakeBin(dir2, "opencode", 'case "$1" in --version) echo "0.15.3";; auth) echo "0 credentials";; esac');
  const none = await probeOpenCode({ ...process.env, PATH: `${dir2}:${process.env.PATH}` });
  assert.equal(none.health.status, "ready");
  assert.equal(none.health.auth, "unknown");
});

test("missing CLIs report not installed", async () => {
  const env = { ...process.env, PATH: "/nonexistent", HOME: "/nonexistent" };
  assert.equal((await probeCursor(env)).health.status, "missing");
});
