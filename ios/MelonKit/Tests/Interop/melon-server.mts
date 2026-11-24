/**
 * A REAL in-process Melon Server (RemoteRuntime + Router + every module, as core/test/remote.test.ts boots it) for
 * MelonKit's RemoteEndToEndTests. Listens on 127.0.0.1 with a fresh MELON_HOME and one Space whose folder is a temp dir.
 *
 * Run from core/:  node --import tsx ../ios/MelonKit/Tests/Interop/melon-server.mts
 * Prints `READY {"port","serverId","edPub","name","spaceId","link","lease"}` once: `link` is a `melon://pair?v=2&…`
 * pre-approved invitation (administrative enrollment) whose `u` is the loopback listener; `lease` is a signed endpoint
 * lease naming the same URL (kind "direct").
 *
 * Control on stdin, one command per line, each answered with one `OK <json>` / `ERR <message>` line:
 *   revoke <edPub>        revoke the device with that key (its live sessions close at once)
 *   emit <event>          publish a bus event `{event, payload:{spaceId, n}}` (sequenced; replayed on resume)
 *   invite                a fresh pending (NOT pre-approved) invitation link → `OK {"link"}`
 *   pending               the pending pairing requests → `OK [{requestId, words, …}]`
 *   approve <requestId>   approve a pending pairing request
 *   deny <requestId>      decline it
 *   lease <url>           a lease (next generation) naming `url` as a tunnel → `OK {lease}`
 *   sealedlease <discoveryKey b64u>
 *                         the lease as Melon Cloud stores it (SYNC-E2E §6): next generation, naming the loopback listener,
 *                         its urls and name sealed in `box` with leaseKey(discoveryKey, serverId) and the signature over the box
 *                         → `OK {lease}`
 *   refuser               start a second WebSocket listener that closes every connection with 4426 "version" after
 *                         message 1, as a server that speaks none of the client's protocol versions → `OK {"port"}`
 *   refused               how many connections the refuser saw → `OK {"count"}`
 *   grant <edPub> <encPub> <clientId> [syncedSpaceId]
 *                         play the owner device approving a Melon Cloud access request (what `remote.issueGrant` does):
 *                         authorize the key on the server for the Space, then seal a signed grant to `encPub`
 *                         → `OK {"sealed","issuerEdPub","serverId"}` (the issuer is a fixed "desktop" key). With
 *                         `syncedSpaceId`, the grant's `spaceMap` maps it to the server's Space id (a Space on an SSH host).
 *   accountaccess <epoch> <accessPub> <spaceId,…>
 *                         set the server's account access as its local CLI would (docs/ACCOUNT-ACCESS.md §3;
 *                         `authority.setAccountAccess`, actor local) → `OK {access}`; `ERR unsupported` on a Core without it
 *   accountaccessget      → `OK {access | null}`
 *   device <edPub>        the live (unrevoked) device row with that key → `OK {device | null}` (basis, spaces, accountEpoch)
 *   has <method>          whether the server's router handles that RPC method → `OK {has}`
 *   blackhole             (MELON_INTEROP_PROXY=1) the relayed connections open now stop passing bytes, unclosed
 * The process exits when stdin closes.
 */
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const home = await mkdtemp(join(tmpdir(), "melonkit-srv-"));
const repo = await mkdtemp(join(tmpdir(), "melonkit-repo-"));
await writeFile(join(repo, "hello.txt"), "hello from the server\n");
process.env.MELON_HOME = home;
process.env.MELON_MOCK_KEYCHAIN = "1";
delete process.env.MELON_SOCK;

const { EventBus } = await import("../../../../core/src/bus.ts");
const { loadConfig } = await import("../../../../core/src/config.ts");
const { createContext } = await import("../../../../core/src/ctx.ts");
const { buildModules, Router } = await import("../../../../core/src/router.ts");
const { SpaceStore } = await import("../../../../core/src/store/spaceStore.ts");
const { RemoteRuntime } = await import("../../../../core/src/remote/runtime.ts");
const { signLease, sealLease } = await import("../../../../core/src/remote/endpoint.ts");
const { leaseKey } = await import("../../../../core/src/secure/vault.ts");
const { DEFAULT_DEVICE_SCOPES } = await import("../../../../core/src/remote/authority.ts");
const { canon } = await import("../../../../core/src/secure/session.ts");
const { seal } = await import("../../../../core/src/secure/hpke.ts");
const { createPrivateKey, createPublicKey, sign: edSign } = await import("node:crypto");
const { createRequire } = await import("node:module");
const { WebSocketServer } = createRequire(new URL("../../../../core/package.json", import.meta.url))("ws") as typeof import("ws");

const config = loadConfig();
const bus = new EventBus();
const ctx = createContext(config, bus, new SpaceStore(config));
await ctx.store.init();
const runtime = new RemoteRuntime(ctx, "9.9.9-interop");
const router = new Router(buildModules(ctx, { runtime, client: null }));
runtime.attachRouter(router);
const s = await runtime.listen({ host: "127.0.0.1", port: 0 });
await router.init();
s.setReady();
// `MELON_INTEROP_PROXY=1`: clients reach the server through a TCP relay that `blackhole` can silence (the sockets stay
// open, nothing passes either way), as a phone's link looks after the app was suspended or the network changed under it.
const relayed = new Set<{ a: import("node:net").Socket; b: import("node:net").Socket; dead: boolean }>();
let relayPort = 0;
if (process.env.MELON_INTEROP_PROXY === "1") {
  const net = await import("node:net");
  const relay = net.createServer((a) => {
    const b = net.connect(s.port, "127.0.0.1");
    const pair = { a, b, dead: false };
    relayed.add(pair);
    a.on("data", (d) => { if (!pair.dead) b.write(d); });
    b.on("data", (d) => { if (!pair.dead) a.write(d); });
    const end = () => { relayed.delete(pair); a.destroy(); b.destroy(); };
    a.on("close", () => { if (!pair.dead) end(); });
    b.on("close", () => { if (!pair.dead) end(); });
    a.on("error", () => {});
    b.on("error", () => {});
  });
  await new Promise<void>((r) => relay.listen(0, "127.0.0.1", () => r()));
  relayPort = (relay.address() as { port: number }).port;
}
const base = `ws://127.0.0.1:${relayPort || s.port}`;
const space = (await router.dispatch("spaces.create" as never, { name: "Interop", folder: { path: repo } } as never)) as { id: string };

const id = runtime.identity;
const sign = (m: string) => id.sign(m);
let generation = 1;
const lease = (urls: { kind: "tunnel" | "direct"; url: string }[]) => signLease(sign, id.serverId, generation++, urls);

function link(inv: { id: string; secret: Buffer }): string {
  const q = new URLSearchParams();
  q.set("v", "2");
  q.set("s", id.serverId);
  q.set("k", id.file.publicKey);
  q.set("i", inv.id);
  q.set("c", inv.secret.toString("base64url"));
  q.set("n", "Interop Server");
  q.append("u", base);
  return `melon://pair?${q.toString()}`;
}

const pre = runtime.authority.createInvitation({ preApproved: true, scopes: ["*"] as never, createdBy: "admin-cli" });
console.log(
  "READY " +
    JSON.stringify({ port: s.port, serverId: id.serverId, edPub: id.file.publicKey, name: id.file.name, spaceId: space.id, path: repo, link: link(pre), lease: lease([{ kind: "direct", url: base }]) }),
);

// The owner desktop's device identity (its Ed25519 key is what GET /v1/account lists as `publicKey`).
const issuerPriv = createPrivateKey({
  key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(Array.from({ length: 32 }, (_, i) => 0x20 + i))]),
  format: "der",
  type: "pkcs8",
});
const issuerEdPub = createPublicKey(issuerPriv).export({ format: "der", type: "spki" }).subarray(-32).toString("base64url");

let n = 0;
let refused = 0;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const [cmd, arg = ""] = line.trim().split(/\s+/, 2);
  try {
    switch (cmd) {
      case "revoke": {
        const row = runtime.authority.byKey(arg);
        if (!row) throw new Error("no such device");
        runtime.authority.revoke(row.deviceId, "interop");
        return console.log("OK {}");
      }
      case "emit":
        bus.emit(arg as never, { spaceId: space.id, n: ++n } as never);
        return console.log("OK " + JSON.stringify({ n }));
      case "invite": {
        const inv = runtime.authority.createInvitation({ createdBy: "local" });
        return console.log("OK " + JSON.stringify({ link: link(inv) }));
      }
      case "pending":
        return console.log("OK " + JSON.stringify(runtime.authority.pendingRequests()));
      case "approve":
        void router
          .dispatch("pairing.approve" as never, { requestId: arg } as never)
          .then(() => console.log("OK {}"), (e: Error) => console.log("ERR " + e.message));
        return;
      case "deny":
        void router
          .dispatch("pairing.deny" as never, { requestId: arg } as never)
          .then(() => console.log("OK {}"), (e: Error) => console.log("ERR " + e.message));
        return;
      case "grant": {
        const [edPub, encPub, clientId, synced] = line.trim().split(/\s+/).slice(1);
        const scopes = [...DEFAULT_DEVICE_SCOPES];
        runtime.authority.preauthorize({ edPub, clientId, encKey: encPub, name: "Interop iPhone", platform: "ios" }, { scopes, spaces: [space.id] }, "local");
        const body = { v: 1, serverId: id.serverId, edPub: id.file.publicKey, name: "Interop Server", lease: runtime.refreshEndpoint(), spaceIds: [space.id], spaceMap: { [synced ?? space.id]: space.id }, scopes, issuer: { clientId: "desktop-client-1", edPub: issuerEdPub }, issuedAt: Date.now() };
        const sig = edSign(null, Buffer.from(`melon-grant/1\n${canon(body)}`), issuerPriv).toString("base64url");
        const sealed = seal(Buffer.from(encPub, "base64url"), "melon-grant/1", Buffer.from(canon({ ...body, sig })));
        return console.log("OK " + JSON.stringify({ sealed: sealed.toString("base64url"), issuerEdPub, serverId: id.serverId }));
      }
      case "accountaccess": {
        const [epoch, accessPub, spaces = ""] = line.trim().split(/\s+/).slice(1);
        const a = runtime.authority as unknown as { setAccountAccess?: (n: unknown, actor: unknown) => unknown };
        if (typeof a.setAccountAccess !== "function") throw new Error("unsupported");
        const access = a.setAccountAccess({ epoch: Number(epoch), accessPub, spaces: spaces.split(",").filter(Boolean) }, { kind: "local" });
        return console.log("OK " + JSON.stringify({ access }));
      }
      case "accountaccessget": {
        const a = runtime.authority as unknown as { accountAccess?: () => unknown };
        if (typeof a.accountAccess !== "function") throw new Error("unsupported");
        return console.log("OK " + JSON.stringify({ access: a.accountAccess() ?? null }));
      }
      case "blackhole": {
        // Every relayed connection open now goes silent (not closed); new ones pass.
        let count = 0;
        for (const p of relayed) if (!p.dead) { p.dead = true; count++; }
        return console.log("OK " + JSON.stringify({ count }));
      }
      case "has": {
        const handlers = (router as unknown as { handlers?: Record<string, unknown> }).handlers ?? {};
        return console.log("OK " + JSON.stringify({ has: Object.hasOwn(handlers, arg) }));
      }
      case "device":
        return console.log("OK " + JSON.stringify({ device: runtime.authority.byKey(arg) ?? null }));
      case "lease":
        return console.log("OK " + JSON.stringify(lease([{ kind: "tunnel", url: arg }])));
      case "sealedlease": {
        const key = leaseKey(Buffer.from(arg, "base64url"), id.serverId);
        return console.log("OK " + JSON.stringify({ lease: sealLease(sign, lease([{ kind: "direct", url: base }]), key, id.file.name) }));
      }
      case "space": {
        // Another Space on this server: `space <name> [path]` (default: the same folder as the first one).
        const [, name, path] = line.trim().split(/\s+/);
        void router.dispatch("spaces.create" as never, { name: name ?? "Another", folder: { path: path ?? repo } } as never).then(
          (sp) => console.log("OK " + JSON.stringify({ space: sp })),
          (e: Error) => console.log("ERR " + e.message),
        );
        return;
      }
      case "refuser": {
        const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, handleProtocols: (p: Set<string>) => (p.has("melon.v2") ? "melon.v2" : false) });
        wss.on("connection", (ws) => {
          refused++;
          ws.once("message", () => ws.close(4426, "version"));
        });
        wss.on("listening", () => console.log("OK " + JSON.stringify({ port: (wss.address() as { port: number }).port })));
        return;
      }
      case "refused":
        return console.log("OK " + JSON.stringify({ count: refused }));
      default:
        throw new Error(`unknown command ${cmd}`);
    }
  } catch (e) {
    console.log("ERR " + (e as Error).message);
  }
});
rl.on("close", async () => {
  await runtime.dispose().catch(() => {});
  await router.dispose().catch(() => {});
  process.exit(0);
});
