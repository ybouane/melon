import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { CloudClient } from "../src/cloud/client.js";
import { CloudError } from "../src/cloud/errors.js";
import { CloudTelemetry, cleanParams } from "../src/cloud/telemetry.js";

function fakeClient(enabled = true) {
  const calls: { path: string; body: { clientId: string; events: { name: string; params: Record<string, unknown> }[] } }[] = [];
  let offline = false;
  const client = {
    enabled,
    async call(_m: string, path: string, o: { body: never }) {
      if (offline) throw CloudError.offline();
      calls.push({ path, body: o.body });
      return { status: 204, text: "" };
    },
  } as unknown as CloudClient;
  return { client, calls, setOffline: (v: boolean) => (offline = v) };
}

test("statistics: off by default, nothing sent; on counts telemetry_on with a random id", async () => {
  const home = mkdtempSync(join(tmpdir(), "tel-"));
  const { client, calls } = fakeClient();
  const t = new CloudTelemetry(client, { home, flushAfterMs: 5 });
  assert.deepEqual(t.state(), { available: true, enabled: false, autoSend: false });
  t.track("app_open");
  await t.flush();
  assert.equal(calls.length, 0);
  t.set({ enabled: true, autoSend: true });
  t.track("setting_change", { setting: "look", value: "x".repeat(300), url: { no: 1 }, n: 3, ok: true, "Bad-Key": "x" });
  await t.flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.path, "/v1/telemetry");
  const ev = calls[0]!.body.events;
  assert.deepEqual(ev.map((e) => e.name), ["telemetry_on", "setting_change"]);
  assert.deepEqual(Object.keys(ev[1]!.params).sort(), ["n", "ok", "setting", "value"]);
  assert.equal((ev[1]!.params.value as string).length, 100);
  const id = calls[0]!.body.clientId;
  assert.match(id, /^[0-9a-f-]{36}$/);
  // Kept across restarts.
  const again = new CloudTelemetry(client, { home });
  assert.deepEqual(again.state(), { available: true, enabled: true, autoSend: true });
  // Off forgets the id; back on makes a new one.
  t.set({ enabled: false });
  assert.equal(JSON.parse(readFileSync(join(home, "cloud", "telemetry.json"), "utf8")).clientId, undefined);
  t.set({ enabled: true });
  await t.flush();
  assert.notEqual(calls[1]!.body.clientId, id);
});

test("statistics: an offline batch is kept; no cloud = unavailable", async () => {
  const home = mkdtempSync(join(tmpdir(), "tel-"));
  const { client, calls, setOffline } = fakeClient();
  const t = new CloudTelemetry(client, { home, flushAfterMs: 1_000_000 });
  t.set({ enabled: true });
  setOffline(true);
  await t.flush();
  setOffline(false);
  await t.flush();
  assert.deepEqual(calls[0]!.body.events.map((e) => e.name), ["telemetry_on"]);
  t.dispose();
  const none = new CloudTelemetry(fakeClient(false).client, { home: mkdtempSync(join(tmpdir(), "tel-")) });
  none.set({ enabled: true });
  assert.equal(none.state().available, false);
  assert.deepEqual(cleanParams(null), {});
});
