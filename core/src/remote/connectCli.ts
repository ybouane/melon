/** `melon-core connect …` — optional Melon Connect (cloud account + managed Cloudflare Tunnel) for this host. */
import { RpcError } from "@melon/rpc-protocol";
import { ConnectService } from "./connect.js";
import { openDb } from "./db.js";
import { AuditLog } from "./audit.js";
import { AuthManager } from "./auth.js";
import { loadOrCreateIdentity } from "./identity.js";

export async function connectCli(args: string[], flags: Record<string, string | true>, home: string): Promise<number> {
  const sub = args[0];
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
