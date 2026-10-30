/** Cloudflare Worker entry: wires D1 + the EnvironmentHub Durable Object + the Cloudflare API into the pure app. */
import { createApp } from "./app.js";
import { HttpCloudflareApi } from "./cloudflare.js";
import { createJwtVerifier, remoteJwks } from "./jwt.js";
import { D1Store } from "./store.js";
import type { Env, Hub } from "./types.js";

export { EnvironmentHub } from "./do.js";

function build(env: Env) {
  const hubFor = (id: string) => env.ENV_HUB.get(env.ENV_HUB.idFromName(id));
  const hub: Hub = {
    async isOnline(id) { return ((await (await hubFor(id).fetch(`https://hub/online?env=${id}`)).json()) as { online: boolean }).online; },
    async requestBootstrap(id, r) {
      const res = await hubFor(id).fetch(`https://hub/bootstrap?env=${id}`, { method: "POST", body: JSON.stringify(r) });
      const j = (await res.json()) as { token?: string; expiresAt?: number; error?: string };
      if (!res.ok || !j.token) throw new Error(j.error ?? "failed");
      return { token: j.token, expiresAt: j.expiresAt! };
    },
    async disconnect(id) { await hubFor(id).fetch(`https://hub/disconnect?env=${id}`); },
  };
  const store = new D1Store(env.DB);
  return createApp({
    store, hub,
    cf: new HttpCloudflareApi({ accountId: env.CF_ACCOUNT_ID, zoneId: env.CF_ZONE_ID, apiToken: env.CF_API_TOKEN }),
    verifier: createJwtVerifier({ issuer: env.OIDC_ISSUER, audience: env.OIDC_AUDIENCE, jwks: remoteJwks(env.OIDC_ISSUER) }),
    config: { issuer: env.OIDC_ISSUER, audience: env.OIDC_AUDIENCE, clientId: env.OAUTH_CLIENT_ID, domain: env.CONNECT_DOMAIN, authorizationEndpoint: env.OIDC_AUTHORIZATION_ENDPOINT, tokenEndpoint: env.OIDC_TOKEN_ENDPOINT, deviceEndpoint: env.OIDC_DEVICE_ENDPOINT, abandonDays: Number(env.ABANDON_DAYS ?? 30) },
    async control(envId, req) {
      const e = await store.getEnvironment(envId);
      const u = new URL(`https://hub/control?env=${envId}&pk=${encodeURIComponent(e!.publicKey)}`);
      return hubFor(envId).fetch(new Request(u, req));
    },
  });
}

export default {
  fetch: (req: Request, env: Env) => build(env).fetch(req),
  async scheduled(_e: unknown, env: Env) { await build(env).cleanup(); },
};
