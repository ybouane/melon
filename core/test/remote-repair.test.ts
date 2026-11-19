/**
 * A device whose key changed (its private key could not be read back, so a new one was made): every server it was
 * authorized on refuses the new key. Over SSH the link enrolls the new key by itself (`melon-service pair --new-device
 * --bind`, a pre-approved invitation — SSH proves the user administers the host); other routes keep failing.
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
import type { LinkTarget } from "../src/remote/connection.js";
import { DEFAULT_TIMINGS, EnvironmentLink, type EnvRecord, type LinkContext } from "../src/remote/link.js";
import { loadOrCreateDevice, type DeviceIdentity } from "../src/remote/device.js";
import { displayFingerprint } from "../src/secure/session.js";

let runtime: RemoteRuntime;
let router: Router;
let base: string;

async function device(name: string): Promise<DeviceIdentity> {
  return loadOrCreateDevice(await mkdtemp(join(tmpdir(), `melon-repair-${name}-`)), name);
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
  base = `ws://127.0.0.1:${s.port}`;
});
after(async () => {
  await runtime.dispose();
  await router.dispose();
});

/** A link whose SSH side is faked: the "tunnel" is the local server, `melon-service pair --new-device` runs against it. */
class FakeSshLink extends EnvironmentLink {
  pairCalls = 0;
  override async openSshTarget(): Promise<LinkTarget> {
    return { baseUrl: base };
  }
  override async remote(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    assert.equal(args[0], "pair");
    assert.ok(args.includes("--new-device"));
    this.pairCalls++;
    const bind = args[args.indexOf("--bind") + 1];
    const inv = runtime.authority.createInvitation({ ttlSec: 120, preApproved: true, scopes: ["*"] as never, boundKey: bind, label: "ssh:test", createdBy: "admin-cli" });
    const id = runtime.identity;
    return {
      code: 0,
      stdout: JSON.stringify({ environmentId: id.file.environmentId, serverId: id.serverId, edPub: id.file.publicKey, fingerprint: id.displayFingerprint, id: inv.id, secret: inv.secret.toString("base64url") }),
      stderr: "",
    };
  }
}

async function pairedRecord(old: DeviceIdentity, route: RouteConfig, withKey: boolean): Promise<EnvRecord> {
  const d = runtime.authority.preauthorize({ edPub: old.publicKey, name: old.name }, { scopes: ["*"] as never }, "test");
  return {
    environmentId: runtime.identity.file.environmentId,
    serverId: runtime.identity.serverId,
    edPub: runtime.identity.file.publicKey,
    name: "fake",
    fingerprint: displayFingerprint(runtime.identity.file.publicKey),
    deviceId: d.deviceId,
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
  const rec = await pairedRecord(await device("old"), sshRoute, false);
  const oldId = rec.deviceId;
  const link = new FakeSshLink(rec, ctxFor(await device("new")));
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
  const rec = await pairedRecord(await device("old"), sshRoute, true);
  const fresh = await device("new");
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
  const same = await device("same");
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

test("ssh: a host that now runs a DIFFERENT Melon Server is reported as an identity change, never re-pinned", async () => {
  // A second server (another identity) answers on the SSH route's address.
  const prevHome = process.env.MELON_HOME;
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-repair-other-"));
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const other = new RemoteRuntime(ctx, "x");
  const r2 = new Router(buildModules(ctx, { runtime: other, client: null }));
  other.attachRouter(r2);
  const srv = await other.listen({ host: "127.0.0.1", port: 0 });
  srv.setReady();
  process.env.MELON_HOME = prevHome;
  const dev = await device("pinned");
  const rec = await pairedRecord(dev, sshRoute, true);
  class OtherHostLink extends FakeSshLink {
    override async openSshTarget(): Promise<LinkTarget> {
      return { baseUrl: `ws://127.0.0.1:${srv.port}` };
    }
  }
  const link = new OtherHostLink(rec, ctxFor(dev));
  try {
    link.start();
    for (let i = 0; i < 100 && !rec.keyChanged; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(rec.keyChanged?.presented, other.identity.file.publicKey, "the new key is reported for the person to verify");
    assert.equal(rec.edPub, runtime.identity.file.publicKey, "the pin is unchanged");
    assert.equal(link.state, "error");
    assert.equal(link.pairCalls, 0, "no automatic re-enrollment with a different server");
  } finally {
    await link.stop();
    await other.dispose();
    await r2.dispose();
  }
});
