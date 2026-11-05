/**
 * Melon Connect over the Melon Cloud relay, end to end and locally: a small in-test stub of the relay protocol (device
 * sign-in, refresh rotation, signed environment registration with single-use nonces, listen/accept/dial splicing),
 * a real environment Core serving TLS on loopback, the host side (RelayHost) and the dialing side (RelayDialer inside an
 * EnvironmentSupervisor). The stub records every spliced byte so the test can show the relay only ever sees TLS.
 */
import assert from "node:assert/strict";
import { createHmac, createPublicKey, randomBytes, verify } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { createConnection, createServer as createTcpServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { pairDevice } from "../src/remote/connection.js";
import { sha256hex } from "../src/remote/crypto.js";
import { loadOrCreateDevice } from "../src/remote/device.js";
import { CloudAccount, RelayDialer, RelayHost, cloudBuildHeaders, registerMessage, relayDialUrl } from "../src/remote/relay.js";
import { RemoteRuntime } from "../src/remote/runtime.js";
import { EnvironmentSupervisor } from "../src/remote/supervisor.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";

// An official build's proof (melon-cloud PROTOCOL.md §0); the stub refuses requests without it.
const BUILD = { version: "0.1.0", key: "relay-test-build-key-0123456789abcdef" };
process.env.MELON_CLOUD_VERSION = BUILD.version;
process.env.MELON_CLOUD_BUILD_KEY = BUILD.key;
let unsigned = 0;
function signedByBuild(req: IncomingMessage, path: string): boolean {
  const [v, ts, sig] = ["x-melon-version", "x-melon-timestamp", "x-melon-signature"].map((h) => String(req.headers[h] ?? ""));
  const want = createHmac("sha256", BUILD.key).update(`${v}\n${ts}\n${req.method}\n${path}`).digest("hex");
  const ok = v === BUILD.version && Math.abs(Date.now() / 1000 - Number(ts)) < 300 && sig === want;
  if (!ok) unsigned++;
  return ok;
}

// ── stub relay ───────────────────────────────────────────────────────────────────────────────────────

interface Stub {
  url: string;
  /** Account the next approved device-code sign-in lands in. */
  nextAccount: string;
  expiresIn: number;
  refreshes: number;
  reused: number;
  /** Every byte spliced through the relay, both directions. */
  wire: Buffer[];
  dropListeners(): void;
  close(): Promise<void>;
}

async function stubRelay(): Promise<Stub> {
  const access = new Map<string, { accountId: string; deviceId: string }>();
  const refresh = new Map<string, { accountId: string; deviceId: string; used: boolean }>();
  const grants = new Map<string, { accountId: string; polls: number; name: string }>();
  const nonces = new Map<string, string>(); // nonce -> accountId
  const envs = new Map<string, { accountId: string; token: string }>();
  const listeners = new Map<string, WebSocket>();
  const pending = new Map<string, { dial: WebSocket; envId: string; early: Buffer[] }>();
  let devSeq = 0;
  const tok = () => randomBytes(32).toString("base64url");
  const stub = {} as Stub;
  const session = (accountId: string, deviceId: string) => {
    const a = tok();
    const r = tok();
    access.set(a, { accountId, deviceId });
    refresh.set(r, { accountId, deviceId, used: false });
    return {
      accessToken: a,
      refreshToken: r,
      expiresIn: stub.expiresIn,
      account: { id: accountId, email: `${accountId}@x.test` },
      deviceId,
    };
  };
  const bearer = (req: IncomingMessage) => /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";

  const http = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const send = (s: number, j?: unknown) =>
      j === undefined
        ? res.writeHead(s).end()
        : res.writeHead(s, { "content-type": "application/json" }).end(JSON.stringify(j));
    const err = (s: number, code: string) => send(s, { error: { code, message: code } });
    const who = access.get(bearer(req));
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (!signedByBuild(req, path)) return err(403, "client_unverified");
    const route = `${req.method} ${path}`;
    if (route === "POST /v1/auth/device") {
      const deviceCode = tok();
      grants.set(deviceCode, { accountId: stub.nextAccount, polls: 0, name: body.name });
      return send(200, {
        deviceCode,
        userCode: "BCDF-GHJK",
        verificationUri: `${stub.url}/device`,
        interval: 1,
        expiresIn: 60,
      });
    }
    if (route === "POST /v1/auth/device/token") {
      const g = grants.get(body.deviceCode);
      if (!g) return err(404, "not_found");
      if (g.polls++ === 0) return err(428, "authorization_pending"); // "approved" on the second poll
      grants.delete(body.deviceCode);
      return send(200, session(g.accountId, `dev_${++devSeq}`));
    }
    if (route === "POST /v1/auth/refresh") {
      const r = refresh.get(body.refreshToken);
      if (!r) return err(401, "invalid_token");
      if (r.used) {
        stub.reused++;
        return err(401, "token_reused");
      }
      r.used = true;
      stub.refreshes++;
      return send(200, session(r.accountId, r.deviceId));
    }
    if (!who) return err(401, "invalid_token");
    if (route === "POST /v1/auth/logout") return send(204);
    if (route === "GET /v1/connect/nonce") {
      const n = tok();
      nonces.set(n, who.accountId);
      return send(200, { nonce: n });
    }
    if (route === "POST /v1/connect/environments") {
      const { environmentId, publicKey, fingerprint, nonce, signature } = body;
      const owner = nonces.get(nonce);
      nonces.delete(nonce); // single use, whatever the outcome
      if (owner !== who.accountId) return err(400, "invalid_nonce");
      const pub = Buffer.from(publicKey, "base64");
      if (pub.length !== 32 || sha256hex(pub) !== fingerprint) return err(400, "fingerprint_mismatch");
      const key = createPublicKey({
        key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), pub]),
        format: "der",
        type: "spki",
      });
      if (
        !verify(
          null,
          Buffer.from(registerMessage(who.accountId, environmentId, nonce)),
          key,
          Buffer.from(signature, "base64"),
        )
      )
        return err(403, "invalid_signature");
      const envToken = tok();
      envs.set(environmentId, { accountId: who.accountId, token: envToken });
      listeners.get(environmentId)?.close(4409);
      return send(200, { environmentId, envToken });
    }
    if (req.method === "DELETE" && path.startsWith("/v1/connect/environments/")) {
      const id = decodeURIComponent(path.split("/").pop()!);
      envs.delete(id);
      listeners.get(id)?.close(4410);
      return send(204);
    }
    err(404, "not_found");
  });

  const wss = new WebSocketServer({ noServer: true });
  const envOf = (t: string) => [...envs.entries()].find(([, e]) => e.token === t)?.[0];
  const pipe = (a: WebSocket, b: WebSocket) =>
    a.on("message", (d: Buffer, isBinary) => {
      stub.wire.push(Buffer.from(d));
      if (!isBinary) return a.close(1003);
      b.send(d, { binary: true });
    });
  http.on("upgrade", (req, socket, head) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const t = bearer(req);
    const deny = () => socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
    if (!signedByBuild(req, path)) return socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    if (path === "/v1/connect/listen") {
      const envId = envOf(t);
      if (!envId) return deny();
      return wss.handleUpgrade(req, socket, head, (ws) => {
        listeners.get(envId)?.close(4409);
        listeners.set(envId, ws);
        ws.on("close", () => listeners.get(envId) === ws && listeners.delete(envId));
      });
    }
    let m = /^\/v1\/connect\/accept\/(.+)$/.exec(path);
    if (m) {
      const envId = envOf(t);
      if (!envId) return deny();
      const p = pending.get(m[1]!);
      return wss.handleUpgrade(req, socket, head, (ws) => {
        if (!p || p.envId !== envId) return ws.close(4404);
        pending.delete(m![1]!);
        p.dial.removeAllListeners("message");
        for (const b of p.early) ws.send(b, { binary: true });
        pipe(p.dial, ws);
        pipe(ws, p.dial);
        ws.on("close", () => p.dial.close());
        p.dial.on("close", () => ws.close());
      });
    }
    m = /^\/v1\/connect\/dial\/(.+)$/.exec(path);
    if (m) {
      const who = access.get(t);
      if (!who) return deny();
      const envId = decodeURIComponent(m[1]!);
      return wss.handleUpgrade(req, socket, head, (ws) => {
        const e = envs.get(envId);
        if (e && e.accountId !== who.accountId) return ws.close(4403);
        const l = listeners.get(envId);
        if (!l) return ws.close(4404);
        const streamId = tok().slice(0, 24);
        const early: Buffer[] = [];
        ws.on("message", (d: Buffer) => {
          stub.wire.push(Buffer.from(d));
          early.push(Buffer.from(d));
        });
        pending.set(streamId, { dial: ws, envId, early });
        l.send(JSON.stringify({ type: "open", streamId }));
      });
    }
    socket.destroy();
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", () => r()));
  Object.assign(stub, {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
    nextAccount: "acc_owner",
    expiresIn: 3600,
    refreshes: 0,
    reused: 0,
    wire: [],
    dropListeners: () => {
      for (const l of listeners.values()) l.terminate();
    },
    close: async () => {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => http.close(() => r()));
      http.closeAllConnections();
    },
  });
  return stub;
}

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────────────

async function core(label: string) {
  const home = await mkdtemp(join(tmpdir(), `melon-relay-${label}-`));
  process.env.MELON_HOME = home;
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const runtime = new RemoteRuntime(ctx, "t");
  const sup = new EnvironmentSupervisor(ctx, {
    watchNetwork: false,
    timings: { probeTimeoutMs: 3000, failbackMs: 60_000, backoffBaseMs: 200 },
  });
  const router = new Router(buildModules(ctx, { runtime, client: sup }));
  router.interceptor = sup;
  runtime.attachRouter(router);
  await router.init();
  return { ctx, runtime, sup, router, home };
}

const until = async (cond: () => boolean, ms = 8000, what = "condition"): Promise<void> => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

let stub: Stub;
let env: Awaited<ReturnType<typeof core>>;
let tlsPort: number;
let tlsFingerprint: string;
let host: RelayHost;
let hostAccount: CloudAccount;

before(async () => {
  stub = await stubRelay();
  env = await core("env");
  // The environment serves TLS on loopback only: the relay carries that TLS session, it never terminates it.
  const s = await env.runtime.listen({ host: "127.0.0.1", port: 0, tls: true });
  s.setReady();
  tlsPort = s.port;
  tlsFingerprint = s.identity().tlsFingerprint!;
  hostAccount = new CloudAccount(env.home, stub.url);
  host = new RelayHost({
    home: env.home,
    identity: env.runtime.identity,
    account: hostAccount,
    localPort: () => tlsPort,
    timings: { minBackoffMs: 0 },
  });
});

after(async () => {
  host?.stop();
  await env?.sup.dispose();
  await env?.runtime.dispose();
  await env?.router.dispose();
  await stub?.close();
});

test("relay host: device sign-in, signed registration, online listener", async () => {
  let prompt: { userCode: string } | undefined;
  await hostAccount.signInDevice((p) => (prompt = p), "build-box");
  assert.equal(prompt?.userCode, "BCDF-GHJK");
  assert.equal(hostAccount.status().signedIn, true);
  assert.equal(hostAccount.accountId, "acc_owner");
  assert.equal(host.registered, false);
  assert.throws(() => host.start(), /register/);
  // The stub verifies the Ed25519 signature over `melon-connect-register\n<account>\n<env>\n<nonce>` like the cloud.
  const r = await host.register();
  assert.equal(r.environmentId, env.runtime.identity.file.environmentId);
  assert.equal(host.registered, true);
  host.start();
  await until(() => host.state === "online", 8000, "listener online");
  assert.equal(host.dialUrl, relayDialUrl(stub.url, r.environmentId));
});

test("dialing side: pair through the relay, pinned TLS + key, RPC over the link; the relay sees only TLS", async () => {
  const dev = await core("dev");
  try {
    stub.nextAccount = "acc_owner";
    await dev.sup.cloudAccount(stub.url).signInDevice();
    const { token } = env.runtime.auth.createPairingToken({ ttlSec: 60 });
    const u = new URL("melon-pair://relay");
    u.searchParams.set("e", env.runtime.identity.file.environmentId);
    u.searchParams.set("t", token);
    u.searchParams.set("fp", env.runtime.identity.fingerprint);
    u.searchParams.set("tls", tlsFingerprint);
    u.searchParams.set("r", host.dialUrl);
    u.searchParams.set("n", "relay box");
    stub.wire.length = 0;
    const sum = await dev.sup.pairUrl(u.toString());
    assert.equal(sum.state, "connected");
    assert.equal(sum.activeRoute, "relay");
    assert.equal(sum.routes[0]!.url, host.dialUrl);
    assert.equal(sum.routes[0]!.tlsFingerprint, tlsFingerprint);
    const link = (dev.sup as any).links.get(sum.environmentId);
    const info = await link.client.call("remote.info", {});
    assert.ok(info.home);
    // What crossed the relay is TLS records (0x16 handshake / 0x17 application data), never the RPC in the clear.
    const wire = Buffer.concat(stub.wire);
    assert.ok(wire.length > 1000);
    assert.equal(stub.wire[0]![0], 0x16, "first bytes are a TLS ClientHello");
    assert.ok(!wire.includes("remote.info") && !wire.includes(token), "no plaintext RPC or pairing token on the relay");
  } finally {
    await dev.sup.dispose();
    await dev.runtime.dispose();
    await dev.router.dispose();
  }
});

test("relay refuses a wrong TLS pin, another account's dial (4403) and an offline host (4404)", async () => {
  const devHome = await mkdtemp(join(tmpdir(), "melon-relay-x-"));
  stub.nextAccount = "acc_owner";
  const owner = new CloudAccount(devHome, stub.url);
  await owner.signInDevice();
  const device = loadOrCreateDevice(devHome, "x");
  const pin = { environmentId: env.runtime.identity.file.environmentId, fingerprint: env.runtime.identity.fingerprint };

  // A relay (or anyone in between) presenting another certificate is refused before any request bytes are sent.
  const d1 = new RelayDialer({ dialUrl: host.dialUrl, token: () => owner.accessToken() });
  const p1 = await d1.start();
  await assert.rejects(
    pairDevice(
      { baseUrl: `https://127.0.0.1:${p1}`, tlsFingerprint: "0".repeat(64) },
      pin,
      env.runtime.auth.createPairingToken({}).token,
      device,
    ),
    /fingerprint|unavailable/i,
  );
  d1.stop();

  stub.nextAccount = "acc_stranger";
  const stranger = new CloudAccount(await mkdtemp(join(tmpdir(), "melon-relay-s-")), stub.url);
  await stranger.signInDevice();
  const d2 = new RelayDialer({ dialUrl: host.dialUrl, token: () => stranger.accessToken() });
  const p2 = await d2.start();
  await assert.rejects(pairDevice({ baseUrl: `https://127.0.0.1:${p2}`, tlsFingerprint }, pin, "t", device));
  assert.equal(d2.lastClose?.code, 4403);
  d2.stop();

  const d3 = new RelayDialer({ dialUrl: relayDialUrl(stub.url, "no-such-env"), token: () => owner.accessToken() });
  const p3 = await d3.start();
  await assert.rejects(pairDevice({ baseUrl: `https://127.0.0.1:${p3}`, tlsFingerprint }, pin, "t", device));
  assert.equal(d3.lastClose?.code, 4404);
  d3.stop();

  assert.throws(
    () => new RelayDialer({ dialUrl: "ws://relay.example/v1/connect/dial/x", token: async () => "" }),
    /plaintext/,
  );
  assert.throws(
    () => new RelayDialer({ dialUrl: "https://relay.example/x", token: async () => "" }),
    /not a relay dial URL/,
  );
});

test("raw bytes: 3 MB round-trip through dialer → relay → host with backpressure", async () => {
  // A host pointed at a TCP echo server instead of a Core: exercises the splice itself, byte for byte.
  const echo = createTcpServer((s) => s.pipe(s));
  await new Promise<void>((r) => echo.listen(0, "127.0.0.1", () => r()));
  const echoHost = new RelayHost({
    home: env.home,
    identity: env.runtime.identity,
    account: hostAccount,
    localPort: () => (echo.address() as AddressInfo).port,
    timings: { minBackoffMs: 0 },
  });
  host.stop(); // one listener per environment
  echoHost.start();
  try {
    await until(() => echoHost.state === "online", 8000, "echo host online");
    const dialer = new RelayDialer({ dialUrl: host.dialUrl, token: () => hostAccount.accessToken() });
    const port = await dialer.start();
    const sock = createConnection({ host: "127.0.0.1", port });
    const data = randomBytes(3 * 1024 * 1024);
    const got: Buffer[] = [];
    let n = 0;
    const done = new Promise<void>((resolve) =>
      sock.on("data", (c) => {
        got.push(c);
        if ((n += c.length) >= data.length) resolve();
      }),
    );
    sock.write(data);
    await done;
    assert.ok(Buffer.concat(got).equals(data));
    sock.destroy();
    dialer.stop();
  } finally {
    echoHost.stop();
    echo.close();
    host.start();
    await until(() => host.state === "online", 8000, "host back online");
  }
});

test("host reconnects with backoff after the relay drops its listen socket", async () => {
  const states: string[] = [];
  const on = (s: string) => states.push(s);
  host.on("state", on);
  stub.dropListeners();
  await until(() => states.includes("connecting"), 3000, "reconnecting");
  await until(() => host.state === "online", 8000, "online again");
  host.off("state", on);
});

test("cloud session: single-flight refresh rotation (no refresh-token reuse)", async () => {
  stub.nextAccount = "acc_owner";
  stub.expiresIn = 30; // always inside the 60 s refresh window
  try {
    const a = new CloudAccount(await mkdtemp(join(tmpdir(), "melon-relay-r-")), stub.url);
    await a.signInDevice();
    const before = stub.refreshes;
    const [t1, t2, t3] = await Promise.all([a.accessToken(), a.accessToken(), a.accessToken()]);
    assert.equal(t1, t2);
    assert.equal(t2, t3);
    assert.equal(stub.refreshes - before, 1, "concurrent callers share one refresh");
    await a.accessToken(); // rotates again with the NEW refresh token
    assert.equal(stub.reused, 0, "an already-rotated refresh token was never presented");
    await a.signOut();
    assert.equal(a.status().signedIn, false);
    await assert.rejects(a.accessToken(), /not signed in/);
  } finally {
    stub.expiresIn = 3600;
  }
});

test("build proof: every cloud request and upgrade was signed; without a build key nothing is sent", async () => {
  assert.equal(unsigned, 0, "the stub saw no request without a valid build signature");
  const h = cloudBuildHeaders("GET", `${stub.url.replace(/^http/, "ws")}/v1/connect/dial/x?y=1`);
  const want = createHmac("sha256", BUILD.key).update(`0.1.0\n${h["x-melon-timestamp"]}\nGET\n/v1/connect/dial/x`).digest("hex");
  assert.equal(h["x-melon-signature"], want);
  const key = process.env.MELON_CLOUD_BUILD_KEY;
  delete process.env.MELON_CLOUD_BUILD_KEY;
  try {
    const before = stub.refreshes;
    const a = new CloudAccount(await mkdtemp(join(tmpdir(), "melon-relay-nb-")), stub.url);
    await assert.rejects(a.signInDevice(), /isn't available in this build/);
    assert.equal(unsigned, 0, "nothing reached the cloud");
    assert.equal(stub.refreshes, before);
  } finally {
    process.env.MELON_CLOUD_BUILD_KEY = key;
  }
});
