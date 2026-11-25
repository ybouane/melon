/**
 * a process holding another master key than the one Melon's secrets were saved with (a test run pointed at
 * the real Melon folder, falling back to a key file) read the server and device keys as "missing", made new ones and
 * saved them over the real ones; the Mac's identity changed and every device paired with it lost it. Now such a store
 * is "locked": nothing in it is replaced, and the right key still opens it.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadOrCreateDevice } from "../src/remote/device.js";
import { loadOrCreateIdentity } from "../src/remote/identity.js";
import { getSecret, secretsLocked, setSecret } from "../src/secrets-store.js";
import { reapOrphanTunnels } from "../src/remote/tunnel.js";

test("a store saved with another key is locked: nothing is replaced, and its own key still opens it", async () => {
  const home = await mkdtemp(join(tmpdir(), "melon-keyguard-"));
  const right = randomBytes(32).toString("base64"), wrong = randomBytes(32).toString("base64");
  process.env.MELON_SECRET_KEY = right;
  const id = loadOrCreateIdentity(home);
  const dev = loadOrCreateDevice(home);
  setSecret(home, "API_TOKEN", "t0k");
  assert.equal(secretsLocked(home), false);

  process.env.MELON_SECRET_KEY = wrong;
  assert.equal(secretsLocked(home), true);
  assert.equal(getSecret(home, "API_TOKEN"), null, "can't be read with the wrong key");
  assert.throws(() => setSecret(home, "API_TOKEN", "x"), /another key/);
  const tmpDev = loadOrCreateDevice(home);
  assert.notEqual(tmpDev.publicKey, dev.publicKey, "a throwaway device key for this run");

  process.env.MELON_SECRET_KEY = right;
  assert.equal(secretsLocked(home), false);
  assert.equal(getSecret(home, "API_TOKEN"), "t0k", "untouched");
  assert.equal(loadOrCreateIdentity(home).serverId, id.serverId, "the same server identity");
  assert.equal(loadOrCreateDevice(home).publicKey, dev.publicKey, "the same device identity");
  delete process.env.MELON_SECRET_KEY;
});

test("orphan tunnel reaping only runs once per config and touches nothing without matches", () => {
  const cfg = join(tmpdir(), `melon-none-${Date.now()}`, "cloudflared-quick.yml");
  assert.deepEqual(reapOrphanTunnels(cfg), []);
  assert.deepEqual(reapOrphanTunnels(cfg), []);
});
