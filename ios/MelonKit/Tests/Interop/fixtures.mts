/**
 * Regenerates the lease and grant fixtures embedded in Tests/MelonKitTests/RemoteV2Fixtures.swift, with the REAL Node
 * code: `signLease` (core/src/remote/endpoint.ts), `canon` (core/src/secure/session.ts) and HPKE `seal`
 * (core/src/secure/hpke.ts), the same calls `remote.issueGrant` makes.
 *
 * Run from core/:  node --import tsx ../ios/MelonKit/Tests/Interop/fixtures.mts
 *
 * Keys are fixed seeds: server 0x40…, other server 0x80…, issuer (owner desktop) 0x20…, stranger 0xa0…, the phone's
 * X25519 encryption key 0x60…. Leases are issued at T = 1_800_000_000_000 (2027) and expire 2 h later.
 */
import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { signLease } from "../../../../core/src/remote/endpoint.ts";
import { canon, serverIdOf } from "../../../../core/src/secure/session.ts";
import { seal } from "../../../../core/src/secure/hpke.ts";
import { x25519FromPrivate } from "../../../../core/src/secure/noise.ts";

const seed = (start: number) => Buffer.from(Array.from({ length: 32 }, (_, i) => (start + i) & 0xff));
const ed = (start: number) => {
  const priv = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed(start)]), format: "der", type: "pkcs8" });
  const pub = createPublicKey(priv).export({ format: "der", type: "spki" }).subarray(-32).toString("base64url");
  return { pub, sign: (m: string) => sign(null, Buffer.from(m), priv).toString("base64url") };
};

const T = 1_800_000_000_000;
const server = ed(0x40), other = ed(0x80), issuer = ed(0x20), stranger = ed(0xa0);
const phoneEnc = x25519FromPrivate(seed(0x60));
const serverId = serverIdOf(server.pub);
const urls = [
  { kind: "tunnel" as const, url: "wss://quiet-river-1234.trycloudflare.com" },
  { kind: "direct" as const, url: "ws://192.168.1.5:43117" },
];
const lease = signLease(server.sign, serverId, 3, urls, T);
const leaseNext = signLease(server.sign, serverId, 4, [urls[0]!], T + 60_000);
// Signed by another server's key: names that key's own server.
const otherLease = signLease(other.sign, serverIdOf(other.pub), 9, urls, T);
// Claims to be `server` but is signed by `other`.
const impostorLease = signLease(other.sign, serverId, 9, urls, T);

function grant(o: { by?: typeof issuer; claimedIssuer?: string; lease?: unknown; edPub?: string; serverId?: string; spaceMap?: Record<string, string> } = {}): string {
  const by = o.by ?? issuer;
  const body = {
    v: 1,
    serverId: o.serverId ?? serverId,
    edPub: o.edPub ?? server.pub,
    name: "Studio",
    lease: o.lease ?? lease,
    spaceIds: ["space-1"],
    ...(o.spaceMap ? { spaceMap: o.spaceMap } : {}),
    scopes: ["spaces", "fs", "pty"],
    issuer: { clientId: "desktop-client-1", edPub: o.claimedIssuer ?? by.pub },
    issuedAt: T,
  };
  const sig = by.sign(`melon-grant/1\n${canon(body)}`);
  return seal(phoneEnc.publicKey, "melon-grant/1", Buffer.from(canon({ ...body, sig }))).toString("base64url");
}

console.log(
  JSON.stringify(
    {
      T,
      serverEdPub: server.pub,
      serverId,
      otherEdPub: other.pub,
      issuerEdPub: issuer.pub,
      strangerEdPub: stranger.pub,
      phoneEncPriv: phoneEnc.privateKey.toString("base64url"),
      lease,
      leaseNext,
      otherLease,
      impostorLease,
      grants: {
        // An older grant (no spaceMap): ids map to themselves.
        valid: grant(),
        // A Space on an SSH host: synced id "desk-space-9" is "space-1" on the server.
        mapped: grant({ spaceMap: { "desk-space-9": "space-1" } }),
        strangerIssuer: grant({ by: stranger }),
        forgedSignature: grant({ by: stranger, claimedIssuer: issuer.pub }),
        badLease: grant({ lease: impostorLease }),
        wrongServer: grant({ edPub: other.pub }),
      },
    },
    null,
    2,
  ),
);
