/**
 * `remote.*` RPC handlers. Two halves share this module:
 *   - HOST side (this Core as an environment): mint pairing URLs/QR, list/revoke devices, rotate keys, control
 *     network exposure.
 *   - CLIENT side (this Core reaching OTHER environments): delegated to the EnvironmentSupervisor.
 * Shell-only: no workspace tool's capability allowlist includes `remote.*`.
 */
import { homedir, hostname, platform, arch } from "node:os";
import { RpcError } from "@melon/rpc-protocol";
import { CORE_VERSION } from "../version.js";
import QRCode from "qrcode";
import type { CoreContext } from "../ctx.js";
import type { RemoteRuntime } from "../remote/runtime.js";
import type { RemoteClientHandlers } from "../remote/clientHandlers.js";
import type { CoreModule, Handlers } from "./module.js";

export function remoteModule(
  ctx: CoreContext,
  runtime: RemoteRuntime | null,
  client: RemoteClientHandlers | null,
): CoreModule {
  const need = (): RemoteRuntime => {
    if (!runtime)
      throw new RpcError("unavailable", "Melon Remote state is unavailable (better-sqlite3 failed to load)");
    return runtime;
  };
  const handlers: Handlers = {
    "remote.info": () => ({
      home: homedir(),
      hostname: hostname(),
      platform: platform(),
      arch: arch(),
      version: CORE_VERSION,
      ...(runtime
        ? { environmentId: runtime.identity.file.environmentId, fingerprint: runtime.identity.fingerprint }
        : {}),
    }),
    "remote.pairingCreate": async ({ ttlSec, scopes }) => {
      const r = need();
      const { token, expiresAt } = r.auth.createPairingToken({
        ttlSec,
        scopes: r.scopesOrDefault(scopes),
        label: "pairing-url",
      });
      const base = r.urls()[0] ?? "http://127.0.0.1:0";
      const url = r.pairingUrl(base, token);
      return { url, token, expiresAt, qrSvg: await QRCode.toString(url, { type: "svg", margin: 1 }) };
    },
    "remote.exposure": async ({ enable, host, port }) => {
      const r = need();
      if (enable === true) {
        const h = host ?? "0.0.0.0";
        const p = port ?? r.loadExposure()?.port ?? 8788;
        await r.listen({ host: h, port: p, tls: true, managedBy: r.listenOptions?.managedBy ?? "foreground" });
        r.saveExposure({ enabled: true, host: h, port: r.server!.port, tls: true });
        r.audit.write({ event: "exposure.enabled", detail: `${h}:${r.server!.port}` });
      } else if (enable === false) {
        await r.stopListening();
        r.saveExposure({ enabled: false, host: "127.0.0.1", port: 0, tls: false });
        r.audit.write({ event: "exposure.disabled" });
      }
      const s = r.server;
      return {
        enabled: !!s,
        host: s?.host ?? "127.0.0.1",
        port: s?.port ?? 0,
        urls: r.urls(),
        tlsFingerprint: s?.identity().tlsFingerprint,
      };
    },
    "remote.devices": () => need().auth.listDevices(),
    "remote.revokeDevice": ({ deviceId }) => {
      need().revokeDevice(deviceId);
    },
    "remote.rotateKeys": () => ({ fingerprint: need().rotateKeys() }),
    // Melon Mobile grants (local shell only — authz refuses them to every remote device).
    "remote.grantSpaceAccess": (p) => need().grantSpaceAccess(p),
    "remote.revokeSpaceAccess": (p) => need().revokeSpaceAccess(p),
    "remote.cloudCredentials": (p) => need().cloudCredentials(p),
  };
  if (client) Object.assign(handlers, client.handlers);
  return { name: "remote", handlers, dispose: () => client?.dispose() };
}
