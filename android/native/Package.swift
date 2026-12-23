// swift-tools-version:6.2
import PackageDescription

// The Android app's native library: MelonKit behind a narrow JSON bridge (CBridge does JNI and the main looper).
// Built by ../build-native.sh, which sets MELON_ANDROID=1.
let package = Package(
    name: "MelonAndroid",
    platforms: [.macOS(.v15)],
    products: [.library(name: "MelonAndroid", type: .dynamic, targets: ["MelonAndroid"])],
    dependencies: [.package(path: "../../ios/MelonKit")],
    targets: [
        .target(name: "CBridge", linkerSettings: [.linkedLibrary("android"), .linkedLibrary("log")]),
        .target(name: "MelonAndroid", dependencies: ["CBridge", .product(name: "MelonKit", package: "MelonKit")]),
    ]
)
