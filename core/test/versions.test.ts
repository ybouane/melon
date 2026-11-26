/** Product versions (tooling/versions.mjs) and Melon Server's update channel (src/remote/channel.ts). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseChannel, readConfig, updateChannel, writeConfig } from "../src/remote/channel.js";

// @ts-expect-error -- a plain .mjs build tool, no types
const V = (await import("../../tooling/versions.mjs")) as {
  plan: (s: unknown, o: { mode: string; level?: string; products?: string[]; hashes?: Record<string, string> }) => Plan;
  record: (s: unknown, p: Plan, only?: string[] | null) => State;
  nextVersion: (v: string, l?: string) => string;
};
type Entry = { version: string; inputs: string | null; channel?: string };
type State = { products: Record<string, Entry> };
type Plan = { mode: string; channel: string; products: Record<string, { build: boolean; from: string; version: string; inputs: string | null }> };

const state = (d: [string, string | null], s: [string, string | null], i: [string, string | null]): State => ({
  products: { desktop: { version: d[0], inputs: d[1] }, server: { version: s[0], inputs: s[1] }, ios: { version: i[0], inputs: i[1] } },
});
const H = { desktop: "D1", server: "S1", ios: "I1" };

test("the first build of every product is 0.9.0 itself, dev or prod", () => {
  const s0 = state(["0.9.0", null], ["0.9.0", null], ["0.9.0", null]);
  const dev = V.plan(s0, { mode: "dev", hashes: { ...H } });
  assert.deepEqual(Object.values(dev.products).map((p) => [p.build, p.version]), [[true, "0.9.0"], [true, "0.9.0"], [true, "0.9.0"]]);
  assert.equal(dev.channel, "dev");
  const prod = V.plan(s0, { mode: "prod", hashes: { ...H } });
  assert.equal(prod.channel, "stable");
  assert.deepEqual(Object.values(prod.products).map((p) => p.version), ["0.9.0", "0.9.0", "0.9.0"]);
});

test("dev builds re-version only changed products, each to its own next PATCH", () => {
  const s = state(["0.9.3", "D1"], ["0.9.1", "S1"], ["0.9.0", "I1"]);
  const pl = V.plan(s, { mode: "dev", products: ["desktop", "server"], hashes: { desktop: "D2", server: "S1" } });
  assert.deepEqual(pl.products.desktop, { build: true, from: "0.9.3", version: "0.9.4", inputs: "D2" });
  assert.deepEqual(pl.products.server, { build: false, from: "0.9.1", version: "0.9.1", inputs: "S1" });
  assert.equal(pl.products.ios, undefined, "products not asked for aren't planned");
  const next = V.record(s, pl);
  assert.deepEqual(next.products.desktop, { version: "0.9.4", inputs: "D2", channel: "dev" });
  assert.deepEqual(next.products.server, s.products.server, "an unchanged product keeps its version");
  assert.deepEqual(next.products.ios, s.products.ios);
});

test("dev builds take the highest version released so far: products catch up instead of counting on their own", () => {
  const s = state(["0.9.28", "D1"], ["0.9.23", "S1"], ["0.9.8", "I1"]);
  const ios = V.plan(s, { mode: "dev", products: ["ios"], hashes: { ios: "I2" } });
  assert.equal(ios.products.ios!.version, "0.9.28", "iOS joins the desktop's version");
  const after = V.record(s, ios);
  const both = V.plan(after, { mode: "dev", products: ["desktop", "server"], hashes: { desktop: "D2", server: "S2" } });
  assert.deepEqual([both.products.desktop!.version, both.products.server!.version], ["0.9.29", "0.9.29"]);
  const serverOnly = V.plan(after, { mode: "dev", products: ["desktop", "server"], hashes: { desktop: "D1", server: "S2" } });
  assert.deepEqual([serverOnly.products.desktop!.build, serverOnly.products.server!.version], [false, "0.9.28"], "the server catches up to 0.9.28");
});

test("prod releases put every product on the next version above all of them", () => {
  const s = state(["0.9.3", "D1"], ["0.9.1", "S1"], ["0.9.0", "I1"]);
  const pl = V.plan(s, { mode: "prod", products: ["desktop", "server"], hashes: { ...H } });
  assert.deepEqual(Object.values(pl.products).map((p) => p.version), ["0.9.4", "0.9.4", "0.9.4"]);
  assert.ok(pl.products.desktop!.build && pl.products.server!.build && !pl.products.ios!.build);
  const next = V.record(s, pl);
  assert.deepEqual(next.products.desktop, { version: "0.9.4", inputs: "D1", channel: "stable" }, "rebuilt even though unchanged");
  assert.deepEqual(next.products.ios, { version: "0.9.4", inputs: null, channel: "stable" }, "iOS moves along, unbuilt");
  // iOS's next build is that version, not one past it.
  const ios = V.plan(next, { mode: "dev", products: ["ios"], hashes: { ios: "I1" } });
  assert.deepEqual([ios.products.ios!.build, ios.products.ios!.version], [true, "0.9.4"]);
  // And the next prod release is above it.
  assert.equal(Object.values(V.plan(next, { mode: "prod", hashes: { ...H } }).products)[0]!.version, "0.9.5");
  assert.equal(Object.values(V.plan(next, { mode: "prod", level: "minor", hashes: { ...H } }).products)[0]!.version, "0.10.0");
  assert.equal(Object.values(V.plan(next, { mode: "prod", level: "major", hashes: { ...H } }).products)[0]!.version, "1.0.0");
  assert.equal(V.nextVersion("0.9.9"), "0.9.10");
});

test("update channel: env, then the data home's config, then stable", () => {
  const home = mkdtempSync(join(tmpdir(), "melon-channel-"));
  const saved = process.env.MELON_UPDATE_CHANNEL;
  try {
    delete process.env.MELON_UPDATE_CHANNEL;
    assert.equal(updateChannel(home), "stable");
    writeConfig(home, { ...readConfig(home), "update-channel": "dev" });
    assert.equal(updateChannel(home), "dev");
    process.env.MELON_UPDATE_CHANNEL = "stable";
    assert.equal(updateChannel(home), "stable", "the environment wins");
    process.env.MELON_UPDATE_CHANNEL = "bogus";
    assert.equal(updateChannel(home), "dev", "an unknown env value is ignored");
    assert.equal(parseChannel("beta"), "dev");
    assert.equal(parseChannel(" Stable "), "stable");
    assert.equal(parseChannel("nightly"), null);
  } finally {
    if (saved === undefined) delete process.env.MELON_UPDATE_CHANNEL;
    else process.env.MELON_UPDATE_CHANNEL = saved;
    rmSync(home, { recursive: true, force: true });
  }
});
