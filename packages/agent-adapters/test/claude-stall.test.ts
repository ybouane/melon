import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentEvent } from "@melon/types";
import { ClaudeAdapter } from "../src/claude.js";

// A stand-in `claude` speaking just enough stream-json: it answers control requests, replies to the first prompt,
// and then goes silent, the way a hung CLI or a dead host does.
const FAKE = `#!/usr/bin/env node
const rl = require("readline").createInterface({ input: process.stdin });
let turns = 0;
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
rl.on("line", (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.type === "control_request") {
    send({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {} } });
    return;
  }
  if (m.type !== "user") return;
  turns++;
  if (turns > 1) return;
  send({ type: "system", subtype: "init", session_id: "s1", tools: [], mcp_servers: [], model: "fake", permissionMode: "default", cwd: process.cwd(), apiKeySource: "none", slash_commands: [], output_style: "default", uuid: "u0" });
  send({ type: "assistant", session_id: "s1", uuid: "u1", parent_tool_use_id: null, message: { id: "m1", type: "message", role: "assistant", model: "fake", content: [{ type: "text", text: "hello" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } } });
  send({ type: "result", subtype: "success", is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: "hello", session_id: "s1", total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, permission_denials: [], uuid: "u2" });
});
`;

test("a follow-up Claude Code never answers ends with a notice instead of Thinking forever", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "melon-fake-claude-"));
  const bin = join(dir, "claude");
  writeFileSync(bin, FAKE);
  chmodSync(bin, 0o755);
  const saved = { path: process.env.PATH, ms: process.env.MELON_AGENT_START_TIMEOUT_MS };
  process.env.PATH = `${dir}:${process.env.PATH ?? ""}`;
  process.env.MELON_AGENT_START_TIMEOUT_MS = "1500";
  const a = new ClaudeAdapter();
  try {
    const events: AgentEvent[] = [];
    let sentFollowUp = false;
    for await (const ev of a.start({ prompt: "hi", cwd: dir, model: "fake" } as never)) {
      events.push(ev);
      if (ev.t === "status" && ev.state === "done" && !sentFollowUp) {
        sentFollowUp = true;
        a.send("are you there?");
      }
    }
    assert.ok(sentFollowUp, `the first turn finished: ${JSON.stringify(events)}`);
    const after = events.slice(events.findIndex((e) => e.t === "status" && e.state === "done") + 1);
    const notice = after.find((e) => e.t === "message" && e.role === "system");
    assert.ok(notice && notice.t === "message", `a notice after the silent follow-up: ${JSON.stringify(after)}`);
    assert.match(notice.text, /stopped answering/);
    assert.equal(notice.failure?.kind, "start_timeout");
    assert.deepEqual(after.at(-1), { t: "status", state: "error" });
  } finally {
    a.close();
    process.env.PATH = saved.path;
    if (saved.ms === undefined) delete process.env.MELON_AGENT_START_TIMEOUT_MS;
    else process.env.MELON_AGENT_START_TIMEOUT_MS = saved.ms;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compaction and a session that keeps answering are not cut off", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "melon-fake-claude-"));
  const bin = join(dir, "claude");
  writeFileSync(bin, FAKE);
  chmodSync(bin, 0o755);
  const saved = { path: process.env.PATH, ms: process.env.MELON_AGENT_START_TIMEOUT_MS };
  process.env.PATH = `${dir}:${process.env.PATH ?? ""}`;
  process.env.MELON_AGENT_START_TIMEOUT_MS = "800";
  const a = new ClaudeAdapter();
  try {
    const events: AgentEvent[] = [];
    const it = a.start({ prompt: "hi", cwd: dir, model: "fake" } as never)[Symbol.asyncIterator]();
    for (;;) {
      const r = await it.next();
      if (r.done) break;
      events.push(r.value);
      if (r.value.t === "status" && r.value.state === "done") break;
    }
    a.compact(); // silent, like a long compaction
    const extra: AgentEvent[] = [];
    const raced = await Promise.race([
      (async () => {
        for (;;) {
          const r = await it.next();
          if (r.done) return "closed";
          extra.push(r.value);
          if (r.value.t === "status" && r.value.state === "error") return "error";
        }
      })(),
      new Promise((res) => setTimeout(() => res("quiet"), 2000)),
    ]);
    assert.equal(raced, "quiet", `compaction was not cut off: ${JSON.stringify(extra)}`);
  } finally {
    a.close();
    process.env.PATH = saved.path;
    if (saved.ms === undefined) delete process.env.MELON_AGENT_START_TIMEOUT_MS;
    else process.env.MELON_AGENT_START_TIMEOUT_MS = saved.ms;
    rmSync(dir, { recursive: true, force: true });
  }
});
