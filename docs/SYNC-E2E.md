# End-to-end encrypted sync (vault v1)

The sync service stores your synced data but can't read it. Spaces, folders, tabs, tool tabs, splits, history, extensions,
preferences and passwords are encrypted on the device with an **account key** that only your devices hold. A new device
gets the account key from one of your devices after you approve it there (comparing three words), or from your
**recovery key** (24 words) when no device is available. Sync stays record-by-record: only changed records travel.

Normative for the Swift package (`packages/swift/MelonVault`, used by the Mac app and Melon Mobile) and the Node
reference (`core/src/secure/vault.ts`, used by Melon Server for encrypted addresses and by the tests).

Conventions: `b64u` = base64url, no padding. `canon(x)` = JSON with keys sorted recursively, no whitespace (as in
REMOTE-PROTOCOL.md). `HKDF(ikm, info, n)` = HKDF-SHA256 with salt `"melon-vault/1"`. `‖` = concatenation of UTF-8 / bytes.

## 1. Keys

| Key | What | Where |
|---|---|---|
| Account key `AK[e]` | 32 random bytes for **epoch** `e` (1, 2, …). A new epoch on every device removal. | Keyring (devices only) |
| Id key `IK` | 32 random bytes, made once per account, never rotated | Keyring |
| Discovery key `DK` | 32 random bytes, made once per account, never rotated | Keyring (+ one derived key per server) |
| Device keys | Ed25519 identity + X25519 encryption key (`encPublicKey`), already registered with the account | Each device |
| Recovery key `R` | 32 random bytes shown once as 24 BIP-39 words | The person |

Derived:
* records key `RK[e] = HKDF(AK[e], "records", 32)`
* notes key `NK[e] = HKDF(AK[e], "notes", 32)`: seals `notes` / `noteops` records instead of `RK` (docs/NOTES.md §2)
* recovery key pair: X25519 private key `HKDF(R, "recovery", 32)`; its public key is `recoveryPublicKey`
* per-server lease key `SK(serverId) = HKDF(DK, "lease\n" ‖ serverId, 32)`

**Keyring** (the secret every device holds, in the OS keychain, never synced by the OS):
`{ "v":1, "epoch": e, "keys": { "1": b64u(AK[1]), …, "e": b64u(AK[e]) }, "idKey": b64u(IK), "discoveryKey": b64u(DK), "accountId", "recoveryPublicKey" }`
Old epochs stay in it so older records still open. A keyring has exactly these fields; readers ignore unknown ones.
Record data must be well-formed Unicode (no lone surrogates): such a record doesn't open on every platform.

## 2. Records

A record's `data` (the JSON object the sync protocol already carries) is replaced by:

```
{ "v": 2, "e": <epoch>, "n": b64u(12-byte random nonce), "c": b64u(ChaCha20-Poly1305 ciphertext ‖ tag) }
```

* plaintext = `pad(canon(originalData))` UTF-8; AAD = `"melon-rec/1\n" ‖ collection ‖ "\n" ‖ recordId ‖ "\n" ‖ e`.
  Binding the collection and id means the sync service can't move a record to another id or kind.
* **Padding** (since 2026-11-23): `pad(x)` appends spaces (0x20) to a length bucket — the next multiple of 256 bytes up
  to 4 KiB, of 4 KiB beyond, at most 48 000 bytes (a longer plaintext isn't padded, so a sealed record stays under the
  64 KB limit). The sync service sees size buckets, not exact sizes. Readers parse with any JSON parser, which skips trailing
  whitespace: records sealed before padding, and padded ones read by older builds, open the same. The lease box (§6)
  and device profiles (§3a) are padded the same way.
* Writers always use the current epoch; readers pick `AK[e]` from the keyring. A record whose epoch isn't in the keyring,
  or that fails to open, is **ignored** (never applied, never overwritten with an empty value) and reported once.
* Tombstones (`data: null`) stay `null`.
* Overhead: ~40 bytes + padding + base64. Records stay small; the 64 KB per-record limit applies to the encrypted form.

**Record ids that would leak content** are replaced by keyed hashes:
`opaqueId(collection, naturalKey) = b64u(HMAC-SHA256(IK, collection ‖ "\n" ‖ naturalKey))[0:32]` for
`history` (natural key = URL), `extensions` (`<profileId>:<extensionId>`), `prefs` (the pref name) and `passwords`
(`<profile>\n<origin>\n<username>`). The natural key also goes **inside** the encrypted data. Spaces, folders, tabs,
tool tabs and splits already have random ids and keep them.

## 3. The vault on the sync service

The sync service stores only: the current epoch, one **envelope** per device (the keyring sealed to that device), the
**recovery envelope** (the keyring sealed to `recoveryPublicKey`), and pending **key requests**. It can't open any of them.

* **Device envelope** = `HPKE.seal(recipient encPublicKey, info "melon-vault/1", aad = accountId ‖ "\n" ‖ cloudDeviceId ‖ "\n" ‖ e, canon(keyring))`
  (RFC 9180 base mode, X25519 / HKDF-SHA256 / ChaCha20-Poly1305 — the suite of REMOTE-PROTOCOL.md §8), as `b64u(enc ‖ ct)`,
  plus the issuing device's Ed25519 signature over
  `"melon-envelope/1\n" ‖ canon({ accountId, deviceId, epoch, sealedHash: b64u(SHA-256(sealed)), issuer })` where
  `issuer` is the cloud device id of the device that made it.
* **Recovery envelope** = `{ "e", "c": b64u(HPKE.seal(recoveryPublicKey, info "melon-recovery/1", aad = accountId ‖ "\n" ‖ e, canon(keyring))) }`.
  Any device can re-seal it (it only needs the public key in the keyring), so a rotation re-seals it without the words; only
  the words open it, and a removed device can't. Opening checks `epoch == e` and that the keyring names the same public key.

The operations the clients need: read the vault state, create it (the first device; this replaces any readable records the
account had, and the client re-uploads its state encrypted), post a key request (a device without an envelope, with its
sealed join profiles, §3a), upload an envelope for a requester (a device holding one, current epoch only), decline a
request, fetch the recovery envelope, rotate (atomic: new epoch, new envelopes, new recovery envelope; also how a new
recovery key is set), and reset (when everything is lost).

`KeyRequest = { deviceId, profile, publicKey, encPublicKey, requestedAt }`: `profile` is the requester's join profile
sealed to the device reading it (null when it sent none for it). A requester still on a build from before 2026-11-23
has `name` and `platform` in the clear instead (they go once it stores its sealed profile). Requests expire after 15
minutes.

Once an account has a vault, the service refuses any record that isn't a tombstone or a sealed `{v:2,e,n,c}` object, so an older client can't leak plaintext into it.

## 3a. Device profiles (names and platforms)

A device's name and platform (`profile = { name ≤ 80 characters, platform }`, e.g. `{ "name": "Alice's MacBook Pro",
"platform": "mac" }`) never reach the sync service in the clear (since 2026-11-23; sign-in sends no `device` at all):

* **Device list.** Each device stores its own profile sealed like a record (§2): collection `"device-profile"` (not a
  sync collection, so no record can stand in for it), id = its cloud device id, under the current epoch —
  (stored through the account's device-profile call). That also deletes any plaintext name an older build left.
  The account's device list returns each `profile`; the account's devices open it with the keyring. A device re-seals its
  profile when the epoch (or its name) changes, so a removed device can't read profiles written after it left.
* **Key requests.** A new device has no keyring yet: it seals its profile to each other device of the account that has
  an `encPublicKey` (from the account's device list): `HPKE.seal(recipient encPublicKey, info "melon-device-profile/1",
  aad = accountId ‖ "\n" ‖ requesterDeviceId ‖ "\n" ‖ recipientDeviceId, pad(canon(profile)))` as `b64u(enc ‖ ct)`,
  sent as `profiles` in the key request. Each holder gets its own copy in `KeyRequest.profile` and opens it with
  its X25519 key (on a Mac, through the Core: `vault.openJoinProfile`, local-only). The name is display only: what the
  person checks is still the three words of the requester's key (§4), which the cloud can't forge.
* Readers clean a profile before showing it: control characters removed, name trimmed to 80 characters and non-empty,
  platform reduced to `[a-z0-9._-]` (≤ 32). A profile that doesn't open shows as "A new device" / "Device".
* The Space owner's approval of a phone's access grant reads the requester's name from its sealed profile too; grants
  on the sync service no longer carry a name.

## 4. Adding a device

1. The new device signs in and registers its public keys (it already does). It reads the vault state, finds a vault but no
   envelope for it, and posts a key request. It shows **"Approve this device on one of your other devices"** and three
   short codes ("words"): the first 3 groups of `displayFingerprint(edPub)` (REMOTE-PROTOCOL.md §1), shown in upper case on every device, e.g. `YWD7 K3F7 7ZD2`.
2. Every device holding the keyring shows a prompt: "<name> (<platform>) wants to sync with your account" (the name from
   the profile sealed to it, §3a), the same three words computed from the request's `publicKey`, and **Approve** /
   **Decline**. Approve needs a deliberate click; the
   prompt expires with the request.
3. On Approve: seal the keyring to the request's `encPublicKey`, sign, upload the envelope for that device.
4. The new device opens the envelope with its X25519 key and checks:
   * the issuer is a device of the account (the account's device list) and its signature verifies with that device's `publicKey`;
   * **the keyring opens the account's existing data**: when the account has any non-tombstone record, at least one
     must decrypt. A keyring that opens nothing is refused (a compromised cloud handing it its own key would fail here).
   Then it stores the keyring in its keychain and syncs.

**Recovery** (no device available): "Use recovery key" → 24 words (BIP-39 English list with its checksum; input accepts
any whitespace and case, and words shortened to their first 4+ letters, which BIP-39 guarantees are unique) → fetches the recovery envelope → open with the recovery private key → same
existing-data check → store. The device should then refresh its own envelope from a device later; it doesn't need to.

**Removing a device** (signing it out from another device): the remover makes epoch `e+1` with a new `AK`, seals the new
keyring to every remaining **verified holder**, re-seals the recovery envelope, and rotates the vault. New writes use the new
epoch. Old records are re-encrypted gradually: every device re-uploads, in small batches, records it holds under an older
epoch. The removed device keeps what it already had, and can't read anything new.

**Verified holders** (who gets the new key on a rotation). The vault state lists `holders: [{deviceId, epoch, issuer, sig,
sealedHash}]`. Start with `trusted` = this device ∪ devices this device knows hold the key (it approved them, heard
`vault-resolved approved:true`, or issued/received their envelopes); then repeatedly add a holder whose issuer is trusted,
is not the holder itself, and whose signature over `"melon-envelope/1\n" ‖ canon({accountId, deviceId, epoch, sealedHash,
issuer})` verifies with the issuer's `publicKey` (the account's device list). Self-issued envelopes (a device that recovered with
the words) count only when known locally. A device that isn't a verified holder (declined, never approved, or added by a
compromised cloud) gets nothing and has to ask again.

## 4a. What a client doesn't take on the service's word

A sign-in (or the service itself) is not proof of holding the account key. Clients check:

* **Continuity.** A device remembers hashes of the keyring it held (the id key and each epoch key), kept through sign-outs.
  A keyring that isn't it or a rotation of it is stored only after the person accepts "Sync was reset on another device"
  (or typed its recovery words); until then nothing syncs. Only this device's own reset forgets the memory.
* **Never back to readable records.** A device that held a key, or an account the service says had a vault (`hadVault`),
  takes in and sends nothing unsealed.
* **Signed encryption keys.** `encSig` = Ed25519 by the device's identity key over
  `"melon-device-key/1\n" ‖ canon({ accountId, deviceId, encPublicKey })`, sent with the device keys. A request with a bad
  one is ignored; without one (an older build) the approval screen says so. Device profiles also carry `edPub` and
  `encPub`: on a rotation the keys in a profile sealed at the current epoch win, else the keys approved earlier (a device
  whose keys changed gets nothing), else what the signature allows.
* **Space grants** are offered for approval only to a device whose sealed profile opens and matches its listed keys.
* **Authority key.** Ed25519 from `HKDF(AK[e], "melon-vault/1", "authority")`; its public half goes with `init`, `rotate` and
  `PUT /v1/vault/authority`. A device storing its own envelope (after recovery) signs
  `"melon-vault-self/1\n" ‖ canon({ accountId, deviceId, epoch, sealedHash })` with it, so the service treats it as a
  holder; so do other devices when its sealed profile opens at the current epoch.
* **Record proofs.** Each pushed operation carries `proof = { e, m }`, `m` = HMAC-SHA256 with
  `HKDF(AK[e], "melon-vault/1", "record-proof")` over `"melon-record-proof/1\n" ‖ canon({ accountId, collection, id, hlc, data })`
  (`data` sealed, or null). A record with a wrong proof is ignored; one without (an older writer) is read as before.
* **Mass deletions.** Deletions without a proof that would remove more than 20 and more than 30% of the live Spaces,
  folders, tabs, tool tabs, passwords and extensions are held until the person keeps or deletes them.
* **Removals.** A rotation that couldn't run is retried until it does; a holder that vanishes from the vault and the
  account at the same epoch is treated as removed, and the key is changed.
* A clock more than 24 h ahead is neither followed nor kept. A synced tab or history address is taken only when it is a web
  address; a synced extension is installed only after the person says so. Notes records carry no proof (the Core's notes
  sync doesn't hold the account key).

## 5. First device and migration

* **New account / first device**: make `AK[1]`, `IK`, `DK`, `R`; show the 24 words with "I saved it" (the app reminds
  later until confirmed); create the vault; push everything encrypted.
* **Existing account with readable records** (before this release): the first upgraded device does the same — `init`
  deletes the readable records server-side, then it re-uploads its full local state encrypted (history and extensions
  under their new opaque ids). Other upgraded devices see the vault, ask for the key, get approved, then merge their
  local state (last writer wins, as before).
* **Passwords**: the old password sync key (macOS Keychain `surf.melon.sync / password-sync-key`) is used once to open
  existing password records, which are re-uploaded under the records key with opaque ids; then the old key and the
  "Password sync key" screen are removed. Melon Mobile gets password sync.

## 6. Server addresses (leases)

A Melon Server publishing to the sync service gets its own `SK(serverId)` (from the device that registers it; never the
keyring). Its lease's `urls` are replaced by `box = { n, c }`: ChaCha20-Poly1305 with `SK`, AAD
`"melon-lease/1\n" ‖ serverId ‖ "\n" ‖ generation`, plaintext `canon({ urls, name })`: the addresses and the server's
display name (≤ 80 characters, no control characters; often its host name, so never sent in the clear). The signature
covers the lease with `box` instead of `urls`, so the sync service still checks signature, generation and expiry without
seeing addresses or name; devices with the keyring derive `SK` and open it. Openers accept three box forms: `{urls, name}`
(since 2026-11-23), a bare `urls` list (older servers: no name), and `{urls, spaces}` (builds of 2026-11-21; `spaces`
ignored). Builds before 2026-11-21 read only the bare list: a box with a name doesn't open there (those builds fall back
to their cached lease, the session and SSH). Leases offered over a session (`remote.endpoint`) or in pairing links stay
in the clear (they never touch the cloud).

A server's name is read from its opened box, the Space record's sealed `location.serverName` (REMOTE-PROTOCOL.md §7.1)
or a pairing / grant the device holds — never from the sync service, which neither receives nor stores it: registering a
server sends only the server's signed statement.
A server without its lease key (linked by a device without the account keyring, or running an old build) publishes
nothing: the sync service refuses addresses in the clear and the server's
publisher takes down any lease it published before, once. Devices reach such a server over their session or SSH until
a device holding the keyring links it again (with the lease key). No product path needs an unsealed lease on the cloud:
pairing links and QR codes carry their lease directly.

Where a Space runs (its `location`, REMOTE-PROTOCOL.md §7.1) is inside its sealed record like everything else: which
device hosts it, its folder, its SSH host. The device directory (`prefs` records `melon.device/<deviceId>`: a Mac's
name, its own server id and home folder) is sealed too, under an opaque id.
