# Account access: every device of the account can use a Space's server

Status: spec for 2026-11-20 work. Builds on REMOTE-PROTOCOL.md (§3 Noise, §5 authorization, §6 pairing), SYNC-E2E.md
(the account keyring) and MELON-MOBILE.md (shares and grants).

## 1. What the person sees

In a Space's settings (Mac Space editor; iOS Space settings):

* **Don't sync this Space** — off by default (unchanged).
* When syncing, a second switch: **Available on all my devices** ("Any device signed in to your Melon account can open
  this Space's terminals, agents and files").
  * Default **on** for a Space on a remote server (SSH host / Melon Server environment).
  * Default **off** for a local-folder Space (its server is this Mac's own Melon Server).

When on, any device of the account (one that holds the account keyring — approved with the 3 codes or restored from the
recovery words) can open the Space **directly through the server's tunnel**, with no other device online and no approval
prompt. When off, every device that was let in that way (or by a grant) is signed out of that server for that Space,
except the devices that hold real credentials to the server (§4).

## 2. Keys

Per server, per account epoch, a deterministic **account access key** (Ed25519):

```
seed = HKDF(AK[e], "access\n" ‖ serverId, 32)      // AK[e] from the keyring (SYNC-E2E §1), salt "melon-vault/1"
(accessPriv, accessPub) = Ed25519.fromSeed(seed)
```

Every device of the account can derive it; Melon Cloud can't (it never has AK). A removed device keeps only old epochs:
after a rotation (SYNC-E2E §4) the key for epoch e+1 is unknown to it. Node: `accountAccessKey(keyring, serverId, epoch?)`
in core/src/secure/vault.ts; Swift: `Vault.accountAccessKey(...)` in MelonVault; shared vectors in vault-vectors.json.

## 3. The server side

The server stores **account access**: `{ epoch, accessPub, spaces: [server Space ids], setBy, setAt }` (one per server; a
server serves one account). Set, changed or cleared only by a device with **credentials** (§4) or the local CLI:
`account.access.set { epoch, accessPub, spaces }`. A device admitted through account access may only **narrow** it
(`account.access.set` with fewer spaces, or `account.access.clear`) — never widen it or change the key.

RPCs (any authenticated device may call them; Space-restricted devices too):

| Method | Params → result | Who |
|---|---|---|
| `account.access.get` | `{}` → `{ access: {epoch, accessPub, spaces, setBy, setAt} \| null, caller: {basis, credential} }` | any device |
| `account.access.set` | `{epoch, accessPub, spaces}` → `{access \| null}` | credential holders: anything (never an epoch older than the stored one: `conflict`); others: same epoch and key, a subset of the Spaces |
| `account.access.remove` | `{spaces}` → `{access \| null}` — takes those Spaces out; can't widen by construction; the last one out turns it off | any device (what non-credential clients use) |
| `account.access.clear` | `{}` → `{access: null}` | credential holders; account devices; unrestricted devices |

A Space-restricted `grant` row may only take out Spaces it can open itself. Empty `spaces` = cleared. An older Melon
Server answers these with `not_found` ("no handler for method: …"), as every unknown method: clients treat that as "no
account access there", not as a failure to retry. The local CLI: `melon-service auth access [--clear]`.

**Admission** (ClientHello gains an optional field, REMOTE-PROTOCOL §3 message 3):
`"account"?: { "epoch": e, "proof": b64u }` with
`proof = Ed25519.sign(accessPriv, "melon-account-access/1\n" ‖ h2 ‖ edPub)` (`h2` = handshake hash after message 2, as for
invitations: bound to this session and this device key, useless on replay).

The server checks, for an unknown device or an existing row of basis `account`:
* account access is set, `epoch == stored epoch`, and the proof verifies with `accessPub`;
* then it creates/refreshes the row: `basis: "account"`, `accountEpoch: e`, `spaces: accountAccess.spaces`, scopes
  `DEFAULT_DEVICE_SCOPES` minus `devices` (never `admin`, `secrets`, `ports`, `*`) → `welcome`.
* A row of basis `account` whose `accountEpoch` is older than the stored epoch is **not** admitted by key alone: it must
  present a proof for the current epoch (a device removed from the account can't). A new epoch or key (set by a
  credential holder) closes the live sessions of account rows at once; they reconnect and prove the new key.
* A row the server revoked **by itself** (account access turned off for its Spaces, or SSH credentials expired, §4) is
  re-admitted by a valid proof. A row someone revoked on purpose (`devices.revoke`, the CLI, a removed account device)
  stays revoked whatever it proves.
* A live, Space-restricted `grant` row that presents a valid proof while account access lists Spaces it lacks becomes an
  `account` row with the union (a phone granted one Space before account access existed). From then on it follows the
  account rules (a stale epoch locks it out entirely). Unrestricted rows and `ssh`/`local` rows ignore the proof.
* A bad proof is answered with a coarse denial, as for invitations (`denied {reason: "unknown-device"}`).

Rows keep a **basis**: `ssh` (administrative enrollment — real credentials), `account` (§3), `grant` (approved by another
device / invitation; today's flow), `local` (the Mac's own server, its own device).

Migration (schema v5): rows approved by `admin-cli` (pre-approved `pair --new-device`) whose platform isn't iOS → `ssh`
(`sshProvenAt` is still stamped for older servers; nothing reads it now); every other row → `grant`; the row holding the server's own
Core device key → `local`. Only a pre-approved invitation **bound** to the device key (`pair --new-device --bind`, what SSH
bootstrap runs) makes an `ssh` row; an unbound administrative invitation (a QR shown in a shell) makes a `grant` — a phone
enrolled that way doesn't hold SSH credentials.

## 4. Credentials and revocation

* **Credential holders**: devices enrolled over SSH (`melon-service pair --new-device --bind`, run through the device's
  own SSH login) get basis `ssh`, and keep it until someone revokes the row: SSH enrollment doesn't expire, and clients
  never refresh it. Once a server is set up its tunnel is enough; SSH is needed again only when the server can't be
  reached that way (it was stopped or uninstalled, its tunnel broke) — see MELON-REMOTE.md. The ways a credential holder
  loses access are explicit: `devices.revoke` (another credential holder, the server's own Mac), `melon-service auth
  revoke` in a shell on the server, or removing the device from the account (below).
* *Compatibility.* Servers before this change downgraded an `ssh` row not refreshed for 14 days (to `account` when
  account access was on, else revoked with reason `ssh-expired`), and older clients ran `melon-service auth refresh
  --bind <edPub>` daily to prevent it. The command still works and is harmless: on an `ssh` row it does nothing that
  matters; on a row such a server had downgraded or auto-revoked it restores basis `ssh` (running it is proof of an SSH
  login, like `pair --new-device --bind`); a key with no row exits 3 and enrolls nothing. Rows downgraded or
  auto-revoked before the update are **not** restored automatically (an `ssh-expired` revocation can't be told apart
  from a later explicit one on such servers): the device is restored the next time it enrolls over SSH (Repair, or the
  automatic re-enrollment when the server doesn't know it over SSH), or with `auth refresh`. A device revoked
  explicitly after an automatic revocation now keeps reason `explicit`, so an account proof can't bring it back.
  For the Mac's own server (local Spaces), the Mac itself is the only credential holder (basis `local`).
* **Turning "Available on all my devices" off** for a Space: the device making the change (any device of the account; it
  syncs through the encrypted Space record) calls `account.access.set` with that Space removed (narrowing is allowed to
  account devices). The server then **revokes** every row of basis `account` or `grant` whose Spaces become empty and
  removes the Space from the others; rows of basis `ssh`/`local` keep it. Live sessions of revoked rows close at once.
  If no device can reach the server, the change is queued (pending revocations, as today) and applied on first contact.
* **Removing a device from the account** (vault rotation, SYNC-E2E §4): the remover pushes `account.access.set` with the
  new epoch's `accessPub` to every server with account access and revokes the removed device's row there; unreachable
  servers are queued. Until a server gets the new key, the removed device (old epoch) can still be admitted there — the
  queue closes that window on the next contact.

## 5. Clients

* The Space record (encrypted) carries `access: { account: boolean }` next to the server id (`environmentId`) already
  there; Melon Cloud only sees ciphertext. Default per §1 when absent.
* The record always carries `access.account` explicitly (the record's `environment.kind` can't tell a remote Melon
  Server environment from a local folder), and `serverSpaceId` — the Space's id on its server, which differs from the
  synced id for a Space on an SSH host (absent: use the synced id, right for a local Space). A device that applies a
  pulled record keeps its `access` (a change made on the phone is not overwritten by the next snapshot).
* A device that has never seen the server finds it through Melon Cloud's server list (`edPub`,
  sealed lease; the server's name is inside the sealed lease, SYNC-E2E §6, never in the clear), accepting the key only when `serverIdOf(edPub)` equals the `environmentId` from the encrypted
  record (REMOTE-PROTOCOL.md §7.1: the record is the one source of truth for a Space's server).
* A device without the account key (a Mac signed out, or a Melon Server's own Core on a remote host) never adds to its
  server's account access and takes out only Spaces explicitly switched off there: a Space it merely didn't switch on
  isn't "off". (Before, a remote Melon Server's own Core cleared the account access its credential holders had set as
  soon as one of its Spaces changed.)
* "Available on all my devices" never involves another device: a Space with it on is opened through its server's tunnel
  with the account proof, or reported as "Waiting for this Space's server" while its record doesn't name its server yet;
  never the grant flow, and never named after its owner computer.
* Connecting to a Space's server: resolve the endpoint (pinned cache, then the cloud's sealed lease opened with the
  keyring's lease key, SYNC-E2E §6), Noise handshake with `account` in ClientHello, then normal session. No grant, no
  other device needed. Clients include the proof **whenever they hold the access key for that server** (it costs one
  signature and is useless on replay): the server ignores it for rows it already admits, and a client can't know that
  its row's epoch is stale before being refused.
* Desktop: the shell hands its Core one derived key **seed** per server (`remote.cloudSession {…, accountAccess: {epoch,
  keys: {serverId: b64u seed}}}`) for this Mac's own server and every server a synced Space runs on — never the keyring.
  The Core needs the private key to sign handshakes and the public key to set account access where it holds
  credentials; per-server seeds give it exactly that and nothing for other servers or epochs.
* The device that owns the Space's credentials applies the setting to the server whenever it changes or the server lacks
  it (`account.access.get` → compare → `set`), and on vault rotation. It never removes Spaces it doesn't know (another
  credential holder may have added them). Any other device only takes Spaces out (`account.access.remove`), and only for
  Spaces explicitly switched off. Both run on every connection, which is how a change made while the server was
  unreachable is applied on first contact. On vault rotation the remover also revokes the removed device's row on every
  server it can manage (`devices` permission), queued per server while unreachable; elsewhere the new epoch keeps it out.
* Grants (MELON-MOBILE.md) stay for Spaces with account access off (local Spaces shared on purpose).
* **A folder on another device** (REMOTE-PROTOCOL.md §7.1, location `device`): the hosting Mac's own server is the
  Space's server and that Mac its only credential holder (basis `local`); it sets account access for the Space when
  "Available on all my devices" is on and turns its tunnel on. A Space runs on another device only when it was set up
  from that device (there, with "Folder on This Mac"); setting the folder on the hosting Mac itself turns "Available on
  all my devices" on by default for that location (the other devices reach the Space only this way). Every other Mac and the phone open it
  through that server's lease with the account proof, never a grant. When the Space moves away from a Mac, that Mac's
  server takes it out of its account access and revokes its grants.
* **No folder** (location `none`): no server runs the Space (each device runs its tools itself), so it is in no server's
  account access — a Mac's Core takes every Space without a folder path out of its own server's, also after a restart —
  and "Available on all my devices" isn't offered for it.
