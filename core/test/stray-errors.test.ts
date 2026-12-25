/** What ends the process and what is only logged; and the data folder is private. */
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { keepPrivate } from "../src/config.js";
import { surviveStrayErrors } from "../src/strayErrors.js";

test("a system error is survived; a bug still ends the process", () => {
  const exits: number[] = [];
  const before = { error: process.listeners("uncaughtException"), rejection: process.listeners("unhandledRejection") };
  const onError = surviveStrayErrors((c) => exits.push(c));
  try {
    onError(Object.assign(new Error("loop"), { code: "ELOOP" }));
    assert.deepEqual(exits, []);
    onError(new TypeError("bug"));
    assert.deepEqual(exits, [1]);
  } finally {
    for (const l of process.listeners("uncaughtException")) if (!before.error.includes(l)) process.off("uncaughtException", l);
    for (const l of process.listeners("unhandledRejection")) if (!before.rejection.includes(l)) process.off("unhandledRejection", l);
  }
});

test("the data folder is this person's alone", { skip: process.platform === "win32" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "melon-private-"));
  try {
    for (const home of [join(dir, "new"), dir]) {
      if (home === dir) chmodSync(dir, 0o755);
      keepPrivate(home);
      assert.equal(statSync(home).mode & 0o077, 0, home);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
