/** Minimal structural types for the Cloudflare bindings we use (keeps the code testable in plain Node). */
export interface D1Result<T = unknown> { results?: T[]; success: boolean; meta?: { changes?: number } }
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
}
export interface D1Database { prepare(sql: string): D1PreparedStatement; batch(stmts: D1PreparedStatement[]): Promise<D1Result[]> }
export interface DurableObjectStub { fetch(input: string | Request, init?: RequestInit): Promise<Response> }
export interface DurableObjectNamespace { idFromName(name: string): unknown; get(id: unknown): DurableObjectStub }

export interface Env {
  DB: D1Database;
  ENV_HUB: DurableObjectNamespace;
  /** OIDC issuer (Clerk / Auth0 / any OIDC provider), e.g. https://example.clerk.accounts.dev */
  OIDC_ISSUER: string;
  /** Expected token audience (the Melon Connect API identifier). */
  OIDC_AUDIENCE: string;
  /** Public OAuth client id for Melon clients (Authorization Code + PKCE and Device Grant). */
  OAUTH_CLIENT_ID: string;
  /** Optional overrides when the IdP's discovery document is not at the issuer. */
  OIDC_AUTHORIZATION_ENDPOINT?: string;
  OIDC_TOKEN_ENDPOINT?: string;
  OIDC_DEVICE_ENDPOINT?: string;
  CF_ACCOUNT_ID: string;
  CF_ZONE_ID: string;
  /** Domain under which stable hostnames are minted, e.g. connect.example.com -> <id>.connect.example.com */
  CONNECT_DOMAIN: string;
  /** Secret: API token with Tunnel:Edit + DNS:Edit. */
  CF_API_TOKEN: string;
  ABANDON_DAYS?: string;
}

export type Claims = { sub: string; iss: string; aud: string | string[]; exp: number; email?: string; [k: string]: unknown };

export interface EnvironmentRow {
  id: string;
  owner: string;
  name: string;
  publicKey: string;
  fingerprint: string;
  hostname: string | null;
  tunnelId: string | null;
  dnsRecordId: string | null;
  localPort: number;
  createdAt: number;
  lastSeenAt: number;
  revokedAt: number | null;
}

export interface Store {
  getEnvironment(id: string): Promise<EnvironmentRow | null>;
  listByOwner(owner: string): Promise<EnvironmentRow[]>;
  listAll(): Promise<EnvironmentRow[]>;
  putEnvironment(row: EnvironmentRow): Promise<void>;
  deleteEnvironment(id: string): Promise<void>;
  /** Issue a single-use nonce; `consumeNonce` returns true exactly once, before expiry. */
  putNonce(nonce: string, scope: string, expiresAt: number): Promise<void>;
  consumeNonce(nonce: string, scope: string, now: number): Promise<boolean>;
  gcNonces(now: number): Promise<void>;
  audit(event: string, detail: Record<string, unknown>): Promise<void>;
}

export interface CloudflareApi {
  createTunnel(name: string): Promise<{ id: string; token: string }>;
  tunnelToken(id: string): Promise<string | null>;
  configureTunnel(id: string, hostname: string, localPort: number): Promise<void>;
  deleteTunnel(id: string): Promise<void>;
  createCname(hostname: string, tunnelId: string): Promise<string>;
  deleteDns(recordId: string): Promise<void>;
  /** Tunnel names we own (prefix `melon-`), for the orphan sweep. */
  listTunnels(): Promise<{ id: string; name: string; createdAt: number }[]>;
}

/** Reaches the environment's outbound control connection (a Durable Object in production). */
export interface Hub {
  isOnline(envId: string): Promise<boolean>;
  requestBootstrap(envId: string, req: { clientPublicKey: string; sub: string; deviceName: string }): Promise<{ token: string; expiresAt: number }>;
  disconnect(envId: string): Promise<void>;
}
