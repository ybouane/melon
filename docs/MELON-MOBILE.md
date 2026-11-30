# Melon Mobile

The iOS companion: an Arc Search–style everyday browser whose Spaces drawer also opens the user's desktop Spaces (every
Space syncs unless the user opted it out), with their terminals, agents, Git and files attached to the same live sessions as the desktop.

This document is the contract between the four parts that implement it: **the hosted service** (accounts, sync, server
discovery; operated separately), the **Melon Server** (a desktop's own Core, or melon-service on an SSH host: owns tool sessions and decides who may
use them), the **desktop shell** (Space sync settings, approvals) and the **iOS app** (`ios/`). Transport, identity and
authorization are specified in [REMOTE-PROTOCOL.md](REMOTE-PROTOCOL.md) and [MELON-REMOTE.md](MELON-REMOTE.md).

## 1. Principles

* **Sync is per Space and opt-out.** While the account's sync is on, every Space syncs, new ones included; a Space's
  "Don't sync this Space" (`sync.enabled:false`) keeps it on the computer. Nothing about an opted-out Space (name, tabs,
  folder path, SSH host, environment) leaves the computer.
* **Data sync and server access are separate.** A synced Space's *records* travel through Melon Cloud sync. *Access to the
  server running it* is decided by that server alone: a device-scoped, Space-scoped authorization the person approves,
  revocable on its own.
* **The phone talks to the server directly.** Over a Cloudflare Quick Tunnel or the LAN, end-to-end encrypted (Noise) and
  authenticated against the server key it pinned — never through Melon Cloud, and never through the desktop: a Space on an
  SSH host keeps working while the desktop sleeps.
* **Synced records are end-to-end encrypted** (docs/SYNC-E2E.md): the phone gets the account keyring by being approved
  on another device (3 matching codes) or from the 24 recovery words; until then it syncs nothing. A Space's server id
  travels inside its encrypted record. Passwords sync to the phone (read-only, Settings › Passwords, behind Face ID).
* **No credentials are copied.** SSH keys, passwords and host credentials never leave the desktop. The phone has its own
  keys; a grant is just a sealed note telling it which server to trust and where it is.
* **Tool sessions are shared, not copied.** Terminal = same PTY (`sid`), agent = same run (`runId`), Git/files = the same
  repository on the owner. Every client observes the same event stream.

## 2. Model

```
Space (Core space.json)
  ├── identity / metadata          id, name, icon, accent, accent2, background, order
  ├── tabs / folders / splits      shell session.json, folders.json, splits.json, pinned-order.json
  ├── local environment reference  folder {path, ssh?, environmentId?}
  └── sync                         Space.sync = {enabled, ownerDeviceId, enabledAt, origin:"local"|"remote", detachedAt?}

Hosted service: per-account sync records (sealed, SYNC-E2E), share and grant metadata, device public keys

Melon Server (SQLite devices table — the authority)
  devices.spaces  JSON array of Space ids, NULL = unrestricted. A restricted device can only touch those Spaces.
```

## 3. Shares and grants

A Space owner shares a Space's server access with another device of the account through a **grant**: a note, sealed to the
grantee device's X25519 key (HPKE, REMOTE-PROTOCOL.md §8), carrying the server id and key, name, `spaceIds` + `spaceMap`
(synced id → id on the server), scopes, the server's signed lease, and the issuing device and its signature. The hosted
service can't read it; the server decides access on its own. Sync adds two collections, `splits` (`splits/<splitId>`)
and `tooltabs` (`tooltabs/<tabId>`); older clients never see them (clients sync only collections they know).

## 4. Sync records for a synced Space

Every Space is snapshotted except those opted out (`sync.enabled:false`); a Space without `sync` syncs. Existing record shapes are unchanged; additions:

* `spaces/<id>`: + `ownerDeviceId`, `environment: {kind:"local"|"ssh"}` (the SSH alias is kept only for desktop
  back-compat), + `pinnedTabs` unchanged; + the Space's server — `environmentId` (`ms2_…`), `serverSpaceId`, `serverName`
  — the one source of truth for where it runs (REMOTE-PROTOCOL.md §7.1), + `access: {account}`, + `location` once
  someone chose where it runs (a folder on one of the account's devices, an SSH server, or none; versioned, newest
  change wins — §7.1). The phone reads `location` first (its server id, the Space's id there, the hosting device) and
  never writes it; "Opened on its owner" (`openOnOwner`) means the hosting device. A Space with **no folder**
  (location `none`, or an older record with `environment.kind` `none` naming no SSH host or server Space of its own)
  belongs to no device: no `ownerDeviceId` or server is written, and the phone ignores any an older build left
  (§7.1).
* `tabs/<id>`: + `splitId` (optional).
* `tooltabs/<id>`: `{spaceId, kind, title, customTitle?, order, folderId?, listPinned?, splitId?, sid?, runId?, path?, openOnOwner?}` —
  terminal `sid`, agent `runId`, editor `path`. Each computer writes its own tool tabs and never opens another computer's.
  The phone is just another device: a tool tab it opens in a synced Space is a record with `openOnOwner: true` (at the
  bottom of Today), which the Space's owner computer opens as a tab of its own, asleep, on the same session; from then on
  that computer writes the record (without `openOnOwner`). Closing a tool tab on the phone tombstones it, and every
  computer that has it closes it. Only when the Space can't take it (a kept copy, sync off) does the phone keep the tab
  to itself ("Opened on this phone"). A Space with no folder has no shared tool tabs: each computer's stay on it (Macs
  don't write them; the phone hides any an older build wrote and never writes `openOnOwner` there).
* Web tabs opened on the phone are `tabs/` records like any device's: at the bottom of Today, asleep on computers. The
  phone writes a tab's `url`/`title` only when it navigated there itself (its first page for a tab it opened), never for
  what it merely loaded from another device's record, as the computers do.
* `splits/<splitId>`: `{spaceId, tree: PaneNode.Saved, axisVertical, fractions}`. Written only by the owner desktop; a phone
  never writes it (it flattens the tree for its picker and never changes the layout).

Turning sync **off**: the owner stops snapshotting the Space and drops its keys from `base` **without** tombstones.
* keep → the share becomes `detached` and the Space's records are forgotten without tombstones. Receivers see
  `detached`, mark their copy `sync.enabled=false` (independent local copy), drop the keys from their base, never push
  them again.
* remove → the share becomes `removed`, Core `remote.revokeGrant {spaceId}` — revokes **on the server**
  (closes live sessions; a device left with no Space is revoked); an unreachable server gets a queued revocation, shown as
  pending until applied — then tombstones for the Space and its tabs/folders/tooltabs/splits.
  Receivers delete their copy (closing its tabs — never files, repos or processes) and acknowledge.

Receiving rules: a record whose Space has a share in `detached`/`removed` state is never applied. A Space record with
no share doc is a legacy record (older client) and applies as before.

Migration: on the first launch of a shell that knows `Space.sync`, every Space already in the sync `base` gets
`sync = {enabled:true, origin:"local", ownerDeviceId: this device}` so nothing disappears from other devices; Spaces not
in base stay local. Creating a Space asks (default off).

## 5. Grant flow

```
phone                               service                             owner desktop (shell → Core)        Melon Server
 │ register device keys ────────────▶│                                      │                                   │
 │ request access to S ─────────────▶│ grant pending ── live grant-request ▶│ approval prompt (person decides)  │
 │                                  │                                      │ remote.issueGrant ── devices.preauthorize ▶ row spaces=[S]
 │                                  │◀──── issue grant {sealed} ──────────│ seal grant to phone's X25519 key  │
 │◀──── live "grant" ───────────────│ grant active                         │                                   │
 │ open + verify grant, pin server, connect directly (tunnel / LAN, Noise) ─────────────────────────────────────▶ admitted by key
```

Nothing is automatic: the owner sees who asks and approves or declines. Pairing a device without the cloud uses a QR code
or `melon://pair` link from Settings → Connections (approved the same way, on any device holding the `devices` permission).

## 6. Core contract additions

* `Space.sync?: {enabled, ownerDeviceId?, enabledAt?, origin?, detachedAt?}`, persisted in space.json.
* `remote.issueGrant {spaceId, request:{edPub, encPub, clientId?, name, platform?}}` (local only) → `{sealed, serverId}`;
  `remote.revokeGrant {spaceId, edPub?}` → `{revoked, pending}`; `remote.pendingRevocations`;
  `remote.cloudSession {…session…} | {signedOut:true}`; `remote.deviceIdentity`.
* Server side: `devices.*`, `pairing.*` (needs `devices`), `remote.access` (tunnel / direct), `remote.endpoint` (lease).
* Space-restricted principals: every method must name an allowed Space (`params.spaceId`, `params.id` for `spaces.*`, or a
  resource that belongs to one: PTY `id`, agent `runId`); listings are filtered; events and PTY frames are delivered only
  for allowed Spaces; fs paths stay confined to the Space root.

## 7. iOS app

`ios/MelonMobile.xcodeproj` (SwiftUI, iOS 26, Liquid Glass) + `ios/MelonKit` (SwiftPM package, iOS 26 / macOS 15, all
networking, sync, crypto, terminal emulation, models — tested on macOS with `swift test`, including against a real Core).

* **Browser** — WKWebView per tab, floating glass bottom bar `[•••] [Search / URL] [▣ n]` that collapses on scroll; swipe
  the address bar to switch tabs (This Phone and Private list tabs most recently used first; tabs passed while swiping
  stay put and the order is frozen during the run, only the tab settled on moves up 4 s after the last swipe or when the
  drawer opens — `TabSwipeRun`; a synced Space keeps its desktop order); swipe the page itself right / left to go back /
  forward (anywhere on the page unless the page uses that move: sideways scrollers, `touch-action`, sliders, non-passive
  `touchmove` listeners, `preventDefault`, a nearby selection; WebKit's edge swipe keeps the edges — `PageSwipe`); swipe
  the collapsed pill sideways to put it away until the page is scrolled back up, reaches the top, navigates or the bottom
  edge is tapped (`ToolbarGestures`); after ~10 min away the app opens on a fresh search (tabs kept); favorites, history,
  downloads, Reader, share, private browsing, archive.
* **Spaces drawer** — the tab-count button. Current Space's Pinned / Tabs / folders, split groups as ONE row (tap → glass
  view picker of its leaves), `+ New Tab`; fixed bottom Space selector, horizontal swipe between Spaces. First Space is
  **This Phone** (local only). Private browsing is separate and never synced.
* **Mini-apps** — Terminal, Agent, Git, Files, Editor, Notes open full screen with a top bar and a Spaces button. The
  new-tab screen's tool strip, the `>` / agent suggestions and the drawer's New Terminal / New Agent Session are offered
  in every Space with a server the phone can open (`SyncedSpace.hasServer`: an SSH server, a folder on another device,
  a folder of its owner computer; never a Space with no folder, a kept copy or This Phone), whether or not that server is
  online: the tool tab shows connecting / offline / "not available on this device" itself. Space Settings shows the
  location read-only: its kind (folder on a device running Melon, remote server, none), where it runs with a status dot,
  and the folder. A Space with no folder shows "No project folder" in the drawer and Space Settings — never "On <Mac>",
  no connection status, no Connect, no tools — and Space Settings explains that its terminals, agents and files are
  available in Melon on the computers, each in its own home folder.
* **Localhost** — `localhost`, `127.0.0.0/8`, `[::1]`, `0.0.0.0`, `*.localhost` URLs from a synced Space show
  "Running on <computer>" instead of loading the phone's own loopback.
* **Connection manager** — per paired server: direct (LAN/Tailscale) routes first, the Quick Tunnel shortly after, the
  first that answers wins; the newest server-signed lease (cache, then the hosted service, then the server itself) re-points the
  routes. Every connection is a Noise session authenticated against the pinned server key; a server presenting another
  identity is refused, never re-pinned silently. Event resume with
  `resumeFromSeq` + `epoch`; a gap refetches state (`agents.events {afterSeq}`, `git.status`, `pty.attach`).
