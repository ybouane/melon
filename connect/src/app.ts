/**
 * Melon Connect control plane — pure request handler (runs on Cloudflare Workers, or in Node for local dev/tests).
 *
 * It is an identity, discovery, authorization and tunnel-provisioning BROKER. It never proxies application
 * traffic: after `connect`, the client talks to the environment's own Cloudflare Tunnel hostname directly and the
 * Core validates the one-time bootstrap credential itself.
 */
import { AuthError, type JwtVerifier } from "./jwt.js";
import { controlMessage as _cm, recoverMessage, registerMessage } from "./control.js";
import type { Claims, CloudflareApi, EnvironmentRow, Hub, Store } from "./types.js";
import { fingerprintOf, fromB64u, json, randomId, sha256hex, enc, verifyEd25519 } from "./util.js";

void _cm;

export interface AppConfig {
  issuer: string;
  audience: string;
  clientId: string;
  domain: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  deviceEndpoint?: string;
  abandonDays: number;
}

export interface AppDeps {
  store: Store;
  cf: CloudflareApi;
  hub: Hub;
  verifier: JwtVerifier;
  config: AppConfig;
  /** Forward a WebSocket upgrade for `envId` to the environment's control channel (Durable Object / Node hub). */
  control?: (envId: string, req: Request) => Promise<Response>;
  now?: () => number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NONCE_TTL_MS = 120_000;

class HttpError extends Error { constructor(readonly status: number, readonly code: string, msg: string) { super(msg); } }

export function createApp(d: AppDeps) {
  const now = d.now ?? Date.now;
  const buckets = new Map<string, number[]>();
  /** Best-effort per-isolate limiter; abuse protection in production also relies on Cloudflare's edge rate limiting. */
  const limit = (key: string, max: number, windowMs: number): void => {
    const t = now();
    const a = (buckets.get(key) ?? []).filter((x) => t - x < windowMs);
    if (a.length >= max) throw new HttpError(429, "rate_limited", "too many requests");
    a.push(t);
    buckets.set(key, a);
  };

  async function user(req: Request): Promise<Claims> {
    const h = req.headers.get("authorization") ?? "";
    if (!/^Bearer /i.test(h)) throw new HttpError(401, "unauthenticated", "sign in required");
    try { return await d.verifier.verify(h.slice(7).trim()); } catch (e) { throw new HttpError(401, "unauthenticated", e instanceof AuthError ? e.message : "invalid token"); }
  }

  const hostnameFor = async (envId: string): Promise<string> => `m-${(await sha256hex(enc.encode(envId))).slice(0, 16)}.${d.config.domain}`;

  /** Single-flight per environment inside an isolate: concurrent recover/register calls share one provisioning run
   *  (cross-isolate races are bounded by the orphan sweep in `cleanup`). */
  const inflight = new Map<string, Promise<{ row: EnvironmentRow; token: string }>>();
  function ensureTunnel(row: EnvironmentRow): Promise<{ row: EnvironmentRow; token: string }> {
    let p = inflight.get(row.id);
    if (!p) { p = provision(row).finally(() => inflight.delete(row.id)); inflight.set(row.id, p); }
    return p;
  }

  /** Create (or repair) the managed tunnel + DNS + ingress for an environment. Rolls back what it created on failure. */
  async function provision(row: EnvironmentRow): Promise<{ row: EnvironmentRow; token: string }> {
    const hostname = row.hostname ?? (await hostnameFor(row.id));
    if (row.tunnelId && row.dnsRecordId) {
      const token = await d.cf.tunnelToken(row.tunnelId);
      if (token) { await d.cf.configureTunnel(row.tunnelId, hostname, row.localPort); return { row: { ...row, hostname }, token }; }
      // The tunnel vanished on Cloudflare's side (manual delete / cleanup): fall through and re-provision, same hostname.
      if (row.dnsRecordId) await d.cf.deleteDns(row.dnsRecordId).catch(() => {});
    }
    let tunnelId: string | null = null;
    let dnsId: string | null = null;
    try {
      const t = await d.cf.createTunnel(`melon-${row.id.slice(0, 8)}-${randomId(4)}`);
      tunnelId = t.id;
      await d.cf.configureTunnel(t.id, hostname, row.localPort);
      dnsId = await d.cf.createCname(hostname, t.id);
      const next = { ...row, hostname, tunnelId: t.id, dnsRecordId: dnsId };
      await d.store.putEnvironment(next);
      return { row: next, token: t.token };
    } catch (e) {
      if (dnsId) await d.cf.deleteDns(dnsId).catch(() => {});
      if (tunnelId) await d.cf.deleteTunnel(tunnelId).catch(() => {});
      throw new HttpError(502, "provisioning_failed", `could not provision the tunnel: ${(e as Error).message}`);
    }
  }

  async function teardown(row: EnvironmentRow): Promise<void> {
    if (row.dnsRecordId) await d.cf.deleteDns(row.dnsRecordId).catch(() => {});
    if (row.tunnelId) await d.cf.deleteTunnel(row.tunnelId).catch(() => {});
  }

  async function body<T>(req: Request): Promise<T> {
    try { return (await req.json()) as T; } catch { throw new HttpError(400, "invalid_params", "invalid JSON"); }
  }

  async function route(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const m = req.method;

    if (m === "GET" && path === "/healthz") return json(200, { ok: true });
    if (m === "GET" && path === "/.well-known/melon-connect") {
      const c = d.config;
      return json(200, { version: 1, issuer: c.issuer, audience: c.audience, client_id: c.clientId, scopes: "openid profile email offline_access", domain: c.domain,
        authorization_endpoint: c.authorizationEndpoint, token_endpoint: c.tokenEndpoint, device_authorization_endpoint: c.deviceEndpoint });
    }

    // ── environment owner (OIDC) endpoints ───────────────────────────────────────────────────────
    if (m === "POST" && path === "/v1/environments/challenge") {
      const c = await user(req);
      limit(`ch:${c.sub}`, 30, 60_000);
      const nonce = randomId();
      await d.store.putNonce(nonce, `register:${c.sub}`, now() + NONCE_TTL_MS);
      return json(200, { nonce, expiresAt: now() + NONCE_TTL_MS });
    }
    if (m === "POST" && path === "/v1/environments") {
      const c = await user(req);
      limit(`reg:${c.sub}`, 20, 60_000);
      const b = await body<{ environmentId: string; name: string; publicKey: string; nonce: string; signature: string; localPort: number }>(req);
      if (!UUID.test(b.environmentId ?? "") || typeof b.publicKey !== "string" || (() => { try { return fromB64u(b.publicKey).length !== 32; } catch { return true; } })()) throw new HttpError(400, "invalid_params", "invalid environment id or key");
      if (!Number.isInteger(b.localPort) || b.localPort < 1 || b.localPort > 65535) throw new HttpError(400, "invalid_params", "invalid port");
      // Proof the caller controls the environment's private key, bound to THIS account and a single-use nonce.
      if (!(await d.store.consumeNonce(b.nonce ?? "", `register:${c.sub}`, now()))) throw new HttpError(401, "unauthenticated", "stale or reused challenge");
      if (!(await verifyEd25519(b.publicKey, registerMessage(b.environmentId, b.nonce, c.sub), b.signature ?? ""))) throw new HttpError(401, "unauthenticated", "environment key proof failed");
      const existing = await d.store.getEnvironment(b.environmentId);
      if (existing && existing.owner !== c.sub) throw new HttpError(409, "conflict", "this environment is registered to another account");
      const t = now();
      const row: EnvironmentRow = {
        id: b.environmentId, owner: c.sub, name: String(b.name ?? "environment").slice(0, 80), publicKey: b.publicKey, fingerprint: await fingerprintOf(b.publicKey),
        hostname: existing?.hostname ?? null, tunnelId: existing?.tunnelId ?? null, dnsRecordId: existing?.dnsRecordId ?? null, localPort: b.localPort,
        createdAt: existing?.createdAt ?? t, lastSeenAt: t, revokedAt: null,
      };
      await d.store.putEnvironment(row);
      const { row: done, token } = await ensureTunnel(row);
      await d.store.audit("environment.registered", { env: row.id, sub: c.sub });
      return json(200, { environmentId: done.id, hostname: done.hostname, tunnelToken: token });
    }
    if (m === "GET" && path === "/v1/environments") {
      const c = await user(req);
      const rows = await d.store.listByOwner(c.sub);
      return json(200, { environments: await Promise.all(rows.map(async (r) => ({ environmentId: r.id, name: r.name, hostname: r.hostname, fingerprint: r.fingerprint, online: await d.hub.isOnline(r.id), lastSeenAt: r.lastSeenAt }))) });
    }
    const em = /^\/v1\/environments\/([^/]+)(?:\/(connect|recover|control|recover-challenge))?$/.exec(path);
    if (em) {
      const envId = decodeURIComponent(em[1]!);
      const action = em[2];

      if (m === "POST" && action === "connect") {
        const c = await user(req);
        limit(`conn:${c.sub}`, 20, 60_000);
        const b = await body<{ clientPublicKey: string; deviceName?: string }>(req);
        try { if (fromB64u(b.clientPublicKey ?? "").length !== 32) throw 0; } catch { throw new HttpError(400, "invalid_params", "invalid client key"); }
        const env = await d.store.getEnvironment(envId);
        // Not found and not-yours are indistinguishable: never reveal other accounts' environments.
        if (!env || env.owner !== c.sub || env.revokedAt) throw new HttpError(404, "not_found", "environment not found");
        if (!env.hostname) throw new HttpError(409, "conflict", "environment has no tunnel; re-register it");
        if (!(await d.hub.isOnline(env.id))) throw new HttpError(503, "environment_offline", "the environment is offline (is melon-core connect running on the host?)");
        let cred: { token: string; expiresAt: number };
        try { cred = await d.hub.requestBootstrap(env.id, { clientPublicKey: b.clientPublicKey, sub: c.sub, deviceName: String(b.deviceName ?? "device").slice(0, 80) }); }
        catch (e) { throw new HttpError(504, "bootstrap_failed", `the environment did not issue a credential: ${(e as Error).message}`); }
        await d.store.audit("environment.connect", { env: env.id, sub: c.sub });
        return json(200, { environmentId: env.id, name: env.name, hostname: env.hostname, url: `https://${env.hostname}`, publicKey: env.publicKey, fingerprint: env.fingerprint, token: cred.token, expiresAt: cred.expiresAt });
      }

      if (m === "DELETE" && !action) {
        const c = await user(req);
        const env = await d.store.getEnvironment(envId);
        if (!env || env.owner !== c.sub) throw new HttpError(404, "not_found", "environment not found");
        await teardown(env);
        await d.store.putEnvironment({ ...env, revokedAt: now(), tunnelId: null, dnsRecordId: null });
        await d.hub.disconnect(env.id).catch(() => {});
        await d.store.audit("environment.revoked", { env: env.id, sub: c.sub });
        return json(200, { ok: true });
      }

      // ── environment-key authenticated endpoints (headless hosts recover without a user token) ────────
      if (m === "POST" && action === "recover-challenge") {
        limit(`rc:${envId}`, 10, 60_000);
        const env = await d.store.getEnvironment(envId);
        if (!env || env.revokedAt) throw new HttpError(404, "not_found", "environment not found");
        const nonce = randomId();
        await d.store.putNonce(nonce, `recover:${envId}`, now() + NONCE_TTL_MS);
        return json(200, { nonce });
      }
      if (m === "POST" && action === "recover") {
        limit(`rec:${envId}`, 10, 60_000);
        const b = await body<{ nonce: string; signature: string; localPort?: number }>(req);
        const env = await d.store.getEnvironment(envId);
        if (!env || env.revokedAt) throw new HttpError(404, "not_found", "environment not found");
        if (!(await d.store.consumeNonce(b.nonce ?? "", `recover:${envId}`, now()))) throw new HttpError(401, "unauthenticated", "stale or reused challenge");
        if (!(await verifyEd25519(env.publicKey, recoverMessage(envId, b.nonce), b.signature ?? ""))) throw new HttpError(401, "unauthenticated", "environment key proof failed");
        const next = { ...env, lastSeenAt: now(), localPort: b.localPort && Number.isInteger(b.localPort) ? b.localPort : env.localPort };
        const { row, token } = await ensureTunnel(next);
        await d.store.putEnvironment({ ...row, lastSeenAt: now() });
        await d.store.audit("environment.recovered", { env: envId });
        return json(200, { environmentId: envId, hostname: row.hostname, tunnelToken: token });
      }
      if (action === "control" && req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const env = await d.store.getEnvironment(envId);
        if (!env || env.revokedAt || !d.control) throw new HttpError(404, "not_found", "environment not found");
        return d.control(envId, req); // authenticated in-channel with the environment key
      }
    }
    throw new HttpError(404, "not_found", "no such endpoint");
  }

  /** Scheduled cleanup: abandoned allocations are released; leaked tunnels (crashed registrations) are swept. */
  async function cleanup(): Promise<{ released: string[]; swept: string[]; purged: string[] }> {
    const t = now();
    const released: string[] = [], swept: string[] = [], purged: string[] = [];
    const rows = await d.store.listAll();
    const cutoff = t - d.config.abandonDays * 86_400_000;
    for (const r of rows) {
      if (r.revokedAt && r.revokedAt < t - 7 * 86_400_000) { await teardown(r); await d.store.deleteEnvironment(r.id); purged.push(r.id); continue; }
      if (!r.revokedAt && r.tunnelId && r.lastSeenAt < cutoff && !(await d.hub.isOnline(r.id))) {
        await teardown(r);
        await d.store.putEnvironment({ ...r, tunnelId: null, dnsRecordId: null }); // kept: `recover` re-provisions with the same hostname
        released.push(r.id);
      }
    }
    const known = new Set((await d.store.listAll()).map((r) => r.tunnelId).filter(Boolean));
    for (const tun of await d.cf.listTunnels()) {
      // Only tunnels we own (melon- prefix), unreferenced for > 1h (so an in-flight registration is never swept).
      if (!known.has(tun.id) && tun.createdAt < t - 3_600_000) { await d.cf.deleteTunnel(tun.id).catch(() => {}); swept.push(tun.id); }
    }
    await d.store.gcNonces(t);
    return { released, swept, purged };
  }

  return {
    async fetch(req: Request): Promise<Response> {
      try { return await route(req); }
      catch (e) {
        if (e instanceof HttpError) return json(e.status, { ok: false, error: { code: e.code, message: e.message } });
        return json(500, { ok: false, error: { code: "internal", message: "internal error" } });
      }
    },
    cleanup,
  };
}
