/**
 * Interop peer for MelonKit's SecureSessionInteropTests: a WebSocket server on 127.0.0.1 running the REAL Node
 * `serverHandshake` (core/src/secure/session.ts) with a fixed server identity.
 *
 * Run from core/:  node --import tsx ../ios/MelonKit/Tests/Interop/secure-server.ts
 * Prints one line `READY {"port","serverId","edPub","hpkePub"}` on stdout.
 *
 * Env: MELON_INTEROP_MODE=welcome|denied (default welcome) · MELON_INTEROP_KEY=alt (present a different server key) ·
 *      MELON_INTEROP_REKEY=<n> (server rekeys its send side every n messages).
 * Invitations: a ClientHello `invite` with id "inv1" is checked against the fixed secret 000102…0f; valid → `pending`, then
 * `welcome` 300 ms later; invalid → `denied {reason:"invite-invalid"}`.
 * Account access (docs/ACCOUNT-ACCESS.md §3): with MELON_INTEROP_KEYRING=<keyring JSON>, a ClientHello `account
 * {epoch, proof}` is checked with the REAL Node `accountAccessKey` / `accountProofMessage` (core/src/secure/vault.ts):
 * the epoch must be MELON_INTEROP_ACCOUNT_EPOCH (default the keyring's) and the proof must verify with that epoch's access
 * key over this session's h2 → `welcome {account: epoch}`; otherwise `denied {reason:"unknown-device"}`. In this mode a
 * ClientHello without `account` is denied as unknown too.
 * RPC frames: `{method:"hpke.open", params:{box}}` opens a Swift-sealed box with the fixed recipient key → `{result:{plaintext}}`;
 * `{method:"hpke.seal", params:{plaintext}}` seals to the fixed recipient → `{result:{box}}`; anything else is echoed back
 * byte for byte on the same frame type.
 */
import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { canon, inviteProofValid, serverHandshake, serverIdOf, type SessionIdentity } from "../../../../core/src/secure/session.ts";
import { x25519FromPrivate } from "../../../../core/src/secure/noise.ts";
import { open as hpkeOpen, seal as hpkeSeal } from "../../../../core/src/secure/hpke.ts";
import { accountAccessKey, accountProofMessage, type Keyring } from "../../../../core/src/secure/vault.ts";

const require = createRequire(fileURLToPath(new URL("../../../../core/package.json", import.meta.url)));
const { WebSocketServer } = require("ws") as typeof import("ws");

const ED_PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
const seed = (start: number) => Buffer.from(Array.from({ length: 32 }, (_, i) => (start + i) & 0xff));

const alt = process.env.MELON_INTEROP_KEY === "alt";
const mode = process.env.MELON_INTEROP_MODE ?? "welcome";
const rekeyMessages = Number(process.env.MELON_INTEROP_REKEY ?? 0) || undefined;

const edPriv = createPrivateKey({ key: Buffer.concat([ED_PKCS8, seed(alt ? 0x80 : 0x40)]), format: "der", type: "pkcs8" });
const edPub = createPublicKey(edPriv).export({ format: "der", type: "spki" }).subarray(-32).toString("base64url");
const serverId = serverIdOf(edPub);
const identity: SessionIdentity & { name: string } = {
  role: "server",
  id: serverId,
  edPub,
  static: x25519FromPrivate(seed(alt ? 0x90 : 0x50)),
  sign: (m) => sign(null, m, edPriv).toString("base64url"),
  name: "interop",
};
const inviteSecret = seed(0).subarray(0, 16);
const hpkeKey = x25519FromPrivate(seed(0x60));
const keyring: Keyring | null = process.env.MELON_INTEROP_KEYRING ? JSON.parse(process.env.MELON_INTEROP_KEYRING) : null;
const accountEpoch = Number(process.env.MELON_INTEROP_ACCOUNT_EPOCH ?? keyring?.epoch ?? 0);
const accessPub = keyring ? accountAccessKey(keyring, serverId, accountEpoch)?.publicKey ?? null : null;
const accountProofValid = (h2: Buffer, edPub: string, a: { epoch?: unknown; proof?: unknown } | undefined): boolean => {
  if (!accessPub || !a || a.epoch !== accountEpoch || typeof a.proof !== "string") return false;
  const key = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(accessPub, "base64url")]), format: "der", type: "spki" });
  return verify(null, accountProofMessage(h2, edPub), key, Buffer.from(a.proof, "base64url"));
};

const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/v2/connect" });
wss.on("connection", async (ws) => {
  try {
    const { client, channel } = await serverHandshake(ws, {
      identity,
      app: "interop/1",
      features: ["interop"],
      channel: rekeyMessages ? { rekeyMessages } : undefined,
    });
    const hello = client.hello;
    let account: number | undefined;
    if (keyring) {
      const a = (hello as { account?: { epoch?: unknown; proof?: unknown } }).account;
      if (!accountProofValid(client.h2, hello.edPub, a)) {
        channel.control({ t: "denied", reason: "unknown-device" });
        channel.close(1000, "denied");
        return;
      }
      account = accountEpoch;
    }
    if (hello.invite) {
      const ok = hello.invite.id === "inv1" && inviteProofValid(inviteSecret, client.h2, hello.edPub, hello.invite.proof);
      if (!ok) {
        channel.control({ t: "denied", reason: "invite-invalid" });
        channel.close(1000, "denied");
        return;
      }
      channel.control({ t: "pending" });
      await new Promise((r) => setTimeout(r, 300));
    } else if (mode === "denied") {
      channel.control({ t: "denied", reason: "unknown-device" });
      channel.close(1000, "denied");
      return;
    }
    channel.control({ t: "welcome", deviceId: hello.deviceId, name: hello.name, encPub: hello.encPub ?? null, ...(account !== undefined ? { account } : {}) });
    channel.on("frame", (f: { type: number; channel: number; body: Buffer }) => {
      if (f.type !== 0x02) return;
      let msg: { id?: unknown; method?: string; params?: Record<string, string> } = {};
      try {
        msg = JSON.parse(f.body.toString("utf8"));
      } catch {
        /* raw echo */
      }
      if (msg.method === "hpke.open") {
        const pt = hpkeOpen(hpkeKey.privateKey, "melon-grant/1", Buffer.from(msg.params!.box!, "base64url"));
        channel.send(0x02, 0, canon({ id: msg.id, result: { plaintext: pt.toString("utf8") } }));
      } else if (msg.method === "hpke.seal") {
        const box = hpkeSeal(hpkeKey.publicKey, "melon-grant/1", Buffer.from(msg.params!.plaintext!, "utf8"));
        channel.send(0x02, 0, canon({ id: msg.id, result: { box: box.toString("base64url") } }));
      } else {
        channel.send(0x02, f.channel, f.body);
      }
    });
  } catch (e) {
    console.error("handshake failed:", (e as Error).message);
  }
});
wss.on("listening", () => {
  const port = (wss.address() as { port: number }).port;
  console.log("READY " + JSON.stringify({ port, serverId, edPub, hpkePub: hpkeKey.publicKey.toString("base64url"), hpkePriv: hpkeKey.privateKey.toString("base64url") }));
});
process.stdin.on("end", () => process.exit(0));
process.stdin.resume();
