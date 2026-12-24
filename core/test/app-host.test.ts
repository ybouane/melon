/**
 * The desktop app serving its Spaces to other devices (remote/appHost.ts): no device on the other end of a connection can
 * give it a folder to serve, switch sharing on, let other devices in, or reach files outside a Space's folder through it.
 * Each case is tried over a real session and must be refused. A Melon Server (`desktopApp` unset) keeps behaving as the
 * person's own server. And a device a computer's Space isn't shared with doesn't connect to it at all.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { RpcError, Scope } from "@melon/rpc-protocol";
import type { Space } from "@melon/types";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext, type CoreContext } from "../src/ctx.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";
import { RemoteRuntime } from "../src/remote/runtime.js";
import { EnvironmentSupervisor } from "../src/remote/supervisor.js";
import { loadOrCreateDevice, type DeviceIdentity } from "../src/remote/device.js";
import { EnvironmentClient } from "../src/remote/connection.js";
import { updateEndpoint } from "../src/remote/endpoint.js";
import { accountAccessKey, accountAccessSeed, newKeyring, type Keyring } from "../src/secure/vault.js";

let ctx: CoreContext;
let runtime: RemoteRuntime;
let router: Router;
let base: string;
let work: string;
let outside: string;
let shared: Space;
let other: Space;
let keyring: Keyring;

const sid = () => runtime.identity.serverId;
const pin = () => ({ serverId: sid(), edPub: runtime.identity.file.publicKey });
const newDevice = async (label: string) => loadOrCreateDevice(await mkdtemp(join(tmpdir(), `melon-host-${label}-`)), label);
const resetLimits = () => {
  for (const ip of ["127.0.0.1", "::ffff:127.0.0.1", "::1"]) runtime.authority.unknownLimiter.reset(ip);
};
async function connect(dev: DeviceIdentity, account?: { epoch: number; sign(m: Buffer): string }): Promise<EnvironmentClient> {
  resetLimits();
  const c = new EnvironmentClient({ target: { baseUrl: base }, pin: pin(), device: dev, ...(account ? { account } : {}) });
  await c.connect();
  return c;
}
/** A device paired on this computer with everything: the most a remote device can be given. */
async function paired(label: string, scopes: Scope[] = ["*"] as Scope[]): Promise<EnvironmentClient> {
  const dev = await newDevice(label);
  runtime.authority.preauthorize({ edPub: dev.publicKey, name: label }, { scopes }, "local");
  return connect(dev);
}
/** One of the account's other devices ("Available on all my devices" is on for `shared`). */
async function accountDevice(): Promise<EnvironmentClient> {
  const a = accountAccessKey(keyring, sid())!;
  runtime.authority.setAccountAccess({ epoch: keyring.epoch, accessPub: a.publicKey, spaces: [shared.id] }, { kind: "local" });
  return connect(await newDevice("account"), { epoch: a.epoch, sign: (m: Buffer) => a.sign(m) });
}
const refused = async (p: Promise<unknown>, what: string): Promise<void> => {
  await assert.rejects(p, (e: RpcError) => e.code === "permission_denied", what);
};

before(async () => {
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-host-server-"));
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  ctx = createContext(config, new EventBus(), new SpaceStore(config));
  ctx.desktopApp = true;
  await ctx.store.init();
  runtime = new RemoteRuntime(ctx, "9.9.9-test");
  router = new Router(buildModules(ctx, { runtime, client: null }));
  runtime.attachRouter(router);
  const s = await runtime.listen({ host: "127.0.0.1", port: 0 });
  await router.init();
  s.setReady();
  base = `ws://127.0.0.1:${s.port}`;
  work = await mkdtemp(join(tmpdir(), "melon-host-work-"));
  outside = await mkdtemp(join(tmpdir(), "melon-host-outside-"));
  await writeFile(join(work, "in.txt"), "inside\n");
  await writeFile(join(outside, "secret.txt"), "outside\n");
  await symlink(outside, join(work, "way-out"));
  execFileSync("git", ["init", "-q"], { cwd: work });
  shared = await router.dispatch("spaces.create", { name: "Shared", folder: { path: work } });
  other = await router.dispatch("spaces.create", { name: "Private", folder: { path: outside } });
  keyring = newKeyring("acc_host", randomBytes(32));
});
after(async () => {
  await runtime.dispose();
  await router.dispose();
});

test("no remote device can give this computer a folder, change one, or share one", async () => {
  for (const c of [await paired("full"), await accountDevice()]) {
    try {
      await refused(c.call("spaces.create", { name: "x", folder: { path: "/" } }), "a new Space");
      await refused(c.call("spaces.create", { name: "x", folder: { path: outside } }), "a new Space on another folder");
      for (const patch of [{ folder: { path: "/" } }, { folder: null }, { sync: { enabled: true, accountAccess: true } }, { profileId: "p" }, { location: { kind: "device" } }, { name: "ok", folder: { path: "/" } }])
        await refused(c.call("spaces.update", { id: shared.id, patch }), `spaces.update ${JSON.stringify(patch)}`);
      await refused(c.call("spaces.importArc", {}), "importing from another app");
      assert.equal((await ctx.store.getSpace(shared.id))!.folder!.path, work, "nothing changed");
      // The look of a Space is still theirs to change.
      await c.call("spaces.update", { id: shared.id, patch: { name: "Shared, renamed" } });
    } finally {
      c.close();
    }
  }
  assert.equal((await ctx.store.listSpaces()).length, 2);
});

test("no remote device can let another in, or change how this computer is reached", async () => {
  const c = await paired("admin");
  const dev = await newDevice("friend");
  try {
    await refused(c.call("devices.preauthorize", { edPub: dev.publicKey, name: "friend", scopes: ["*"] }), "preauthorize");
    await refused(c.call("devices.setPermissions", { deviceId: "x", scopes: ["*"] }), "setPermissions");
    await refused(c.call("pairing.invite", {}), "invite");
    await refused(c.call("pairing.approve", { id: "x" }), "approve");
    await refused(c.call("remote.access", { tunnel: true }), "tunnel on");
    await refused(c.call("remote.access", { direct: true }), "direct on");
    await refused(c.call("remote.discovery", { cloud: null }), "discovery");
    await refused(c.call("cloud.sessionMaterial", {}), "the cloud session");
    await refused(c.call("local.listDir", { path: "/" }), "the folder browser");
    await c.call("remote.access", {}); // reading it is fine
    assert.ok(!runtime.authority.list().some((d) => d.publicKey === dev.publicKey));
  } finally {
    c.close();
  }
});

test("without a terminal, files stay in the Space's folder; git and attachments do for everyone", async () => {
  for (const c of [await paired("reader", ["spaces", "fs", "git", "agents", "search"] as Scope[])]) {
    const spaceId = shared.id;
    try {
      assert.equal((await c.call<{ content: string }>("fs.read", { spaceId, path: "in.txt" })).content, "inside\n");
      const out = join(outside, "secret.txt");
      for (const path of [out, "../" + out.split("/").slice(-2).join("/"), "way-out/secret.txt", "~", "~/.zshrc"])
        await refused(c.call("fs.read", { spaceId, path }), `fs.read ${path}`);
      await refused(c.call("fs.tree", { spaceId, dir: "/" }), "fs.tree /");
      await refused(c.call("fs.write", { spaceId, path: join(outside, "new"), content: "x" }), "fs.write");
      await refused(c.call("fs.copy", { spaceId, from: out, to: "copied" }), "fs.copy in");
      await refused(c.call("fs.copy", { spaceId, from: "in.txt", to: join(outside, "copied") }), "fs.copy out");
      await refused(c.call("fs.archiveStart", { spaceId, paths: ["in.txt", out] }), "fs.archiveStart");
      await refused(c.call("git.status", { spaceId, repo: outside }), "another repository");
      await refused(c.call("search.find", { spaceId, dir: outside, query: "secret", id: "s" }), "searching elsewhere");
      await refused(c.call("agents.start", { spaceId, model: "mock", request: { prompt: "hi", contextFiles: [out] } }), "context files");
      await refused(c.call("agents.dispatch", { threadId: "t", spaceId, text: "hi", attachments: [{ kind: "file", path: out }] }), "attachments");
      await refused(c.call("agents.searchSessions", { spaceId, scope: "all" }), "every session on this computer");
      await refused(c.call("agents.importSession", { spaceId, scope: "all", provider: "claude", sessionId: "s" }), "any session");
      await refused(c.call("agents.importSession", { spaceId, moveHere: true, provider: "claude", sessionId: "s" }), "pull a conversation");
    } finally {
      c.close();
    }
  }
  assert.equal(await readFile(join(outside, "secret.txt"), "utf8"), "outside\n");
  // And the account device never reaches the Space that isn't shared.
  const c = await accountDevice();
  try {
    await refused(c.call("fs.read", { spaceId: other.id, path: "secret.txt" }), "the private Space");
  } finally {
    c.close();
  }
});

test("a device with a terminal browses files like this computer does, and nothing else leaves the folder", async () => {
  for (const c of [await paired("full"), await accountDevice()]) {
    const spaceId = shared.id;
    try {
      assert.equal((await c.call<{ content: string }>("fs.read", { spaceId, path: join(outside, "secret.txt") })).content, "outside\n");
      const listed = await c.call<{ name: string }[]>("fs.tree", { spaceId, dir: outside });
      assert.deepEqual(listed.map((e) => e.name), ["secret.txt"]);
      await refused(c.call("git.status", { spaceId, repo: outside }), "another repository");
      await refused(c.call("pty.create", { spaceId, cwd: outside, cols: 80, rows: 24 }), "a terminal elsewhere");
      await refused(c.call("agents.start", { spaceId, model: "mock", request: { prompt: "hi", contextFiles: [join(outside, "secret.txt")] } }), "context files");
    } finally {
      c.close();
    }
  }
});

test("a Melon Server is the person's own: folders are chosen from their computers", async () => {
  ctx.desktopApp = false;
  try {
    const c = await paired("owner-of-server");
    try {
      const made = await c.call<Space>("spaces.create", { name: "On the server", folder: { path: outside } });
      await c.call("spaces.update", { id: made.id, patch: { folder: { path: work } } });
      assert.equal((await c.call<{ content: string }>("fs.read", { spaceId: shared.id, path: join(outside, "secret.txt") })).content, "outside\n");
      await c.call("spaces.delete", { id: made.id });
    } finally {
      c.close();
    }
  } finally {
    ctx.desktopApp = true;
  }
});

test("a computer's Space that isn't shared here: no connection, said plainly, and sharing it takes effect at once", async () => {
  const seen = () => runtime.authority.list().map((d) => d.publicKey);
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-host-client-"));
  await mkdir(process.env.MELON_HOME, { recursive: true });
  const config = loadConfig();
  const ctx2 = createContext(config, new EventBus(), new SpaceStore(config));
  ctx2.desktopApp = true;
  await ctx2.store.init();
  const sup = new EnvironmentSupervisor(ctx2, { watchNetwork: false });
  const client = new Router(buildModules(ctx2, { runtime: null, client: sup }));
  client.interceptor = sup;
  await client.init();
  try {
    const folder = { path: work, environmentId: sid(), remoteSpaceId: shared.id };
    const location = { kind: "device", deviceId: "dev_studio", serverId: sid(), serverName: "Studio PC", folderPath: work, v: 1, setBy: "dev_studio", setAt: 1 };
    const sync = { enabled: true, origin: "remote", accountAccess: false };
    const copy = (await client.dispatch("spaces.create", { name: "Copy", folder, sync } as never)) as Space;
    await client.dispatch("spaces.update", { id: copy.id, patch: { location } } as never);
    const before = seen().length;
    const status = async () => ((await client.dispatch("remote.spaceStatus", {} as never)) as { spaceId: string; state: string; stopped?: boolean; failure?: string; detail?: string }[]).find((s) => s.spaceId === copy.id)!;
    const s = await status();
    assert.deepEqual([s.state, s.stopped, s.failure], ["offline", true, "not-shared"]);
    assert.equal(s.detail, "This Space runs on Studio PC and isn't shared with this computer. To open it here, turn on “Available on all my devices” in its Space settings on Studio PC.");
    await assert.rejects(client.dispatch("fs.read", { spaceId: copy.id, path: "in.txt" } as never), /isn't shared with this computer/);
    await client.dispatch("remote.connectSpace", { spaceId: copy.id } as never);
    assert.equal(seen().length, before, "nothing was dialed");

    // Shared on the computer that has the folder: this device connects without a restart.
    updateEndpoint(ctx.config.home, [{ kind: "direct", url: base }]);
    const lease = runtime.publisher.current();
    const cloud = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      const body = path === "/v1/servers" ? { servers: [{ serverId: sid(), name: "x", edPub: runtime.identity.file.publicKey, lease }] }
        : path === `/v1/servers/${sid()}/endpoint` ? { lease, edPub: runtime.identity.file.publicKey } : null;
      res.writeHead(body ? 200 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify(body ?? { error: { message: "no" } }));
    });
    await new Promise<void>((r) => cloud.listen(0, "127.0.0.1", () => r()));
    try {
      const a = accountAccessKey(keyring, sid())!;
      runtime.authority.setAccountAccess({ epoch: keyring.epoch, accessPub: a.publicKey, spaces: [shared.id] }, { kind: "local" });
      const seed = accountAccessSeed(Buffer.from(keyring.keys[String(keyring.epoch)]!, "base64url"), sid()).toString("base64url");
      resetLimits();
      await client.dispatch("remote.cloudSession", {
        url: `http://127.0.0.1:${(cloud.address() as { port: number }).port}`, accessToken: "t", version: "9.9.9-test", buildKey: "k".repeat(40),
        publishLocal: false, accountAccess: { epoch: keyring.epoch, keys: { [sid()]: seed } },
      } as never);
      await client.dispatch("spaces.update", { id: copy.id, patch: { sync: { ...sync, accountAccess: true } } } as never);
      assert.equal(((await client.dispatch("fs.read", { spaceId: copy.id, path: "in.txt" } as never)) as { content: string }).content, "inside\n");
      assert.equal((await status()).state, "connected");

      // And switched off again: said at once, the server narrowed, the connection dropped.
      await client.dispatch("spaces.update", { id: copy.id, patch: { sync } } as never);
      assert.equal((await status()).failure, "not-shared");
      await assert.rejects(client.dispatch("fs.read", { spaceId: copy.id, path: "in.txt" } as never), /isn't shared/);
      for (let i = 0; i < 200 && (runtime.authority.accountAccess()?.spaces.includes(shared.id) || sup.list().some((e) => e.state === "connected")); i++)
        await new Promise((r) => setTimeout(r, 25));
      assert.ok(!runtime.authority.accountAccess()?.spaces.includes(shared.id), "this device narrows the server's account access");
      assert.ok(!sup.list().some((e) => e.state === "connected"));
    } finally {
      cloud.close();
    }

    // A record naming this computer's own server never has it serve itself a folder of the record's choosing.
    sup.attachLocalServer({ serverId: "ms2_" + "z".repeat(32), authority: runtime.authority });
    const own = (await client.dispatch("spaces.create", { name: "Self", folder: { path: outside, environmentId: "ms2_" + "z".repeat(32) } } as never)) as Space;
    await assert.rejects(client.dispatch("fs.read", { spaceId: own.id, path: "secret.txt" } as never), /this computer's own server/);
    sup.attachLocalServer(null);
  } finally {
    await sup.dispose();
    await client.dispose();
  }
});
