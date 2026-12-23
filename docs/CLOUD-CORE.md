# Melon Cloud in the Core

The Melon Cloud client (account, end-to-end vault, sync) as a Core module, so the Windows/Linux shells (and later the
Mac) use the same code instead of a per-platform port of `macos/Sources/Melon/Cloud/`. The behaviour is that of the macOS
client ([MELON-CLOUD.md](MELON-CLOUD.md)); the vault is [SYNC-E2E.md](SYNC-E2E.md), byte-for-byte (`core/src/secure/vault.ts`
holds the cryptography and shares `core/test/fixtures/vault-vectors.json` with the Swift package).

Code: `core/src/cloud/` (client, account, vault controller, sync engine, `SyncHost`), RPC in `core/src/modules/cloud.ts`.

## Configuration: off unless the build has it

`resolveCloudConfig()` (`cloud/config.ts`) is null, and nothing here touches the network, unless the build supplies
the service URL **and** a build key:

| What | Where |
|---|---|
| URL | `MELON_CLOUD_URL` (or `setCloudUrl()` from the shell). `https`, or `http` to a loopback host. |
| Build key + version | `MELON_CLOUD_BUILD_KEY` + `MELON_CLOUD_VERSION`, or `setCloudBuild()` (`remote/cloud.ts`; the key is moved out of `process.env` at boot). |
| Local service only | `MELON_CLOUD_ALLOW_UNSIGNED=1` lets a loopback URL work without a key (the service must run with the same flag). |

Every request carries `X-Melon-Version/-Timestamp/-Signature`; a `clock_skew` refusal teaches the client the service's clock
(from the `Date` header) and the call is repeated once; a `401` on a signed-in call refreshes the token once and repeats it.
Errors are `CloudError` (an `RpcError`: `code` + `details.{status, cloudCode, retryAfterMs}`); a build refusal (`426`,
`clock_skew`, `invalid_build_signature`) is never read as a bad token.

## Where things are kept

* **Secrets store** (`secrets-store.ts`, AES-GCM under the OS-keychain master key): the session
  (`melon.cloud.session`), the account keyring (`melon.cloud.keyring.<accountId>`), a recovery key not yet confirmed as saved.
  `melon.*` names are never readable over RPC (`secrets.get` returns null for them).
* **`<home>/cloud/vault.json`**: vault bookkeeping (holders, envelope hash, request time).
* **`<home>/cloud/state.json`**: the sync state: cursor, `base` (last agreed value per record), `outbox` (writes not yet
  acknowledged), the hybrid logical clock, `pending` (remote changes the shell hasn't acknowledged). Like the macOS
  client's `sync/state.json` it holds record contents in the clear (0600): offline edits survive a restart.

## The shell side: `SyncHost`

The Core never reads the browser. The shell:

1. **pushes a snapshot** of what it has with `cloud.snapshot` (debounced ~1 s after any change, **and after applying remote
   changes**): per collection `{ "<id>": data }`.

   ```
   spaces/<spaceId>    { name, icon?, accent?, accent2?, background?, order, folderPath?, ssh?, location?, ownerDeviceId?, … }
   folders/<folderId>  { spaceId, name, order, collapsed, parentId? }
   tabs/<tabId>        { spaceId, url, title, pinned /* Favorites */, order, folderId?, listPinned?, customTitle?, pinnedURL?, splitId? }
   tooltabs/<tabId>    { spaceId, kind, title, order, folderId?, listPinned?, customTitle?, splitId?, sid?, runId?, path?, params? }
   splits/<splitId>    { spaceId, tree, axisVertical, fractions? }
   ```

   Data is opaque to the Core (a JSON object ≤ 48 KB, any extra fields travel). `order` values and the policy "which tabs
   sync" (private windows, `about:` pages, an opted-out Space) are the shell's: it simply leaves records out, or lists the
   Spaces it doesn't sync in `excludedSpaces` (their records are never pushed or taken in, and leave quietly without
   tombstones). `ready: false` (or no Spaces) makes the snapshot ignored, so a half-loaded shell never reads as "everything
   was deleted". A collection left out (`undefined`) is not diffed at all.

   **Extras** (`history`, `extensions`, `passwords`, `prefs`; core/src/cloud/extras.ts, the Mac's Cloud/SyncExtras.swift): the
   snapshot may also carry these collections, keyed by their NATURAL key (`<url>`, `<profileId>:<extensionId>`,
   `<profileId>\n<origin>\n<username>`, `melon.device/<deviceId>`). The Core derives the record id (`opaqueId`, a keyed hash,
   so the service never sees a URL or an extension id) and seals each record like any other; the formats are
   `history {url,title,date,visits?}` (the newest 500 visits of 30 days; a visit is only written when newer than the agreed
   one, and history is never deleted by a snapshot), `extensions {profileId,extId,name}`, `passwords {profileId,origin,username,
   password,blocked}` (sealed when queued; the state on disk keeps a keyed digest instead of the password, and a pending
   remote password waits sealed), `prefs` = the device directory `{key,deviceId,name,serverId,home?,platform?}` (never
   deleted by another device; `cloud.sync.directory` lists it). An extension or password missing from a snapshot is a
   deletion only if this device had it earlier in the run (a profile not loaded is never a removal). `excludedProfiles` lists
   profiles whose Spaces are all opted out: their extras leave quietly. A remote deletion of an extension or password also
   carries `previous` (what was agreed), since the id is opaque. They sync only when the service lists the collection.
2. **applies remote changes**: the Core emits `cloud.remote` `{ changes: RemoteChange[] }` (also readable with
   `cloud.sync.pending`, re-sent by `cloud.sync.redeliver`). Each change is `{ collection, id, data | null, hlc, deviceId }`,
   upserts parent-first (spaces, folders, tabs, tool tabs, splits) then deletions child-first. Apply is an upsert (a record
   that exists is updated). Then `cloud.sync.ack { changes: [{collection,id,hlc}] }`, then a fresh `cloud.snapshot`.
   Until acknowledged a change stays pending and its record is never read as deleted; a snapshot older than the last applied
   change isn't diffed.
3. **mirrors fields it can't represent**: a snapshot that differs from a record only in a field the shell didn't take in
   (a page title that changed on its own) isn't an edit: the engine remembers what the shell had when the change arrived and
   ignores a snapshot that still equals it, so two devices never overwrite each other forever.

Rules carried over from the macOS client: another device's tool tabs and splits missing from this device's snapshot are
not deletions (only their writer deletes them); a Space switched off for sync leaves without a tombstone; nothing is pushed
or applied until this device holds the account key.

### Conflict resolution

Last writer wins **per record**, ordered by the hybrid logical clock `<15-digit ms>-<4 hex counter>-<deviceId>` (string
comparison). A local edit gets `tick()`; every pulled hlc is `observe()`d, so later local writes sort after it. A push the
service refuses (`accepted:false`) returns the winning record, which is applied. A deletion is a tombstone (`data: null`).
After a rotation old records are re-uploaded under the new epoch, 100 per round.

### Realtime

`WS /v1/sync/live` (build-signed upgrade + bearer): a `changed` frame (or any frame but `vault-*`) triggers a pull; `vault-*`
frames go to the vault; reconnect with backoff; a 4401 close forces a refresh that ends the session if it was revoked.
A poll every 60 s and an offline/failure retry with backoff (5 s → 2 min) back it up. Each pull re-reads the last 25
sequence numbers: the service hands a pull the account's current `seq` as its cursor, and a push in flight can have bumped
it before its record is visible, which would skip that record for good.

## Vault flow

`cloud.vault.state.phase`: `off` · `checking` · `setup` (no vault: show the 24 words, then create) · `waiting` (asked other
devices; show `myWords`) · `declined` · `ready` · `failed`. A device holding the key lists `requests` (each with `name`,
`platform`, `words`, `expiresAt`); the person compares `words` with the new device's `myWords` and calls
`cloud.vault.approve` / `decline`. Removing a device (`cloud.removeDevice`) rotates the key to the verified holders.
No device available: `cloud.vault.recover { words }`.

## RPC (module `cloud`; shell and `settings` origin only; events to the shell only)

| Method | Params → result |
|---|---|
| `cloud.status` | → `{ configured, signedIn, phase, email, accountId, deviceId, pendingEmail, vault, sync }` |
| `cloud.signIn.start` / `.verify` / `.cancel` | `{email}` → `{email}` · `{code}` → status · → status |
| `cloud.signOut` | → status |
| `cloud.devices` | → `{ devices: [{ id, name, platform, lastSeenAt, current, publicKey, encPublicKey }] }` (names open with the account key) |
| `cloud.removeDevice` | `{id}` → devices (rotates the key) |
| `cloud.deleteAccount` | `{confirm?}` → status |
| `cloud.approveDevice` | `{userCode}` (headless host's device-flow code) |
| `cloud.vault.state` | → `{ phase, epoch, holdsKey, myWords, recoveryReminder, requests, failure, notice }` |
| `cloud.vault.setup.prepare` / `cloud.vault.setup` | → `{words}` · `{saved}` → `{words, state}` |
| `cloud.vault.recover` | `{words}` → state |
| `cloud.vault.approve` / `.decline` | `{deviceId}` → state |
| `cloud.vault.askAgain` / `.reset` | → state · `{email}` → state (everything lost: start over) |
| `cloud.vault.acceptNewKey` | → state (phase `changed`: sync was reset elsewhere and the person takes the new key, SYNC-E2E §4a) |
| `cloud.sync.heldDeletes` | `{apply}` → status (a held mass deletion: delete here too, or keep and put back; `status.heldDeletes` counts them) |
| `cloud.vault.recoveryKey` / `.confirmRecovery` | → `{words | null}` · → state |
| `cloud.vault.newRecoveryKey.prepare` / `.commit` | → `{words}` · → state (a rotation naming the new key) |
| `cloud.snapshot` (alias `cloud.sync.snapshot`) | snapshot → `{ queued, ignored? }` |
| `cloud.sync.status` / `.pause` / `.now` | → status · `{paused?}` → status · → status |
| `cloud.sync.pending` / `.redeliver` / `.ack` | → `{changes}` · → `{count}` · `{changes:[{collection,id,hlc}]}` → `{acked}` |
| `cloud.messages` | `{app?, locale?}` → `{messages}`: the announcements signed by the pinned `MELON_CLOUD_PUBKEY` (cloud/messages.ts; the Windows shell's path, the Mac fetches them itself) |
| `cloud.messages.event` | `{id, event: shown\|clicked\|dismissed}` → `{ok}` |
| `cloud.feedback` | `{kind: bug\|feature\|feedback, comment, email?, screenshot? (data URL), includeLog?, locale?}` or `{source: "auto", title, errors?, crashReport?}` → `{id}` (cloud/feedback.ts, the Mac's payloads) |

Events: `cloud.remote { changes }`, `cloud.status { …cloud.status }`.

## Space sharing

`core/src/cloud/shares.ts` keeps the account's shares (`/v1/shares`) after each sync round: a synced Space this computer
owns (with a folder) is registered, copies follow a share that was stopped or removed, and requests to open a Space are
listed. `cloud.shares.status` → `{grants, detach, remove, revoke}`; the shell answers a grant with `remote.issueGrant`
followed by `cloud.shares.issue {grantId, sealed}` (or `cloud.shares.decline`), and reports `cloud.shares.done {spaceId}`
before it removes or detaches a copy. `cloud.sync.stopSpace` / `resumeSpace` switch one Space's sync off and on.

Space `location` is decided in the shell (`spaceLocation.ts`).

## Testing

`core/test/cloud.test.ts` (no service) and `core/test/cloud-integration.test.ts`: two Core devices on one account against a
**local melon-cloud** (in-memory MongoDB, 127.0.0.1, random port, capturing mailer, a fresh build key; no production data or
URL). Run with `env -i PATH=$PATH HOME=$HOME node --test --import tsx test/cloud*.test.ts` from `core/`; the integration
tests skip when the sibling checkout isn't found (`MELON_CLOUD_DIR`, default `../melon-cloud`).

To run the local service for manual testing: `MELON_CLOUD_DIR=../melon-cloud npx tsx core/test/support/local-cloud.ts`
prints `MELON_CLOUD_URL`, `MELON_CLOUD_VERSION`, `MELON_CLOUD_BUILD_KEY` and every sign-in code as it is mailed; start a
Core with those three variables to use it.
