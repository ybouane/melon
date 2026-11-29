/**
 * Melon Remote contract (T3-style environments). An ENVIRONMENT is a Core that owns execution and durable
 * state (identified by a persistent `environmentId` + signing key); a ROUTE is only how a client reaches it
 * (LAN, VPN, SSH tunnel, relay). These types are shared by the Core's authenticated HTTP/WebSocket server,
 * the connection supervisor and the shell.
 */

/** Wire protocol version spoken by this build, and the oldest peer it still interoperates with. */
export const REMOTE_PROTOCOL_VERSION = 2;
export const REMOTE_MIN_PROTOCOL_VERSION = 2;

/** Optional features a Core advertises in `/v1/identity` so clients negotiate instead of assuming. */
export const CORE_CAPABILITIES = [
  "secure.noise",
  "rpc.ws",
  "rpc.deadlines",
  "rpc.cancel",
  "events.replay",
  "agents.durable",
  "pty.persistent",
  "pairing.approval",
  "ports.forward",
  "pty.flow",
  "endpoint.lease",
  /** `remote.selfUpdate`: the server updates itself to a signed release over the session (no SSH needed). */
  "service.update",
] as const;
export type CoreCapability = (typeof CORE_CAPABILITIES)[number];

/** Typed RPC error codes (retryable ones are safe to repeat for idempotent calls). */
export type RpcErrorCode =
  | "unauthenticated"
  | "permission_denied"
  | "not_found"
  | "invalid_params"
  | "deadline_exceeded"
  | "cancelled"
  | "unavailable"
  | "rate_limited"
  | "version_mismatch"
  | "environment_mismatch"
  | "conflict"
  /** Agents (docs/AGENT-SESSIONS.md §12): a turn is running and the dispatch mode doesn't wait for it. */
  | "busy"
  /** Agents: the native session is open or running in another process (Claude Code, Codex, another Melon). `details`
   *  is a NativeSessionBusyDetails: who holds it and what to offer instead (Follow, Queue, Fork, Take over). */
  | "native_session_busy"
  /** Agents (MCP): the caller's access level doesn't allow it. */
  | "forbidden"
  | "internal";

const RETRYABLE: ReadonlySet<RpcErrorCode> = new Set(["unavailable", "rate_limited", "deadline_exceeded"]);

export class RpcError extends Error {
  readonly code: RpcErrorCode;
  readonly retryable: boolean;
  constructor(
    code: RpcErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    this.retryable = RETRYABLE.has(code);
  }
  toJSON(): { code: RpcErrorCode; message: string; retryable: boolean; details?: Record<string, unknown> } {
    return { code: this.code, message: this.message, retryable: this.retryable, details: this.details };
  }
}

/** Permission scopes a device session may hold. `*` is the full-trust local scope. */
export type Scope =
  | "*"
  | "spaces"
  | "fs"
  | "git"
  | "pty"
  | "agents"
  | "search"
  | "lsp"
  | "notes"
  | "tasks"
  | "mcp"
  | "secrets"
  | "ports"
  | "devices"
  | "admin";
export const ALL_REMOTE_SCOPES: Scope[] = [
  "spaces",
  "fs",
  "git",
  "pty",
  "agents",
  "search",
  "lsp",
  "notes",
  "tasks",
  "mcp",
  "ports",
];

/** Public, unauthenticated description of an environment (`GET /v1/identity`). */
export interface EnvironmentIdentity {
  environmentId: string;
  /** Ed25519 public key (raw 32 bytes, base64url) used to verify signed challenges. */
  publicKey: string;
  /** SHA-256 of the public key (hex): the stable fingerprint users compare / clients pin. */
  fingerprint: string;
  name: string;
  platform: string;
  arch: string;
  coreVersion: string;
  protocol: { version: number; min: number };
  capabilities: string[];
  /** SHA-256 (hex) of the TLS certificate when the server terminates TLS itself. */
  tlsFingerprint?: string;
  /** How this process was started: a persistent service, or a temporary process launched by a client. */
  managedBy: "service" | "ephemeral" | "foreground";
}

export interface HealthStatus {
  ok: boolean;
  /** `ready` flips true once every module finished init(); `/v1/ready` returns 503 until then. */
  ready: boolean;
  uptimeSec: number;
  environmentId: string;
}

export interface PairRequest {
  /** One-time token from a pairing URL / QR code / bootstrap file. */
  token: string;
  /** The client device's Ed25519 public key (raw, base64url). */
  devicePublicKey: string;
  deviceName: string;
  /** Environment the client believes it is pairing with (rejected on mismatch). */
  environmentId: string;
  /** Ed25519 signature by the device key over `melon-pair|<environmentId>|<sha256(token)>|<devicePublicKey>`:
   *  proves the client holds the private key and binds the token to this environment + identity. */
  proof: string;
}

export interface SessionInfo {
  /** Opaque bearer token (signed by the environment key). */
  token: string;
  /** Absolute expiry, ms since epoch. */
  expiresAt: number;
  sessionId: string;
  deviceId: string;
  scopes: Scope[];
}

export interface DeviceInfo {
  /** The server's row id for this device (stable; what revocation and permission calls take). */
  deviceId: string;
  /** The id the device chose for itself (protocol v2). */
  clientId?: string;
  name: string;
  platform?: string;
  /** Ed25519 identity key (raw, base64url). */
  publicKey: string;
  /** X25519 key grants are sealed to (protocol v2). */
  encPublicKey?: string;
  /** Human-comparable fingerprint of the identity key. */
  fingerprint?: string;
  scopes: Scope[];
  /** Space ids this device may touch; absent = unrestricted (every pairing made before Melon Mobile). */
  spaces?: string[];
  createdAt: number;
  lastSeenAt: number;
  revokedAt?: number;
  /** Who approved it: a device row id, `ssh-bootstrap`, `admin-cli`, `legacy`. */
  approvedBy?: string;
  /** Live secure sessions right now. */
  online?: number;
  /** Why the row exists (docs/ACCOUNT-ACCESS.md): `ssh` and `local` hold real credentials; `account`, `grant` don't. */
  basis?: DeviceBasis;
  /** For `account` rows: the account epoch it last proved. */
  accountEpoch?: number;
  /** Legacy: when an `ssh` row last proved its SSH login (older servers expired it after 14 days; no longer used). */
  sshProvenAt?: number;
}

export type DeviceBasis = "ssh" | "account" | "grant" | "local";

/** A server's account access: every device of the account (holding the keyring) may open these Spaces. */
export interface AccountAccessInfo {
  epoch: number;
  /** Ed25519 public key derived from the account key of `epoch` for this server. */
  accessPub: string;
  /** Server Space ids. */
  spaces: string[];
  setBy: string;
  setAt: number;
}

/** A device waiting for approval (it used a valid invitation; an authorized device must accept or deny it). */
export interface PairingRequest {
  requestId: string;
  name: string;
  platform: string;
  publicKey: string;
  fingerprint: string;
  /** Six words both screens show, for comparing at a glance. */
  words: string;
  /** What the invitation offered; the approver may narrow it. */
  scopes: Scope[];
  spaces?: string[];
  expiresAt: number;
}

/** A pairing invitation (QR / link). The secret is shown once and stored only as a hash. */
export interface Invitation {
  id: string;
  /** `melon://pair?v=2&…` — everything a device needs, no cloud involved. */
  link: string;
  expiresAt: number;
  scopes: Scope[];
  spaces?: string[];
  preApproved: boolean;
}

/** One way a granted device can reach the environment (Melon Mobile). */
export interface GrantRoute {
  kind: "lan" | "tailscale" | "relay";
  /** https://<ip>:<port> for lan/tailscale; wss://<cloud>/v1/connect/dial/<environmentId> for relay. */
  url: string;
  tlsFingerprint: string;
}

/** What the owner hands a device through Melon Cloud to pair with ONE Space of its environment. */
export interface GrantPairing {
  /** `melon-pair://…` one-time link; the token is bound to the grantee's key and restricted to the Space. */
  url: string;
  environmentId: string;
  /** Environment key fingerprint (sha256 hex of the Ed25519 public key). */
  fingerprint: string;
  /** sha256 hex of the TLS certificate (DER). Clients pin it and ignore hostnames. */
  tlsFingerprint: string;
  expiresAt: number;
  routes: GrantRoute[];
}

/** Client → server `hello` on a WebSocket, and the server's reply. */
export interface WsHello {
  t: "hello";
  protocol: number;
  clientName?: string;
  /** Resume event delivery after this sequence number (event replay). */
  resumeFromSeq?: number;
}
export interface WsWelcome {
  t: "welcome";
  protocol: number;
  environmentId: string;
  capabilities: string[];
  /** Highest event sequence the server has emitted; the client resyncs everything after its own. */
  headSeq: number;
  /** True when the replay buffer could not cover `resumeFromSeq` — the client must refetch state. */
  gap: boolean;
}

// ── Connection-manager (client side) types, surfaced to the shell via `remote.*` RPC ─────────────

/** `direct` = LAN/Tailscale, `tunnel` = Cloudflare Quick Tunnel, `ssh` = an `ssh -L` forward this device sets up. The
 *  v1 kinds (`lan`, `vpn`, `relay`) still decode; `lan`/`vpn` are treated as `direct`, `relay` is dropped. */
export type RouteKind = "direct" | "tunnel" | "ssh" | "local" | "lan" | "vpn" | "relay";
export type RouteState = "unknown" | "probing" | "healthy" | "unhealthy" | "denied";

export interface RouteConfig {
  id: string;
  kind: RouteKind;
  /** Lower = preferred. Users reorder routes; the supervisor walks them in this order. */
  priority: number;
  enabled: boolean;
  /** `ws(s)://host[:port]` base for direct/tunnel; the ssh alias for `ssh`. */
  url?: string;
  sshHost?: string;
  /** Where the URL came from: a pairing link, a signed lease (and its generation), or typed by hand. */
  source?: "pairing" | "lease" | "manual" | "ssh" | "bonjour";
  /** A direct route's network (from the server's lease, or `lan` for a Bonjour find). */
  via?: "lan" | "tailnet" | "ipv6" | "mapped";
}

/** Router port mapping (NAT-PMP / UPnP), when this server has it on. */
export interface PortMappingInfo {
  state: "off" | "mapping" | "mapped" | "failed";
  mapping?: { externalIp: string; externalPort: number; protocol: "nat-pmp" | "upnp" };
  reason?: string;
  since?: number;
  at?: number;
}

/** The route a live session uses right now, for the person: "Local network · 4 ms", "Cloudflare tunnel · 85 ms". */
export interface ActiveRouteInfo {
  kind: RouteKind;
  via?: "lan" | "tailnet" | "ipv6" | "mapped";
  /** The address it connects to (host only), or the SSH host. */
  host?: string;
  /** Round trip over the session (the encrypted channel's own pings), else the route's last probe. */
  latencyMs?: number;
  /** Where the address came from (a Bonjour find, the server's lease, …). */
  source?: RouteConfig["source"];
}

export interface RouteStatus extends RouteConfig {
  state: RouteState;
  latencyMs?: number;
  error?: string;
  checkedAt?: number;
}

export type EnvironmentConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting" | "error";

/** How a remote Space is reaching its host right now (sidebar status). `via` says whether a Melon environment (a
 *  Core running on the host, T3-style) or plain per-command SSH serves it. */
export interface SpaceConnection {
  spaceId: string;
  host?: string;
  environmentId?: string;
  via: "environment" | "ssh";
  /** `offline` = unreachable and retrying; `disconnected` = the user disconnected it. */
  state: "connected" | "connecting" | "reconnecting" | "offline" | "disconnected";
  detail?: string;
  /** When the current state began (ms). */
  since: number;
  /** When the next automatic retry happens (ms), while offline. */
  retryAt?: number;
  /** Melon stopped retrying by itself (a problem only the person can fix, or too many failures in a row): `detail`
   *  says why and Connect tries again. */
  stopped?: boolean;
  /** The failure's kind when stopped ("missing-library", "ssh-auth", "key-changed", "incompatible", …). */
  failure?: string;
  /** While connected: how (the route, its network and latency). */
  route?: ActiveRouteInfo;
}

export interface EnvironmentSummary {
  environmentId: string;
  name: string;
  fingerprint: string;
  state: EnvironmentConnectionState;
  activeRoute?: RouteKind;
  /** The live route in detail (network, address, latency). */
  active?: ActiveRouteInfo;
  routes: RouteStatus[];
  coreVersion?: string;
  platform?: string;
  /** Whether Melon started this remote process (ephemeral) or it is an installed/persistent service. */
  managedBy?: "service" | "ephemeral" | "foreground";
  lastError?: string;
  sshHost?: string;
  /** `ms2_…` and the pinned identity key. */
  serverId?: string;
  edPub?: string;
  /** The server answered with a DIFFERENT identity key: the link is stopped until the person verifies the new one
   *  (show both fingerprints; `remote.acceptIdentity` pins it). */
  keyChanged?: { presented?: string; presentedFingerprint?: string; at: number };
  /** Revocations waiting for this server to be reachable. */
  pendingRevocations?: number;
  /** Where its current addresses come from. */
  addressSource?: "lease" | "pairing" | "manual" | "ssh";
  /** This server runs an older Melon Server than this Melon and couldn't be updated by itself: offer "Update…"
   *  (`remote.updateEnvironment`). `needsSignIn`: that update goes over SSH and will ask for the SSH password. */
  serverUpdate?: { from?: string; to: string; needsSignIn: boolean; reason?: string };
  /** The Spaces on this device that live on this server (none: it isn't used, and isn't connected until something needs it). */
  spaces?: { spaceId: string; name: string; icon?: string; accent?: string }[];
  /** Not connected because no Space uses it (Connect, or a Space that needs it, connects it). */
  idle?: boolean;
}

export interface ServiceStatus {
  manager: "systemd" | "launchd" | "windows-service" | "scheduled-task" | "none";
  installed: boolean;
  running: boolean;
  detail?: string;
}

export interface ConnectStatus {
  signedIn: boolean;
  account?: string;
  /** Device-grant prompt while a headless sign-in is pending. */
  userCode?: string;
  verificationUri?: string;
  registered: boolean;
  hostname?: string;
  tunnel?: "stopped" | "starting" | "running" | "error";
  error?: string;
}

// ── protocol v2: endpoints, tunnel, settings ───────────────────────────────────────────────────────────

/** A server-signed statement of where it can be reached (docs/REMOTE-PROTOCOL.md §7). */
export interface SignedServerEndpoint {
  v: 1;
  serverId: string;
  generation: number;
  issuedAt: number;
  expiresAt: number;
  urls: { kind: "tunnel" | "direct"; url: string; via?: "lan" | "tailnet" | "ipv6" | "mapped" }[];
  sig: string;
}

export interface TunnelStatusInfo {
  state: "stopped" | "starting" | "running" | "restarting" | "error";
  url?: string;
  since?: number;
  restarts: number;
  error?: string;
}

/** How this server's lease publishing to Melon Cloud is going (`remote.discoveryStatus`, `melon-service doctor`). */
export interface DiscoveryStatusInfo {
  /** Where it publishes (null = not linked to an account). `leaseKeyId` identifies the lease key (a hash, never the key). */
  cloud: { url: string; sealed: boolean; leaseKeyId?: string; account?: string; linkedAt?: number } | null;
  /** `idle` (nothing to publish yet: no address), `ok`, `retrying` (cloud unreachable), `rejected` (the cloud refused
   *  the server credential: a signed-in device with credentials must link it again). */
  state: "off" | "idle" | "ok" | "retrying" | "rejected";
  lastPublished?: { generation: number; issuedAt: number; at: number; empty?: boolean };
  lastError?: { message: string; at: number; code?: string };
  nextRetryAt?: number;
  failures?: number;
}

export interface RemoteSettingsInfo {
  tunnel: boolean;
  direct: boolean;
  directPort?: number;
  publish: boolean;
}
