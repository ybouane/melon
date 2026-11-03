import { test } from "node:test";
import assert from "node:assert/strict";
import { codexPolicyFor, mapCodexItem, unwrapShell } from "../src/codex.js";

test("unwrapShell strips the login-shell wrapper", () => {
  assert.equal(unwrapShell('/bin/zsh -lc "printf \'hi\' > a.txt\nls"'), "printf 'hi' > a.txt\nls");
  assert.equal(unwrapShell("/bin/bash -lc 'echo \"x\"'"), 'echo "x"');
  assert.equal(unwrapShell("git status"), "git status");
});

test("permission modes map to approval policy + sandbox", () => {
  assert.equal(codexPolicyFor("default").approvalPolicy, "untrusted");
  assert.equal(codexPolicyFor("plan").sandbox, "read-only");
  assert.equal(codexPolicyFor("bypassPermissions").sandbox, "danger-full-access");
});

test("file changes become Edit/Write tool calls the UI already understands", () => {
  const item = { id: "p1", type: "fileChange", changes: [{ path: "/w/a.ts", kind: { type: "update" }, diff: "@@\n-old\n+new1\n+new2\n" }] };
  const [call] = mapCodexItem(item, "started");
  assert.deepEqual(call, { t: "tool_call", tool: "Edit", args: { file_path: "/w/a.ts", old_string: "old", new_string: "new1\nnew2" }, id: "p1" });
  const done = mapCodexItem({ ...item, status: "completed" }, "completed");
  assert.deepEqual(done.map((e) => e.t), ["tool_result", "file_changed"]);
});

test("a failed command is flagged as an error result", () => {
  const [r] = mapCodexItem({ id: "c", type: "commandExecution", exitCode: 2, aggregatedOutput: "boom", status: "completed" }, "completed");
  assert.equal((r as { isError?: boolean }).isError, true);
});

import { ClaudePlanTracker, mapClaudeMessage } from "../src/claude.js";

test("Claude task tools fold into one plan", () => {
  const t = new ClaudePlanTracker();
  t.observe({ t: "tool_call", tool: "TaskCreate", args: { subject: "A" }, id: "1" });
  const p = t.observe({ t: "tool_call", tool: "TaskCreate", args: { subject: "B" }, id: "2" });
  assert.deepEqual(p?.steps.map((s) => s.text), ["A", "B"]);
  const u = t.observe({ t: "tool_call", tool: "TaskUpdate", args: { taskId: "1", status: "completed" }, id: "3" });
  assert.equal(u?.steps[0]?.status, "completed");
});

test("Claude thinking blocks and failed results are surfaced", () => {
  const th = mapClaudeMessage({ type: "assistant", message: { content: [{ type: "thinking", thinking: "hmm" }] } });
  assert.deepEqual(th, [{ t: "thinking", text: "hmm" }]);
  const r = mapClaudeMessage({ type: "result", subtype: "error_max_turns" });
  assert.equal(r[0]?.t, "message");
  assert.deepEqual(r.at(-1), { t: "status", state: "error" });
});
