/**
 * A Mac whose device key changed (its private key could not be read back, so a new one was made) still holds the old
 * device id for each SSH environment: the host refuses every session with "bad signature" while the tunnel is up.
 * Over SSH the link pairs again by itself; other routes keep failing (no SSH to prove authority).
 */
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { RouteConfig } from "@melon/rpc-protocol";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";
import { RemoteRuntime } from "../src/remote/runtime.js";
import { pairDevice, type LinkTarget } from "../src/remote/connection.js";
import { generateEd25519, signMessage } from "../src/remote/crypto.js";
import { DEFAULT_TIMINGS, EnvironmentLink, type EnvRecord, type LinkContext } from "../src/remote/link.js";
import type { DeviceIdentity } from "../src/remote/device.js";

let runtime: RemoteRuntime;
let router: Router;
let base: string;

function device(name: string): DeviceIdentity {
  const k = generateEd25519();
  return { name, publicKey: k.publicKey, sign: (m) => signMessage(k.privateKeyPem, m) };
}

before(async () => {
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-repair-env-"));
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  runtime = new RemoteRuntime(ctx, "9.9.9-test");
  router = new Router(buildModules(ctx, { runtime, client: null }));
  runtime.attachRouter(router);
  const s = await runtime.listen({ host: "127.0.0.1", port: 0 });
  await router.init();
  s.setReady();
  base = `http://127.0.0.1:${s.port}`;
});
after(async () => {
  await runtime.dispose();
  await router.dispose();
});

/** A link whose SSH side is faked: the "tunnel" is the local environment, `melon-core pair` mints a token directly. */
class FakeSshLink extends EnvironmentLink {
  pairCalls = 0;
  override async openSshTarget(): Promise<LinkTarget> {
    return { baseUrl: base };
  }
  override async remote(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    assert.equal(args[0], "pair");
    this.pairCalls++;
    const bind = args[args.indexOf("--bind") + 1];
    const { token } = runtime.auth.createPairingToken({ ttlSec: 120, bindDevicePublicKey: bind, label: "ssh:test" });
    const id = runtime.identity.file.environmentId;
    return {
      code: 0,
      stdout: JSON.stringify({ environmentId: id, fingerprint: runtime.identity.fingerprint, token }),
      stderr: "",
    };
  }
}

async function pairedRecord(old: DeviceIdentity, route: RouteConfig, withKey: boolean): Promise<EnvRecord> {
  const pin = { environmentId: runtime.identity.file.environmentId, fingerprint: runtime.identity.fingerprint };
  const p = await pairDevice({ baseUrl: base }, pin, runtime.auth.createPairingToken({}).token, old);
  return {
    environmentId: pin.environmentId,
    name: "fake",
    fingerprint: pin.fingerprint,
    deviceId: p.deviceId,
    ...(withKey ? { devicePublicKey: old.publicKey } : {}),
    routes: [route],
    sshHost: route.sshHost,
    createdAt: Date.now(),
  };
}

function ctxFor(dev: DeviceIdentity): LinkContext {
  return {
    device: dev,
    artifactDirs: [],
    sshOptions: () => ({}),
    timings: { ...DEFAULT_TIMINGS, backoffBaseMs: 50, backoffMaxMs: 200 },
    net: null,
  } as LinkContext;
}

const sshRoute: RouteConfig = { id: "ssh", kind: "ssh", priority: 30, enabled: true, sshHost: "fakehost" };

test("ssh: an old record (no stored key) is refused once, pairs again over SSH, then RPC works", async () => {
  const rec = await pairedRecord(device("old"), sshRoute, false);
  const oldId = rec.deviceId;
  const link = new FakeSshLink(rec, ctxFor(device("new")));
  try {
    const client = await link.ready(10_000);
    const info = await client.call<{ home: string }>("remote.info", {});
    assert.ok(info.home);
    assert.equal(link.pairCalls, 1);
    assert.notEqual(rec.deviceId, oldId, "the record now holds the new device id");
    assert.ok(rec.devicePublicKey, "and remembers the key it was paired with");
  } finally {
    await link.stop();
  }
});

test("ssh: a record whose stored key differs pairs again before trying (no refused attempt)", async () => {
  const rec = await pairedRecord(device("old"), sshRoute, true);
  const fresh = device("new");
  const link = new FakeSshLink(rec, ctxFor(fresh));
  try {
    await link.ready(10_000);
    assert.equal(link.pairCalls, 1);
    assert.equal(rec.devicePublicKey, fresh.publicKey);
  } finally {
    await link.stop();
  }
});

test("ssh: a working pairing never re-pairs", async () => {
  const same = device("same");
  const rec = await pairedRecord(same, sshRoute, false);
  const link = new FakeSshLink(rec, ctxFor(same));
  try {
    await link.ready(10_000);
    assert.equal(link.pairCalls, 0);
    assert.equal(rec.devicePublicKey, same.publicKey, "a successful session records the key");
  } finally {
    await link.stop();
  }
});
