# Melon for Android

The plan for an Android phone and tablet app on par with the iPhone and iPad apps. The trial (phase 0) is done; `android/`
holds the trial app, not the product.

## Decisions

- **Full parity** with iPhone and iPad, checked visually (see [Parity](#parity)).
- **Android System WebView** as the engine: no extensions, as on iPhone. No Chromium build of our own.
- **Shared Swift client logic, native Android UI.** No duplicate implementation of the protocol, crypto or sync.
- The Play account is an older one, so it has no closed-testing requirement before going public.

## Stack

| Layer | Choice |
|---|---|
| UI | Kotlin, Jetpack Compose, Material 3. Same layout and gestures as iOS; no imitation Liquid Glass |
| Client logic | `ios/MelonKit` and `packages/swift/MelonVault`, built with the Swift SDK for Android |
| Bridge | Hand-written JNI (`android/native`): JSON commands down, events up. The boundary is narrow, so no `swift-java` (not evaluated) |
| Web pages | System WebView, one `androidx.webkit` profile per Space |
| Networking | OkHttp, passed into MelonKit as a `MelonSocket` (Swift's own WebSockets have reported bugs on Android) |
| Targets | `arm64`, plus `x86_64` for emulators and Chromebooks. Minimum API level 28 (Android 9), tested only on 37 |

## Reuse

- **As is:** MelonKit and MelonVault (after the changes below), the bundled notes editor, the Core, the Melon Server and the
  protocols. The desktop side only needs to recognize Android as a device type.
- **Moved first, then shared:** UI-free logic in the iOS app (Space directory, phone tabs, URL parsing, site settings, demo
  data) into MelonKit; the JavaScript iOS injects into pages into `.js` files both apps load.
- **Rewritten:** the SwiftUI and UIKit screens.
- **Not reused:** the desktop web shell and web tools, which are laid out for desktop.

MelonKit changes:

| Apple dependency | Replacement |
|---|---|
| CryptoKit | `swift-crypto` |
| Keychain (`SecureStore`) | Android Keystore |
| `URLSession`, `URLSessionWebSocketTask` | An HTTP and WebSocket interface; OkHttp on Android |
| `NWBrowser`, `NWPathMonitor` | `NsdManager`, `ConnectivityManager` |
| `@Observable` | A bridge publishing snapshots to Kotlin `StateFlow` |
| Full `Foundation` | `FoundationEssentials` where possible, for app size |

## Parity

Parity is verified, not assumed. A screen is done when its pair passes.

- Both apps show the **same demo content**: the demo data lives in MelonKit, and Android takes the `MELON_DEMO_*` switches
  as intent extras.
- One scene list drives both: `ScriptedTour` on iOS, a matching driver on Android.
- Captures go side by side: iPhone with an Android phone, iPad with an Android tablet; light and dark, and both
  orientations on tablets.
- Every difference is fixed or written down as deliberate (platform controls, system dialogs, back gesture).
- A feature checklist covers what a still picture can't: gestures, keyboard, haptics, background and reconnect behavior.

Checklist areas:

- **Browser:** address entry, toolbar, page swipe, tab carousel, Spaces drawer and reordering, history and favorites,
  page options, reader view, find on page, desktop site, zoom, downloads, site permissions and notifications, full-page
  screenshots, private tabs, links from other apps, default browser.
- **Account:** sign-in, device approval, recovery words, QR pairing, passwords behind biometrics, sync.
- **Settings:** general, servers, Space settings and connection status.
- **Tools:** agents (thread, composer, images, approvals, earlier sessions), terminal and its keyboard, files (actions,
  previews, editor, Markdown, HTML, media streaming, uploads), Git, Notes.
- **Tablet:** sidebar, split view, command bar, keyboard and mouse, foldables, resizable windows.

## Phases

0. **Trial (go or no-go).** MelonKit builds for Android and its tests run on an emulator; it pairs with a real server;
   a terminal and a long agent thread stream smoothly into Compose; app size is acceptable.
1. **Refactor on iOS.** Platform interfaces and the logic move into MelonKit; iOS tests still pass.
2. **Browser.**
3. **Account and sync.**
4. **Tools:** Files, Git and Notes, then agents, then the terminal.
5. **Tablets.** Layouts adapt from phase 2 on; this completes them.
6. **Release:** signing, crash reports, store listing, screenshots, review demo account.

If the trial fails, first look at reusing the TypeScript crypto and sync code in `core/`, and only then at a Kotlin port.

## Trial results (2026-12-23)

**Go**, with smoothness on real hardware still to confirm.

| Question | Result |
|---|---|
| MelonKit on Android | Builds; 287 tests on the emulator, 1 failure (the same test is flaky on macOS). Suites that start a Node server are skipped there |
| Real server | Pairs over the encrypted session in 120 to 160 ms (local); a live shell and a mock agent turn work |
| iOS | Builds with the shared changes and pairs with the same server |
| App size | 75 MB APK (`arm64`), about 28 MB compressed. ICU data is 38 MB of it. All libraries are 16 KB page aligned |
| Terminal cost | Per frame: parsing about 0.05 ms; packing, crossing and drawing about 2 to 9 ms |
| Agent thread cost | 1 to 3 ms per update at 140 rows; about 50 MB of memory (PSS) |
| Frame times (emulator) | Scrolling a streaming thread: 17 ms median. Terminal under constant output: 38 ms median. The emulator's own Settings app scrolls at 30 ms median, so these say little about a phone |

What made it work:

- `MainActor` code runs because the app's UI looper drains Swift's main queue (`CBridge/bridge.c`). It uses libdispatch's
  run-loop hooks, which are not public API: check them on every toolchain upgrade.
- MelonKit takes its sockets from the host (`MelonPlatform.socketOpener`).

Shortcuts the trial took, all to be done properly: keys are in a file (`MELON_MOCK_KEYCHAIN`), not the Android Keystore;
Melon Cloud requests still use Swift's networking; agent replies are plain text, not Markdown; the terminal does not resize;
`x86_64` was not built. To cut size, try `FoundationEssentials` without full `Foundation`.

## Trial setup

Set up on the development Mac on 2026-12-23; a Swift program using Observation and `FoundationEssentials` builds and
runs on the phone emulator.

- Android SDK packages: `platforms/android-37.2`, `build-tools/37.0.0`, `ndk/30.0.16248370`, `emulator`,
  `platform-tools`, `system-images/android-37.2/google_apis/arm64-v8a` (installed with `cmdline-tools/latest/bin/android sdk install`).
- The open-source Swift toolchain 6.4.4 (via swiftly, shell `PATH` untouched, so Mac and iOS builds stay on Xcode's Swift)
  and the matching [Swift SDK for Android](https://www.swift.org/documentation/articles/swift-sdk-for-android-getting-started.html).
  Both versions must be the same.
- Once, link the NDK: run the SDK bundle's `swift-android/scripts/setup-android-sdk.sh` with `ANDROID_NDK_HOME` set.
- Build: `android/build-native.sh` (the Swift library and the runtime libraries it needs, into `app/src/main/jniLibs`),
  then `./gradlew :app:assembleRelease` in `android/` (JDK 21).
- The app takes `link`, `run` (`terminal`, `agent`, `demoAgent`), `input` and `MELON_DEMO_*` as intent extras. A test
  server: `ios/MelonKit/Tests/Interop/melon-server.mts`, reached with `adb reverse`.
- Emulators `Melon_Phone` (Pixel 10) and `Melon_Tablet` (Pixel Tablet).
