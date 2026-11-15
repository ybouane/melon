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
import { RemoteRuntime, isTailscaleIp } from "../src/remote/runtime.js";
import { loadOrCreateDevice, type DeviceIdentity } from "../src/remote/device.js";
import { EnvironmentClient, openSession, pairDevice } from "../src/remote/connection.js";
import { httpJson } from "../src/remote/http.js";
import { authorize } from "../src/remote/authz.js";
import { loadOrCreateTls } from "../src/remote/tls.js";

let home: string;
let ctx: CoreContext;
let runtime: RemoteRuntime;
let router: Router;
let base: string;
let A: Space;
let B: Space;
let outside: string;

const pin = () => ({ environmentId: runtime.identity.file.environmentId, fingerprint: runtime.identity.fingerprint });
const resetLimits = () => {
  for (const ip of ["127.0.0.1", "::ffff:127.0.0.1", "::1"]) {
    runtime.auth.pairLimiter.reset(ip);
    runtime.auth.sessionLimiter.reset(ip);
  }
};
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

async function grantDevice(spaceId: string, label: string): Promise<{ dev: DeviceIdentity; deviceId: string }> {
  resetLimits();
  const dev = loadOrCreateDevice(await mkdtemp(join(tmpdir(), `melon-grant-${label}-`)), label);
  const r = (await router.dispatch("remote.grantSpaceAccess", {
    spaceId,
    devicePublicKey: dev.publicKey,
    deviceName: label,
  })) as { pairing: { url: string } };
  assert.ok(r.pairing, "a new key gets a pairing");
  const token = new URL(r.pairing.url).searchParams.get("t")!;
  const p = await pairDevice({ baseUrl: base }, pin(), token, dev);
  return { dev, deviceId: p.deviceId };
}

async function client(dev: DeviceIdentity, deviceId: string, extra: Partial<ConstructorParameters<typeof EnvironmentClient>[0]> = {}) {
  resetLimits();
  const c = new EnvironmentClient({ target: { baseUrl: base }, pin: pin(), deviceId, device: dev, ...extra });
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
  base = `http://127.0.0.1:${s.port}`;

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

test("grant pairing: device row restricted to the Space, grant scopes, loopback TLS listener ensured", async () => {
  const { deviceId } = await grantDevice(A.id, "phone1");
  const d = runtime.auth.listDevices().find((x) => x.deviceId === deviceId)!;
  assert.deepEqual(d.spaces, [A.id]);
  for (const s of ["admin", "secrets", "ports", "*"] as Scope[]) assert.ok(!d.scopes.includes(s), s);
  assert.ok(d.scopes.includes("pty") && d.scopes.includes("fs"));
  assert.ok(runtime.loopbackServer?.tls, "relay splice target exists");
  // A grant token is bound to the grantee key: another key cannot redeem it.
  const r = (await router.dispatch("remote.grantSpaceAccess", {
    spaceId: A.id,
    devicePublicKey: loadOrCreateDevice(await mkdtemp(join(tmpdir(), "melon-grant-x-")), "x").publicKey,
    deviceName: "x",
  })) as { pairing: { url: string; tlsFingerprint: string; routes: unknown[] } };
  assert.equal(r.pairing.tlsFingerprint, runtime.loopbackServer!.identity().tlsFingerprint);
  assert.deepEqual(r.pairing.routes, [], "no LAN exposure and no relay host → no routes");
  const other = loadOrCreateDevice(await mkdtemp(join(tmpdir(), "melon-grant-y-")), "y");
  resetLimits();
  await assert.rejects(pairDevice({ baseUrl: base }, pin(), new URL(r.pairing.url).searchParams.get("t")!, other));
  await assert.rejects(
    router.dispatch("remote.grantSpaceAccess", { spaceId: "nope", devicePublicKey: other.publicKey, deviceName: "y" }),
    /not found/,
  );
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
    await assert.rejects(c.call("fs.read", { spaceId: A.id, path: "../" + B.folder!.path + "/b.txt" }), denied);
    await assert.rejects(c.call("fs.read", { spaceId: A.id, path: join(B.folder!.path, "b.txt") }), denied);
    await assert.rejects(c.call("fs.read", { spaceId: A.id, path: "escape/secret.txt" }), denied, "symlink escape");
    await assert.rejects(c.call("fs.write", { spaceId: A.id, path: "escape/new.txt", content: "x" }), denied);
    await assert.rejects(c.call("fs.rename", { spaceId: A.id, from: "a.txt", to: "../moved.txt" }), denied);

    assert.ok(await c.call("git.status", { spaceId: A.id }));
    await assert.rejects(c.call("git.status", { spaceId: B.id }), denied);
    await assert.rejects(c.call("git.stage", { spaceId: A.id, paths: ["../x"] }), denied);
    await assert.rejects(c.call("git.worktreeAdd", { spaceId: A.id, branch: "x" }), denied);
    await assert.rejects(c.call("search.files", { spaceId: B.id, query: "b" }), denied);
    await assert.rejects(c.call("pty.create", { spaceId: B.id, cols: 80, rows: 24 }), denied);
    await assert.rejects(c.call("pty.create", { spaceId: A.id, cols: 80, rows: 24, cwd: "/" }), denied);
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
    const info = await c.call<{ environmentId: string; fingerprint: string }>("remote.info", {});
    assert.equal(info.environmentId, runtime.identity.file.environmentId);
    assert.equal(info.fingerprint, runtime.identity.fingerprint);
    assert.ok(Array.isArray(await c.call("agents.models", {})));

    // Plain HTTP RPC applies the same rules.
    const r = await httpJson(`${base}/v1/rpc`, {
      method: "POST",
      token: c.sessionInfo!.token,
      body: { method: "fs.read", params: { spaceId: B.id, path: "b.txt" } },
    });
    assert.equal(r.status, 403);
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
    await assert.rejects(c.call("pty.resize", { id: "unknown", cols: 1, rows: 1 }), denied);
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
  const fp = await pairDevice({ baseUrl: base }, pin(), runtime.auth.createPairingToken({}).token, fullDev);
  assert.equal(runtime.auth.listDevices().find((d) => d.deviceId === fp.deviceId)!.spaces, undefined);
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

test("grant for a known key adds the Space; revoke closes sockets now, empty list revokes the device", async () => {
  const g = await grantDevice(A.id, "phone5");
  const again = (await router.dispatch("remote.grantSpaceAccess", {
    spaceId: B.id,
    devicePublicKey: g.dev.publicKey,
    deviceName: "phone5",
  })) as { paired: boolean; deviceId: string };
  assert.deepEqual(again, { paired: true, deviceId: g.deviceId });
  assert.deepEqual(runtime.auth.listDevices().find((d) => d.deviceId === g.deviceId)!.spaces, [A.id, B.id]);
  const { c, streams } = await client(g.dev, g.deviceId);
  assert.equal((await c.call<Space[]>("spaces.list", {})).length, 2);

  // Revoking B: the live socket closes immediately; a fresh session only sees A.
  const closed = new Promise<string>((res) => c.on("close", res));
  const rv = (await router.dispatch("remote.revokeSpaceAccess", { spaceId: B.id, deviceIds: [g.deviceId] })) as {
    revoked: string[];
  };
  assert.deepEqual(rv.revoked, [g.deviceId]);
  await closed;
  ctx.streamOut({ t: "stream.data", streamId: "pty-b2", data: "late" });
  assert.equal(streams.length, 0);
  const again2 = await client(g.dev, g.deviceId);
  assert.deepEqual(
    (await again2.c.call<Space[]>("spaces.list", {})).map((s) => s.id),
    [A.id],
  );
  await assert.rejects(again2.c.call("fs.read", { spaceId: B.id, path: "b.txt" }), denied);

  // Revoking the last Space revokes the device entirely.
  const closed2 = new Promise<string>((res) => again2.c.on("close", res));
  const rv2 = (await router.dispatch("remote.revokeSpaceAccess", { spaceId: A.id })) as { revoked: string[] };
  assert.ok(rv2.revoked.includes(g.deviceId));
  await closed2;
  const d = runtime.auth.listDevices().find((x) => x.deviceId === g.deviceId)!;
  assert.ok(d.revokedAt);
  resetLimits();
  await assert.rejects(
    openSession({ baseUrl: base }, g.deviceId, pin().environmentId, g.dev),
    (e: RpcError) => e.code === "unauthenticated",
  );
});

test("unrestricted devices: untouched by Space revocation, never narrowed by a grant token", async () => {
  resetLimits();
  const dev = loadOrCreateDevice(await mkdtemp(join(tmpdir(), "melon-grant-un-")), "desk");
  const p = await pairDevice({ baseUrl: base }, pin(), runtime.auth.createPairingToken({}).token, dev);
  const before = runtime.auth.listDevices().find((d) => d.deviceId === p.deviceId)!;
  await router.dispatch("remote.revokeSpaceAccess", { spaceId: A.id });
  // A grant for its key: it already reaches every Space, so nothing to mint.
  const g = (await router.dispatch("remote.grantSpaceAccess", {
    spaceId: A.id,
    devicePublicKey: dev.publicKey,
    deviceName: "desk",
  })) as { paired: boolean };
  assert.equal(g.paired, true);
  // Even redeeming a Space-restricted token with its key keeps it unrestricted with its scopes.
  const t = runtime.auth.createPairingToken({ spaces: [A.id], bindDevicePublicKey: dev.publicKey, scopes: ["fs"] }).token;
  resetLimits();
  await pairDevice({ baseUrl: base }, pin(), t, dev);
  const after = runtime.auth.listDevices().find((d) => d.deviceId === p.deviceId)!;
  assert.equal(after.spaces, undefined);
  assert.deepEqual(after.scopes, before.scopes);
  assert.ok(!after.revokedAt);
  const { c } = await client(dev, p.deviceId);
  assert.ok((await c.call<Space[]>("spaces.list", {})).length >= 2);
  assert.ok(await c.call("fs.read", { spaceId: B.id, path: "b.txt" }));
  c.close();
});

test("route kinds: Tailscale CGNAT addresses are told apart from LAN ones", () => {
  assert.equal(isTailscaleIp("100.101.1.2"), true);
  assert.equal(isTailscaleIp("100.64.0.1"), true);
  assert.equal(isTailscaleIp("100.128.0.1"), false);
  assert.equal(isTailscaleIp("192.168.1.10"), false);
});

test("authz: local-only grant methods are refused to every device principal", () => {
  for (const m of ["remote.grantSpaceAccess", "remote.revokeSpaceAccess", "remote.cloudCredentials"]) {
    assert.throws(() => authorize({ kind: "device", deviceId: "d", sessionId: "s", scopes: ["*"] }, m), /only available/);
    authorize({ kind: "local", tool: null }, m);
  }
  assert.throws(
    () => authorize({ kind: "device", deviceId: "d", sessionId: "s", scopes: ["*"], spaces: ["x"] }, "secrets.get"),
    /Space-restricted/,
  );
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

test("TLS certificate is stable: not regenerated when addresses or hostnames change", async () => {
  const h = await mkdtemp(join(tmpdir(), "melon-tls-"));
  const a = await loadOrCreateTls(h);
  const b = await loadOrCreateTls(h, ["some-new-hostname.example", "10.99.99.99"]);
  assert.equal(a.fingerprint, b.fingerprint);
  // A corrupt cert is replaced.
  await mkdir(join(h, "environment", "tls"), { recursive: true });
  await writeFile(join(h, "environment", "tls", "cert.pem"), "garbage");
  const c = await loadOrCreateTls(h);
  assert.notEqual(c.fingerprint, a.fingerprint);
});
