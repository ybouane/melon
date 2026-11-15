/**
 * The in-app relay host (Melon Mobile): the desktop shell hands its Melon Cloud session to the Core with
 * `remote.cloudCredentials`; the Core registers as a `space-host`, keeps `listen` up and splices dialed streams to its
 * loopback TLS listener. A Space grant then carries a relay route a phone can pair over, pinned to the stable cert.
 * The cloud is a minimal in-process fake of /v1/account, nonce, environments, listen/accept/dial.
 */
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import type { GrantPairing } from "@melon/rpc-protocol";
import type { Space } from "@melon/types";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { EnvironmentClient, pairDevice } from "../src/remote/connection.js";
import { loadOrCreateDevice } from "../src/remote/device.js";
import { RelayDialer } from "../src/remote/relay.js";
import { RemoteRuntime } from "../src/remote/runtime.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";

// The build proof arrives over RPC, never through the environment.
delete process.env.MELON_CLOUD_VERSION;
delete process.env.MELON_CLOUD_BUILD_KEY;
const BUILD = { version: "0.2.0", key: "space-relay-test-build-key-0123456789" };

interface FakeCloud {
  url: string;
  registrations: { kind?: string; environmentId: string }[];
  unsigned: number;
  close(): Promise<void>;
}

async function fakeCloud(): Promise<FakeCloud> {
  const accessTokens = new Set(["tok-1", "tok-2"]);
  const nonces = new Set<string>();
  const envs = new Map<string, string>(); // envId -> envToken
  const listeners = new Map<string, WebSocket>();
  const pending = new Map<string, { dial: WebSocket; early: Buffer[] }>();
  const cloud = { registrations: [], unsigned: 0 } as unknown as FakeCloud;
  const tok = () => randomBytes(18).toString("base64url");
  const signed = (req: IncomingMessage, path: string): boolean => {
    const [v, ts, sig] = ["x-melon-version", "x-melon-timestamp", "x-melon-signature"].map((h) => String(req.headers[h] ?? ""));
    const ok = v === BUILD.version && sig === createHmac("sha256", BUILD.key).update(`${v}\n${ts}\n${req.method}\n${path}`).digest("hex");
    if (!ok) cloud.unsigned++;
    return ok;
  };
  const bearer = (req: IncomingMessage) => /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
  const http = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const send = (s: number, j: unknown) => res.writeHead(s, { "content-type": "application/json" }).end(JSON.stringify(j));
    if (!signed(req, path)) return send(403, { error: { code: "client_unverified" } });
    if (!accessTokens.has(bearer(req))) return send(401, { error: { code: "invalid_token" } });
    const route = `${req.method} ${path}`;
    if (route === "GET /v1/account") return send(200, { account: { id: "acc_1", email: "a@x.test" }, devices: [] });
    if (route === "GET /v1/connect/nonce") {
      const n = tok();
      nonces.add(n);
      return send(200, { nonce: n });
    }
    if (route === "POST /v1/connect/environments") {
      if (!nonces.delete(body.nonce)) return send(400, { error: { code: "invalid_nonce" } });
      const envToken = tok();
      envs.set(body.environmentId, envToken);
      cloud.registrations.push({ kind: body.kind, environmentId: body.environmentId });
      listeners.get(body.environmentId)?.close(4409);
      return send(200, { environmentId: body.environmentId, envToken });
    }
    send(404, { error: { code: "not_found" } });
  });
  const wss = new WebSocketServer({ noServer: true });
  const envOf = (t: string) => [...envs.entries()].find(([, v]) => v === t)?.[0];
  http.on("upgrade", (req, socket, head) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const t = bearer(req);
    if (!signed(req, path)) return socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    if (path === "/v1/connect/listen") {
      const envId = envOf(t);
      if (!envId) return socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return wss.handleUpgrade(req, socket, head, (ws) => listeners.set(envId, ws));
    }
    let m = /^\/v1\/connect\/accept\/(.+)$/.exec(path);
    if (m) {
      const p = pending.get(m[1]!);
      return wss.handleUpgrade(req, socket, head, (ws) => {
        if (!p || !envOf(t)) return ws.close(4404);
        pending.delete(m![1]!);
        p.dial.removeAllListeners("message");
        for (const b of p.early) ws.send(b, { binary: true });
        p.dial.on("message", (d: Buffer) => ws.send(d, { binary: true }));
        ws.on("message", (d: Buffer) => p.dial.send(d, { binary: true }));
        ws.on("close", () => p.dial.close());
        p.dial.on("close", () => ws.close());
      });
    }
    m = /^\/v1\/connect\/dial\/(.+)$/.exec(path);
    if (m) {
      if (!accessTokens.has(t)) return socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
      const envId = decodeURIComponent(m[1]!);
      return wss.handleUpgrade(req, socket, head, (ws) => {
        const l = listeners.get(envId);
        if (!l) return ws.close(4404);
        const streamId = tok();
        const early: Buffer[] = [];
        ws.on("message", (d: Buffer) => early.push(Buffer.from(d)));
        pending.set(streamId, { dial: ws, early });
        l.send(JSON.stringify({ type: "open", streamId }));
      });
    }
    socket.destroy();
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", () => r()));
  cloud.url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  cloud.close = async () => {
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((r) => http.close(() => r()));
    http.closeAllConnections();
  };
  return cloud;
}

const until = async (cond: () => boolean, ms = 8000, what = "condition"): Promise<void> => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

let cloud: FakeCloud;
let runtime: RemoteRuntime;
let router: Router;
let space: Space;

before(async () => {
  cloud = await fakeCloud();
  const home = await mkdtemp(join(tmpdir(), "melon-space-relay-"));
  process.env.MELON_HOME = home;
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  runtime = new RemoteRuntime(ctx, "t");
  router = new Router(buildModules(ctx, { runtime, client: null }));
  runtime.attachRouter(router);
  await router.init(); // a desktop Core: no TCP listener at all until something needs one
  space = await router.dispatch("spaces.create", { name: "Phone Space", folder: { path: home } });
  await router.dispatch("spaces.create", { name: "Private", folder: { path: tmpdir() } });
});

after(async () => {
  await runtime?.dispose();
  await router?.dispose();
  await cloud?.close();
});

test("cloudCredentials registers a space-host, brings the listener online, and is idempotent", async () => {
  assert.equal(runtime.server, null);
  const st = (await router.dispatch("remote.cloudCredentials", {
    url: cloud.url,
    accessToken: "tok-1",
    version: BUILD.version,
    buildKey: BUILD.key,
  })) as { registered: boolean; error?: string };
  assert.equal(st.registered, true, st.error);
  assert.deepEqual(cloud.registrations, [{ kind: "space-host", environmentId: runtime.identity.file.environmentId }]);
  assert.ok(runtime.loopbackServer?.tls, "loopback TLS listener for the splice");
  await until(() => runtime.relayHost?.state === "online", 8000, "relay listener online");
  // A token refresh: no re-registration, still online.
  const again = (await router.dispatch("remote.cloudCredentials", {
    url: cloud.url,
    accessToken: "tok-2",
    version: BUILD.version,
    buildKey: BUILD.key,
  })) as { registered: boolean; state: string };
  assert.equal(again.registered, true);
  assert.equal(cloud.registrations.length, 1);
  assert.equal(runtime.relayHost?.state, "online");
  assert.equal(cloud.unsigned, 0, "every cloud request carried the RPC-provided build proof");
  assert.equal(process.env.MELON_CLOUD_BUILD_KEY, undefined, "never leaked into the environment");
});

test("a Space grant carries a relay route; a phone pairs over it with the pinned cert and sees only that Space", async () => {
  const dev = loadOrCreateDevice(await mkdtemp(join(tmpdir(), "melon-space-relay-dev-")), "phone");
  const r = (await router.dispatch("remote.grantSpaceAccess", {
    spaceId: space.id,
    devicePublicKey: dev.publicKey,
    deviceName: "phone",
  })) as { pairing: GrantPairing };
  const relay = r.pairing.routes.find((x) => x.kind === "relay");
  assert.ok(relay, "relay route present");
  assert.equal(relay.url, runtime.relayHost!.dialUrl);
  assert.equal(relay.tlsFingerprint, runtime.loopbackServer!.identity().tlsFingerprint);
  const u = new URL(r.pairing.url);
  assert.equal(u.protocol, "melon-pair:");
  assert.equal(u.searchParams.get("r"), relay.url);
  assert.equal(u.searchParams.get("tls"), r.pairing.tlsFingerprint);
  assert.equal(r.pairing.environmentId, runtime.identity.file.environmentId);
  assert.ok(r.pairing.expiresAt - Date.now() <= 15 * 60_000 + 1000);

  const dialer = new RelayDialer({ dialUrl: relay.url, token: async () => "tok-2" });
  const port = await dialer.start();
  const target = { baseUrl: `https://127.0.0.1:${port}`, tlsFingerprint: relay.tlsFingerprint };
  const pin = { environmentId: r.pairing.environmentId, fingerprint: r.pairing.fingerprint };
  try {
    const p = await pairDevice(target, pin, u.searchParams.get("t")!, dev);
    const c = new EnvironmentClient({ target, pin, deviceId: p.deviceId, device: dev });
    await c.connect();
    const spaces = await c.call<Space[]>("spaces.list", {});
    assert.deepEqual(
      spaces.map((s) => s.id),
      [space.id],
    );
    c.close();
  } finally {
    dialer.stop();
  }
});
