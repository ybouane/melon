# Melon Cloud in the browser

Official Melon builds can connect to a hosted service (accounts, end-to-end encrypted sync, announcements, server
discovery, updates). It is operated separately from this repository and its internals are not documented here.

A **self-build** (`./tooling/build-app.sh`) has no cloud configured and never touches the network for it: no
Account & Sync section in Settings, no sync, no announcements, no update checks, and the Core gets no cloud credentials.

## What the features do for the user

* **Account** (`macos/Sources/Melon/Cloud/CloudAccount.swift`, Settings ▸ Account & Sync): sign in with an email and a
  code. The session is kept in the macOS Keychain. The section lists the account's devices, signs one out, and deletes
  the account. Device names and platforms are sealed with the account key (see [SYNC-E2E.md](SYNC-E2E.md)).
* **Sync** (`Cloud/CloudSync.swift`): Spaces, folders, web tabs (non-private windows), tool tabs and split layouts
  follow the account across devices; browser settings don't.
  * Local changes are found by diffing the browser against the last agreed state and queued in an outbox
    (`<app support>/sync/state.json`), so offline edits survive a quit and are sent when the network returns.
  * Conflicts resolve per record with a hybrid logical clock; deletions propagate as tombstones.
  * Tabs from another device arrive hibernated and load when opened. A Space's project folder binds only when the path
    exists on this device.
  * Records are end-to-end encrypted (`Cloud/CloudVault.swift`, spec: [SYNC-E2E.md](SYNC-E2E.md)); nothing is sent or
    applied until this Mac holds the account key.
* **Core client**: the same account/vault/sync behaviour as a Core module for the Windows/Linux shells: [CLOUD-CORE.md](CLOUD-CORE.md).
* **Announcements** (`Cloud/CloudMessages.swift`): optional cards in the sidebar and on the new-tab page.
* **Melon Server discovery**: the hosted service only helps devices find a Melon Server and never carries remote
  traffic. Contract: [REMOTE-PROTOCOL.md](REMOTE-PROTOCOL.md); architecture: [MELON-REMOTE.md](MELON-REMOTE.md).
* **Updates**: see [UPDATES.md](UPDATES.md).
