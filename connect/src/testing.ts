/** Test/dev doubles: an in-memory Cloudflare API and a mock OIDC identity provider (RS256 tokens + JWKS). */
import type { CloudflareApi } from "./types.js";
import type { Jwk } from "./jwt.js";
import { b64u, enc, randomId } from "./util.js";

export class FakeCloudflareApi implements CloudflareApi {
  tunnels = new Map<string, { name: string; token: string; createdAt: number; ingress?: { hostname: string; port: number } }>();
  dns = new Map<string, { hostname: string; tunnelId: string }>();
  failNext: "create" | "configure" | "dns" | null = null;
  clock = () => Date.now();
  async createTunnel(name: string) {
    if (this.failNext === "create") { this.failNext = null; throw new Error("simulated Cloudflare outage"); }
    const id = randomId(8); const token = `tunnel-token-${id}`;
    this.tunnels.set(id, { name, token, createdAt: this.clock() });
    return { id, token };
  }
  async tunnelToken(id: string) { return this.tunnels.get(id)?.token ?? null; }
  async configureTunnel(id: string, hostname: string, port: number) {
    if (this.failNext === "configure") { this.failNext = null; throw new Error("simulated config failure"); }
    const t = this.tunnels.get(id); if (!t) throw new Error("no such tunnel"); t.ingress = { hostname, port };
  }
  async deleteTunnel(id: string) { this.tunnels.delete(id); }
  async createCname(hostname: string, tunnelId: string) {
    if (this.failNext === "dns") { this.failNext = null; throw new Error("simulated dns failure"); }
    const id = randomId(8); this.dns.set(id, { hostname, tunnelId }); return id;
  }
  async deleteDns(id: string) { this.dns.delete(id); }
  async listTunnels() { return [...this.tunnels].map(([id, t]) => ({ id, name: t.name, createdAt: t.createdAt })); }
}

export interface MockIdp {
  issuer: string;
  audience: string;
  jwks: () => Promise<Jwk[]>;
  token(claims?: Partial<{ sub: string; exp: number; aud: string; iss: string; email: string }>): Promise<string>;
  /** A token signed by a DIFFERENT key (attacker). */
  forged(sub: string): Promise<string>;
}

export async function createMockIdp(issuer = "https://idp.test", audience = "melon-connect"): Promise<MockIdp> {
  const gen = () => crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]) as Promise<CryptoKeyPair>;
  const pair = await gen();
  const other = await gen();
  const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" } as Jwk;
  const sign = async (key: CryptoKey, kid: string, claims: object): Promise<string> => {
    const h = b64u(enc.encode(JSON.stringify({ alg: "RS256", kid, typ: "JWT" })));
    const p = b64u(enc.encode(JSON.stringify(claims)));
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(`${h}.${p}`));
    return `${h}.${p}.${b64u(sig)}`;
  };
  return {
    issuer, audience, jwks: async () => [jwk],
    token: (c = {}) => sign(pair.privateKey, "k1", { iss: c.iss ?? issuer, aud: c.aud ?? audience, sub: c.sub ?? "user_1", exp: c.exp ?? Math.floor(Date.now() / 1000) + 3600, email: c.email }),
    forged: (sub) => sign(other.privateKey, "k1", { iss: issuer, aud: audience, sub, exp: Math.floor(Date.now() / 1000) + 3600 }),
  };
}
