import assert from "node:assert/strict";
import { test } from "node:test";
import { requestedEnv } from "../src/modules/agents.js";

test("a session start can set variables, but none that change what the agent's process runs", () => {
  assert.deepEqual(requestedEnv({ STAGE: "dev", PATH: "/tmp/x", NODE_OPTIONS: "--require /tmp/x.js", DYLD_INSERT_LIBRARIES: "x", "bad name": "y", N: 1 }), { STAGE: "dev" });
  assert.deepEqual(requestedEnv(undefined), {});
});
