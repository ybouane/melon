# Updates

Melon updates itself, and keeps the remote hosts it connects to on the matching server runtime. The design follows
T3 Code: the desktop app polls a feed, downloads in the background and installs on restart, and every remote host is
pinned to the runtime released with the client's version.

## Versions

Each product has its own Melon version, `MAJOR.MINOR.PATCH`, kept in `tooling/versions.json`:

| Product | Version | Example |
|---|---|---|
| Mac app | `<Chromium version>-<Melon version>` (`CFBundleShortVersionString`) | `158.0.8127.36-0.9.0` |
| Melon Server (melon-service) | Melon version | `0.9.0` |
| Melon Mobile | Melon version (`MARKETING_VERSION`; `CFBundleVersion` is a timestamp build number) | `0.9.0` |

Only the Melon part is compared when deciding whether something is newer (the Mac updater, the Core's host upgrades,
`melon-service update`, Melon Cloud); the Chromium part is shown, never compared. Whether two sides can talk is decided by
the protocol version, not by product versions. Versions from before this scheme (`158.0.8127.36-b`, `156.0.8078.47-as`:
the Chromium version plus a letter suffix) still parse, compare among themselves as before, and are older than every
`MAJOR.MINOR.PATCH` one.

`tooling/melon-version.sh` prints them (`--melon`, `--server`, `--ios`, `--chromium`); the app's `CFBundleVersion` is
`<chromium>.<M*1000000 + m*1000 + p>` (`158.0.8127.36.9000` for 0.9.0), so it sorts above every old suffixed build.

`tooling/versions.mjs` decides versions. Each product records a hash of its inputs (the files it is built from, working
tree included) at the version it was last built as:

- a **dev** build re-versions only products whose inputs changed, each to its own next PATCH (they may diverge: app
  0.9.3, server 0.9.1);
- a **prod** release gives every product the same version, the next one above all of them (or the next MINOR/MAJOR),
  and rebuilds all;
- a product whose `inputs` is `null` hasn't been built at its version yet; its next build uses that version unchanged.

```sh
node tooling/versions.mjs show                          # versions, and what changed since each was built
node tooling/versions.mjs plan --dev  [--products desktop,server] [--out plan.json]
node tooling/versions.mjs plan --prod [--minor|--major] [--out plan.json]
node tooling/versions.mjs record plan.json              # after the build succeeded
node tooling/versions.mjs bump ios                      # dev-bump one product now (writes ios/Version.xcconfig)
```

The app bundles a Melon Server and records its version in Info.plist (`MelonServerVersion`); that, not the app version,
is what its Core runs as and pins remote hosts to.

## Channels

Releases go to a channel: dev builds to `dev`, prod releases to `stable`. Clients follow `stable` unless the machine
opts into `dev`, and a dev client is offered the newest release of dev and stable together.

- Mac app: `defaults write surf.melon.browser MelonUpdateChannel dev` (back: `defaults delete surf.melon.browser
  MelonUpdateChannel`), or `MELON_UPDATE_CHANNEL=dev` in its environment. Read at every update check, no restart needed.
- Melon Server: `melon-service config set update-channel dev` (stored in its data home; `melon-service config get
  update-channel`, `melon-service config unset update-channel`), or `MELON_UPDATE_CHANNEL=dev`. `melon-service update`
  and `remote.selfUpdate` without a version follow it; `--channel` overrides it for one update.
- Melon Mobile isn't updated through the feed.

## Releases

Official releases are built and published by the maintainers; their release process is not part of this repository.
Every artifact is signed, and clients verify the signature, size and checksum against a key they carry before
installing anything. melon-service runtimes are released per target in two flavors: the single binary (Bun) under the
plain arch name (`linux-x64`, `linux-x64-musl`, …) and, for one release cycle, the Node runtime as `<arch>-node`, the
installer's fallback on hosts where the binary can't run. The app bundles `darwin-arm64-node` (its Core stays on Node).

iCloud Passwords needs a managed entitlement that only an official signing identity can provide (see
[PASSKEYS.md](PASSKEYS.md)); self-builds omit it.

## The app (`macos/Sources/Melon/Update/Updater.swift`)

- Checks the update feed 15 s after launch, hourly and on wake (official builds only; a self-build never checks).
- Downloads in the background (Settings ▸ Updates can turn that off), then verifies the release signature, size and
  sha256, unpacks beside the app, and checks the bundle id, version, and that its code signature satisfies this app's
  designated requirement.
- The swap happens after Melon quits (Restart to Update in the sidebar or Settings, or any quit): a helper renames the
  old bundle aside, moves the new one in, and reopens it if asked. A record in Application Support notices an update
  that didn't take; that version isn't retried automatically.
- Not possible from a read-only location (shown in Settings) or a translocated app (run from Downloads/a disk image).

## Remote hosts (`core/src/remote/link.ts`, `releases.ts`)

On connect, a host whose runtime is older than the Melon Server version the client bundles (or missing, or protocol-incompatible) gets the
pinned one: a local artifact of exactly that version (dev), else the released one, which the host downloads itself
from the release feed (curl/wget) with a sha256 check; if it can't, the client downloads it and uploads it over SSH.
Signatures are checked against the pinned key before anything is installed. Installs are versioned and atomic
(`~/.melon-service/versions/…`, `current`/`previous` links, `data/` never touched).

A running Core older than the installed one is restarted onto it only when no agent turn is in flight
(`melon-service status` reports `busy`); otherwise the switch waits for a later connect. Only Melon's own temporary Core
or its installed service is restarted. A host running a newer runtime (from a newer client) is left alone while its
protocol is still compatible.

A host gets the single binary unless it is remembered as a Node host (the binary arrived intact but didn't run there);
see "Runtime flavors" in docs/MELON-REMOTE.md.

Headless hosts: `melon-service update [--version V] [--channel dev] [--check]` installs a signed release from the feed
(the flavor the host runs; a Node host moves to the single binary once no Node build is released), runs the new version's
`verify` and rolls back at once if it doesn't run (then tries its Node build); `melon-service update --rollback` switches
back.
