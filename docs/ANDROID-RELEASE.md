# Releasing Melon for Android

Building is local. Nothing reaches Google Play on its own: an upload is something you run or do in the Play Console.

## Version

The Android app carries the iPhone app's version (`ios/Version.xcconfig`, written by `tooling/versions.mjs`).
`versionName` is that version; `versionCode` is `(major * 1000000 + minor * 1000 + patch) * 100 + build`, so it only ever
goes up. Play takes a version code once: to upload the same version again, set `MELON_ANDROID_BUILD` to the next number
(0 to 99, 0 when unset).

## Signing (once)

1. `android/tools/make-upload-key.sh /a/folder/outside/the/repo/melon-upload.jks`
2. Write `android/keystore.properties` (git ignores it):

   ```properties
   storeFile=/absolute/path/to/melon-upload.jks
   storePassword=…
   keyAlias=upload
   keyPassword=…
   ```

   The file can also live outside the repository: name it in `MELON_ANDROID_KEYSTORE`. A relative `storeFile` is read
   from that file's folder.

3. Back both up somewhere safe. Enrol in Play App Signing: Google holds the app key, this one only signs uploads.

Without `keystore.properties` a release build is signed with the debug key, which the store refuses.

## Build

```bash
cd android
./build.sh bundle     # app/build/outputs/bundle/release/app-release.aab, arm64 + x86_64
./build.sh release    # an arm64 APK of the same, for installing on a phone
```

Before building, check the shell has no inherited `MELON_*` variables (`env | grep ^MELON_`). Account sign-in needs the
Android build key in `MELON_ANDROID_CLOUD_BUILD_KEY` for that build, as the iPhone build needs its own; without it the
service refuses the app.

Release builds ignore the `MELON_DEMO_*` and test switches.

## Store listing

**Title** (30): `Melon Browser`

**Short description** (80): `A browser with Spaces for your projects, plus your terminal and agents.`

**Full description:**

```
Melon is a browser organised around Spaces. A Space is a project: its tabs, files, git, notes, terminal and AI agents
stay together, on your phone or tablet as on your computer.

BROWSE
• Spaces with their own tabs, cookies and logins
• Private tabs, reader view, find on page, desktop site, downloads
• Per-site permissions for camera, microphone, location and notifications

YOUR PROJECTS, FROM ANYWHERE
• Pair with a computer or server running Melon
• Run its terminal, follow and steer Claude Code and Codex agents, approve what they ask to do
• Browse and edit files, review changes and commit
• Notes that sync between your devices

PRIVATE BY DESIGN
• Sync is end-to-end encrypted: the keys stay on your devices
• No ads, no analytics, no tracking

Agents run on your own computer or server with your own Claude or Codex account. Melon is open source.
```

**Category:** Communication (where Play lists browsers). **Website:** https://melon.surf
**Contact email:** android@melon.surf, shown on the store page.
**Privacy policy:** https://melon.surf/privacy, the page the desktop apps link to. Check that it covers the Android app.

**Graphics:** `tooling/promo/play.sh` renders the icon, feature graphic, six phone and six tablet screenshots into
`assets/promo/play-*` (see [tooling/promo/README.md](../tooling/promo/README.md#google-play-images)). The tablet set fills
both the 7" and 10" slots.

## Data safety form

Mirror what the iPhone app declares (`ios/MelonMobile/PrivacyInfo.xcprivacy`) and check the answers against the
privacy policy before submitting.

| Data | Collected | Shared | Notes |
|---|---|---|---|
| Email address, user ID | Yes, only with an account | No | Sign-in and account management; optional |
| Device or other IDs | Yes, only with an account | No | A random id and public keys for each signed-in device |
| Browsing history, tabs, notes and other synced data | No | No | End-to-end encrypted: Play does not count data the developer cannot read as collected |
| Location, camera, microphone, files | No | No | Given to a website or read by the app on the device; not sent to us |
| Analytics, advertising ids, crash logs | No | No | Play's own vitals are collected by Google |

Data is encrypted in transit. An account can be deleted in the app (Settings ▸ Account ▸ Delete Account); the form's
deletion link is https://melon.surf/privacy#delete-account.

## Permissions, and why

| Permission | Why |
|---|---|
| `INTERNET`, `ACCESS_NETWORK_STATE` | Browsing, sync, reaching a paired server |
| `ACCESS_LOCAL_NETWORK` | Finding and reaching a paired server on the same network; asked only then |
| `CAMERA` | Scanning a pairing code; websites the user allows |
| `RECORD_AUDIO`, `MODIFY_AUDIO_SETTINGS` | Websites the user allows |
| `ACCESS_FINE_LOCATION`, `ACCESS_COARSE_LOCATION` | Websites the user allows |
| `POST_NOTIFICATIONS` | The agent badge |
| `WRITE_EXTERNAL_STORAGE` (Android 9 only) | Saving to Photos |

## Review access

Reviewers need something to pair with and an account to sign in to. Use the same review account and demo server as the
iPhone submission. Their details are not kept in this repository.

## Before the first upload

- Run through [ANDROID-PARITY.md](ANDROID-PARITY.md) on a real phone: the emulator cannot show real smoothness, camera
  pairing or finding a server on the network.
- Upload to the internal testing track first and check the Android vitals page for crashes.
- Native crash reports need symbols: the bundle carries them (`debugSymbolLevel`).
