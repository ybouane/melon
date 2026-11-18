import assert from "node:assert/strict";
import { test } from "node:test";
import { mapClaudeMessage } from "../src/claude.js";
import { classifyFailure, describeFailure, failureMessage } from "../src/failure.js";

const kind = (text: string, o?: Parameters<typeof classifyFailure>[1]) => classifyFailure(text, o)?.kind ?? null;

test("Claude Code's sign-in failures", () => {
  // The exact words Claude Code 2.1 prints (captured from a signed-out config dir, a bad key and a bad OAuth token).
  assert.equal(kind("Not logged in · Please run /login"), "signed_out");
  assert.equal(kind("Invalid API key · Fix external API key"), "auth_expired");
  assert.equal(kind("Failed to authenticate. API Error: 401 OAuth access token is invalid."), "auth_expired");
  assert.equal(
    kind("OAuth token has expired. Please obtain a new token or refresh your existing token."),
    "auth_expired",
  );
  assert.equal(classifyFailure("Not logged in · Please run /login")?.action, "signin");
  // The SDK's code alone is enough when the words are unfamiliar.
  assert.equal(kind("something odd", { code: "authentication_failed" }), "auth_expired");
  assert.equal(kind("something odd", { status: 401 }), "auth_expired");
});

test("missing and outdated CLIs", () => {
  assert.equal(kind("Error: spawn claude ENOENT"), "not_installed");
  assert.equal(kind("`claude` isn't on the login PATH on box. Install it there and sign in."), "not_installed");
  assert.equal(kind("bash: line 1: codex: command not found"), "not_installed");
  assert.equal(classifyFailure("spawn claude ENOENT")?.action, "install");
  assert.equal(kind("Error: Claude Code process exited with code 1 — error: unknown option '--thinking'"), "outdated");
  assert.equal(kind("error: unexpected argument '--listen' found"), "outdated");
  assert.equal(classifyFailure("error: unknown option '--x'")?.action, "update");
});

test("usage limits, billing, rate limits, overload and network", () => {
  assert.equal(kind("Claude AI usage limit reached|1794974400"), "usage_limit");
  assert.equal(classifyFailure("Claude AI usage limit reached|1794974400")?.resetsAt, 1794974400_000);
  assert.equal(kind("You've hit your limit · resets 3pm (America/Toronto)"), "usage_limit");
  assert.equal(kind("5-hour limit reached ∙ resets 11pm"), "usage_limit");
  assert.equal(kind("You've hit your usage limit. Upgrade to Pro or try again in 2 days."), "usage_limit");
  assert.equal(kind("Quota exceeded. Check your plan and billing details."), "usage_limit");
  assert.equal(kind("Credit balance is too low"), "billing");
  assert.equal(kind("API Error: 429 rate_limit_error"), "rate_limited");
  assert.equal(kind("API Error: 529 overloaded_error: Overloaded"), "overloaded");
  assert.equal(kind("API Error: Connection error. (ECONNREFUSED)"), "network");
  assert.equal(kind("getaddrinfo ENOTFOUND api.anthropic.com"), "network");
  assert.equal(kind("Lost the SSH connection to box."), "disconnected");
  assert.equal(kind("x", { code: "model_not_found" }), "model_unavailable");
});

test("ordinary text is not a failure", () => {
  assert.equal(kind("The agent hit its turn limit."), null);
  assert.equal(kind("Conversation compacted. Codex keeps a summary of what came before."), null);
  assert.equal(kind(""), null);
});

test("messages say where and what to do, and keep the provider's words as detail", () => {
  const m = failureMessage("Not logged in · Please run /login", "Claude Code", "on build-box");
  assert.match(m.text, /isn't signed in on build-box/);
  assert.equal(m.failure?.detail, "Not logged in · Please run /login");
  const raw = failureMessage("Something else entirely", "Codex", "on this Mac");
  assert.equal(raw.text, "Something else entirely");
  assert.equal(raw.failure, undefined);
  const reset = Date.now() + 2 * 3600_000;
  assert.match(
    describeFailure({ kind: "usage_limit", resetsAt: reset }, "Claude Code", "on this Mac"),
    /Claude usage limit\. It resets /,
  );
});

test("a failed API call is reported once, from the assistant message, not again by the result", () => {
  const st = { where: "on this Mac" };
  const a = mapClaudeMessage(
    {
      type: "assistant",
      error: "authentication_failed",
      message: { content: [{ type: "text", text: "Not logged in · Please run /login" }] },
    },
    st,
  );
  assert.equal(a.length, 1);
  assert.equal(a[0]!.t, "message");
  assert.equal((a[0] as { failure?: { kind: string } }).failure?.kind, "signed_out");
  const r = mapClaudeMessage(
    { type: "result", subtype: "success", is_error: true, result: "Not logged in · Please run /login" },
    st,
  );
  assert.equal(r.filter((e) => e.t === "message").length, 0);
  assert.deepEqual(r.at(-1), { t: "status", state: "error" });
});

test("a rejected rate limit gives the usage-limit message its reset time", () => {
  const st = { where: "on this Mac" };
  mapClaudeMessage(
    {
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: 1794974400 },
    },
    st,
  );
  const r = mapClaudeMessage(
    { type: "result", subtype: "success", is_error: true, result: "You've hit your limit · resets 3pm" },
    st,
  );
  const m = r.find((e) => e.t === "message") as { failure?: { kind: string; resetsAt?: number } };
  assert.equal(m.failure?.kind, "usage_limit");
  assert.equal(m.failure?.resetsAt, 1794974400_000);
});

test("Claude Code's long API retries are announced once", () => {
  const st = { where: "on this Mac" };
  const at = (n: number) =>
    mapClaudeMessage({ type: "system", subtype: "api_retry", attempt: n, max_retries: 10, error: "overloaded" }, st);
  assert.equal(at(1).length, 0);
  assert.match((at(3)[0] as { text: string }).text, /overloaded; retrying \(attempt 3 of 10\)/);
  assert.equal(at(4).length, 0);
});
