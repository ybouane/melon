/** tooling/check-chromium.mjs: when Melon's Chromium counts as out of date. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore: a plain script
import { compareVersions, judge, pinnedVersion } from "../../tooling/check-chromium.mjs";

const day = 86_400_000;
const now = Date.parse("2026-12-23T00:00:00Z");
const out = (version: string, daysAgo: number, fraction = 1) => ({
  version,
  fraction,
  serving: { startTime: new Date(now - daysAgo * day).toISOString() },
});

test("versions compare by number, and the pin is read from engine/config.env", () => {
  assert.ok(compareVersions("159.0.8154.108", "159.0.8154.58") > 0);
  assert.ok(compareVersions("99.0.1.1", "160.0.1.1") < 0);
  assert.equal(pinnedVersion('UC_MACOS_REF="159.0.8154.58-1.1"\nUC_CHROMIUM_VERSION=""'), "159.0.8154.58");
  assert.throws(() => pinnedVersion('UC_MACOS_REF="latest"'));
  assert.match(pinnedVersion(readFileSync(new URL("../../engine/config.env", import.meta.url), "utf8")), /^\d+\./);
});

test("the week counts from the first release missed", () => {
  const pin = "159.0.8154.108";
  assert.equal(judge(pin, [out(pin, 30), out("159.0.8154.58", 60)], now).state, "current");
  assert.equal(judge(pin, [out("159.0.8154.113", 3)], now).state, "behind");
  assert.equal(judge(pin, [out("160.0.8195.44", 2), out("159.0.8154.113", 9)], now).state, "overdue");
  assert.equal(judge(pin, [out("160.0.8195.45", 30, 0)], now).state, "current", "shipped to nobody");
});
