import assert from "node:assert/strict";
import { test } from "node:test";
import { claudePlanLimits } from "../src/claude.js";
import { codexRateLimits } from "../src/codex.js";

test("Claude /usage data becomes 5-hour and weekly rate_limit events (0–100 → 0–1, ISO → epoch ms)", () => {
  const evs = claudePlanLimits({
    subscription_type: "max",
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 42, resets_at: "2026-11-22T15:10:00.000Z" },
      seven_day: { utilization: 18.5, resets_at: "2026-11-27T09:00:00Z" },
      seven_day_opus: null,
      seven_day_sonnet: { utilization: null, resets_at: null },
      seven_day_oauth_apps: { utilization: 3, resets_at: null },
      extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null },
    },
  });
  assert.deepEqual(evs, [
    { t: "rate_limit", status: "allowed", window: "five_hour", utilization: 0.42, resetsAt: Date.parse("2026-11-22T15:10:00.000Z") },
    { t: "rate_limit", status: "allowed", window: "seven_day", utilization: 0.185, resetsAt: Date.parse("2026-11-27T09:00:00Z") },
  ]);
});

test("Claude /usage: warning past 80%, rejected at 100%, missing reset left out", () => {
  const evs = claudePlanLimits({
    rate_limits_available: true,
    rate_limits: { five_hour: { utilization: 100, resets_at: "not a date" }, seven_day: { utilization: 85, resets_at: null } },
  });
  assert.deepEqual(evs, [
    { t: "rate_limit", status: "rejected", window: "five_hour", utilization: 1 },
    { t: "rate_limit", status: "allowed_warning", window: "seven_day", utilization: 0.85 },
  ]);
});

test("Claude /usage without plan limits (API key, Bedrock, old CLI) reports nothing", () => {
  assert.deepEqual(claudePlanLimits({ rate_limits_available: false, rate_limits: null }), []);
  assert.deepEqual(claudePlanLimits({ rate_limits_available: true, rate_limits: null }), []);
  assert.deepEqual(claudePlanLimits(undefined), []);
  assert.deepEqual(claudePlanLimits("garbage"), []);
  assert.deepEqual(claudePlanLimits({ rate_limits_available: true, rate_limits: { five_hour: { utilization: "42" } } }), []);
});

test("Codex account/rateLimits: primary 5-hour and secondary weekly windows", () => {
  const evs = codexRateLimits({
    limitId: "codex",
    primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1_795_000_000 },
    secondary: { usedPercent: 90, windowDurationMins: 10_080, resetsAt: 1_795_500_000_000 },
  });
  assert.deepEqual(evs, [
    { t: "rate_limit", status: "allowed", window: "five_hour", utilization: 0.42, resetsAt: 1_795_000_000_000 },
    { t: "rate_limit", status: "allowed_warning", window: "seven_day", utilization: 0.9, resetsAt: 1_795_500_000_000 },
  ]);
  assert.deepEqual(codexRateLimits({ limitId: "other", primary: { usedPercent: 1 } }), []);
  assert.deepEqual(codexRateLimits({}), []);
});
