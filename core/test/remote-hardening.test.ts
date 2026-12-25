/** A Melon Server stays up whatever reaches its port, and a revocation ends every session of the device. */
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import WebSocket from "ws";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { loadOrCreateDevice } from "../src/remote/device.js";
import { RemoteRuntime } from "../src/remote/runtime.js";
import { buildModules, Router } from "../src/router.js";
import { clientHandshake, FrameType, WS_PATH, WS_SUBPROTOCOL, type Frame } from "../src/secure/session.js";
import { SpaceStore } from "../src/store/spaceStore.js";

let runtime: RemoteRuntime;
let router: Router;
let port = 0;

before(async () => {
  const home = await mkdtemp(join(tmpdir(), "melon-hard-"));
  process.env.MELON_HOME = home;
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
  port = s.port;
});
after(async () => {
  await runtime.dispose();
  await router.dispose();
});

const alive = async () => ((await (await fetch(`http://127.0.0.1:${port}/v2/hello`)).json()) as { melon: boolean }).melon;

const raw = (request: string): Promise<string> =>
  new Promise((resolve, reject) => {
    let got = "";
    const s = connect(port, "127.0.0.1", () => s.write(request));
    s.on("data", (d) => (got += d));
    s.on("close", () => resolve(got));
    s.on("error", reject);
    setTimeout(() => s.destroy(), 500);
  });

const socket = (): Promise<WebSocket> =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${WS_PATH}`, WS_SUBPROTOCOL);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });

const closed = (ws: WebSocket) => new Promise<void>((r) => (ws.readyState === ws.CLOSED ? r() : ws.once("close", () => r())));

const until = async (what: () => boolean) => {
  for (let i = 0; i < 100 && !what(); i++) await new Promise((r) => setTimeout(r, 20));
  return what();
};

/** A signed-in session that hasn't sent its hello. */
async function session(name: string, scopes: string[]) {
  const d = loadOrCreateDevice(await mkdtemp(join(tmpdir(), "melon-dev-")), name);
  runtime.authority.preauthorize({ edPub: d.publicKey, clientId: d.id, name }, { scopes: scopes as never }, "test");
  const ws = await socket();
  const s = await clientHandshake(ws, { identity: d.session(), serverId: runtime.identity.serverId, app: "test" });
  return { ws, ch: s.channel, row: runtime.authority.byKey(d.publicKey)! };
}

test("a request target that isn't a path is refused, before signing in", async () => {
  assert.match(await raw("GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"), /^HTTP\/1\.1 400/);
  assert.match(await raw("GET // HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"), /^HTTP\/1\.1 404/);
  assert.ok(await alive());
});

test("an oversized frame during the handshake only drops that socket", async () => {
  const ws = await socket();
  ws.on("error", () => {});
  ws.send(Buffer.alloc(70_000));
  await closed(ws);
  assert.ok(await alive());
});

test("a signed-in device's malformed messages don't end the server", async () => {
  const { ch } = await session("noisy", ["spaces"]);
  for (const body of ["null", "1", "{"]) ch.send(FrameType.Rpc, 0, body);
  ch.send(FrameType.StreamOpen, 1, "null");
  ch.send(FrameType.Rpc, 0, JSON.stringify({ t: "hello" }));
  ch.send(FrameType.Rpc, 0, "null");
  ch.send(FrameType.Rpc, 0, JSON.stringify({ t: "stream.close", streamId: { toString: 1 } }));
  let pong = false;
  ch.on("frame", (f: Frame) => f.type === FrameType.Rpc && f.body.toString().includes('"pong"') && (pong = true));
  ch.send(FrameType.Rpc, 0, JSON.stringify({ t: "ping" }));
  assert.ok(await until(() => pong));
  assert.ok(await alive());
  ch.close(1000, "done");
});

test("revoking a device ends a session that only forwards ports", async () => {
  const echo = createServer((s) => s.pipe(s));
  await new Promise<void>((r) => echo.listen(0, "127.0.0.1", () => r()));
  const { ws, ch, row } = await session("forwarder", ["spaces", "ports"]);
  try {
    let opened = false;
    ch.on("frame", (f: Frame) => f.type === FrameType.StreamCtl && f.body.toString().includes("opened") && (opened = true));
    ch.send(FrameType.StreamOpen, 1, JSON.stringify({ kind: "tcp", port: (echo.address() as { port: number }).port }));
    assert.ok(await until(() => opened));
    runtime.authority.revoke(row.deviceId, "test");
    assert.ok(await until(() => ws.readyState === ws.CLOSED));
  } finally {
    ws.close();
    echo.close();
  }
});

test("a call without parameters is still the calling device's, not this computer's", async () => {
  const { ch } = await session("approver", ["spaces", "devices"]);
  const answers = new Map<number, { ok: boolean; result?: { scopes?: string[] } }>();
  ch.on("frame", (f: Frame) => {
    if (f.type !== FrameType.Rpc) return;
    const m = JSON.parse(f.body.toString());
    if (m.t === "res") answers.set(m.id, m);
  });
  ch.send(FrameType.Rpc, 0, JSON.stringify({ t: "hello" }));
  ch.send(FrameType.Rpc, 0, JSON.stringify({ t: "req", id: 1, method: "pairing.invite" }));
  ch.send(FrameType.Rpc, 0, JSON.stringify({ t: "req", id: 2, method: "pairing.invite", params: "x" }));
  assert.ok(await until(() => answers.size === 2));
  for (const a of answers.values()) assert.deepEqual(a.result?.scopes, ["spaces"]);
  ch.close(1000, "done");
});
