/**
 * The views' event downlink (packages/client): a downlink that goes silent without erroring (a stalled relay) is cut
 * and opened again, so a view never freezes on a dead stream; status listeners hear the drop and the reconnect.
 */
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { MelonClient } from "../../packages/client/src/client.js";

test("a silent event downlink is replaced, and listeners hear the drop and the return", async () => {
  let opened = 0;
  const server = http.createServer((req, res) => {
    if (req.url?.split("?")[0] !== "/__melon/events") return void res.end(); // `?sub=<id>` names the downlink
    opened++;
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    res.write("\n");
    // The first downlink stalls forever (no heartbeat, no close); the second one delivers an event.
    if (opened >= 2) res.write(JSON.stringify({ t: "evt", event: "notes.changed", payload: { spaceId: "s" } }) + "\n");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = new MelonClient({ url, stallMs: 300 });
  const states: boolean[] = [];
  client.onStatus((up) => states.push(up));
  const got = new Promise<unknown>((r) => client.on("notes.changed", r));
  client.connect();
  try {
    const p = await Promise.race([got, new Promise((_, rej) => setTimeout(() => rej(new Error("no event after the stall")), 8000))]);
    assert.deepEqual(p, { spaceId: "s" });
    assert.ok(opened >= 2, "the stalled downlink was replaced");
    assert.deepEqual(states.slice(0, 3), [true, false, true]);
  } finally {
    client.close();
    server.closeAllConnections();
    server.close();
  }
});
