/**
 * Melon Cloud as an OPTIONAL discovery service (docs/REMOTE-PROTOCOL.md §8). Only builds configured for the
 * hosted service use it; a self-built Melon never reaches this code. Melon Cloud never carries terminal, agent or file traffic and is
 * never asked whether a device may use a server — it stores signed endpoint leases and lets the account's devices find them.
 *
 *  - `CloudDiscovery` (client): GET the newest lease for a server registered to the account. The caller verifies it
 *    against the pinned key, so the cloud can't redirect anyone.
 *  - `CloudLeaseSink` (server): PUT/DELETE this server's lease with a SERVER-SCOPED credential (it can only update this
 *    server's endpoint record). A user token never reaches a server.
 *  - `registerServer` (desktop): bind a server to the account, proven by a statement the server signed (fetched over the
 *    authenticated SSH/secure session), and get that server credential back.
 */
import { createHmac } from "node:crypto";
import { RpcError } from "@melon/rpc-protocol";
import type { DiscoveryProvider, LeaseSink } from "./discovery.js";
import { openSealedLease, sealLease, type SignedServerEndpoint } from "./endpoint.js";

let buildOverride: { version: string; key: string } | null = null;
/** The shell hands its cloud configuration over RPC so it never lands in process.env (which every terminal and agent inherits). */
export function setCloudBuild(b: { version: string; key: string } | null): void {
  buildOverride = b && b.version && b.key && b.key.length >= 32 ? { version: b.version, key: b.key } : null;
}

/**
 * Move the shell-vended cloud credential out of `process.env` into memory, as the secret key is: every terminal, agent and
 * language server the Core starts inherits its environment, and the key must not reach them (or what they run).
 */
export function pinCloudBuildFromEnv(): void {
  const version = process.env.MELON_CLOUD_VERSION?.trim();
  const key = process.env.MELON_CLOUD_BUILD_KEY?.trim();
  if (version && key) setCloudBuild({ version, key });
  delete process.env.MELON_CLOUD_BUILD_KEY;
}

export function cloudBuild(env: NodeJS.ProcessEnv = process.env): { version: string; key: string } | null {
  const version = env.MELON_CLOUD_VERSION?.trim();
  const key = env.MELON_CLOUD_BUILD_KEY?.trim();
  if (version && key && key.length >= 32) return { version, key };
  return env === process.env ? buildOverride : null;
}

/** X-Melon-* headers: hex HMAC-SHA256(key, "<version>\n<unix s>\n<METHOD>\n<path>"). Throws without a build. */
export function cloudBuildHeaders(method: string, url: string): Record<string, string> {
  const b = cloudBuild();
  if (!b) throw new RpcError("unavailable", "Melon Cloud isn't available in this build of Melon");
  const ts = String(Math.floor(Date.now() / 1000));
  const path = new URL(url).pathname;
  const sig = createHmac("sha256", b.key).update(`${b.version}\n${ts}\n${method.toUpperCase()}\n${path}`).digest("hex");
  return { "x-melon-version": b.version, "x-melon-timestamp": ts, "x-melon-signature": sig };
}

async function api<T>(base: string, method: string, path: string, token: string, body?: unknown, f: typeof fetch = fetch): Promise<T> {
  const url = `${base.replace(/\/$/, "")}${path}`;
  // A server publishing its own lease authenticates with its server-scoped token alone: a remote server never has a
  // build key (the official app keeps it). Everything else is an official-build call.
  const build = token.startsWith("mst_") && !cloudBuild() ? {} : cloudBuildHeaders(method, url);
  const r = await f(url, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...build },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const j = (await r.json().catch(() => ({}))) as { error?: { message?: string; code?: string } } & T;
  if (!r.ok) {
    const code = r.status === 401 ? "unauthenticated" : r.status === 403 ? "permission_denied" : r.status === 404 ? "not_found" : r.status === 409 ? "conflict" : r.status === 429 ? "rate_limited" : "unavailable";
    const retryAfter = Number(r.headers.get("retry-after"));
    throw new RpcError(code, j.error?.message ?? `Melon Cloud: HTTP ${r.status}`, {
      status: r.status,
      ...(j.error?.code ? { cloudCode: j.error.code } : {}),
      ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterMs: retryAfter * 1000 } : {}),
    });
  }
  return j;
}

export class CloudDiscovery implements DiscoveryProvider {
  readonly name = "melon-cloud";
  constructor(
    private readonly base: string,
    private readonly token: () => Promise<string> | string,
    private readonly f: typeof fetch = fetch,
    /** The per-server lease key (from the account keyring's discovery key) to open sealed addresses. */
    private readonly leaseKeyFor?: (serverId: string) => Buffer | null,
  ) {}

  async resolve(serverId: string): Promise<SignedServerEndpoint | null> {
    try {
      const j = await api<{ lease: SignedServerEndpoint | null }>(this.base, "GET", `/v1/servers/${encodeURIComponent(serverId)}/endpoint`, await this.token(), undefined, this.f);
      if (j.lease?.box) {
        const key = this.leaseKeyFor?.(serverId);
        return key ? openSealedLease(j.lease, key) : null;
      }
      return j.lease ?? null;
    } catch (e) {
      if ((e as RpcError).code === "not_found") return null;
      throw e;
    }
  }
}

export class CloudLeaseSink implements LeaseSink {
  readonly name = "melon-cloud";
  constructor(
    private readonly base: string,
    private readonly serverToken: string,
    private readonly f: typeof fetch = fetch,
    /** This server's own lease key: addresses and the server's name are published sealed so Melon Cloud never sees
     *  them. Without it nothing is published (Melon Cloud refuses addresses in the clear since 2026-11-23): the server
     *  is reached over the device's session or SSH until a device holding the account key links it again. */
    private readonly seal?: { key: Buffer; sign: (m: string) => string; name?: () => string | null | undefined },
  ) {}

  /** Without a lease key: the lease taken down once (one an older build published in the clear), then nothing. */
  private clearedUnsealed = false;

  async publish(lease: SignedServerEndpoint): Promise<void> {
    if (!this.seal) {
      if (!this.clearedUnsealed) await this.unpublish(lease.serverId);
      this.clearedUnsealed = true;
      return;
    }
    const body = sealLease(this.seal.sign, lease, this.seal.key, this.seal.name?.());
    await api(this.base, "PUT", `/v1/servers/${encodeURIComponent(lease.serverId)}/endpoint`, this.serverToken, body, this.f);
  }
  async unpublish(serverId: string): Promise<void> {
    await api(this.base, "DELETE", `/v1/servers/${encodeURIComponent(serverId)}/endpoint`, this.serverToken, undefined, this.f);
  }
}

export interface Attestation {
  serverId: string;
  edPub: string;
  issuedAt: number;
  signature: string;
}

/**
 * Bind a server to the signed-in account (desktop side). Returns the server-scoped credential to hand to the server.
 * Only the attestation is sent: never the server's name (it travels sealed in the server's lease box, SYNC-E2E §6).
 * (Requires a Melon Cloud that no longer requires `name`: deployed before this build.)
 */
export async function registerServer(base: string, userToken: string, a: Attestation, f: typeof fetch = fetch): Promise<{ serverToken: string }> {
  const { serverId, edPub, issuedAt, signature } = a;
  return api<{ serverToken: string }>(base, "POST", "/v1/servers", userToken, { serverId, edPub, issuedAt, signature }, f);
}

export async function unregisterServer(base: string, userToken: string, serverId: string, f: typeof fetch = fetch): Promise<void> {
  await api(base, "DELETE", `/v1/servers/${encodeURIComponent(serverId)}`, userToken, undefined, f);
}

/** The signed-in account's id (what a server's registration statement names). */
export async function accountId(base: string, userToken: string, f: typeof fetch = fetch): Promise<string> {
  return (await api<{ account: { id: string } }>(base, "GET", "/v1/account", userToken, undefined, f)).account.id;
}

/** The servers registered to the signed-in account (`GET /v1/servers`): what an account device needs to find a server it
 *  has never paired with. `edPub` is checked against the server id by the caller (the id comes from the encrypted Space
 *  record, so Melon Cloud can't substitute a key). A server's name is read from its sealed lease (`sealedLeaseName`),
 *  never from a `name` an older Melon Cloud may still list in the clear. */
export async function listServers(base: string, userToken: string, f: typeof fetch = fetch): Promise<{ serverId: string; edPub: string; lease: SignedServerEndpoint | null }[]> {
  const j = await api<{ servers?: { serverId: string; edPub: string; lease?: SignedServerEndpoint | null }[] }>(base, "GET", "/v1/servers", userToken, undefined, f);
  return (j.servers ?? [])
    .filter((s) => typeof s?.serverId === "string" && typeof s.edPub === "string")
    .map((s) => ({ serverId: s.serverId, edPub: s.edPub, lease: s.lease ?? null }));
}
