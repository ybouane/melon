import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentEvent } from "@commander/types";
import { MockAdapter, availableAdapters } from "../src/index.js";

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

test("mock is always an available adapter", async () => {
  const ids = await availableAdapters();
  assert.ok(ids.includes("mock"));
});
