import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { WebSocket as WsWebSocket, WebSocketServer } from "ws";
import { generateEd25519, signMessage } from "../src/remote/crypto.js";
import { x25519Generate } from "../src/secure/noise.js";
import {
  FrameType,
  SessionError,
  clientHandshake,
  inviteProofValid,
  serverHandshake,
  serverIdOf,
  type Frame,
  type SecureChannel,
  type SessionIdentity,
} from "../src/secure/session.js";

// Bun answers `import "ws"` with its own built-in client, which has no `_socket` to pause (the backpressure test needs
// it): load the npm package's client by its file path there.
const WebSocket: typeof WsWebSocket = process.versions.bun
  ? ((await import(createRequire(import.meta.url).resolve("ws/package.json").replace(/package\.json$/, "index.js"))) as { default: { WebSocket: typeof WsWebSocket } }).default.WebSocket
  : WsWebSocket;
type WebSocket = WsWebSocket;

function serverIdentity(): SessionIdentity & { name: string } {
  const ed = generateEd25519();
  return { role: "server", id: serverIdOf(ed.publicKey), edPub: ed.publicKey, static: x25519Generate(), sign: (m) => signMessage(ed.privateKeyPem, m), name: "box" };
}
function deviceIdentity(): SessionIdentity & { name: string; platform: string } {
  const ed = generateEd25519();
  return { role: "device", id: randomBytes(16).toString("base64url"), edPub: ed.publicKey, static: x25519Generate(), sign: (m) => signMessage(ed.privateKeyPem, m), name: "phone", platform: "ios" };
}

/** A server that runs the handshake and lets the test decide what to answer. */
async function harness(
  id: SessionIdentity & { name: string },
  decide: (c: Awaited<ReturnType<typeof serverHandshake>>) => void,
  channel?: Parameters<typeof serverHandshake>[1]["channel"],
) {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => wss.once("listening", r));
  const errors: unknown[] = [];
  wss.on("connection", (ws) => {
    serverHandshake(ws, { identity: id, app: "test", channel }).then(decide, (e) => errors.push(e));
  });
  const url = `ws://127.0.0.1:${(wss.address() as { port: number }).port}/v2/connect`;
  return { url, errors, close: () => new Promise((r) => wss.close(r)) };
}

const open = (url: string) =>
  new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });

const nextFrame = (ch: SecureChannel, type?: FrameType) =>
  new Promise<Frame>((r) => {
    const f = (fr: Frame) => {
      if (type !== undefined && fr.type !== type) return;
      ch.off("frame", f);
      r(fr);
    };
    ch.on("frame", f);
  });

test("mutual authentication, welcome, fragmented frames both ways", async () => {
  const sid = serverIdentity();
  const dev = deviceIdentity();
  let serverSide: SecureChannel | null = null;
  const h = await harness(sid, ({ client, channel }) => {
    assert.equal(client.hello.deviceId, dev.id);
    assert.equal(client.hello.edPub, dev.edPub);
    serverSide = channel;
    channel.control({ t: "welcome" });
    channel.on("frame", (f: Frame) => {
      if (f.type === FrameType.Rpc) channel.send(FrameType.Rpc, 0, f.body); // echo
    });
  });
  const s = await clientHandshake(await open(h.url), { identity: dev, serverId: sid.id, pinnedEdPub: sid.edPub, app: "t" });
  assert.equal(s.status.t, "welcome");
  assert.equal(s.server.serverId, sid.id);
  const big = randomBytes(200_000); // > 3 Noise messages
  const echoed = nextFrame(s.channel, FrameType.Rpc);
  s.channel.send(FrameType.Rpc, 0, big);
  assert.deepEqual((await echoed).body, big);
  assert.equal(serverSide!.sessionHash.equals(s.channel.sessionHash), true, "both sides agree on the session");
  s.channel.close();
  await h.close();
});

test("a server presenting another identity is refused before the device reveals itself", async () => {
  const real = serverIdentity();
  const impostor = serverIdentity();
  const h = await harness(impostor, ({ channel }) => channel.control({ t: "welcome" }));
  // The client asks for `real`: the prologue differs, so message 2 cannot even be decrypted.
  await assert.rejects(clientHandshake(await open(h.url), { identity: deviceIdentity(), serverId: real.id, app: "t" }), (e: SessionError) => e.code === "wrong-server");
  await h.close();
});

test("a changed server key under the same id is reported as a key change, never accepted", async () => {
  const sid = serverIdentity();
  const h = await harness(sid, ({ channel }) => channel.control({ t: "welcome" }));
  const other = generateEd25519().publicKey;
  await assert.rejects(
    clientHandshake(await open(h.url), { identity: deviceIdentity(), serverId: sid.id, pinnedEdPub: other, app: "t" }),
    (e: SessionError) => e.code === "key-changed",
  );
  await h.close();
});

test("a server whose static key isn't certified by its identity is refused", async () => {
  const sid = serverIdentity();
  const forger = generateEd25519();
  const bad = { ...sid, sign: (m: Buffer) => signMessage(forger.privateKeyPem, m) };
  const h = await harness(bad, ({ channel }) => channel.control({ t: "welcome" }));
  await assert.rejects(clientHandshake(await open(h.url), { identity: deviceIdentity(), serverId: sid.id, app: "t" }), (e: SessionError) => e.code === "bad-certificate");
  await h.close();
});

test("a device that can't certify its static key is refused by the server", async () => {
  const sid = serverIdentity();
  const h = await harness(sid, ({ channel }) => channel.control({ t: "welcome" }));
  const dev = deviceIdentity();
  const thief = generateEd25519();
  // Claims dev's Ed25519 key but can only sign with another one (a stolen public key, no private key).
  const forged = { ...dev, sign: (m: Buffer) => signMessage(thief.privateKeyPem, m) };
  await assert.rejects(clientHandshake(await open(h.url), { identity: forged, serverId: sid.id, app: "t" }));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(h.errors.some((e) => e instanceof SessionError && e.code === "bad-certificate"));
  await h.close();
});

test("invitation proof is bound to the session and the device key", async () => {
  const sid = serverIdentity();
  const secret = randomBytes(16);
  const results: boolean[] = [];
  const h = await harness(sid, ({ client, channel }) => {
    results.push(inviteProofValid(secret, client.h2, client.hello.edPub, client.hello.invite!.proof));
    // Same proof against another session's hash or another key must fail.
    results.push(inviteProofValid(secret, randomBytes(32), client.hello.edPub, client.hello.invite!.proof));
    results.push(inviteProofValid(secret, client.h2, generateEd25519().publicKey, client.hello.invite!.proof));
    channel.control({ t: "pending" });
    setTimeout(() => channel.control({ t: "welcome", deviceId: client.hello.deviceId }), 30);
  });
  const s = await clientHandshake(await open(h.url), { identity: deviceIdentity(), serverId: sid.id, app: "t", invite: { id: "i1", secret } });
  assert.equal(s.status.t, "pending");
  assert.equal((await s.approval!).t, "welcome");
  assert.deepEqual(results, [true, false, false]);
  s.channel.close();
  await h.close();
});

test("denied sessions reject with the reason", async () => {
  const sid = serverIdentity();
  const h = await harness(sid, ({ channel }) => {
    channel.control({ t: "denied", reason: "revoked" });
    channel.close(4403, "denied");
  });
  await assert.rejects(clientHandshake(await open(h.url), { identity: deviceIdentity(), serverId: sid.id, app: "t" }), (e: SessionError) => e.code === "denied" && e.message === "revoked");
  await h.close();
});

test("rekeying keeps both directions in step over many messages", async () => {
  const sid = serverIdentity();
  const h = await harness(
    sid,
    ({ channel }) => {
      channel.control({ t: "welcome" });
      channel.on("frame", (f: Frame) => channel.send(FrameType.Rpc, 0, f.body));
    },
    { rekeyMessages: 3 },
  );
  const s = await clientHandshake(await open(h.url), { identity: deviceIdentity(), serverId: sid.id, app: "t", channel: { rekeyMessages: 4 } });
  for (let i = 0; i < 25; i++) {
    const got = nextFrame(s.channel, FrameType.Rpc);
    s.channel.send(FrameType.Rpc, 0, `m${i}`);
    assert.equal((await got).body.toString(), `m${i}`);
  }
  s.channel.close();
  await h.close();
});

test("a peer that stops reading is dropped instead of buffering without bound", async () => {
  const sid = serverIdentity();
  let serverCh: SecureChannel | null = null;
  let onClosed!: (c: { code: number }) => void;
  const closed = new Promise<{ code: number }>((r) => (onClosed = r));
  const h = await harness(
    sid,
    ({ channel }) => {
      serverCh = channel;
      channel.on("close", onClosed);
      channel.control({ t: "welcome" });
    },
    { maxBuffered: 64 * 1024 },
  );
  const s = await clientHandshake(await open(h.url), { identity: deviceIdentity(), serverId: sid.id, app: "t" });
  // Stop reading on the client: pause the underlying TCP socket.
  (s.channel as unknown as { ws: { _socket: { pause(): void } } }).ws._socket.pause();
  const chunk = randomBytes(60_000);
  for (let i = 0; i < 400 && serverCh!.isOpen; i++) serverCh!.send(FrameType.StreamData, 1, chunk);
  assert.equal((await closed).code, 4409);
  s.channel.close();
  (s.channel as unknown as { ws: { terminate(): void } }).ws.terminate();
  await h.close();
});
