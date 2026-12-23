/**
 * Melon Mobile: Space-restricted devices. A device paired through `remote.grantSpaceAccess` only sees and touches
 * the Spaces on its device row: RPCs, listings, paths, events, replay and PTY streams are all confined; revoking a
 * Space closes its sockets at once; unrestricted pairings behave exactly as before. Also Space.sync persistence and
 * the stable TLS certificate.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { RpcError, type Scope } from "@melon/rpc-protocol";
import type { AgentRun, Space } from "@melon/types";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext, type CoreContext } from "../src/ctx.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";
import { RemoteRuntime } from "../src/remote/runtime.js";
import { loadOrCreateDevice, type DeviceIdentity } from "../src/remote/device.js";
import { EnvironmentClient } from "../src/remote/connection.js";
import { authorize } from "../src/remote/authz.js";
import { DEFAULT_DEVICE_SCOPES } from "../src/remote/authority.js";
import { classifyUrl } from "../src/remote/routes.js";

let home: string;
let ctx: CoreContext;
let runtime: RemoteRuntime;
let router: Router;
let base: string;
let A: Space;
let B: Space;
let outside: string;

const pin = () => ({ serverId: runtime.identity.serverId, edPub: runtime.identity.file.publicKey });
const resetLimits = () => {
  for (const ip of ["127.0.0.1", "::ffff:127.0.0.1", "::1"]) runtime.authority.unknownLimiter.reset(ip);
};
const rowOf = (id: string) => runtime.authority.list().find((d) => d.deviceId === id)!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 4000, what = "condition"): Promise<void> => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
};
const denied = (e: unknown) => (e as RpcError).code === "permission_denied";

const fakeRun = (id: string, space: Space): AgentRun =>
  ({
    id,
    spaceId: space.id,
    adapter: "mock",
    model: "mock",
    cwd: space.folder!.path,
    state: "idle",
    title: id,
    startedAt: Date.now(),
    transcriptPath: join(home, `${id}.jsonl`),
  }) as unknown as AgentRun;

/** A phone authorized for one Space (what approving a Melon Mobile access request does on the server). */
async function grantDevice(spaceId: string, label: string, scopes: readonly Scope[] = DEFAULT_DEVICE_SCOPES): Promise<{ dev: DeviceIdentity; deviceId: string }> {
  const dev = loadOrCreateDevice(await mkdtemp(join(tmpdir(), `melon-grant-${label}-`)), label);
  const info = runtime.authority.preauthorize({ edPub: dev.publicKey, clientId: dev.id, encKey: dev.encPublicKey, name: label }, { scopes: [...scopes], spaces: [spaceId] }, "test");
  return { dev, deviceId: info.deviceId };
}

async function client(dev: DeviceIdentity, deviceId: string, extra: Partial<ConstructorParameters<typeof EnvironmentClient>[0]> = {}) {
  resetLimits();
  void deviceId;
  const c = new EnvironmentClient({ target: { baseUrl: base }, pin: pin(), device: dev, ...extra });
  const events: { event: string; payload: any }[] = [];
  const streams: string[] = [];
  c.on("event", (event, payload) => events.push({ event, payload }));
  c.on("stream", (f) => streams.push(f.streamId));
  await c.connect();
  return { c, events, streams };
}

before(async () => {
  home = await mkdtemp(join(tmpdir(), "melon-grants-"));
  process.env.MELON_HOME = home;
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  runtime = new RemoteRuntime(ctx, "9.9.9-test");
  router = new Router(buildModules(ctx, { runtime, client: null }));
  runtime.attachRouter(router);
  const s = await runtime.listen({ host: "127.0.0.1", port: 0 });
  await router.init();
  s.setReady();
  base = `ws://127.0.0.1:${s.port}`;

  const repoA = await mkdtemp(join(tmpdir(), "melon-grants-a-"));
  const repoB = await mkdtemp(join(tmpdir(), "melon-grants-b-"));
  outside = await mkdtemp(join(tmpdir(), "melon-grants-out-"));
  await writeFile(join(repoA, "a.txt"), "in A\n");
  await writeFile(join(repoB, "b.txt"), "in B\n");
  await writeFile(join(outside, "secret.txt"), "outside\n");
  await symlink(outside, join(repoA, "escape"));
  execFileSync("git", ["init", "-q"], { cwd: repoA });
  A = await router.dispatch("spaces.create", { name: "A", folder: { path: repoA } });
  B = await router.dispatch("spaces.create", { name: "B", folder: { path: repoB } });
});
after(async () => {
  await runtime.dispose();
  await router.dispose();
});

test("a Space grant: device row restricted to the Space, never holding admin/secrets/ports/devices", async () => {
  const { deviceId } = await grantDevice(A.id, "phone1");
  const d = rowOf(deviceId);
  assert.deepEqual(d.spaces, [A.id]);
  for (const s of ["admin", "secrets", "ports", "devices", "*"] as Scope[]) assert.ok(!d.scopes.includes(s), s);
  assert.ok(d.scopes.includes("pty") && d.scopes.includes("fs"));
  // Even asked to, the authority never gives a restricted device environment-wide powers.
  const other = loadOrCreateDevice(await mkdtemp(join(tmpdir(), "melon-grant-x-")), "x");
  const r = runtime.authority.preauthorize({ edPub: other.publicKey, name: "x" }, { scopes: ["*", "admin", "fs"] as Scope[], spaces: [A.id] }, "test");
  assert.deepEqual(r.scopes, ["fs"]);
});

test("restricted RPCs: listings filtered, other Spaces / Space-less / admin methods denied, paths confined", async () => {
  const { dev, deviceId } = await grantDevice(A.id, "phone2");
  const { c } = await client(dev, deviceId);
  try {
    const list = await c.call<Space[]>("spaces.list", {});
    assert.deepEqual(
      list.map((s) => s.id),
      [A.id],
    );
    assert.equal((await c.call<Space>("spaces.get", { id: A.id })).name, "A");
    await assert.rejects(c.call("spaces.get", { id: B.id }), denied);
    await assert.rejects(c.call("spaces.update", { id: B.id, patch: { name: "x" } }), denied);
    await assert.rejects(c.call("spaces.update", { id: A.id, patch: { folder: { path: "/" } } }), denied);
    assert.equal((await c.call<Space>("spaces.update", { id: A.id, patch: { icon: "📱" } })).icon, "📱");

    assert.equal((await c.call<{ content: string }>("fs.read", { spaceId: A.id, path: "a.txt" })).content, "in A\n");
    await assert.rejects(c.call("fs.read", { spaceId: B.id, path: "b.txt" }), denied);
    await assert.rejects(c.call("fs.tree", { spaceId: B.id, dir: "." }), denied);
    // It can open a terminal in A (a shell goes anywhere), so its files and editor reach outside A's folder too.
    assert.equal((await c.call<{ content: string }>("fs.read", { spaceId: A.id, path: join(B.folder!.path, "b.txt") })).content, "in B\n");
    assert.equal((await c.call<{ content: string }>("fs.read", { spaceId: A.id, path: "escape/secret.txt" })).content, "outside\n");

    assert.ok(await c.call("git.status", { spaceId: A.id }));
    await assert.rejects(c.call("git.status", { spaceId: B.id }), denied);
    await assert.rejects(c.call("git.worktreeAdd", { spaceId: A.id, branch: "x" }), denied);
    await assert.rejects(c.call("search.files", { spaceId: B.id, query: "b" }), denied);
    await assert.rejects(c.call("pty.create", { spaceId: B.id, cols: 80, rows: 24 }), denied);
    await assert.rejects(c.call("agents.start", { spaceId: B.id, model: "mock", request: { cwd: "", prompt: "x" } }), denied);

    for (const m of ["activity.snapshot", "profiles.list", "secrets.list", "remote.devices", "remote.pairingCreate", "ssh.hosts"])
      await assert.rejects(c.call(m, {}), denied, m);
    await assert.rejects(c.call("spaces.create", { name: "new" }), denied);
    await assert.rejects(c.call("spaces.delete", { id: A.id }), denied);
    await assert.rejects(c.call("agents.platforms", {}), denied, "Space-less provider probe");
    await assert.rejects(
      c.call("remote.grantSpaceAccess", { spaceId: B.id, devicePublicKey: dev.publicKey, deviceName: "me" }),
      denied,
    );
    await assert.rejects(c.call("remote.revokeSpaceAccess", { spaceId: A.id }), denied);
    const info = await c.call<{ serverId: string; fingerprint: string }>("remote.info", {});
    assert.equal(info.serverId, runtime.identity.serverId);
    assert.equal(info.fingerprint, runtime.identity.displayFingerprint);
    assert.ok(Array.isArray(await c.call("agents.models", {})));
    await assert.rejects(c.call("devices.list", {}), denied);
    await assert.rejects(c.call("pairing.invite", {}), denied);
  } finally {
    c.close();
  }
});

test("a Space grant without a terminal: its files stay inside the Space folder", async () => {
  const { dev, deviceId } = await grantDevice(A.id, "viewer", ["spaces", "fs", "git"] as Scope[]);
  const { c } = await client(dev, deviceId);
  try {
    assert.equal((await c.call<{ content: string }>("fs.read", { spaceId: A.id, path: "a.txt" })).content, "in A\n");
    await assert.rejects(c.call("fs.read", { spaceId: A.id, path: "../" + B.folder!.path + "/b.txt" }), denied);
    await assert.rejects(c.call("fs.read", { spaceId: A.id, path: join(B.folder!.path, "b.txt") }), denied);
    await assert.rejects(c.call("fs.read", { spaceId: A.id, path: "escape/secret.txt" }), denied, "symlink escape");
    await assert.rejects(c.call("fs.write", { spaceId: A.id, path: "escape/new.txt", content: "x" }), denied);
    await assert.rejects(c.call("fs.rename", { spaceId: A.id, from: "a.txt", to: "../moved.txt" }), denied);
    await assert.rejects(c.call("git.stage", { spaceId: A.id, paths: ["../x"] }), denied);
  } finally {
    c.close();
  }
});

test("resource resolution: pty id and agent runId map to their Space", async () => {
  const { dev, deviceId } = await grantDevice(A.id, "phone3");
  const { c } = await client(dev, deviceId);
  ctx.runtime.ptySpaces.set("pty-a", A.id);
  ctx.runtime.ptySpaces.set("pty-b", B.id);
  ctx.runtime.agentRuns.set("run-a", fakeRun("run-a", A));
  ctx.runtime.agentRuns.set("run-b", fakeRun("run-b", B));
  try {
    await assert.rejects(c.call("pty.attach", { id: "pty-b" }), denied);
    await assert.rejects(c.call("pty.kill", { id: "pty-b" }), denied);
    // A terminal this server doesn't know is simply not found (it exited, or the server restarted).
    await assert.rejects(c.call("pty.resize", { id: "unknown", cols: 1, rows: 1 }), (e: RpcError) => e.code === "not_found");
    // Allowed Space: authz passes; the handler then says the terminal isn't live.
    await assert.rejects(c.call("pty.attach", { id: "pty-a" }), (e: RpcError) => e.code === "not_found");

    await assert.rejects(c.call("agents.history", { runId: "run-b" }), denied);
    await assert.rejects(c.call("agents.interrupt", { runId: "run-b" }), denied);
    await assert.rejects(c.call("agents.events", { runId: "nope" }), denied);
    assert.deepEqual(await c.call("agents.history", { runId: "run-a" }), []);
    const runs = await c.call<AgentRun[]>("agents.list", {});
    assert.ok(runs.some((r) => r.id === "run-a") && !runs.some((r) => r.id === "run-b"));
    await assert.rejects(c.call("agents.list", { spaceId: B.id }), denied);
    await assert.rejects(
      c.call("agents.start", {
        spaceId: A.id,
        model: "mock",
        request: { cwd: "", prompt: "x", extra: { forkFromRunId: "run-b" } },
      }),
      denied,
      "fork from another Space's run",
    );
  } finally {
    c.close();
    ctx.runtime.agentRuns.delete("run-a");
    ctx.runtime.agentRuns.delete("run-b");
  }
});

test("events, replay and PTY streams reach a restricted socket only for its Spaces; unrestricted unchanged", async () => {
  const g = await grantDevice(A.id, "phone4");
  const r = await client(g.dev, g.deviceId);
  resetLimits();
  const fullDev = loadOrCreateDevice(await mkdtemp(join(tmpdir(), "melon-grant-full-")), "laptop");
  const fp = runtime.authority.preauthorize({ edPub: fullDev.publicKey, name: "full" }, { scopes: [...DEFAULT_DEVICE_SCOPES] }, "test");
  assert.equal(rowOf(fp.deviceId).spaces, undefined);
  const u = await client(fullDev, fp.deviceId);
  ctx.runtime.ptySpaces.set("pty-a2", A.id);
  ctx.runtime.ptySpaces.set("pty-b2", B.id);
  ctx.runtime.agentRuns.set("run-a2", fakeRun("run-a2", A));
  ctx.runtime.agentRuns.set("run-b2", fakeRun("run-b2", B));
  try {
    const emitAll = () => {
      ctx.bus.emit("fs.changed", { spaceId: B.id, event: { kind: "change", path: "b.txt" } as never });
      ctx.bus.emit("fs.changed", { spaceId: A.id, event: { kind: "change", path: "a.txt" } as never });
      ctx.bus.emit("agent.event", { runId: "run-b2", event: { t: "delta", text: "B" } as never });
      ctx.bus.emit("agent.event", { runId: "run-a2", event: { t: "delta", text: "A" } as never });
      ctx.bus.emit("agent.updated", { run: fakeRun("run-b2", B) });
      ctx.bus.emit("activity.updated", { snapshot: {} as never });
      ctx.bus.emit("notify", { level: "info", title: "B news", spaceId: B.id });
      ctx.bus.emit("space.updated", { space: B });
    };
    emitAll();
    ctx.streamOut({ t: "stream.data", streamId: "pty-b2", data: "B output" });
    ctx.streamOut({ t: "stream.data", streamId: "pty-a2", data: "A output" });
    await until(() => u.streams.length >= 2 && u.events.length >= 8, 3000, "unrestricted delivery");
    await sleep(100);
    assert.deepEqual(r.streams, ["pty-a2"], "restricted socket sees only its Space's terminal");
    assert.deepEqual(u.streams, ["pty-b2", "pty-a2"], "unrestricted sees every terminal (as before)");
    const seen = r.events.map((e) => `${e.event}:${e.payload.spaceId ?? e.payload.runId ?? ""}`);
    assert.deepEqual(seen, [`fs.changed:${A.id}`, "agent.event:run-a2"]);
    assert.ok(u.events.some((e) => e.event === "activity.updated"));
    assert.ok(u.events.some((e) => e.event === "agent.event" && e.payload.runId === "run-b2"));

    // Client → terminal bytes for another Space's terminal are dropped.
    const routed: string[] = [];
    const orig = router.routeStreamData.bind(router);
    router.routeStreamData = (id, d) => {
      routed.push(id);
      orig(id, d);
    };
    r.c.sendStream({ t: "stream.data", streamId: "pty-b2", data: "rm -rf ~\n" });
    r.c.sendStream({ t: "stream.data", streamId: "pty-a2", data: "ls\n" });
    await until(() => routed.length >= 1);
    await sleep(80);
    router.routeStreamData = orig;
    assert.deepEqual(routed, ["pty-a2"]);

    // Replay after a reconnect is filtered the same way.
    const last = r.c.lastSeq;
    const epoch = r.c.epoch;
    r.c.close();
    emitAll();
    const r2 = await client(g.dev, g.deviceId, { resumeFromSeq: last, epoch });
    await sleep(150);
    const replay = r2.events.map((e) => `${e.event}:${e.payload.spaceId ?? e.payload.runId ?? ""}`);
    assert.deepEqual(replay, [`fs.changed:${A.id}`, "agent.event:run-a2"]);
    r2.c.close();
  } finally {
    r.c.close();
    u.c.close();
    ctx.runtime.agentRuns.delete("run-a2");
    ctx.runtime.agentRuns.delete("run-b2");
  }
});

test("granting a known key adds the Space; revoke closes sessions now, an empty list revokes the device", async () => {
  const g = await grantDevice(A.id, "phone5");
  const again = runtime.authority.preauthorize({ edPub: g.dev.publicKey, name: "phone5" }, { scopes: [...DEFAULT_DEVICE_SCOPES], spaces: [B.id] }, "test");
  assert.equal(again.deviceId, g.deviceId);
  assert.deepEqual(rowOf(g.deviceId).spaces, [A.id, B.id]);
  const { c, streams } = await client(g.dev, g.deviceId);
  assert.equal((await c.call<Space[]>("spaces.list", {})).length, 2);

  // Revoking B: the live session closes immediately; a fresh one only sees A.
  const closed = new Promise<string>((res) => c.on("close", res));
  const rv = (await router.dispatch("remote.revokeSpaceAccess", { spaceId: B.id, deviceIds: [g.deviceId] })) as { revoked: string[] };
  assert.deepEqual(rv.revoked, [g.deviceId]);
  await closed;
  ctx.streamOut({ t: "stream.data", streamId: "pty-b2", data: "late" });
  assert.equal(streams.length, 0);
  const again2 = await client(g.dev, g.deviceId);
  assert.deepEqual((await again2.c.call<Space[]>("spaces.list", {})).map((s) => s.id), [A.id]);
  await assert.rejects(again2.c.call("fs.read", { spaceId: B.id, path: "b.txt" }), denied);

  // Revoking the last Space revokes the device entirely.
  const closed2 = new Promise<string>((res) => again2.c.on("close", res));
  const rv2 = (await router.dispatch("remote.revokeSpaceAccess", { spaceId: A.id })) as { revoked: string[] };
  assert.ok(rv2.revoked.includes(g.deviceId));
  await closed2;
  assert.ok(rowOf(g.deviceId).revokedAt);
  resetLimits();
  await assert.rejects(client(g.dev, g.deviceId), (e: RpcError) => e.code === "unauthenticated");
});

test("unrestricted devices: untouched by Space revocation, never narrowed by a later Space grant", async () => {
  const dev = loadOrCreateDevice(await mkdtemp(join(tmpdir(), "melon-grant-un-")), "desk");
  const p = runtime.authority.preauthorize({ edPub: dev.publicKey, name: "desk" }, { scopes: [...DEFAULT_DEVICE_SCOPES] }, "test");
  const before = rowOf(p.deviceId);
  await router.dispatch("remote.revokeSpaceAccess", { spaceId: A.id });
  runtime.authority.preauthorize({ edPub: dev.publicKey, name: "desk" }, { scopes: ["fs"] as Scope[], spaces: [A.id] }, "test");
  const after = rowOf(p.deviceId);
  assert.equal(after.spaces, undefined);
  assert.deepEqual(after.scopes, before.scopes);
  assert.ok(!after.revokedAt);
  const { c } = await client(dev, p.deviceId);
  assert.ok((await c.call<Space[]>("spaces.list", {})).length >= 2);
  assert.ok(await c.call("fs.read", { spaceId: B.id, path: "b.txt" }));
  c.close();
});

test("route kinds: Quick Tunnel host names, direct addresses, loopback", () => {
  assert.equal(classifyUrl("wss://some-words-here.trycloudflare.com"), "tunnel");
  assert.equal(classifyUrl("ws://192.168.1.10:43118"), "direct");
  assert.equal(classifyUrl("ws://100.101.1.2:43118"), "direct");
  assert.equal(classifyUrl("ws://127.0.0.1:5000"), "local");
});

test("authz: the cloud-session method is refused to every device; restricted devices never reach secrets", () => {
  assert.throws(() => authorize({ kind: "device", deviceId: "d", sessionId: "s", scopes: ["*"] }, "remote.cloudSession"), /only available/);
  authorize({ kind: "local", tool: null }, "remote.cloudSession");
  assert.throws(() => authorize({ kind: "device", deviceId: "d", sessionId: "s", scopes: ["*"], spaces: ["x"] }, "secrets.get"), /Space-restricted/);
  assert.throws(() => authorize({ kind: "device", deviceId: "d", sessionId: "s", scopes: ["fs", "pty"] }, "devices.revoke"), /scope 'devices'/);
});

test("Space.sync: accepted on create, patchable, preserved on other updates, persisted, clearable", async () => {
  const sync = { enabled: true, ownerDeviceId: "dev_1", enabledAt: 123, origin: "local" as const };
  const s = await router.dispatch("spaces.create", { name: "Synced", sync });
  assert.deepEqual(s.sync, sync);
  const renamed = await router.dispatch("spaces.update", { id: s.id, patch: { name: "Synced 2" } });
  assert.deepEqual(renamed.sync, sync);
  const detached = await router.dispatch("spaces.update", {
    id: s.id,
    patch: { sync: { ...sync, enabled: false, detachedAt: 456 } },
  });
  assert.equal(detached.sync?.detachedAt, 456);
  const onDisk = JSON.parse(await readFile(join(ctx.config.spacesDir, s.id, "space.json"), "utf8"));
  assert.deepEqual(onDisk.sync, { ...sync, enabled: false, detachedAt: 456 });
  const fresh = await new SpaceStore(ctx.config).getSpace(s.id);
  assert.equal(fresh?.sync?.enabled, false);
  const cleared = await router.dispatch("spaces.update", { id: s.id, patch: { sync: null } as never });
  assert.equal(cleared.sync, undefined);
  assert.equal((await ctx.store.getSpace(s.id))?.sync, undefined);
  const plain = await router.dispatch("spaces.create", { name: "Local" });
  assert.equal(plain.sync, undefined);
});

test("live thread events reach a restricted device subscribed to a conversation in its Space", async () => {
  const g = await grantDevice(A.id, "laptop-live");
  const r = await client(g.dev, g.deviceId);
  resetLimits();
  ctx.runtime.agentRuns.set("thr-a3", fakeRun("thr-a3", A));
  ctx.runtime.agentRuns.set("thr-b3", fakeRun("thr-b3", B));
  try {
    for (const t of ["thr-a3", "thr-b3"]) await r.c.call("agents.subscribe", { threadId: t }).catch(() => undefined);
    ctx.bus.emit("agent.thread", { threadId: "thr-b3", seq: 1, event: { type: "turn.upserted", turn: { status: "completed" } } } as never);
    ctx.bus.emit("agent.thread", { threadId: "thr-a3", seq: 1, event: { type: "turn.upserted", turn: { status: "completed" } } } as never);
    ctx.bus.emit("agent.live", { threadId: "thr-a3", chunk: { itemId: "i1", text: "hi" } } as never);
    await until(() => r.events.filter((e) => e.event.startsWith("agent.")).length >= 2, 3000, "live thread events");
    await sleep(80);
    assert.deepEqual(r.events.filter((e) => e.event.startsWith("agent.")).map((e) => `${e.event}:${e.payload.threadId}`), ["agent.thread:thr-a3", "agent.live:thr-a3"]);
  } finally {
    r.c.close();
    ctx.runtime.agentRuns.delete("thr-a3");
    ctx.runtime.agentRuns.delete("thr-b3");
  }
});

test("a call that names a second Space, or another Space's thread, is refused", async () => {
  ctx.runtime.agentRuns.set("run-a", fakeRun("run-a", A));
  ctx.runtime.agentRuns.set("run-b", fakeRun("run-b", B));
  const { dev, deviceId } = await grantDevice(A.id, "two-spaces");
  const { c } = await client(dev, deviceId);
  try {
    await assert.rejects(c.call("agents.thread", { threadId: "run-a", runId: "run-b" }), denied);
    await assert.rejects(c.call("agents.start", { spaceId: A.id, request: { spaceId: B.id, prompt: "x" } }), denied);
    await c.call("fs.tree", { spaceId: A.id, dir: "." });
  } finally {
    c.close();
  }
});

test("Space ids are plain names: a path never leaves the Spaces folder", async () => {
  await writeFile(join(home, "space.json"), JSON.stringify({ id: "x", name: "not a Space", createdAt: 1 }));
  for (const id of ["..", "../..", "", ".", "a/b", `${A.id}/../..`]) {
    await assert.rejects(ctx.store.deleteSpace(id as Space["id"]), (e) => (e as RpcError).code === "invalid_params", id);
    assert.equal(await ctx.store.getSpace(id as Space["id"]).catch(() => null), null);
  }
  assert.ok((await ctx.store.listSpaces()).some((x) => x.id === A.id));
});

test("a device can't invite with more than it holds, asked for or by default", async () => {
  const dev = loadOrCreateDevice(await mkdtemp(join(tmpdir(), "melon-grant-inv-")), "inviter");
  runtime.authority.preauthorize({ edPub: dev.publicKey, clientId: dev.id, encKey: dev.encPublicKey, name: "inviter" }, { scopes: ["devices", "fs"] as Scope[] }, "test");
  const { c } = await client(dev, "");
  try {
    for (const p of [{}, { scopes: ["fs", "pty", "admin"] }]) {
      const inv = await c.call<{ scopes?: string[] }>("pairing.invite", p);
      const made = JSON.stringify(inv.scopes ?? []);
      assert.ok(!/pty|admin|agents/.test(made), made);
    }
  } finally {
    c.close();
  }
});
