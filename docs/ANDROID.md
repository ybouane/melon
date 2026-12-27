# Melon for Android

The Android phone and tablet app (`android/`), on par with the iPhone and iPad apps. What is checked and what is not is in
[ANDROID-PARITY.md](ANDROID-PARITY.md); releasing is in [ANDROID-RELEASE.md](ANDROID-RELEASE.md).

## Decisions

- **Full parity** with iPhone and iPad. iOS is the reference for behaviour and wording.
- **Android System WebView** as the engine: no extensions, as on iPhone. No Chromium build of our own.
- **Shared Swift client logic, Android UI in Jetpack Compose** that looks like the iPhone's: `ui/Glass.kt` (panes over a
  blurred picture of what is behind them) and `ui/Surfaces.kt` (menus, alerts, sheets, bars and fields; import these, not
  Material's). Android 11 and older, and phones with window blurs switched off, get near-solid panes instead.
- **Every `WebView` is drawn once into a hardware layer** (`WebView.drawnOnce()`): drawn again at a glass pane's size,
  Chromium cuts its tile memory and pages go blank.
- **The terminal opens with Melon's own keyboard**; its keyboard key, or holding the keyboard button, gives the phone's.
- **The note editor carries fallbacks for old System WebViews** (`OLDER_WEBVIEWS`); without them notes open blank there.

## How it is put together

| Layer | Where |
|---|---|
| Protocol, encryption, sync | `ios/MelonKit` and `packages/swift/MelonVault`, built with the Swift SDK for Android |
| App model (Spaces, tabs, agent conversation, terminal, files, settings…) | **The iOS app's own source files**, symlinked into `android/native/Sources/MelonAndroid/Shared/` |
| Platform pieces the model expects | Same-named Android types in `MelonAndroid/Platform/` (web page, sockets, Keystore, preferences, discovery) |
| Bridge | `MelonAndroid/Bridge/` and `CBridge/`: hand-written JNI. Kotlin calls actions and queries and watches topics; Swift publishes a topic again when what it read changes (Observation) |
| Interface | `android/app/src/main/kotlin`, one package per feature; `tablet/` is the large-screen layout |
| Injected page scripts | `ios/MelonMobile/Browser/Scripts/*.js`, loaded by both apps |

Why symlinks rather than moving the model into MelonKit (the first plan): the files compile into the Android library as
they are, with no `public` annotations and no change to how the iOS app is laid out. The cost: **an iOS model file is
also Android code**. Keep UI and Apple frameworks out of files under `Shared/` (put them in a view or an extension file),
and when a shared file starts using a new platform type, Android needs one of the same name. An iOS change that adds UI
needs its Compose counterpart; the build does not catch that.

Kotlin renders and Swift decides. Before writing logic in Kotlin, look for it in the iOS app.

## Build and run

Needs the Android SDK (platform 37.2, build-tools 37.0.0, NDK 30.0.16248370), JDK 21, the open-source Swift toolchain
6.4.4 through swiftly (never on `PATH`: Mac and iOS builds use Xcode's Swift) and the matching
[Swift SDK for Android](https://www.swift.org/documentation/articles/swift-sdk-for-android-getting-started.html), linked
to the NDK once with the SDK bundle's `setup-android-sdk.sh`.

```bash
cd android
./build.sh debug                      # arm64; SCRATCH= moves the Swift build folder
adb install -r app/build/outputs/apk/debug/app-debug.apk
adb shell am start -n surf.melon.mobile/.MainActivity --es MELON_DEMO 1 --es MELON_DEMO_TAB t5
```

Debug builds turn every `MELON_*` intent extra into an environment variable, so iOS's demo switches work. A test server
without an account: `ios/MelonKit/Tests/Interop/melon-server.mts`, reached with `adb reverse`. Debug builds point at the
real account service; for tests set `MELON_ANDROID_CLOUD_URL` to a dead or local address before building.

Traps found the hard way:

- `MainActor` code runs because the app's UI looper drains Swift's main queue (`CBridge/bridge.c`), through libdispatch
  hooks that are not public API. Check them on every toolchain upgrade.
- The Swift target is `MainActor` by default. Anything Java calls from another thread must be `nonisolated`, or it traps.
- `UserDefaults` does not persist by itself on Android (`Platform/DefaultsStore.swift`).
- Swift's own HTTP has no usable certificate store on Android: requests go through the app's OkHttp.
- MelonKit's sockets come from the host (`MelonPlatform.socketOpener`).

## Targets

`arm64`, plus `x86_64` for emulators and Chromebooks (in the store bundle). Minimum API level 28 (Android 9); **tested
only on API 37 emulators**.

## Trial results (2026-12-23)

Before the app was built: MelonKit built for Android and its tests passed on an emulator (one test that is also flaky on
macOS aside); it paired with a real server in 120 to 160 ms; the libraries are 16 KB page aligned. Frame times on an
emulator say little about a phone, so smoothness on real hardware is still to be measured.

## Keeping parity

When an iOS feature changes: build Android, add the Compose side, and update the checklist. Compare screens with the same
demo content on both (`MELON_DEMO_*`), phone and tablet, light and dark.
