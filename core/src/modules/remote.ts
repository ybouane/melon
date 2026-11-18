/**
 * Melon Server RPC (this Core as a server), plus the client side (this Core reaching other servers, delegated to the
 * EnvironmentSupervisor).
 *
 *   remote.*    this machine's shell only (authz: `admin`, several local-only): server facts, exposure, tunnel, endpoint,
 *               discovery publishing, cloud registration statement, per-Space revocation.
 *   devices.*   authorized devices: list / rename / permissions / revoke / pre-authorize. Needs `devices`.
 *   pairing.*   invitations and approvals. Needs `devices`.
 *
 * Remote callers reach `devices.*` / `pairing.*` with `__caller` set by the transport (their device row id), so every
 * change is attributed. The local shell has no `__caller` and acts as `local`.
 */
import { homedir, hostname, platform, arch } from "node:os";
import { RpcError, type Scope } from "@melon/rpc-protocol";
import QRCode from "qrcode";
import { CORE_VERSION } from "../version.js";
import type { CoreContext } from "../ctx.js";
import { DEFAULT_DEVICE_SCOPES } from "../remote/authority.js";
import type { RemoteRuntime } from "../remote/runtime.js";
import type { RemoteClientHandlers } from "../remote/clientHandlers.js";
import { accountId as cloudAccountId, registerServer, setCloudBuild } from "../remote/cloud.js";
import type { CoreModule, Handlers } from "./module.js";

type Caller = { rowId: string; scopes: Scope[] } | undefined;
const callerOf = (p: unknown): Caller => (p && typeof p === "object" ? ((p as { __caller?: Caller }).__caller ?? undefined) : undefined);
const actor = (p: unknown): string => callerOf(p)?.rowId ?? "local";
const defaultScopes = (): Scope[] => [...DEFAULT_DEVICE_SCOPES];

export function remoteModule(ctx: CoreContext, runtime: RemoteRuntime | null, client: RemoteClientHandlers | null): CoreModule {
  const need = (): RemoteRuntime => {
    if (!runtime) throw new RpcError("unavailable", "Melon Server state is unavailable (better-sqlite3 failed to load)");
    return runtime;
  };
  /** A remote approver can't hand out more than it holds itself. */
  const capScopes = (p: unknown, scopes?: Scope[]): Scope[] | undefined => {
    const c = callerOf(p);
    if (!c || !scopes || c.scopes.includes("*")) return scopes;
    return scopes.filter((s) => c.scopes.includes(s));
  };
  const withOnline = () => {
    const r = need();
    const online = new Map<string, number>();
    for (const s of r.servers()) for (const [k, v] of s.onlineCounts()) online.set(k, (online.get(k) ?? 0) + v);
    return r.authority.list().map((d) => ({ ...d, online: online.get(d.deviceId) ?? 0 }));
  };

  const handlers: Handlers = {
    "remote.info": () => ({
      home: homedir(),
      hostname: hostname(),
      platform: platform(),
      arch: arch(),
      version: CORE_VERSION,
      ...(runtime
        ? {
            environmentId: runtime.identity.file.environmentId,
            serverId: runtime.identity.serverId,
            publicKey: runtime.identity.file.publicKey,
            fingerprint: runtime.identity.displayFingerprint,
          }
        : {}),
    }),
    /** Remote access for this machine: `{tunnel?, direct?, directPort?}` → settings + live status. */
    "remote.access": async (p: { tunnel?: boolean; direct?: boolean; directPort?: number } = {}) => {
      const r = need();
      const patch: Record<string, unknown> = {};
      for (const k of ["tunnel", "direct", "directPort"] as const) if (p[k] !== undefined) patch[k] = p[k];
      const settings = Object.keys(patch).length ? await r.configure(patch) : r.settings;
      return { settings, tunnel: r.tunnel.status, endpoint: r.endpoint(), listening: !!r.server };
    },
    /** The current signed lease (also how a peer — an SSH or LAN session — learns a new tunnel address). */
    "remote.endpoint": () => need().endpoint(),
    /** Statement for registering this server with a Melon Cloud account (the desktop sends it to the cloud). */
    "remote.attest": ({ accountId }: { accountId: string }) => need().attest(accountId),
    /** The app's Melon Cloud session: discovery for every server, and publishing for this machine while it serves a
     *  synced Space (`publishLocal`). Signing out stops both. */
    "remote.cloudSession": async (p: { url: string; accessToken: string; version: string; buildKey?: string; publishLocal: boolean } | { signedOut: true }) => {
      if ("signedOut" in p) {
        client?.setCloud?.(null);
        if (runtime?.settings.publish) await runtime.setCloudDiscovery(null);
        return { discovery: false, publishing: [] };
      }
      if (p.buildKey) setCloudBuild({ version: String(p.version ?? ""), key: p.buildKey });
      const base = new URL(p.url).origin;
      client?.setCloud?.({ base, token: p.accessToken });
      let publishing: string[] = runtime?.publisher.sinkNames ?? [];
      const r = runtime;
      if (r && p.publishLocal && !r.settings.publish) {
        const a = r.attest(await cloudAccountId(base, p.accessToken));
        const { serverToken } = await registerServer(base, p.accessToken, { ...a, name: r.identity.file.name });
        publishing = await r.setCloudDiscovery({ url: base, serverToken });
      } else if (r && !p.publishLocal && r.settings.publish) publishing = await r.setCloudDiscovery(null);
      return { discovery: true, publishing };
    },
    "remote.discovery": async ({ cloud }: { cloud: { url: string; serverToken: string } | null }) => ({ publishing: await need().setCloudDiscovery(cloud) }),
    "remote.revokeSpaceAccess": (p: { spaceId: string; deviceIds?: string[] }) => need().revokeSpaceAccess(p, actor(p)),

    "devices.list": () => withOnline(),
    "devices.rename": (p: { deviceId: string; name: string }) => need().authority.rename(p.deviceId, p.name, actor(p)),
    "devices.setPermissions": (p: { deviceId: string; scopes: string[]; spaces?: string[] | null }) => {
      const scopes = capScopes(p, p.scopes as Scope[]) ?? [];
      need().authority.setPermissions(p.deviceId, { scopes, ...(p.spaces ? { spaces: p.spaces } : {}) }, actor(p));
    },
    "devices.revoke": (p: { deviceId: string }) => {
      if (callerOf(p)?.rowId === p.deviceId) throw new RpcError("invalid_params", "a device can't revoke itself here; remove it from another device");
      need().authority.revoke(p.deviceId, actor(p));
    },
    /** Authorize a device by its keys before it connects (approving an access request that came through Melon Cloud). */
    "devices.preauthorize": (p: { edPub: string; clientId?: string; encPub?: string; name: string; platform?: string; scopes?: string[]; spaces?: string[] }) =>
      need().authority.preauthorize(
        { edPub: p.edPub, clientId: p.clientId, encKey: p.encPub, name: p.name, platform: p.platform },
        { scopes: capScopes(p, p.scopes as Scope[] | undefined) ?? capScopes(p, defaultScopes()) ?? defaultScopes(), ...(p.spaces ? { spaces: p.spaces } : {}) },
        actor(p),
      ),

    /** A pairing invitation (QR + link). Never pre-approved over the API: the new device always waits for approval. */
    "pairing.invite": async (p: { ttlSec?: number; scopes?: string[]; spaces?: string[]; label?: string } = {}) => {
      const inv = need().invite({ ttlSec: p.ttlSec, scopes: capScopes(p, p.scopes as Scope[] | undefined), spaces: p.spaces, label: p.label, createdBy: actor(p) });
      const { secret: _secret, ...pub } = inv;
      return { ...pub, qrSvg: await QRCode.toString(inv.link, { type: "svg", margin: 1 }) };
    },
    "pairing.pending": () => need().authority.pendingRequests(),
    "pairing.approve": (p: { requestId: string; scopes?: string[]; spaces?: string[] }) =>
      need().authority.approve(p.requestId, actor(p), { scopes: capScopes(p, p.scopes as Scope[] | undefined), ...(p.spaces ? { spaces: p.spaces } : {}) }),
    "pairing.deny": (p: { requestId: string }) => need().authority.deny(p.requestId, actor(p)),
    "pairing.revokeInvitations": () => need().authority.revokeInvitations(),
  };
  if (client) Object.assign(handlers, client.handlers);
  return { name: "remote", handlers, dispose: () => client?.dispose() };
}
