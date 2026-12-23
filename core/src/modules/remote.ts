/**
 * Melon Server RPC (this Core as a server), plus the client side (this Core reaching other servers, delegated to the
 * EnvironmentSupervisor).
 *
 *   remote.*    this machine's shell only (authz: `admin`, several local-only): server facts, exposure, tunnel, endpoint,
 *               discovery publishing, cloud registration statement, per-Space revocation.
 *   devices.*   authorized devices: list / rename / permissions / revoke / pre-authorize. Needs `devices`.
 *   pairing.*   invitations and approvals. Needs `devices`.
 *   account.access.*  account access (docs/ACCOUNT-ACCESS.md): any device reads it; credential holders (SSH-enrolled
 *               devices, this machine) set or widen it; every other device may only narrow or clear it.
 *
 * Remote callers reach `devices.*` / `pairing.*` with `__caller` set by the transport (their device row id), so every
 * change is attributed. The local shell has no `__caller` and acts as `local`.
 */
import { homedir, hostname, platform, arch } from "node:os";
import { RpcError, type Scope } from "@melon/rpc-protocol";
import QRCode from "qrcode";
import { CORE_VERSION } from "../version.js";
import type { CoreContext } from "../ctx.js";
import { DEFAULT_DEVICE_SCOPES, type AccessActor } from "../remote/authority.js";
import type { RemoteRuntime } from "../remote/runtime.js";
import { needsCloudLink } from "../remote/discovery.js";
import { logDebug, logWarn } from "../log.js";
import { selfUpdate } from "../remote/selfUpdate.js";
import type { RemoteClientHandlers } from "../remote/clientHandlers.js";
import { accountId as cloudAccountId, registerServer, setCloudBuild } from "../remote/cloud.js";
import { seal } from "../secure/hpke.js";
import { deviceKeyStatement, envelopeStatement, leaseKey, openEnvelope, openJoinProfile } from "../secure/vault.js";
import { canon } from "../secure/session.js";
import { fromB64u } from "../remote/crypto.js";
import type { SignedServerEndpoint } from "../remote/endpoint.js";
import type { CoreModule, Handlers } from "./module.js";

type Caller = { rowId: string; scopes: Scope[]; basis?: string } | undefined;
const callerOf = (p: unknown): Caller => (p && typeof p === "object" ? ((p as { __caller?: Caller }).__caller ?? undefined) : undefined);
const actor = (p: unknown): string => callerOf(p)?.rowId ?? "local";
const accessActor = (p: unknown): AccessActor => {
  const c = callerOf(p);
  return c ? { kind: "device", rowId: c.rowId } : { kind: "local" };
};
const defaultScopes = (): Scope[] => [...DEFAULT_DEVICE_SCOPES];

export function remoteModule(ctx: CoreContext, runtime: RemoteRuntime | null, client: RemoteClientHandlers | null, runtimeError?: string | null): CoreModule {
  const need = (): RemoteRuntime => {
    // The real reason this Melon Server is off (unreadable identity key, SQLite unavailable…), not a guess.
    if (!runtime) throw new RpcError("unavailable", `Melon Server is off on this Mac: ${runtimeError ?? "its state couldn't be opened (see the Core log)"}`);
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

  /** Linking this Mac's own server to the account: one attempt chain at a time, retried with backoff while the cloud is
   *  unreachable; a newer session (or signing out) replaces it. */
  const local = { seq: 0, fails: 0, timer: null as NodeJS.Timeout | null };
  const stopLocalLink = (): void => {
    local.seq++;
    if (local.timer) clearTimeout(local.timer);
    local.timer = null;
  };
  const linkLocal = (s: { base: string; token: string; discoveryKey: Buffer | null }): void => {
    stopLocalLink();
    const seq = local.seq;
    local.fails = 0;
    const attempt = async (): Promise<void> => {
      const r = runtime;
      if (!r || seq !== local.seq) return;
      try {
        const account = await cloudAccountId(s.base, s.token);
        const lk = s.discoveryKey ? leaseKey(s.discoveryKey, r.identity.serverId).toString("base64url") : undefined;
        if (!needsCloudLink(r.discoveryStatus(), { url: s.base, account, leaseKey: lk })) return;
        const { serverToken } = await registerServer(s.base, s.token, r.attest(account));
        if (seq !== local.seq) return;
        await r.setCloudDiscovery({ url: s.base, serverToken, account, ...(lk ? { leaseKey: lk } : {}) });
      } catch (e) {
        if (seq !== local.seq) return;
        // An expired user token: the shell refreshes it and hands over a new session, which starts again.
        if ((e as RpcError).code === "unauthenticated") return logWarn("remote", "linking this Mac's server: the session expired", e);
        const delay = Math.min(10 * 60_000, (Number(process.env.MELON_LINK_RETRY_MS) || 5000) * 2 ** Math.min(local.fails++, 10));
        logWarn("remote", `linking this Mac's server to Melon Cloud failed; again in ${Math.round(delay / 1000)} s`, e);
        local.timer = setTimeout(() => void attempt(), Math.round(delay / 2 + Math.random() * (delay / 2)));
        local.timer.unref?.();
      }
    };
    void attempt();
  };

  client?.attachLocalServer?.(
    runtime
      ? {
          serverId: runtime.identity.serverId,
          authority: runtime.authority,
          ensureReachable: async () => {
            if (!runtime.settings.tunnel && !runtime.settings.direct) await runtime.configure({ tunnel: true });
          },
        }
      : null,
  );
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
    "remote.access": async (p: { tunnel?: boolean; direct?: boolean; directPort?: number; portMapping?: boolean; repairTunnel?: boolean } = {}) => {
      const r = need();
      const patch: Record<string, unknown> = {};
      for (const k of ["tunnel", "direct", "directPort", "portMapping"] as const) if (p[k] !== undefined) patch[k] = p[k];
      const settings = Object.keys(patch).length ? await r.configure(patch) : r.settings;
      // A client fell back to SSH because the tunnel didn't answer: get it working again (never turns it on).
      const repair = p.repairTunnel ? await r.repairTunnel() : undefined;
      return {
        settings,
        tunnel: r.tunnel.status,
        endpoint: r.endpoint(),
        listening: !!r.server,
        direct: r.directServer ? { port: r.directServer.port, addresses: r.directAddresses() } : null,
        portMapping: r.portMapper.status,
        // Windows Firewall blocks inbound connections to a program until the person allows it (its own prompt, once, with
        // administrator consent): Melon never edits firewall rules itself (docs/WINDOWS-DIRECT-ACCESS.md).
        ...(process.platform === "win32" && r.directServer ? { firewall: { platform: "windows", program: process.execPath, port: r.directServer.port } } : {}),
        ...(repair ? { repair } : {}),
      };
    },
    /**
     * Update this Melon Server to a signed release and restart onto it (docs/MELON-REMOTE.md, "Updates"): what a client
     * asks for over its session — through the tunnel — instead of reaching the host over SSH. `{version?, feed?, channel?}`
     * (no version: the newest release on `channel`, else on the server's own update channel); the
     * release's signature is checked against this server's own release key, so neither the client nor the feed is
     * trusted. Needs `admin` (a credential holder), like setting the server up.
     */
    "remote.selfUpdate": (p: { version?: string; feed?: string; channel?: string } = {}) => {
      need();
      return selfUpdate(p, {
        // Turns in flight, and agents still waiting on background work (a restart would stop it and lose their reply).
        busy: () =>
          [...ctx.runtime.agentRuns.values()].filter((x) => x.state === "thinking" || x.state === "running" || x.state === "waiting").length +
          (ctx.runtime.backgroundAgents?.() ?? 0),
        // boot() handles SIGTERM: dispose (flush terminal scrollback), then exit.
        stop: () => process.kill(process.pid, "SIGTERM"),
        log: (m) => logDebug("remote", `self-update: ${m}`),
      });
    },
    /** The current signed lease (also how a peer — an SSH or LAN session — learns a new tunnel address). */
    "remote.endpoint": () => need().endpoint(),
    /** Statement for registering this server with a Melon Cloud account (the desktop sends it to the cloud). */
    "remote.attest": ({ accountId }: { accountId: string }) => need().attest(accountId),
    /** The app's Melon Cloud session: discovery for every server, and publishing for this machine while it serves a
     *  synced Space (`publishLocal`). Signing out stops both. */
    "remote.cloudSession": async (p: { url: string; accessToken: string; version: string; buildKey?: string; publishLocal: boolean; discoveryKey?: string; accountAccess?: { epoch: number; keys: Record<string, string> }; notesKeys?: Record<string, string>; notesSpaces?: string[]; deviceId?: string } | { signedOut: true }) => {
      if ("signedOut" in p) {
        ctx.runtime.notesCloud?.(null);
        client?.setCloud?.(null);
        client?.setAccountAccess?.(null);
        stopLocalLink();
        if (runtime?.settings.publish) await runtime.setCloudDiscovery(null);
        return { discovery: false, publishing: [] };
      }
      if (p.buildKey) setCloudBuild({ version: String(p.version ?? ""), key: p.buildKey });
      const base = new URL(p.url).origin;
      const dk = p.discoveryKey ? Buffer.from(p.discoveryKey, "base64url") : null;
      const discoveryKey = dk && dk.length === 32 ? dk : null;
      client?.setCloud?.({ base, token: p.accessToken, discoveryKey });
      client?.setAccountAccess?.(p.accountAccess ?? null);
      // Notes sync runs in this Core with the notes keys alone (docs/NOTES.md §4); no keys = notes stay local and queue.
      ctx.runtime.notesCloud?.({ url: p.url, accessToken: p.accessToken, notesKeys: p.notesKeys, notesSpaces: p.notesSpaces, deviceId: p.deviceId });
      // This Mac's own server is linked to the account whenever its addresses can be sealed (the account's discovery
      // key is known: Melon Cloud learns nothing but that it exists), or while a synced Space runs here. In the
      // background, with retries: the shell never waits for Melon Cloud.
      const r = runtime;
      if (r && (p.publishLocal || discoveryKey)) linkLocal({ base, token: p.accessToken, discoveryKey });
      else if (r && r.settings.publish) {
        stopLocalLink();
        void r.setCloudDiscovery(null).catch((e) => logWarn("remote", "stopping cloud publishing", e));
      } else stopLocalLink();
      return { discovery: true, publishing: r?.publisher.sinkNames ?? [] };
    },
    /**
     * Approve a device's access request for a synced Space (Melon Mobile): authorize its key ON THE SERVER that runs the
     * Space (this machine, or a remote server through our session there), then seal a signed grant to its encryption key.
     * Returns the sealed grant for the shell to upload (`POST /v1/grants/:id/issue`); Melon Cloud only ever sees ciphertext.
     */
    "remote.issueGrant": async (p: { spaceId: string; request: { edPub: string; encPub: string; clientId?: string; name: string; platform?: string } }) => {
      const r = p?.request;
      if (!r || typeof r.edPub !== "string" || typeof r.encPub !== "string") throw new RpcError("invalid_params", "request.edPub and request.encPub required");
      if (fromB64u(r.encPub).length !== 32) throw new RpcError("invalid_params", "encPub must be a raw X25519 key");
      const me = client?.deviceIdentity;
      if (!me) throw new RpcError("unavailable", "no device identity");
      const scopes = defaultScopes();
      let server: { serverId: string; edPub: string; name: string; lease: SignedServerEndpoint; spaceIds: string[]; spaceMap: Record<string, string> };
      const remote = await client?.serverForSpace?.(p.spaceId);
      if (remote) {
        await remote.client.call("devices.preauthorize", { edPub: r.edPub, encPub: r.encPub, clientId: r.clientId, name: r.name, platform: r.platform, scopes, spaces: [remote.remoteSpaceId] });
        const lease = await remote.client.call<SignedServerEndpoint>("remote.endpoint", {});
        server = { serverId: remote.serverId, edPub: remote.edPub, name: remote.name, lease, spaceIds: [remote.remoteSpaceId], spaceMap: { [p.spaceId]: remote.remoteSpaceId } };
      } else {
        const rt = need();
        rt.authority.preauthorize({ edPub: r.edPub, clientId: r.clientId, encKey: r.encPub, name: r.name, platform: r.platform }, { scopes, spaces: [p.spaceId] }, "local");
        // The device must be able to reach this machine: make sure remote access is on, and give a fresh tunnel a moment
        // to get its address so the grant carries one (it can also find it later through Melon Cloud).
        if (!rt.settings.tunnel && !rt.settings.direct) await rt.configure({ tunnel: true });
        for (let i = 0; i < 60 && rt.settings.tunnel && !rt.tunnel.url; i++) await new Promise((r) => setTimeout(r, 500));
        server = { serverId: rt.identity.serverId, edPub: rt.identity.file.publicKey, name: rt.identity.file.name, lease: rt.refreshEndpoint(), spaceIds: [p.spaceId], spaceMap: { [p.spaceId]: p.spaceId } };
      }
      const body = { v: 1, ...server, scopes, issuer: { clientId: me.id, edPub: me.publicKey }, issuedAt: Date.now() };
      const sig = me.sign(Buffer.from(`melon-grant/1\n${canon(body)}`));
      const sealed = seal(fromB64u(r.encPub), "melon-grant/1", Buffer.from(canon({ ...body, sig })));
      return { sealed: sealed.toString("base64url"), serverId: server.serverId };
    },
    /**
     * Revoke a device's (or every restricted device's) access to a Space on the server that runs it. When that server
     * can't be reached now, the revocation is queued and applied on the next connection (`pending: true`).
     */
    "remote.revokeGrant": async (p: { spaceId: string; edPub?: string }) => {
      const space0 = await ctx.store.getSpace(p.spaceId as never);
      // A Space already deleted here: whatever this machine's server granted for it is revoked by id.
      const remote = space0 ? await client?.serverForSpace?.(p.spaceId).catch(() => undefined) : null;
      if (remote === null) {
        const rt = need();
        const ids = p.edPub ? rt.authority.list().filter((d) => d.publicKey === p.edPub).map((d) => d.deviceId) : undefined;
        return { ...rt.revokeSpaceAccess({ spaceId: p.spaceId, ...(ids ? { deviceIds: ids } : {}) }, "local"), pending: false };
      }
      const space = await ctx.store.getSpace(p.spaceId as never);
      const envId = space?.folder?.environmentId;
      try {
        if (!remote) throw new RpcError("unavailable", "server unreachable");
        const devs = await remote.client.call<{ deviceId: string; publicKey: string }[]>("devices.list", {});
        const ids = p.edPub ? devs.filter((d) => d.publicKey === p.edPub).map((d) => d.deviceId) : undefined;
        const out = ids && !ids.length ? { revoked: [] } : await remote.client.call<{ revoked: string[] }>("remote.revokeSpaceAccess", { spaceId: remote.remoteSpaceId, ...(ids ? { deviceIds: ids } : {}) });
        return { ...out, pending: false };
      } catch {
        if (!envId) throw new RpcError("not_found", "that Space isn't on a server");
        const remoteSpaceId = space?.folder?.remoteSpaceId ?? p.spaceId;
        client?.queueRevocation?.(envId, { spaceId: remoteSpaceId, ...(p.edPub ? { edPub: p.edPub } : {}) });
        return { revoked: [], pending: true };
      }
    },
    "remote.pendingRevocations": () => client?.pendingRevocations?.() ?? [],

    // ── Vault (docs/SYNC-E2E.md): this device's private keys stay in the Core; the shell asks for exactly two things.
    /** Open the account keyring sealed to THIS device (its X25519 key). Null when it isn't for this device. */
    "vault.openEnvelope": (p: { sealed: string; accountId: string; deviceId: string; epoch: number }) => {
      const dev = client?.deviceIdentity as ({ encPrivateKey?: () => Buffer } | undefined);
      if (!dev?.encPrivateKey) throw new RpcError("unavailable", "no device identity");
      return { keyring: openEnvelope(String(p.sealed ?? ""), dev.encPrivateKey(), String(p.accountId ?? ""), String(p.deviceId ?? ""), Number(p.epoch)) };
    },
    /** Open a device profile (name, platform) a new device sealed to THIS device in its key request (SYNC-E2E §3a). */
    "vault.openJoinProfile": (p: { sealed: string; accountId: string; from: string; to: string }) => {
      const dev = client?.deviceIdentity as ({ encPrivateKey?: () => Buffer } | undefined);
      if (!dev?.encPrivateKey) throw new RpcError("unavailable", "no device identity");
      return { profile: openJoinProfile(String(p.sealed ?? ""), dev.encPrivateKey(), String(p.accountId ?? ""), String(p.from ?? ""), String(p.to ?? "")) };
    },
    /** Sign an envelope statement as THIS device (the only thing this signs: a fixed-format statement it builds itself). */
    /** This device's signature over its own encryption key, for the shell to register with the account. */
    "vault.signDeviceKey": (p: { accountId: string; deviceId: string }) => {
      const dev = client?.deviceIdentity;
      if (!dev) throw new RpcError("unavailable", "no device identity");
      return { encSig: dev.sign(Buffer.from(deviceKeyStatement(String(p.accountId), String(p.deviceId), dev.encPublicKey))) };
    },
    "vault.signEnvelope": (p: { accountId: string; deviceId: string; epoch: number; sealed: string; issuer: string }) => {
      const dev = client?.deviceIdentity;
      if (!dev) throw new RpcError("unavailable", "no device identity");
      if (!Number.isSafeInteger(p.epoch) || p.epoch < 1) throw new RpcError("invalid_params", "epoch");
      return { sig: dev.sign(Buffer.from(envelopeStatement(String(p.accountId), String(p.deviceId), p.epoch, String(p.sealed), String(p.issuer)))) };
    },
    "remote.discovery": async ({ cloud }: { cloud: { url: string; serverToken: string; leaseKey?: string; account?: string } | null }) => ({ publishing: await need().setCloudDiscovery(cloud) }),
    "remote.discoveryStatus": () => need().discoveryStatus(),
    "remote.revokeSpaceAccess": (p: { spaceId: string; deviceIds?: string[] }) => need().revokeSpaceAccess(p, actor(p)),

    "account.access.get": (p) => {
      const a = need().authority;
      const who = accessActor(p);
      const basis = who.kind === "local" ? "local" : (a.info(who.rowId)?.basis ?? "grant");
      return { access: a.accountAccess(), caller: { basis, credential: a.isCredentialHolder(who) } };
    },
    "account.access.set": (p) => ({
      access: need().authority.setAccountAccess({ epoch: p?.epoch, accessPub: p?.accessPub, spaces: p?.spaces }, accessActor(p)),
    }),
    "account.access.remove": (p) => ({ access: need().authority.removeAccountSpaces(p?.spaces, accessActor(p)) }),
    "account.access.clear": (p) => {
      need().authority.clearAccountAccess(accessActor(p));
      return { access: null };
    },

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
      // The defaults are capped too: leaving `scopes` out must not mint a device with more than the caller holds.
      const inv = need().invite({ ttlSec: p.ttlSec, scopes: capScopes(p, (p.scopes as Scope[] | undefined) ?? defaultScopes()), spaces: p.spaces, label: p.label, createdBy: actor(p) });
      const { secret: _secret, ...pub } = inv;
      return { ...pub, qrSvg: await QRCode.toString(inv.link, { type: "svg", margin: 1 }) };
    },
    "pairing.pending": () => need().authority.pendingRequests(),
    "pairing.approve": (p: { requestId: string; scopes?: string[]; spaces?: string[] }) => {
      const offered = need().authority.pendingRequests().find((r) => r.requestId === p.requestId)?.scopes;
      return need().authority.approve(p.requestId, actor(p), { scopes: capScopes(p, (p.scopes as Scope[] | undefined) ?? offered), ...(p.spaces ? { spaces: p.spaces } : {}) });
    },
    "pairing.deny": (p: { requestId: string }) => need().authority.deny(p.requestId, actor(p)),
    "pairing.revokeInvitations": () => need().authority.revokeInvitations(),
  };
  if (client) Object.assign(handlers, client.handlers);
  return {
    name: "remote",
    handlers,
    dispose: () => {
      stopLocalLink();
      return client?.dispose();
    },
  };
}
