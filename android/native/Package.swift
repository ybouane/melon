// swift-tools-version:6.2
import PackageDescription

// The Android app's native library: MelonKit and the iOS app's own models (linked into Sources/MelonAndroid/Shared),
// with Android versions of the platform pieces (Platform/) and the JSON bridge to Kotlin (Bridge/, Features/).
// Built by ../build-native.sh, which sets MELON_ANDROID=1.
let package = Package(
    name: "MelonAndroid",
    platforms: [.macOS(.v15)],
    products: [.library(name: "MelonAndroid", type: .dynamic, targets: ["MelonAndroid"])],
    dependencies: [
        .package(path: "../../ios/MelonKit"),
        .package(url: "https://github.com/apple/swift-crypto.git", "3.0.0"..<"6.0.0"),
    ],
    targets: [
        .target(name: "CBridge", linkerSettings: [.linkedLibrary("android"), .linkedLibrary("log")]),
        .target(name: "MelonAndroid",
                dependencies: ["CBridge", .product(name: "MelonKit", package: "MelonKit"), .product(name: "Crypto", package: "swift-crypto")],
                swiftSettings: [
                    // As the iOS app target builds (SWIFT_DEFAULT_ACTOR_ISOLATION, SWIFT_APPROACHABLE_CONCURRENCY).
                    .defaultIsolation(MainActor.self),
                    .enableUpcomingFeature("NonisolatedNonsendingByDefault"),
                    .enableUpcomingFeature("InferIsolatedConformances"),
                ]),
    ],
    swiftLanguageModes: [.v6]
)
