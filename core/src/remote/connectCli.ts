/** `melon-core connect …` — optional Melon Connect (cloud account + managed Cloudflare Tunnel) for this host.
 *  `melon-core connect relay …` — the same idea over the Melon Cloud relay (no cloudflared, no inbound port). */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import QRCode from "qrcode";
import { RpcError, type Scope } from "@melon/rpc-protocol";
import { ConnectService } from "./connect.js";
import { openDb } from "./db.js";
import { AuditLog } from "./audit.js";
import { AuthManager } from "./auth.js";
import { loadOrCreateIdentity } from "./identity.js";
import { readInstance } from "./instance.js";
import { CloudAccount, RelayHost } from "./relay.js";
import { loadOrCreateTls } from "./tls.js";

export async function connectCli(args: string[], flags: Record<string, string | true>, home: string): Promise<number> {
  const sub = args[0];
  if (sub === "relay") return relayCli(args.slice(1), flags, home);
  const db = openDb(home);
  const identity = loadOrCreateIdentity(home);
  const auth = new AuthManager({ db, identity, audit: new AuditLog(home), home });
  const svc = new ConnectService({
    home,
    auth,
    identity,
    controlPlane: typeof flags["control-plane"] === "string" ? (flags["control-plane"] as string) : undefined,
    localPort: typeof flags["port"] === "string" ? Number(flags["port"]) : undefined,
    // The standalone `connect run` only brokers credentials + runs the tunnel; `serve` provides the listener on that port.
    ensureListening: async () => {},
  });
  if (typeof flags["control-plane"] === "string") svc.setControlPlane(flags["control-plane"] as string);
  try {
    switch (sub) {
      case "login": {
        // Headless hosts (SSH sessions, no display) use the device grant; desktops use the browser (PKCE).
        const device =
          !!flags["device"] ||
          (!flags["browser"] && !process.env.DISPLAY && process.platform === "linux") ||
          !!process.env.SSH_CONNECTION;
        if (device) {
          await svc.signInDevice((p) =>
            console.log(
              `\nOn any device, open:  ${p.verificationUri}\nand enter the code:  ${p.userCode}\n\nWaiting for approval…`,
            ),
          );
        } else {
          console.log("Opening your browser to sign in…");
          await svc.signInPkce();
        }
        console.log(`Signed in${svc.status().account ? ` as ${svc.status().account}` : ""}.`);
        return 0;
      }
      case "register": {
        const s = await svc.register();
        console.log(
          `Registered. Stable hostname: https://${s.hostname}\nRun \`melon-core connect run\` (or start the service) to bring the tunnel online.`,
        );
        return 0;
      }
      case "status": {
        console.log(JSON.stringify(svc.status(), null, 2));
        return 0;
      }
      case "logout":
        await svc.signOut();
        console.log("Signed out and stopped.");
        return 0;
      case "unregister":
        await svc.unregister();
        console.log("Environment removed from Melon Connect (tunnel and DNS deleted).");
        return 0;
      case "run": {
        if (!svc.status().registered) {
          if (!svc.status().signedIn) throw new RpcError("unauthenticated", "run `melon-core connect login` first");
          await svc.register();
        }
        await svc.start();
        console.log(`Melon Connect online: https://${svc.hostname}  (outbound-only; no inbound ports needed)`);
        await new Promise(() => {});
        return 0;
      }
      default:
        console.log(
          "usage: melon-core connect login [--device|--browser] [--control-plane URL] | register | run | status | logout | unregister",
        );
        return 2;
    }
  } finally {
    if (sub !== "run") db.close();
  }
}

const flag = (flags: Record<string, string | true>, k: string): string | undefined =>
  typeof flags[k] === "string" ? (flags[k] as string) : undefined;

/** The Melon Cloud base URL: --cloud, else MELON_CLOUD_URL, else the one this host registered with. */
function cloudUrl(flags: Record<string, string | true>, home: string): string {
  const explicit = flag(flags, "cloud") ?? process.env.MELON_CLOUD_URL;
  if (explicit) return explicit;
  try {
    const f = join(home, "environment", "relay.json");
    if (existsSync(f)) return (JSON.parse(readFileSync(f, "utf8")) as { cloud: string }).cloud;
  } catch {
    /* fall through */
  }
  throw new RpcError("invalid_params", "which Melon Cloud? pass --cloud https://… or set MELON_CLOUD_URL");
}

/** The local Core's TLS port: --port, else the running instance (which must serve TLS: the relay carries ITS TLS). */
function localTlsPort(flags: Record<string, string | true>, home: string): number {
  const p = flag(flags, "port");
  if (p) return Number(p);
  const inst = readInstance(home);
  if (!inst)
    throw new RpcError("unavailable", "no running Core: start one with `melon-core serve --tls` (or pass --port)");
  if (!inst.tls)
    throw new RpcError(
      "invalid_params",
      "the running Core serves plain http; the relay needs `melon-core serve --tls`",
    );
  return inst.port;
}

/**
 * `melon-core connect relay login [--cloud URL] | register | run [--port N] | pair [--ttl SEC] [--scopes a,b] | status
 *  | logout | unregister` — host side of the Melon Cloud relay.
 */
export async function relayCli(args: string[], flags: Record<string, string | true>, home: string): Promise<number> {
  const sub = args[0];
  if (!sub || !["login", "register", "run", "pair", "status", "logout", "unregister"].includes(sub)) {
    console.log(
      "usage: melon-core connect relay login [--cloud URL] | register | run [--port N] | pair [--ttl SEC] | status | logout | unregister",
    );
    return 2;
  }
  const db = openDb(home);
  const identity = loadOrCreateIdentity(home);
  const account = new CloudAccount(home, cloudUrl(flags, home));
  const host = new RelayHost({ home, identity, account, localPort: () => localTlsPort(flags, home) });
  try {
    switch (sub) {
      case "login": {
        await account.signInDevice((p) =>
          console.log(
            `\nIn Melon on a signed-in Mac, approve this machine (Settings → Account → Approve a device)\n` +
              `  code:  ${p.userCode}\n  (or see ${p.verificationUri})\n\nWaiting for approval…`,
          ),
        );
        console.log(`Signed in to ${account.base} as ${account.status().account}.`);
        return 0;
      }
      case "register": {
        await host.register();
        console.log(
          `Registered ${identity.file.environmentId} with ${account.base}.\nRun \`melon-core connect relay run\` to go online.`,
        );
        return 0;
      }
      case "run": {
        localTlsPort(flags, home); // fail early with a clear message rather than on the first stream
        if (!host.registered) await host.register();
        host.on("state", (st) => console.log(`[relay] ${st}${host.lastError ? ` (${host.lastError})` : ""}`));
        host.start();
        console.log(
          `Melon Connect relay: ${identity.file.environmentId} via ${account.base} (outbound only; no inbound port)`,
        );
        await new Promise(() => {});
        return 0;
      }
      case "pair": {
        // A one-time pairing URL that reaches this environment through the relay. The client pins the TLS certificate
        // and environment key from it, so the relay in between can't impersonate this machine.
        if (!host.registered)
          throw new RpcError("invalid_params", "register first: `melon-core connect relay register`");
        const auth = new AuthManager({ db, identity, audit: new AuditLog(home), home });
        const { token, expiresAt } = auth.createPairingToken({
          ttlSec: Number(flag(flags, "ttl") ?? 300),
          scopes: flag(flags, "scopes")?.split(",").filter(Boolean) as Scope[] | undefined,
          label: "relay",
        });
        const tls = await loadOrCreateTls(home);
        const u = new URL("melon-pair://relay");
        u.searchParams.set("e", identity.file.environmentId);
        u.searchParams.set("t", token);
        u.searchParams.set("fp", identity.fingerprint);
        u.searchParams.set("tls", tls.fingerprint);
        u.searchParams.set("r", host.dialUrl);
        u.searchParams.set("n", identity.file.name);
        if (flags["json"]) console.log(JSON.stringify({ url: u.toString(), expiresAt }));
        else {
          console.log(
            `Pairing URL (one-time, expires ${new Date(expiresAt).toLocaleTimeString()}):\n${u.toString()}\n`,
          );
          console.log(await QRCode.toString(u.toString(), { type: "terminal", small: true }));
        }
        return 0;
      }
      case "status":
        console.log(JSON.stringify({ ...account.status(), ...host.status() }, null, 2));
        return 0;
      case "logout":
        host.stop();
        await account.signOut();
        console.log("Signed out of Melon Cloud.");
        return 0;
      case "unregister":
        await host.unregister();
        console.log("Environment removed from Melon Cloud.");
        return 0;
    }
    return 2;
  } finally {
    if (sub !== "run") db.close();
  }
}
