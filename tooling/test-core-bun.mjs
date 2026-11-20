#!/usr/bin/env node
/**
 * Run the Core's test suite under Bun (the runtime of the single-binary Melon Server), one test file per `bun test`
 * process: the files set process-wide state (MELON_RELEASE_PUBKEY, fake ssh on PATH, …) at import time, which `node
 * --test` isolates per file and a shared Bun process wouldn't. The same files must pass under `npm test` (Node 22).
 *
 *   node tooling/test-core-bun.mjs [test/foo.test.ts …]     (from anywhere; `cd core && npm run test:bun`)
 */
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hostBun } from "./bun.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const core = join(root, "core");
const bun = hostBun();
const files = process.argv.slice(2).length
  ? process.argv.slice(2).map((f) => (f.startsWith("test/") ? f : join("test", f)))
  : readdirSync(join(core, "test")).filter((f) => f.endsWith(".test.ts")).sort().map((f) => join("test", f));

const total = { pass: 0, fail: 0, skip: 0 };
const failed = [];
const t0 = Date.now();
for (const f of files) {
  const r = spawnSync(bun, ["test", "--timeout", "90000", `./${f}`], { cwd: core, encoding: "utf8", env: { ...process.env, FORCE_COLOR: "0" } });
  const out = `${r.stdout}\n${r.stderr}`;
  const n = (k) => Number(new RegExp(`^\\s*(\\d+) ${k}\\b`, "m").exec(out)?.[1] ?? 0);
  const c = { pass: n("pass"), fail: n("fail"), skip: n("skip") };
  // A file that crashed before reporting counts as a failure.
  if (r.status !== 0 && c.fail === 0) c.fail = 1;
  for (const k of Object.keys(total)) total[k] += c[k];
  console.log(`${c.fail ? "FAIL" : "ok  "} ${f}  pass=${c.pass} fail=${c.fail} skip=${c.skip}`);
  if (c.fail) {
    failed.push(f);
    for (const l of out.split("\n").filter((l) => /^\(fail\)|error:/.test(l)).slice(0, 12)) console.log(`       ${l}`);
    if (process.env.VERBOSE) console.log(out);
  }
}
console.log(`\nbun ${spawnSync(bun, ["--version"], { encoding: "utf8" }).stdout.trim()}: ${total.pass} pass, ${total.fail} fail, ${total.skip} skipped in ${files.length} files (${Math.round((Date.now() - t0) / 1000)} s)`);
process.exit(failed.length ? 1 : 0);
