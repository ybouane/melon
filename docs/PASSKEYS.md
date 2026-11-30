# Passkeys (WebAuthn) in Melon

Melon runs Chromium's WebAuthn stack unchanged, so security keys (USB/NFC/BLE FIDO2) work with no setup.
**Platform passkeys** (Touch ID, iCloud Keychain) need managed entitlements that Apple grants per developer team.

## What works in every build
- `navigator.credentials.create/get` with roaming FIDO2 security keys (Chrome's own `device/fido` stack).
- The Chrome-side passkey UI that Mode B can host (chrome://settings/passkeys, passwords/passkeys manager).

## Platform passkeys (iCloud Keychain, Touch ID)
These need the managed capability `com.apple.developer.web-browser.public-key-credential` and a provisioning profile
that grants it, so they are available only in builds signed by a team Apple has approved. A self-build does not have
them and falls back to security keys.

- `tooling/melon.entitlements` declares the entitlement. `tooling/build-app.sh` embeds a provisioning profile only when
  one is supplied for a release signing identity, verifies that it matches the bundle id, team and entitlement, and
  drops the entitlement otherwise (a restricted entitlement with no profile makes macOS kill the app at launch).
- Touch ID passkeys are stored in the Keychain under an access group derived from the engine's BRANDING file
  (`MAC_TEAM_ID` / `MAC_BUNDLE_ID`, patch `engine/patches/melon/0010`). A fork building its own signed app sets these to
  its own team and bundle id. `tooling/melon.passkeys.entitlements` is the reference fragment for the Keychain groups.
- Info.plist must declare the browser URL types (`CFBundleURLTypes` http/https), which it does.
