# Melon Remote — protocol v2

The wire contract between **Melon clients** (desktop Core, Melon Mobile), **Melon Server** (melon-service on a remote host, and
every desktop's own Core) and, optionally, a hosted discovery/sync service ("Melon Cloud"). Architecture, rationale and operations are in
[MELON-REMOTE.md](MELON-REMOTE.md); this file is the normative byte-level spec both the TypeScript and Swift implementations
follow. Layers are independent: **identity**, **transport**, **secure session**, **authorization**, **discovery**, **sync**.

Encoding conventions: `b64u` = base64url without padding; `canon(x)` = JSON with object keys sorted recursively, no
whitespace, UTF-8; all multi-byte integers big-endian unless noted; times are Unix milliseconds.

## 1. Identities

| Key | Algorithm | Lives | Purpose |
|---|---|---|---|
| Server identity | Ed25519 | server only (secret store, 0600) | signs static-key certificates, endpoint leases, invitations |
| Server Noise static | X25519 | server only | Noise `s` |
| Device identity | Ed25519 | owning device's secure storage | signs its static-key certificate |
| Device Noise static | X25519 | owning device | Noise `s` |
| Device encryption key | X25519 | owning device | HPKE recipient for access grants delivered through the cloud |

* **Server ID** = `"ms2_" + base32lower(SHA-256("melon-server-id/v1" ‖ serverEdPub))[0:32]` (160 bits). Derived, never
  stored as truth: clients always recompute it from the presented key. Legacy `environmentId` values remain as aliases.
* **Device ID** = 16 random bytes, `b64u`, chosen once at key creation and bound to the identity by the static certificate.
* **Fingerprint** (shown to people) = the first 8 groups of 4 of `base32(SHA-256(edPub))`; its first 3 groups are the
  short "words" two screens show side by side when a new device waits for approval.
* **Static-key certificate** binds an X25519 Noise static to an Ed25519 identity (the libp2p-noise construction):
  `sig = Ed25519.sign(edSk, "melon-static/1\n" ‖ role ‖ "\n" ‖ id ‖ "\n" ‖ x25519StaticPub)` with `role ∈ {server, device}`
  and `id` = server ID or device ID. Noise proves possession of the static; the certificate proves whose it is.

Private keys never leave their owner; nothing in this protocol transmits one.

## 2. Transports

All transports carry the same WebSocket, path **`/v2/connect`**, subprotocol **`melon.v2`**:

| Kind | URL | Notes |
|---|---|---|
| `direct` | `ws://<lan-ip>:<port>/v2/connect` | LAN/Tailscale; plain WS is fine — the session is end-to-end encrypted |
| `tunnel` | `wss://<name>.trycloudflare.com/v2/connect` | Cloudflare Quick Tunnel to the server's loopback port |
| `ssh` | `ws://127.0.0.1:<local-forward>/v2/connect` | `ssh -N -L` set up by a client that has SSH access |

The transport is never trusted: TLS (when present) only hides traffic from the network path up to Cloudflare. The HTTP
listener binds loopback unless the owner enables direct access; the only routes reachable without a session are
`GET /v2/hello` (server ID, public identity key, supported protocol versions — nothing secret) and the WebSocket upgrade. `Origin` is refused unless absent or allow-listed, and no plaintext RPC exists on `/v2`.

## 3. Secure session (Noise)

`Noise_XX_25519_ChaChaPoly_SHA256`, unmodified (spec rev. 34, checked against the published vectors).
**Prologue** = `"melon-secure/2\n" ‖ serverId`. The client always knows which server it means (pinned, or from the QR /
lease), so connecting to a different server fails in message 2 before any identity is revealed by the client.

Each handshake message is one binary WebSocket message.

1. **C → S** `e`, payload = `canon({"v":[2],"app":"<client version>"})` (cleartext by design: versions only).
2. **S → C** `e, ee, s, es`, payload = `canon(ServerHello)`:
   `{"v":2, "serverId", "edPub":b64u, "cert":b64u, "app":"<server version>", "features":[…]}`.
   The client checks: `serverId == derive(edPub)`, `serverId` equals the expected one, `cert` verifies over the received
   static, and — when pinned — `edPub` equals the pinned key. A mismatch with a pinned key is a **key change**: the client
   stops and requires explicit re-verification; it never repins silently.
3. **C → S** `s, se`, payload = `canon(ClientHello)`:
   `{"deviceId", "edPub":b64u, "cert":b64u, "encPub":b64u, "name", "platform", "app", "resume"?:{…}, "invite"?:{"id","proof":b64u}}`.
   `proof = HMAC-SHA256(inviteSecret, "melon-invite/1\n" ‖ h2 ‖ edPub)` where `h2` is the handshake hash after message 2:
   bound to this session and key, useless on replay. Optional `"account": {"epoch", "proof": b64u}` proves the account's
   access key for this server (Ed25519 over `"melon-account-access/1\n" ‖ h2 ‖ edPub`; see ACCOUNT-ACCESS.md).

Then the server sends the first transport frame: `welcome` (authorized), `pending` (invitation accepted, waiting for
approval; the socket stays open until a decision or the invitation's expiry), or `denied {reason}` followed by close.
Reasons are deliberately coarse (`unknown-device`, `revoked`, `invite-invalid`, `version`).

**Transport messages**: each WebSocket binary message is one Noise transport message (≤ 65 535 bytes, empty AD).
Nonces are implicit and strictly sequential, so a dropped, reordered, replayed or forged frame is fatal for the session —
the WebSocket's ordering makes this normal. **Rekey** (§11.3) after 2²⁰ messages or 30 minutes per direction: the sender
emits a `rekey` frame, then rekeys its send cipher; the receiver rekeys its receive cipher after decrypting it. Session
keys live only in process memory and are dropped on close.

## 4. Frames (inside the encrypted session)

```
frame = type:u8 ‖ flags:u8 ‖ channel:u32 ‖ body
flags: 0x01 FIN (last fragment of a message; bodies larger than one Noise message are fragmented)
```

| type | name | channel | body |
|---|---|---|---|
| 0x01 | `control` | 0 | JSON: `welcome {deviceId, scopes, spaces?}`, `pending {requestId, fingerprint, expiresAt}`, `denied {reason}`, `rekey`, `ping`, `pong`, `close` |
| 0x02 | `app` | 0 | the app messages, JSON (below) |
| 0x04 | `stream-open` | n ≥ 2 | JSON `{kind:"tcp", port}` — a TCP forward to `127.0.0.1:port` on the server (`ports` permission, unrestricted devices only, never the server's own port) |
| 0x05 | `stream-data` | n | raw bytes |
| 0x06 | `stream-ctl` | n | JSON `{opened:true}` · `{closed:{code}}` |

**App messages** (type 0x02), unchanged from the Core's RPC transport so every module works the same over any route:
`hello {protocol, resumeFromSeq?, epoch?}` → `welcome {serverId, environmentId, headSeq, gap, epoch, managedBy, platform}`;
`req {id, method, params, dl}` → `res {id, ok, result | error:{code,message,retryable}}`; `cancel {id}`;
`evt {event, payload, seq}` (server bus, filtered by authorization); `stream.open|data|close {streamId, …}` (terminals,
both directions); `stream.gap {streamId}`; `revoked`.

* **Server-owned sessions**: terminals and agent runs belong to the server and outlive connections. Reconnecting with
  `resumeFromSeq` (same `epoch`) replays missed events from a 20 000-event ring; past it, `gap:true` tells the client to
  refetch. Agents resume through `agents.events {afterSeq}` (durable log); terminals through `pty.attach` (bounded
  scrollback, 256 KB). Several devices can watch and type into one terminal at once (as in tmux); no duplicate
  processes are started — `pty.create` with an existing `sid` attaches.
* **Flow control**: when a session's unsent bytes exceed 1 MiB, the server stops sending that session's terminal output
  (other sessions are unaffected); once it drains below 256 KiB the client gets `stream.gap {streamId}` and re-attaches
  from scrollback. TCP forwards pause the local socket instead. A session whose queue still passes 8 MiB is closed; the
  client reconnects and resumes by sequence.
* **RPC**: methods and params are the Core RPC (`@melon/rpc-protocol`). Every call is authorized against the device's
  row at call time. Deadlines are enforced by the server (≤ 1 h); `cancel` aborts.
* **Heartbeat**: `ping` every 15 s from the client; either side closes after 45 s without a frame.

## 5. Authorization

The server's device table is the only authority. A device row: `deviceId, edPub, staticPub, encPub, name, platform,
permissions, spaces, createdAt, approvedBy, lastSeenAt, revokedAt`. Permissions are the existing scopes
(`fs git pty agents search lsp notes tasks mcp spaces ports secrets admin`) plus `devices` (approve/revoke others);
`spaces` restricts to a Space list (`null` = all). Every RPC and stream is checked against the row **at call time**, so a
revocation applies to the next frame; revoking also closes the device's live sessions at once.

A Space list is a boundary only for a device **without** `pty` and `agents`: a terminal or an agent is a shell that goes
wherever the server's user can, and both are default scopes. For a device without `pty` the direct ways to run a program
are closed too (it can still write files that something runs later): `mcp.connect` and changes under `.git` are refused, git runs without hooks or a monitor program, and, for a
Space-restricted device, not in a repository around the Space's folder. A device that came in through the account and is
revoked must also leave the account (which rotates its key), or it can prove access again with a new device key; the apps
do both.

Limits: 512 sockets, 64 handshakes in progress (8 per address), 256 unanswered calls per session, 8 unfinished messages
and 32 MB of fragments per session, and a resume that would replay more than 8 MB is answered `gap`.

Every change (pair, approve, deny, rename, permission change, revoke, invitation created/used/expired) is appended to the
audit log with the acting device.

## 6. Pairing

**Invitation** (created by `pairing.invite` from a device holding `devices`, or by `melon-service pair --new-device` in an
administrative shell): `{id: 8 random bytes, secret: 16 random bytes, expiresAt ≤ now+10 min, permissions, spaces,
preApproved: bool, boundEdPub?}`. Stored as `SHA-256(secret)`; single use (consumed atomically on first valid proof);
Repeated failed proofs burn it. `preApproved` is set only for administrative enrollment (SSH
bootstrap, the CLI), never through the network API.

**QR / link**: `melon://pair?v=2&s=<serverId>&k=<b64u edPub>&i=<b64u id>&c=<b64u secret>&u=<url-encoded endpoint>&n=<server name>`
(several `u` allowed). The QR carries everything needed without any cloud.

**Flow**: the new device connects with `invite` in ClientHello → the server verifies the proof → `pending` → every online
device with `devices` permission receives `event pairing.request {requestId, name, platform, fingerprint, words}` →
one approves (`pairing.approve {requestId, permissions, spaces}`) or denies → the server inserts the device row, sends
`welcome` on the waiting session (or `denied`). Approval needs a live approver; the request expires with the invitation.

**SSH bootstrap**: over the authenticated SSH channel the desktop runs
`melon-service pair --new-device --bind <device edPub> --json`, which returns a pre-approved invitation bound to that key;
the desktop pins the returned server key (read over the same SSH channel) and connects. SSH is the trust root here.

## 7. Discovery

```ts
interface SignedServerEndpoint {
  v: 1; serverId: string; generation: number; issuedAt: number; expiresAt: number;
  urls: { kind: "tunnel" | "direct"; url: string }[];
  sig: string; // Ed25519(serverEdSk, "melon-endpoint/1\n" ‖ canon(record without sig))
}
```

* Published to Melon Cloud, a lease is sealed (SYNC-E2E §6): `box` holds `canon({urls, name})`, the server's addresses
  and display name, so the cloud learns neither; the signature covers `box`. A device holding the account keyring opens
  it (`sealedLeaseName` in core/src/remote/endpoint.ts, `EndpointLease.sealedName` in MelonKit) and names a server it
  found through the cloud after it; a server it already knows keeps its known name.
* The server increments a persisted `generation` whenever its URL set changes (a new tunnel host name, the tunnel dying,
  a LAN address change), re-signs leases every 30 minutes (`expiresAt = issuedAt + 2 h`) and publishes immediately on
  change; a failed publish is retried with backoff (2 s … 5 min). An empty URL set (tunnel restarting) is never
  published — the last good lease stays until the new one replaces it — and turning every transport off unpublishes.
  A rejection from the cloud marks the credential `rejected` (`remote.discoveryStatus`, `melon-service doctor`,
  and a `remote.server {discovery}` event to connected devices); a stale-lease refusal makes the generation jump once past it.
* Clients accept a lease only if the signature verifies against the **pinned** server key, it is unexpired, and
  `generation ≥` the highest they have seen (equal generation: newer `issuedAt`). A discovery provider — including Melon
  Cloud — can therefore withhold an endpoint but cannot redirect a client to an impostor or roll it back.
* Providers: `cache` (always), `cloud` (when signed in; every server a signed-in device with credentials there has
  linked — see §8), `manual` (QR / pasted link / "Update server
  address"), `peer` (an existing session — direct or SSH — asks `remote.endpoint`, and the server pushes
  `remote.server {endpoint}` to every connected session whenever its addresses change).

### 7.1 A Space and its server

A server lives in a Space: the Space's encrypted sync record (SYNC-E2E §2) is the one source of truth for where it runs.

* Fields: `environmentId` (the server id, `ms2_…`), `serverSpaceId` (the Space's id on that server; differs from the
  synced id for a Space on an SSH host) and `serverName` (the server's display name, so every device says "On <server>"
  with no lookup). Required for a remote Space. The owner writes them when the Space is created on or moved to a server;
  no device ever drops them; a device that knows the Space's server — it connected to that server for this Space (a Mac
  copy over its own SSH login, a phone through a signed grant) — fills in the ones missing (records damaged by older
  builds) and never overwrites a different value (it logs the conflict and keeps the record's).
* Resolving, on any device: the record's `environmentId` → Melon Cloud's lease for it, sealed with `SK(serverId)`, accepted only if `serverIdOf(edPub) == serverId` and it verifies → the
  tunnel address → Noise with the account proof (ACCOUNT-ACCESS.md). No grant and no other device. A record with no
  server yet shows "Waiting for this Space's server".
* **Location** . Where a Space runs is one of: a **folder on one of the account's devices** (served by that
  device's own Melon Server — a Mac's Core), a **server over SSH** (Melon Server installed there), or **no folder**.
  Any device of the account may change it (the Space editor's Location ▸ Change…: "Folder on This Mac" or "Remote
  Server (SSH)"; a Space moves onto a Mac only from that Mac, which then hosts it), and that explicit change wins over
  everything before it. The record
  carries it as

  ```
  location: { kind: "device" | "ssh" | "none", serverId?, serverSpaceId?, serverName?, deviceId?, folderPath?, ssh?,
              v, setBy, setAt }
  ```

  `v` ≥ 1 is bumped by every explicit change (the changer writes `max known v + 1`); the newest change wins by
  `(v, setAt, setBy)` compared in that order, so two devices changing it at once resolve the same way everywhere. Plain
  snapshots never bump it: every device writes the newest location it knows (it keeps it apart from the agreed record,
  so a record that lost the field — an older build's snapshot — can't make it forget), and a pulled record with an
  older location changes nothing (the device's next snapshot writes the newer one back). The same change seen twice is
  merged: its host fills in `serverId`, `serverName` and `serverSpaceId` once it knows them, without a new `v`.

  * **Owner** = the device whose server hosts the Space (`deviceId` for `device`), or for `ssh` the device that set it
    (`setBy`, the one holding the SSH credentials). Snapshots write `ownerDeviceId` and the older fields
    (`environment.kind` — `local` for a device's folder —, `folderPath`, `ssh`, `environmentId`, `serverSpaceId`,
    `serverName`) from the location, so older builds and phones read the same place. Tool tabs the phone asks to open
    (`openOnOwner`) open on that device; grant requests are answered only by it.
  * **No folder** (`none`) has **no owner** : it belongs to no device. Every Mac treats it as its own
    (`origin: local`, no `ownerDeviceId`) and runs its terminals, agents, files and git on its own Core, in its home
    folder — never through another device's server or tunnel. Nothing names a place: the location is
    `{kind:"none", v, setBy, setAt}` only (any server, device or folder an older build left in it is ignored), and
    snapshots write `environment.kind: "none"` with no `ownerDeviceId`, `environmentId`, `serverSpaceId` or
    `serverName` (dropped, not kept, when an older build wrote them). No Mac binds it to a server (account access,
    `accountBinding`, server fill-in), puts it in its server's account access, links or publishes for it, or answers
    grant requests for it. Its **tool tabs stay on the device that opened them**: a Mac never writes them (and deletes
    the ones it wrote before), and never opens one asking for "the owner" (`openOnOwner`), so a terminal opened on Mac A
    never shows on Mac B or the phone as a terminal pointing at A; web tabs, folders and splits of web tabs sync as
    always. The phone shows no owner, no connection and no tools for it (it has no Core of its own). The same holds for
    a record without `location` whose `environment.kind` is `none` (or absent, with no `environmentId`) and that names no
    SSH host, folder or server Space of its own: an older owner's `ownerDeviceId` and its own Mac's `environmentId` next
    to it don't count; a Mac that took such a Space as its own makes it a copy again if an older build later gives it
    a folder there. Moving a Space **to** no folder: the previous host relinquishes (as below) and every other device
    unbinds from its server; moving it **from** no folder to a device folder or an SSH server: the rules above apply.
    The Cloud share stays with whichever device registered it (bookkeeping): only that one can stop it for everyone;
    stopping sync on another device only detaches that device's copy.
  * **The host** owns the Space (`origin: local`) and runs it from its folder; its own server serves it, puts it in its
    account access when "Available on all my devices" is on (the Mac is the credential holder, basis `local`), turns
    remote access (the tunnel) on, and its Core links the server to Melon Cloud and publishes its sealed lease, as for
    any synced Space hosted there.
  * **Every other device** binds its copy to the host's server (`folder: {path, environmentId: serverId,
    remoteSpaceId}`) and reaches it like any remote Space (record → cloud lease → tunnel → account proof). Never a
    same-named folder of its own: with account access off, or the host offline, it shows the connection's state ("Not
    available on this device: turn on “Available on all my devices”", "Waiting for this Space's server", offline), and
    the sidebar names the host's server.
  * **The previous host relinquishes**: its copy is rebound to the new host's server, its own server revokes the
    Space's grants (`remote.revokeSpaceAccess`) and takes it out of its account access (the Core drops every Space
    bound elsewhere from its own server's account access, also after a restart).
  * Web tabs and website data are untouched: only the environment moves.
  * Records without `location` (or with `v` 0, or a kind this build doesn't know) keep the rules above (the owner
    writes the environment, copies keep it) until someone changes the location.
  * Melon Cloud's share stays with the device that registered it (the cloud can't hand a share over): bookkeeping
    only. Stopping sync from a host that isn't the share holder can't detach the copies through the cloud (refused,
    logged); "Remove everywhere" still tombstones every record.
  * The account's Macs list themselves in the synced device directory: a sealed `prefs` record (opaque id from
    `melon.device/<deviceId>`) `{key, deviceId, name, serverId, home, platform}`, never read as deleted by another
    device. The Space editor offers those devices, online when their server re-signed its lease in the last 40 minutes
    (`remote.accountServers`, local only).

* One server, many Spaces: several synced Spaces may share a server, and even a folder on it; each has its own server
  Space. A device creating it passes the synced id (`spaces.create {id}`), so every device of the account lands on the
  same one; a device looks it up by the record's `serverSpaceId`, then by the synced id; only a copy whose record lost
  its `serverSpaceId` falls back on the one unclaimed server Space with its folder. Account access, grants and Space
  restrictions all name server Space ids, one per Space. Clients keep one connection per server, shared by its Spaces.

## 8. Melon Cloud (optional)

Melon can optionally use a hosted service for account sync and server discovery. It never carries remote traffic and is
never asked whether a device may use a server: a server's own device table is the only authority. The service's API is
not part of this specification; a self-built Melon works fully without it (SSH bootstrap, QR/link pairing, cached
addresses, manual addresses). What the protocol relies on:

* **Device keys.** A signed-in device publishes its Ed25519 identity key and X25519 encryption key (the HPKE recipient
  for grants) so the account's other devices can address it. Device profiles (name, platform) are sealed (SYNC-E2E §3a).
* **Discovery.** A server registers with the account using a statement signed by its identity key, and then publishes its
  signed, sealed endpoint lease (§7). The hosted side stores the lease, enforces freshness (a lease must verify against
  the registered key, be unexpired and not older than the stored one) and stores no cleartext addresses. Clients read
  the lease back and verify it against the pinned server key.
* **Linking.** A signed-in device links every server it holds admin credentials on (SSH-enrolled, or this Mac's own): it
  asks `remote.discoveryStatus` and, only if the server is not linked or reports `rejected`, hands the server
  `remote.discovery {cloud: {url, serverToken, leaseKey?, account}}`. With the account's discovery key the addresses are
  sealed (SYNC-E2E §6); without it nothing is published in the clear. Linking is retried with backoff and never blocks.
  The server keeps the credential in its secret store and publishes by itself across restarts.
* **Shares and access** (Spaces synced with a server). Which server a Space lives on is in its sealed record (the
  **server id** `ms2_…`). A device that sees a synced Space it cannot open asks for access; the owner device shows an
  **approval prompt** and on approval:
  1. calls the server: `devices.preauthorize { edPub, encPub, name, platform, spaces: [spaceId] }` (the server is the
     authority; a device it has revoked stays revoked whatever the cloud says);
  2. seals a grant to the requester with `HPKE(X25519, HKDF-SHA256, ChaCha20Poly1305)` to the requester's encryption
     key, `info = "melon-grant/1"`, plaintext
     `canon({ v:1, serverId, edPub, name, spaceIds, spaceMap, scopes, lease, issuer: { clientId, edPub }, issuedAt })`
     (`spaceMap` maps each synced Space id to its id on the server) plus the issuer's Ed25519 signature over
     `"melon-grant/1\n" + canon(that)` in a `sig` field inside the plaintext.
  The requester opens it, checks `serverIdOf(edPub) == serverId`, the issuer signature, and that `lease` verifies against
  `edPub`, then pins the server and connects; the server admits it by key. Revoking a grant or turning a share off is
  bookkeeping on the hosted side only: the owner device also calls the server (`remote.revokeSpaceAccess`) and keeps
  any revocation it could not deliver pending until it can.

## 9. Versioning

Protocol versions are negotiated in message 1 (`v` list) and confirmed by ServerHello. Unknown frame types are ignored;
unknown JSON fields are ignored; new behavior is gated by `features`. v1 (bearer sessions, pinned TLS, a relay) is superseded and not part of this spec.
