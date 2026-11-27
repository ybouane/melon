import { test } from "node:test";
import assert from "node:assert/strict";
import { whenIdle } from "../src/remote/selfUpdate.js";

test("a deferred update restarts once agent turns have been done for two checks in a row", async () => {
  const reads = [2, 1, 0, 1, 0, 0, 0];
  let i = 0;
  let fired = 0;
  const busy = () => reads[Math.min(i++, reads.length - 1)]!;
  whenIdle(busy, () => fired++, 5);
  whenIdle(busy, () => fired++, 5); // a second deferral while waiting: still one restart
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(fired, 1);
  assert.equal(i, 6, "stops checking after it fires");
});
