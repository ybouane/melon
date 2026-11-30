# Melon Remote

How Melon reaches the machines your Spaces run on. The byte-level contract is [REMOTE-PROTOCOL.md](REMOTE-PROTOCOL.md);
this file is the architecture, the operations, and the reasoning.

```
 Melon Desktop / Melon Mobile (client)                         Melon Server (remote host, or a desktop's own Core)
 ┌────────────────────────────────┐                            ┌──────────────────────────────────────────────┐
 │ device identity (Ed25519 +     │   one WebSocket, Noise XX  │ server identity (Ed25519 + Noise X25519)     │
 │ X25519 Noise + X25519 HPKE)    │   end-to-end encrypted     │ authorization table — the ONLY authority    │
 │ pinned server keys + leases    │ ══ LAN ═══════════════════ │ terminals · agents · fs · git · LSP          │
 │ route selection & reconnect    │ ══ Cloudflare Quick Tunnel │ (server-owned, outlive connections)          │
 │                                │ ══ SSH -L forward ════════ │ cloudflared supervisor · lease signer        │
 └───────────────┬────────────────┘                            └───────────────────┬──────────────────────────┘
                 │  optional: discovery + sync (never traffic)    │ signed leases (server token)
                 └────────────────────────────► Melon Cloud ◄───────────────────────┘
```

Five layers, kept separate:

| Layer | What | Code |
|---|---|---|
| Identity | Persistent keys per server and per installation; server id derived from the key | `core/src/remote/identity.ts`, `device.ts`; `ios/MelonKit/…/Secure` |
| Transport | LAN (`direct`), Cloudflare Quick Tunnel (`tunnel`), SSH forward (`ssh`) — interchangeable, never trusted | `core/src/remote/tunnel.ts`, `ssh.ts`, `link.ts` |
| Secure session | Noise XX bound to both identities, framed, rekeyed, multiplexed | `core/src/secure/{noise,session}.ts`, `server.ts`, `connection.ts` |
| Authorization | Server-side device table, invitations, approval, revocation, audit | `core/src/remote/authority.ts`, `authz.ts`, `spaceScope.ts` |
| Discovery | Server-signed endpoint leases; cache, Melon Cloud, QR / link, peer | `core/src/remote/{endpoint,discovery,cloud}.ts` |
| Sync | Space metadata and sealed access grants through the optional hosted service | `macos/…/Cloud/CloudSync.swift`, `remote.issueGrant` |

## Principles

* **The server decides.** Every session is admitted by the server's own device table; every RPC is checked against the
  device's row *at call time*; revoking closes live sessions at once. Melon Cloud can't grant shell access, and losing a
  cloud account loses nothing but discovery.
* **Nothing in the path is trusted.** Not the network, not Cloudflare (TLS ends at its edge), not DNS, not Melon Cloud.
  The client pins the server's key at first contact and every connection re-proves it inside the Noise handshake; any
  address — from a lease, a QR code, a cache — is only a hint.
* **No Melon-hosted relay, no paid tunnels.** Traffic goes device → server directly. Quick Tunnels need no account,
  token, domain or plan from anyone.
* **Self-built Melon works fully without Melon Cloud**: SSH bootstrap, QR/link pairing, cached addresses, manual
  "Update server address".

## Identities

* **Server**: Ed25519 identity + X25519 Noise static, generated once with the OS CSPRNG and kept in Melon's secret store
  (AES-GCM under the Keychain-vended master key on macOS, a 0600 key file elsewhere). **Server ID** = `ms2_` + 32 base32
  chars of `SHA-256("melon-server-id/v1" ‖ key)` — derived, so it can't drift from the key. It survives restarts,
  upgrades, reinstalls of the runtime and tunnel changes (identity lives under the data home, not the versioned install).
  The key is **never regenerated silently**: a server whose key can't be read refuses to start (`IdentityUnavailableError`)
  until it is restored or `melon-service auth reset --yes` makes a NEW identity (which every client sees as a different server).
* **Device** (every installation): Ed25519 signing key, X25519 Noise static, X25519 encryption key (grants), random device
  id — secret store on desktop, Keychain `ThisDeviceOnly` on iOS. Never uploaded or synced. A device whose key is lost gets
  a new identity *and is told so* (`regenerated`); over SSH it re-enrolls by itself, elsewhere it must be approved again.

## Transports

| Kind | Reached at | Typical use |
|---|---|---|
| `direct` | `ws://<lan-or-tailscale-ip>:<port>` | phone at home, desktop on the same network (opt-in: "Direct access") |
| `tunnel` | `wss://<random>.trycloudflare.com` | anywhere; the server runs `cloudflared` in accountless Quick Tunnel mode |
| `ssh` | `ws://127.0.0.1:<local>` via `ssh -N -L` | desktops with SSH access: bootstrap, recovery, fallback |

Clients probe `direct` and `tunnel` routes in parallel (`/v2/hello`, a cheap unauthenticated "is this the server I
mean?"), prefer them in that order, fall back to SSH, and fail back to a better route when it recovers.

**Tunnel first.** Once a server is set up, every device — including the one that set it up over SSH — uses its tunnel:
the address reaches the setting-up device over its SSH session the moment the tunnel is up (`remote.server {endpoint}`),
the link fails back to it and closes its SSH forward. While the tunnel works, nothing runs over SSH and nothing asks for
a password: updates go over the session (`remote.selfUpdate`, capability `service.update`: the server downloads, verifies
and installs the release itself, then restarts and republishes its lease); a server too old for that is updated over
SSH only when that needs no password, otherwise the Space offers "Update…". There is no periodic SSH credential refresh
(an SSH enrollment's rights don't expire). SSH stays for first setup, repairs (the Melon Server killed or uninstalled,
re-enrolling a key), a server too old to talk to (version mismatch), and fallback: a tunnel that doesn't answer its probe (or answers but
fails twice to hold a session) gives way to SSH, and over that session the device asks the server to repair its tunnel
(`remote.access {repairTunnel: true}`: start it if stopped, retry now if backing off, replace it if the server can't
reach its own public URL either — at most once a minute and never in its first 20 s — then re-publish the lease; a
tunnel switched off stays off). The new address arrives as a lease and the link returns to the tunnel. Failback probes
back off from 15 s to 5 min while the tunnel keeps failing. A reconnect on a
different route resumes the same server-owned terminals and agents (event replay by sequence, `pty.attach`).

**Quick Tunnel management** (`tunnel.ts`): the server supervises `cloudflared tunnel --url http://127.0.0.1:<port>` with an
empty config (a user's own `~/.cloudflared/config.yml` can't change it), parses the URL, health-checks it through the
tunnel every minute, and restarts with bounded exponential backoff + jitter. A new host name bumps a persisted **endpoint generation** and re-signs the lease. `cloudflared` comes from
`MELON_CLOUDFLARED`, a previously verified copy, `PATH`, or the pinned release (2026.10.5) downloaded from Cloudflare's
GitHub releases and checked against GitHub's SHA-256 digests (plus Cloudflare's Developer ID signature on macOS).

Quick Tunnels are a development service: random names, no uptime guarantee, ~200 concurrent requests, no SSE. Melon uses
one WebSocket per client, treats the tunnel as replaceable, and keeps LAN/SSH as fallbacks. **DNS caveat** (found in
testing): a new `*.trycloudflare.com` name exists ~3 s after registration, and a lookup before that gets NXDOMAIN, which
system resolvers (and 1.1.1.1, and c-ares' own cache) keep for minutes. Clients therefore resolve tunnel names that the
system says don't exist directly against the zone's authoritative servers with a fresh resolver per query
(`dnsfallback.ts`); DNS is never trusted for identity either way.

## Direct routes

Direct access is **on whenever the tunnel is on** (unless the person chose otherwise: `remote.access {direct}`,
`melon-service tunnel on --direct off`), so devices on the same network or tailnet connect straight to the server and
the tunnel is the fallback. Code: `core/src/remote/{addresses,bonjour,portmap}.ts`, `runtime.ts`.

- **What is advertised** (lease URLs, each `{kind: "direct", url, via}`): private IPv4 on real interfaces (`lan`; not
  container bridges, VM host-only adapters, veths, awdl/llw), the Tailscale address and its MagicDNS name (`tailnet`),
  up to two global IPv6 addresses (`ipv6`), and a router-mapped public port when port mapping is on (`mapped`). On a
  cloud VM (instance metadata answers at 169.254.169.254) only the tailnet is advertised.
- **Who the direct listener talks to** (`acceptsPeer`): loopback, private IPv4, tailnet / unique-local / link-local IPv6,
  global IPv6 unless on a cloud VM, and anyone only while a router port is mapped. Others are dropped on connect. The
  listener binds `::` (dual-stack) on 43118, else IPv4, else any free port.
- **Client order** (Mac `link.ts`, iPhone `Transport.swift`): lan 10, tailnet 12, ipv6 14, mapped 16, tunnel 20, ssh 30.
  A connected client re-checks better routes (Mac: failback timer + network change; iPhone: 30 s backing off to 5 min,
  network change, foreground) and moves make-before-break.
- **Bonjour**: `_melon._tcp` on the direct port, TXT `v=1`, `sid` = first 16 hex of SHA-256(`"melon-bonjour/1\n" +
  serverId`); no name, no key. Announced through the system responder (macOS `dns-sd`, Linux Avahi) in a shell that
  ends it when the server's pipe closes. A find is only an address to try; Noise authenticates.
- **Router port mapping** (`portMapping`, off by default): NAT-PMP then UPnP IGD, leased 1 h and renewed; a non-public
  outside address (carrier NAT, double NAT) is reported and never advertised.
- **Status**: the session's own pings give the round trip (`rttMs`); `EnvironmentSummary.active` and
  `SpaceConnection.route` say which route, network, address and latency (Connections, the Space status tooltip).
- Tests turn Bonjour and the Tailscale CLI off under `node --test`; `MELON_DIRECT_FOLLOWS_TUNNEL=0` keeps a tunnel-only
  server for tunnel tests; `MELON_CLOUD_VM=0|1`, `MELON_TAILSCALE_STATUS=<json>`, `MELON_BONJOUR=0|1` override detection.

## SSH bootstrap ("Add a server")

1. `ssh` with the user's own config, agent, keys and `known_hosts`: an unknown host key is an actionable error, a changed
   one is always refused. SSH private keys never leave the user's SSH client.
2. Detect OS/arch/home; read `melon-service status --json`.
3. Install the runtime matching the app's version if needed (versioned, SHA-256 + release signature verified, atomic
   `current` flip under a lock; data untouched). A running older server is restarted onto it only between agent turns.
   The host downloads a released runtime itself from its install link (the Mac looks it up in `/v1/updates/melon-service`
   and verifies the release signature; the host checks the signed SHA-256). The Mac sends the file over SSH only when the
   host can't (no curl/wget, no internet, a proxy page instead of the file, a checksum mismatch). Every step is one
   `sh -s` script whose `MELON-*` marker lines are read from stdout, so banners and tar warnings never become errors; the
   runtime is unpacked into a private partial directory and run once (`melon-service verify`) before it is activated, so
   a missing system library, a too-old glibc or a CPU without the needed instructions is reported by name and nothing
   broken is left active.

   **Runtime flavors.** Melon Server is a single binary: the Core compiled with Bun (`bun build --compile`, pinned in
   `tooling/bun.mjs`) into `libexec/melon-service`, with the target's ripgrep embedded (unpacked once into
   `<data>/bin/rg-<sha>`); no node_modules, no native addons. Terminals use `Bun.Terminal`
   (`core/src/modules/bun-pty.ts`, node-pty's interface), ChaCha20-Poly1305 falls back to `@noble/ciphers` because
   Bun's BoringSSL lacks it (`core/src/secure/aead.ts`, same bytes), SQLite is `node:sqlite` on both runtimes. The same
   source runs on Node 22: the Mac app's own Core stays on Node (node-pty, OpenSSL's ChaCha20 for every session it
   terminates), and each target's Node runtime is still released as `<arch>-node` for one cycle. The installer installs
   the single binary; when it arrives intact but doesn't run on the host (`verify` dies: illegal instruction, loader or
   kernel problem), it installs the Node build of the same version instead, if that fits the host, and remembers the
   host as a Node host (`runtimeFlavor` in the environment record). `melon-service update` on a host does the same: a new
   version that doesn't run is rolled back at once, then its Node build is tried.

   The build is picked per host from its CPU and C library (`core/src/remote/target.ts`, probed on connect):
   `linux/x64|arm64` for glibc 2.28+, `linux/x64-glibc217` for glibc 2.17–2.27 on x86-64 (CentOS 7, Amazon Linux 2,
   Ubuntu 18.04), `linux/x64-musl|arm64-musl` for musl 1.2.3+ (Alpine 3.17+). The single binary needs only glibc 2.17
   on both CPUs, so x64 and x64-glibc217 are the same file and ARM64 hosts with glibc 2.17–2.27 (Amazon Linux 2 on
   Graviton) are now supported; the names stay because the Node builds differ (Node's glibc-217 build; no ARM64 Node
   below 2.28). The x86-64 binary is Bun's baseline build (x86-64-v2: SSE4.2/POPCNT, no AVX), for older CPUs and VMs
   with reduced CPU models. Musl builds ship `lib/` (Node: `node/lib/`) with libstdc++ and libgcc_s (Alpine's base
   lacks them); the launcher adds it to `LD_LIBRARY_PATH` and the Core removes it again for the terminals and agents it
   starts.
   Connecting over any route to a host whose server is older than the app upgrades it in the background over SSH; a
   session refused for its protocol version (WebSocket close 4426) switches to the SSH route and upgrades in place.

**Retries.** A link retries with exponential backoff (1 s → 30 s, ±25 % jitter) for at most 10 retries in a row (a
connection that drops within 10 s counts as one), then stops until a network change or Connect. Permanent failures stop
at once with one actionable message (`SpaceConnection.stopped` + `failure`): a changed or unknown host key, refused SSH
credentials, a host Melon Server can't run on (missing library, glibc older than 2.17, musl older than 1.2.3, a CPU without the needed instructions, noexec, no disk space), a broken
install, an incompatible server, a revoked device. Failed installs of one version are tried at most twice, a failed
first-time setup isn't restarted by tool calls, and the SSH `-L` tunnel gives up after 8 failed restarts.
4. `melon-service service install` (systemd user unit with linger / LaunchAgent / WinSW) so the server outlives SSH, the app,
   and reboots. Existing identity, devices and settings are always preserved.
5. Over SSH: `melon-service pair --new-device --bind <this device's key> --json` → the server's identity (pinned now) and a
   **pre-approved, single-use invitation bound to this key**. SSH is the trust root for first contact and recovery.
6. `melon-service tunnel on` (persisted; the running server applies it within ~2 s).
7. Connect over the SSH forward with the invitation → `welcome`; from then on the device connects by key over any route.
8. If a synced Space uses the server (when signed in): the server signs a registration statement, the desktop registers
   it with Melon Cloud and hands the server a credential that can only publish that server's lease.

## A Space on another of my devices

A Space's location can be a folder on any of the account's Macs, not only the one it was made on. It is set up from
the Mac that will host it: there, Location ▸ Change… ▸ "Folder on This Mac" (the editor offers only this Mac's folders
and remote servers; it never picks a folder on another Mac). That Mac's own Melon Server (its Core) hosts the Space;
every other device reaches it through that server's tunnel with account access, like a remote server, and its editor
shows the host ("<Mac> — folder", with an online dot from the synced device directory). The change can be made from any device, wins over earlier ones (versioned in the encrypted record,
REMOTE-PROTOCOL.md §7.1), and the previous host stops serving it. Moving it back ("Folder on This Mac") works the same
way. While the host is offline the Space says so (it never runs locally instead).

## Pairing other devices

* **QR / link** (`pairing.invite`, or `melon-service pair` on the server): `melon://pair?v=2&s=<serverId>&k=<key>&i=<id>&c=<secret>&u=<urls>…`.
  The new device verifies the identity in the link, connects, proves possession of the invitation (an HMAC bound to the
  Noise session and its own key), and **waits**: every online device holding the `devices` permission (and the server's
  own desktop) gets an approval prompt showing the device's name, platform and three fingerprint groups to compare, with
  the option to narrow its permissions. Invitations: ≤ 10 min, single use (atomic), burned after repeated bad proofs.
* **Through Melon Cloud** (synced Spaces): the phone asks for access; the owner desktop shows a prompt; on approval it
  authorizes the phone's key **on the server running the Space**, then uploads a grant sealed (HPKE) to the phone's
  encryption key and signed by the desktop. The phone verifies the grant, pins the server, connects.
* **Recovery when every device is lost**: `melon-service pair --new-device` in a shell on the server (or over SSH) — an
  administrative, pre-approved invitation. There is no account-only path to a shell.

Managing devices: `devices.list | rename | setPermissions | revoke` (UI: Settings → Connections → Authorized devices;
CLI: `melon-service auth devices|revoke`). Every change is in `environment/audit.log`. Deleting cloud metadata never revokes:
revocation always goes to the server (`remote.revokeGrant`), and when a server is offline the revocation is queued,
shown as pending, and applied on the next connection.

## Discovery

The server signs `{serverId, generation, issuedAt, expiresAt (2 h), urls}`; re-signs every 30 min and on every change.
Clients accept a lease only if it verifies against the pinned key, is unexpired, and isn't older than the newest they've
seen. Sources, in order: the client's cache (`endpoints.json`), Melon Cloud (when signed in; every server a signed-in device
with credentials linked, sealed addresses), any live session to the server (`remote.endpoint` — e.g. over SSH it learns the new tunnel name), and the
person (a new QR code / link / pasted URL → **Update server address**, which never re-pairs).

## Sessions, terminals and agents

Terminals and agents belong to the server: closing the app, losing the network or switching routes doesn't stop them.
Several devices can watch and type in one terminal (no duplicate processes: `pty.create` with an existing `sid`
attaches). Agent turns and their events are durable (SQLite) and resumable by sequence. Flow control: a session that
falls 1 MiB behind stops receiving terminal output and re-attaches from scrollback once it drains; a session 8 MiB behind
is dropped and resumes on reconnect.

**macOS privacy prompts on a Mac server.** What a device does on a Mac (Files tool, terminals, agents) runs in Melon's
Core, Melon's child process, so macOS attributes it to Melon and asks *at that Mac* the first time it touches Desktop,
Documents, Downloads, iCloud Drive, a drive, or another app via AppleScript. Settings ▸ Remote Access ("Prepare this Mac
for remote access", `macos/…/UI/MacPrivacy.swift`) asks for them up front and recommends Full Disk Access; a card offers
it when this Mac starts serving others (account access on for a local Space, a device approved, the tunnel turned on).
A call macOS still refuses (EPERM in a protected place) reaches the device as `permission_denied` naming the folder and
the fix (`core/src/remote/privacy.ts`), and the Mac gets a local-only `privacy.denied` event → a notification. The
background service is a separate program for macOS and needs its own grants.

## Recovery and failure handling

| Situation | What happens |
|---|---|
| App uninstalled / device lost | Other devices unaffected; revoke the lost one from any device with `devices` (or the server CLI). A reinstall is a new device. |
| All devices lost | `melon-service pair --new-device` over SSH or on the server. |
| Tunnel restarts | New host name → generation + 1 → new lease published (cloud) and offered to connected peers; clients reconnect without re-pairing. |
| Tunnel unavailable | LAN or SSH routes; server sessions keep running. |
| Melon Cloud down | Cached addresses and all authorized connections keep working; nothing on the server depends on it. |
| Server key changed | The client stops that server and shows both fingerprints; only an explicit "Trust the new identity" re-pins. |
| Device compromised | Revoke: next frame refused, live sessions closed, Space grants removed. |
| Server reinstalled | Same data home → same identity and device table. Lost data home → a new server identity. |
| Cloud account lost | Server ↔ device connectivity is unaffected. |

## Trade-offs

* **Noise on Node/CryptoKit primitives** instead of a Noise library: Node's options pull in native addons (sodium) that
  complicate the per-platform runtime, and Swift has no maintained Noise package. The state machine is ~200 lines
  following the spec, checked byte-for-byte against the published vectors in both languages and against each other; all
  primitives are OpenSSL / CryptoKit. HPKE uses CryptoKit's own implementation on iOS.
* **XX, not IK**: one extra half round-trip, but identical behaviour for first contact and reconnect, and the client's
  identity is never sent before the server is authenticated.
* **App messages unchanged inside the session**: every Core module works the same over any route; flow control is
  skip-and-reattach rather than per-byte credits.
* **Quick Tunnels**: free and accountless, but not production-grade; mitigated by leases, fallbacks and supervision.
* **Lease freshness, not cloud trust**: a compromised Melon Cloud can withhold addresses (denial of service) but not
  redirect or impersonate.

## Operations

```
melon-service serve [--home DIR] [--host 127.0.0.1] [--port N] [--managed service|ephemeral|foreground]
melon-service service install|uninstall|start|stop|restart|status
melon-service pair [--new-device] [--bind KEY] [--scopes a,b] [--ttl SEC] [--json]
melon-service tunnel on|off|status [--direct on|off]
melon-service auth devices | revoke <id> | identity | reset --yes
melon-service doctor | status | verify | update
```

Install layout: `~/.melon-service/{versions/<ver>-<sha>/, current → …, previous → …, data/}`; `data/environment/` holds
`identity.json`, `state.db`, `remote.json` (tunnel/direct/publish), `endpoint.json` (generation), `audit.log`, and
`bin/cloudflared` when downloaded.

## Verification

* Unit + integration (`pnpm --filter @melon/core test`): Noise and HPKE vectors; secure session (impostors, key change,
  forged certificates, invite proofs, fragmentation, rekey, bounded queues); admission, invitations (replay, expiry,
  binding, concurrency), approval, live permissions, Space restriction, revocation; leases (forged, stale, expired,
  wrong server); cache; SSH bootstrap through a fake `ssh` running the real code; repair after a key change; no-cloud
  pairing with approval; quick-tunnel supervision; grants.
* Swift (`swift test` in `ios/MelonKit`): vectors and live interop against the Node server.
* Real end to end (`MELON_TEST_REAL_TUNNEL=1`, and on a Linux host): a real Quick Tunnel and a full session through it.
