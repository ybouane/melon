/**
 * the person cleared Melon's keychain entries, so the Mac's own Melon Server key couldn't be read. The Core
 * inside the app used to stay "remote disabled" for good (and report it as a Node.js version problem). Now it makes a new
 * server identity, like the device key; a standalone server still refuses and asks for `melon-service auth reset`.
 */
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { boot } from "../src/index.js";
import { loadOrCreateIdentity } from "../src/remote/identity.js";
import { deleteSecret } from "../src/secrets-store.js";

test("inside the Mac app, an unreadable server key is replaced and Melon Server keeps working", async () => {
  const home = await mkdtemp(join(tmpdir(), "melon-idrecover-"));
  process.env.MELON_HOME = home;
  process.env.MELON_SOCK = join(home, "s.sock");
  const before = loadOrCreateIdentity(home);
  deleteSecret(home, "melon.environment.privateKey");
  const b = await boot({ noLocalListener: true });
  try {
    assert.ok(b.remote, "Melon Server is on");
    assert.notEqual(b.remote!.identity.serverId, before.serverId, "with a new identity");
  } finally {
    await b.stop();
    delete process.env.MELON_SOCK;
  }
});
