/**
 * Access grants delivered through Melon Cloud (docs/REMOTE-PROTOCOL.md §8): the owner device authorizes the requester ON
 * THE SERVER, then seals a signed grant to the requester's X25519 key. The cloud only ever carries ciphertext; the server
 * stays the authority (revoking there is what counts), and a revocation that can't reach its server is queued.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";
import { RemoteRuntime } from "../src/remote/runtime.js";
import { EnvironmentSupervisor } from "../src/remote/supervisor.js";
import { loadOrCreateDevice } from "../src/remote/device.js";
import { open } from "../src/secure/hpke.js";
import { canon, serverIdOf } from "../src/secure/session.js";
import { verifyMessage } from "../src/remote/crypto.js";
import { checkLease } from "../src/remote/endpoint.js";

test("issuing a grant for a local Space: authorized on this server, sealed to the phone, signed by the issuer; revocation is server-side", async () => {
  const home = await mkdtemp(join(tmpdir(), "melon-grant-owner-"));
  process.env.MELON_HOME = home;
  delete process.env.MELON_SOCK;
  process.env.MELON_CLOUDFLARED = "/usr/bin/false"; // remote access gets switched on; no real tunnel in this test
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const runtime = new RemoteRuntime(ctx, "t");
  const sup = new EnvironmentSupervisor(ctx, { watchNetwork: false });
  const router = new Router(buildModules(ctx, { runtime, client: sup }));
  router.interceptor = sup;
  runtime.attachRouter(router);
  await router.init();
  try {
    const space = (await router.dispatch("spaces.create", { name: "Acme" })) as { id: string };
    const phone = loadOrCreateDevice(await mkdtemp(join(tmpdir(), "melon-grant-phone-")), "iPhone");
    const r = await router.dispatch("remote.issueGrant", {
      spaceId: space.id,
      request: { edPub: phone.publicKey, encPub: phone.encPublicKey, clientId: phone.id, name: "iPhone", platform: "ios" },
    });
    // Only the phone can open it.
    const g = JSON.parse(open(phone.encPrivateKey(), "melon-grant/1", Buffer.from(r.sealed, "base64url")).toString());
    assert.equal(g.serverId, runtime.identity.serverId);
    assert.equal(serverIdOf(g.edPub), g.serverId);
    assert.deepEqual(g.spaceIds, [space.id]);
    const { sig, ...body } = g;
    assert.ok(verifyMessage(sup.deviceIdentity.publicKey, `melon-grant/1\n${canon(body)}`, sig), "signed by the issuing device");
    assert.equal(checkLease(g.lease, g.edPub).ok, true, "the endpoint inside verifies against the server key");
    assert.equal(runtime.settings.tunnel, true, "approving a device turns remote access on");
    // The server — not the cloud — authorized exactly this key for exactly this Space.
    const row = runtime.authority.byKey(phone.publicKey)!;
    assert.deepEqual(row.spaces, [space.id]);
    assert.equal(row.encPublicKey, phone.encPublicKey);
    // Revoking acts on the server.
    const rv = await router.dispatch("remote.revokeGrant", { spaceId: space.id, edPub: phone.publicKey });
    assert.equal(rv.pending, false);
    assert.ok(runtime.authority.list().find((d) => d.publicKey === phone.publicKey)!.revokedAt, "a device left with no Space is revoked");
  } finally {
    delete process.env.MELON_CLOUDFLARED;
    await sup.dispose();
    await runtime.dispose();
    await router.dispose();
  }
});

test("vault: the shell opens envelopes sealed to this device and gets envelope statements signed, without ever seeing the private keys", async () => {
  const { newKeyring, sealEnvelope, envelopeStatement } = await import("../src/secure/vault.js");
  const { verifyMessage } = await import("../src/remote/crypto.js");
  const { authorize } = await import("../src/remote/authz.js");
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-vault-shell-"));
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const sup = new EnvironmentSupervisor(ctx, { watchNetwork: false });
  const router = new Router(buildModules(ctx, { runtime: null, client: sup }));
  await router.init();
  try {
    const me = sup.deviceIdentity;
    const k = newKeyring("acc_v", randomBytes(32));
    const sealed = sealEnvelope(k, "dev_me", Buffer.from(me.encPublicKey, "base64url"));
    const opened = (await router.dispatch("vault.openEnvelope" as never, { sealed, accountId: "acc_v", deviceId: "dev_me", epoch: 1 } as never)) as { keyring: unknown };
    assert.deepEqual(opened.keyring, k);
    assert.equal(((await router.dispatch("vault.openEnvelope" as never, { sealed, accountId: "acc_v", deviceId: "dev_other", epoch: 1 } as never)) as { keyring: unknown }).keyring, null);
    const { sig } = (await router.dispatch("vault.signEnvelope" as never, { accountId: "acc_v", deviceId: "dev_new", epoch: 1, sealed, issuer: "dev_me" } as never)) as { sig: string };
    assert.ok(verifyMessage(me.publicKey, envelopeStatement("acc_v", "dev_new", 1, sealed, "dev_me"), sig));
    // A new device's name sealed to this device in its key request opens here, for this device only.
    const { sealJoinProfile } = await import("../src/secure/vault.js");
    const jp = sealJoinProfile(Buffer.from(me.encPublicKey, "base64url"), "acc_v", "dev_new", "dev_me", { name: "iPhone", platform: "ios" });
    const op = (to: string) => router.dispatch("vault.openJoinProfile" as never, { sealed: jp, accountId: "acc_v", from: "dev_new", to } as never) as Promise<{ profile: unknown }>;
    assert.deepEqual((await op("dev_me")).profile, { name: "iPhone", platform: "ios" });
    assert.equal((await op("dev_other")).profile, null);
    const { deviceKeyStatement } = await import("../src/secure/vault.js");
    const { encSig } = (await router.dispatch("vault.signDeviceKey" as never, { accountId: "acc_v", deviceId: "dev_me" } as never)) as { encSig: string };
    assert.ok(verifyMessage(me.publicKey, deviceKeyStatement("acc_v", "dev_me", me.encPublicKey), encSig));
    for (const m of ["vault.openEnvelope", "vault.openJoinProfile", "vault.signEnvelope", "vault.signDeviceKey"])
      assert.throws(() => authorize({ kind: "device", deviceId: "d", sessionId: "s", scopes: ["*"] }, m), /only available/);
  } finally {
    await sup.dispose();
    await router.dispose();
  }
});
