/**
 * Melon Connect end to end, locally: a mock OIDC provider (Authorization Code + PKCE and Device Grant), the control
 * plane Worker logic (served from Node with in-memory storage and a simulated Cloudflare API), a real environment Core
 * with its outbound control channel, and a second device that connects through the brokered, one-time credential.
 * The Cloudflare Tunnel itself is replaced by the loopback listener it would forward to (cloudflared is stubbed).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createApp } from "../../connect/src/app.js";
import { MemoryHub } from "../../connect/src/hub.js";
import { createJwtVerifier } from "../../connect/src/jwt.js";
import { serveNode } from "../../connect/src/node-adapter.js";
import { MemoryStore } from "../../connect/src/store.js";
import { createMockIdp, FakeCloudflareApi, type MockIdp } from "../../connect/src/testing.js";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { ConnectService } from "../src/remote/connect.js";
import { RemoteRuntime } from "../src/remote/runtime.js";
import { EnvironmentSupervisor } from "../src/remote/supervisor.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";
import { httpJson } from "../src/remote/http.js";
import { pairDevice } from "../src/remote/connection.js";
import { loadOrCreateDevice } from "../src/remote/device.js";

let idp: MockIdp;
let idpUrl: string;
let cf: FakeCloudflareApi;
let store: MemoryStore;
let cp: Awaited<ReturnType<typeof serveNode>>;
let closeIdp: () => Promise<void>;
const codes = new Map<string, { challenge: string; redirect: string }>();
const deviceGrants = new Map<string, { polls: number }>();
let stubCloudflared: string;

before(async () => {
  idp = await createMockIdp("http://placeholder", "melon-connect");
  // The mock identity provider: discovery, JWKS, authorize (PKCE), device authorization, and the token endpoint.
  const srv = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", idpUrl);
    const send = (s: number, b: unknown) =>
      res.writeHead(s, { "content-type": "application/json" }).end(JSON.stringify(b));
    let body = "";
    for await (const c of req) body += c;
    const form = new URLSearchParams(body);
    const tokens = async (sub: string) => ({
      access_token: await idp.token({ sub, email: `${sub}@example.com`, exp: Math.floor(Date.now() / 1000) + 3600 }),
      refresh_token: "refresh-" + sub,
      expires_in: 3600,
    });
    if (u.pathname === "/.well-known/openid-configuration")
      return send(200, {
        issuer: idp.issuer,
        jwks_uri: `${idpUrl}/jwks`,
        authorization_endpoint: `${idpUrl}/authorize`,
        token_endpoint: `${idpUrl}/token`,
        device_authorization_endpoint: `${idpUrl}/device`,
      });
    if (u.pathname === "/jwks") return send(200, { keys: await idp.jwks() });
    if (u.pathname === "/authorize") {
      const code = "code-" + Math.random().toString(36).slice(2);
      codes.set(code, {
        challenge: u.searchParams.get("code_challenge")!,
        redirect: u.searchParams.get("redirect_uri")!,
      });
      if (u.searchParams.get("code_challenge_method") !== "S256") return send(400, { error: "pkce S256 required" });
      res
        .writeHead(302, {
          location: `${u.searchParams.get("redirect_uri")}?code=${code}&state=${u.searchParams.get("state")}`,
        })
        .end();
      return;
    }
    if (u.pathname === "/device") {
      deviceGrants.set("dc1", { polls: 0 });
      return send(200, {
        device_code: "dc1",
        user_code: "WXYZ-1234",
        verification_uri: `${idpUrl}/activate`,
        interval: 0.05,
        expires_in: 60,
      });
    }
    if (u.pathname === "/token") {
      const g = form.get("grant_type");
      if (g === "authorization_code") {
        const c = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        const ok =
          c &&
          c.redirect === form.get("redirect_uri") &&
          createHash("sha256")
            .update(form.get("code_verifier") ?? "")
            .digest("base64url") === c.challenge;
        return ok ? send(200, await tokens("user_pkce")) : send(400, { error: "invalid_grant" });
      }
      if (g === "urn:ietf:params:oauth:grant-type:device_code") {
        const d = deviceGrants.get(form.get("device_code") ?? "");
        if (!d) return send(400, { error: "invalid_grant" });
        return ++d.polls < 2 ? send(400, { error: "authorization_pending" }) : send(200, await tokens("user_pkce"));
      }
      if (g === "refresh_token") return send(200, await tokens("user_pkce"));
    }
    send(404, {});
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  idpUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  closeIdp = () =>
    new Promise<void>((r) => {
      srv.close(() => r());
      srv.closeAllConnections?.();
    });
  idp = await createMockIdp(idpUrl, "melon-connect");

  cf = new FakeCloudflareApi();
  store = new MemoryStore();
  const hub = new MemoryHub();
  const app = createApp({
    store,
    cf,
    hub,
    verifier: createJwtVerifier({ issuer: idp.issuer, audience: idp.audience, jwks: idp.jwks }),
    config: {
      issuer: idp.issuer,
      audience: idp.audience,
      clientId: "melon-test-client",
      domain: "connect.test",
      abandonDays: 30,
    },
    control: async () => new Response(null, { status: 204 }),
  });
  cp = await serveNode(app, { store, hub });
  stubCloudflared = join(await mkdtemp(join(tmpdir(), "melon-cfd-")), "cloudflared");
  writeFileSync(stubCloudflared, "#!/bin/sh\necho 'INF Registered tunnel connection connIndex=0'\nexec sleep 3600\n");
  chmodSync(stubCloudflared, 0o755);
});

after(async () => {
  await cp?.close();
  await closeIdp?.();
});

async function core(label: string) {
  const home = await mkdtemp(join(tmpdir(), `melon-conn-${label}-`));
  process.env.MELON_HOME = home;
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const runtime = new RemoteRuntime(ctx, "t");
  const sup = new EnvironmentSupervisor(ctx, {
    watchNetwork: false,
    timings: { probeTimeoutMs: 1500, failbackMs: 60_000, backoffBaseMs: 200 },
  });
  const router = new Router(buildModules(ctx, { runtime, client: sup }));
  router.interceptor = sup;
  runtime.attachRouter(router);
  await router.init();
  return { ctx, runtime, sup, router, home };
}

test("headless host: device grant sign-in, registration (tunnel + DNS + ingress), outbound control channel online, tunnel supervised", async () => {
  const env = await core("env");
  // The Core serves on loopback only (this is what cloudflared's ingress forwards to): no inbound port is exposed.
  const server = await env.runtime.listen({ host: "127.0.0.1", port: 0 });
  server.setReady();
  const connect = new ConnectService({
    home: env.home,
    auth: env.runtime.auth,
    identity: env.runtime.identity,
    controlPlane: cp.url,
    cloudflaredBin: stubCloudflared,
    localPort: server.port,
    ensureListening: async () => {},
  });
  let prompt: { userCode: string } | undefined;
  await connect.signInDevice((p) => (prompt = p));
  assert.equal(prompt?.userCode, "WXYZ-1234");
  assert.equal(connect.status().signedIn, true);
  assert.equal(connect.status().account, "user_pkce@example.com");

  const st = await connect.register();
  assert.match(st.hostname!, /^m-[0-9a-f]{16}\.connect\.test$/);
  assert.equal(cf.tunnels.size, 1);
  assert.equal(
    [...cf.tunnels.values()][0]!.ingress?.port,
    server.port,
    "tunnel ingress targets the Core's loopback port",
  );
  assert.equal(server.host, "127.0.0.1");

  await connect.start();
  await new Promise<void>((resolve, reject) => {
    const t0 = Date.now();
    const i = setInterval(() => {
      if (connect.status().tunnel === "running") {
        clearInterval(i);
        resolve();
      } else if (Date.now() - t0 > 8000) {
        clearInterval(i);
        reject(new Error("tunnel never reported running"));
      }
    }, 50);
  });
  const list = await connect.environments();
  assert.equal(list.length, 1);
  await new Promise<void>((resolve, reject) => {
    const t0 = Date.now();
    const i = setInterval(async () => {
      if ((await connect.environments())[0]!.online) {
        clearInterval(i);
        resolve();
      } else if (Date.now() - t0 > 8000) {
        clearInterval(i);
        reject(new Error("control channel never came online"));
      }
    }, 100);
  });

  (globalThis as any).__env = { env, server, connect };
});

test("another device: PKCE sign-in, control plane brokers a one-time credential FROM the environment, direct connection works", async () => {
  const { env, server } = (globalThis as any).__env;
  const dev = await core("client");
  const sup2 = dev.sup;
  let opened = "";
  const client = new ConnectService({
    home: dev.home,
    auth: dev.runtime.auth,
    identity: dev.runtime.identity,
    controlPlane: cp.url,
    openUrl: (u) => {
      opened = u;
      void fetch(u);
    }, // "the browser": follows /authorize -> loopback callback
    devicePublicKey: () => sup2.deviceIdentity.publicKey,
    deviceName: () => "second-laptop",
    // The Cloudflare Tunnel hostname is replaced by the loopback listener it forwards to.
    pairRelay: (o) => sup2.pairRelay({ ...o, url: `http://127.0.0.1:${server.port}` }),
  });
  await client.signInPkce();
  assert.match(opened, /code_challenge_method=S256/);
  assert.equal(client.status().signedIn, true);

  const envs = await client.environments();
  assert.equal(envs[0]!.online, true);
  const summary = (await client.connectTo(envs[0]!.environmentId)) as {
    state: string;
    activeRoute: string;
    environmentId: string;
  };
  assert.equal(summary.state, "connected");
  assert.equal(summary.activeRoute, "relay");
  assert.equal(summary.environmentId, env.runtime.identity.file.environmentId);

  // Spaces on that environment execute there over the relay route
  const devices = env.runtime.auth.listDevices();
  assert.ok(devices.some((d: { name: string }) => d.name === dev.sup.deviceIdentity.name));
  const audit = (await import("node:fs")).readFileSync(env.runtime.audit.path, "utf8");
  assert.match(audit, /connect:user_pkce/, "the credential's provenance is audited on the environment");
  (globalThis as any).__client = { dev, client };
});

test("the brokered credential is bound to the requesting client key and single-use", async () => {
  const { env, server } = (globalThis as any).__env;
  // Ask the environment (through the control plane) for a credential for key K1; a different key K2 cannot redeem it.
  const k1 = loadOrCreateDevice(await mkdtemp(join(tmpdir(), "k1-")), "k1");
  const k2 = loadOrCreateDevice(await mkdtemp(join(tmpdir(), "k2-")), "k2");
  const t = await idp.token({ sub: "user_pkce", exp: Math.floor(Date.now() / 1000) + 3600 });
  const envId = env.runtime.identity.file.environmentId;
  const r = await httpJson(`${cp.url}/v1/environments/${envId}/connect`, {
    method: "POST",
    token: t,
    body: { clientPublicKey: k1.publicKey, deviceName: "k1" },
  });
  assert.equal(r.status, 200);
  const base = { baseUrl: `http://127.0.0.1:${server.port}` };
  const expect = { environmentId: envId, fingerprint: r.json.fingerprint };
  await assert.rejects(
    () => pairDevice(base, expect, r.json.token, k2),
    (e: { code: string }) => e.code === "unauthenticated",
  );
  env.runtime.auth.pairLimiter.reset("127.0.0.1");
  env.runtime.auth.pairLimiter.reset("::ffff:127.0.0.1");
  const ok = await pairDevice(base, expect, r.json.token, k1);
  assert.ok(ok.session.token);
  await assert.rejects(
    () => pairDevice(base, expect, r.json.token, k1),
    (e: { code: string }) => e.code === "unauthenticated",
    "replay refused",
  );
});

test("the control plane never sees application traffic and cannot mint access by itself", async () => {
  const { env, server } = (globalThis as any).__env;
  // A token the control plane could forge (it has no environment key) is useless on the environment.
  const forged = await httpJson(`http://127.0.0.1:${server.port}/v1/rpc`, {
    method: "POST",
    token: "m1.e30.AAAA",
    body: { method: "spaces.list", params: {} },
  });
  assert.equal(forged.status, 401);
  // And the control plane exposes no proxy/rpc endpoint.
  assert.equal((await httpJson(`${cp.url}/v1/rpc`, { method: "POST", body: {} })).status, 404);
  void env;
});

test("tunnel recovery: after the tunnel is deleted at Cloudflare, the host re-provisions with only its environment key", async () => {
  const { env, connect } = (globalThis as any).__env;
  await connect.stop();
  const hostBefore = connect.hostname;
  cf.tunnels.clear();
  cf.dns.clear();
  // wipe the local tunnel token too (a host that lost its state but kept its identity)
  const { deleteSecret } = await import("../src/secrets-store.js");
  deleteSecret(env.home, "melon.connect.tunnelToken");
  await connect.start();
  await new Promise<void>((resolve, reject) => {
    const t0 = Date.now();
    const i = setInterval(() => {
      if (connect.status().tunnel === "running") {
        clearInterval(i);
        resolve();
      } else if (Date.now() - t0 > 10000) {
        clearInterval(i);
        reject(new Error("tunnel did not recover"));
      }
    }, 100);
  });
  assert.equal(cf.tunnels.size, 1, "tunnel re-created");
  assert.equal(connect.hostname, hostBefore, "stable hostname");
});

test("revocation: unregistering deletes the tunnel + DNS, and the environment can no longer be connected to", async () => {
  const { env, connect } = (globalThis as any).__env;
  const { dev, client } = (globalThis as any).__client;
  await connect.unregister();
  assert.equal(cf.tunnels.size, 0);
  assert.equal(cf.dns.size, 0);
  await assert.rejects(() => client.connectTo(env.runtime.identity.file.environmentId), /not found|404|exist/i);
  assert.equal(connect.status().registered, false);
  await dev.sup.dispose();
  await env.runtime.dispose();
});
