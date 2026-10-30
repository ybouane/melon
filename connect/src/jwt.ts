/** OIDC access/ID token verification (RS256 + ES256) against the issuer's JWKS, using WebCrypto only. */
import type { Claims } from "./types.js";
import { enc, fromB64u } from "./util.js";

export interface Jwk { kty: string; kid?: string; alg?: string; n?: string; e?: string; crv?: string; x?: string; y?: string; use?: string }

export interface JwtVerifier { verify(token: string): Promise<Claims> }

export class AuthError extends Error { constructor(msg: string) { super(msg); this.name = "AuthError"; } }

export function createJwtVerifier(o: { issuer: string; audience: string; jwks: () => Promise<Jwk[]>; now?: () => number; skewSec?: number }): JwtVerifier {
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const skew = o.skewSec ?? 30;
  let cache: { keys: Jwk[]; at: number } | null = null;
  const keys = async (force = false): Promise<Jwk[]> => {
    if (!cache || force || now() - cache.at > 600) cache = { keys: await o.jwks(), at: now() };
    return cache.keys;
  };
  return {
    async verify(token: string): Promise<Claims> {
      const parts = token.split(".");
      if (parts.length !== 3) throw new AuthError("malformed token");
      const [h, p, s] = parts as [string, string, string];
      let header: { alg?: string; kid?: string }, claims: Claims;
      try { header = JSON.parse(new TextDecoder().decode(fromB64u(h))); claims = JSON.parse(new TextDecoder().decode(fromB64u(p))); } catch { throw new AuthError("malformed token"); }
      if (header.alg !== "RS256" && header.alg !== "ES256") throw new AuthError("unsupported algorithm"); // never `none`/HS*
      let jwk = (await keys()).find((k) => k.kid === header.kid);
      if (!jwk) jwk = (await keys(true)).find((k) => k.kid === header.kid); // key rotation: refetch once
      if (!jwk) throw new AuthError("unknown signing key");
      const alg = header.alg === "RS256" ? { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } : { name: "ECDSA", namedCurve: "P-256" };
      const key = await crypto.subtle.importKey("jwk", jwk as JsonWebKey, alg, false, ["verify"]);
      const ok = await crypto.subtle.verify(header.alg === "RS256" ? alg : { name: "ECDSA", hash: "SHA-256" }, key, fromB64u(s), enc.encode(`${h}.${p}`));
      if (!ok) throw new AuthError("bad signature");
      if (claims.iss !== o.issuer) throw new AuthError("wrong issuer");
      const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      if (!aud.includes(o.audience)) throw new AuthError("wrong audience");
      if (typeof claims.exp !== "number" || claims.exp + skew < now()) throw new AuthError("token expired");
      if (typeof claims.sub !== "string" || !claims.sub) throw new AuthError("no subject");
      return claims;
    },
  };
}

/** Fetch the issuer's JWKS via OIDC discovery. */
export const remoteJwks = (issuer: string, fetchFn: typeof fetch = fetch) => async (): Promise<Jwk[]> => {
  const disco = (await (await fetchFn(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`)).json()) as { jwks_uri: string };
  return ((await (await fetchFn(disco.jwks_uri)).json()) as { keys: Jwk[] }).keys;
};
