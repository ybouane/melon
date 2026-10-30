/**
 * Run the control plane locally with in-memory state and a SIMULATED Cloudflare API (no real tunnels are created).
 * For trying the sign-in / register / connect flow end to end without a Cloudflare account:
 *   OIDC_ISSUER=… OIDC_AUDIENCE=… OAUTH_CLIENT_ID=… tsx src/dev-server.ts
 */
import { createApp } from "./app.js";
import { MemoryHub } from "./hub.js";
import { createJwtVerifier, remoteJwks } from "./jwt.js";
import { serveNode } from "./node-adapter.js";
import { MemoryStore } from "./store.js";
import { FakeCloudflareApi } from "./testing.js";

const issuer = process.env.OIDC_ISSUER;
if (!issuer) { console.error("set OIDC_ISSUER (and OIDC_AUDIENCE, OAUTH_CLIENT_ID)"); process.exit(2); }
const audience = process.env.OIDC_AUDIENCE ?? "melon-connect";
const store = new MemoryStore();
const hub = new MemoryHub();
const app = createApp({
  store, hub, cf: new FakeCloudflareApi(), verifier: createJwtVerifier({ issuer, audience, jwks: remoteJwks(issuer) }),
  config: { issuer, audience, clientId: process.env.OAUTH_CLIENT_ID ?? "melon", domain: process.env.CONNECT_DOMAIN ?? "connect.localhost", abandonDays: 30 },
  control: async () => new Response("use the node adapter's upgrade handler", { status: 400 }),
});
const s = await serveNode(app, { store, hub, port: Number(process.env.PORT ?? 8799) });
console.log(`Melon Connect (local, simulated Cloudflare) on ${s.url}`);
