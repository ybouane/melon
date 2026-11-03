import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentEvent } from "@melon/types";
import { MockAdapter, availableModels, resolveModel } from "../src/index.js";

test("mock adapter emits a normalized terminal stream ending in done", async () => {
  const adapter = new MockAdapter();
  const events: AgentEvent[] = [];
  for await (const ev of adapter.start({ cwd: ".", prompt: "do a thing" })) {
    events.push(ev);
  }
  const last = events.at(-1);
  assert.equal(last?.t, "status");
  assert.equal(last && last.t === "status" ? last.state : "", "done");
  assert.ok(events.some((e) => e.t === "tool_call"));
  assert.ok(events.some((e) => e.t === "usage"));
  assert.ok(events.some((e) => e.t === "file_changed"));
});

test("interrupt ends the mock stream in error", async () => {
  const adapter = new MockAdapter();
  const it = adapter.start({ cwd: ".", prompt: "x" });
  adapter.interrupt();
  const events: AgentEvent[] = [];
  for await (const ev of it) events.push(ev);
  assert.equal(events.at(-1)?.t, "status");
});

test("the registry resolves harnesses, including model ids found by live detection", async () => {
  assert.ok(Array.isArray(await availableModels()));
  assert.equal(resolveModel("claude-opus-4-8").harness, "claude");
  assert.equal(resolveModel("gpt-5-codex").harness, "codex");
  assert.equal(resolveModel("gpt-6.1-sol").harness, "codex");
  assert.equal(resolveModel("cursor-auto").harness, "cursor");
});

import { redactSecrets } from "../src/redact.js";
import { mapClaudeMessage } from "../src/claude.js";

test("redactSecrets strips keys, bearer tokens, URL credentials and known values", () => {
  const out = redactSecrets(
    'failed: ANTHROPIC_API_KEY=sk-ant-abcdef0123456789xyz Authorization: Bearer abcdefghijklmnop https://u:hunter2pass@host/x {"token":"supersecretvalue"} mine=VERYPRIVATE123',
    ["VERYPRIVATE123"],
  );
  assert.doesNotMatch(out, /sk-ant-abcdef|abcdefghijklmnop|hunter2pass|supersecretvalue|VERYPRIVATE123/);
  assert.match(out, /failed:/);
});

test("rate_limit_event becomes a rate_limit event", () => {
  const evs = mapClaudeMessage({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: 1000, utilization: 1 } });
  assert.deepEqual(evs, [{ t: "rate_limit", status: "rejected", window: "five_hour", resetsAt: 1_000_000, utilization: 1 }]);
});
