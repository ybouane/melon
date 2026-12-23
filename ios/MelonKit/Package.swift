// swift-tools-version:6.2
import PackageDescription

// Android has no CryptoKit: cross builds set MELON_ANDROID=1 to take swift-crypto (same API). Apple builds never resolve it.
let android = Context.environment["MELON_ANDROID"] == "1"
let crypto: [Target.Dependency] = android ? [.product(name: "Crypto", package: "swift-crypto")] : []
let cryptoPackage: [Package.Dependency] = android ? [.package(url: "https://github.com/apple/swift-crypto.git", "3.0.0"..<"6.0.0")] : []

// Everything Melon Mobile does that isn't UI: Melon Cloud (account, sync, Space shares and grants), the Core remote
// protocol (pairing, sessions, RPC, events, PTY streams), routes (direct pinned TLS, relay), terminal emulation, models.
// Builds for macOS too so `swift test` runs it against a real Core.
let package = Package(
    name: "MelonKit",
    platforms: [.iOS("26.0"), .macOS(.v15)],
    products: [.library(name: "MelonKit", targets: ["MelonKit"])],
    // Vault v1 (docs/SYNC-E2E.md): end-to-end encrypted sync, shared with the Mac app.
    dependencies: [.package(path: "../../packages/swift/MelonVault")] + cryptoPackage,
    targets: [
        .target(name: "MelonKit", dependencies: ["MelonVault"] + crypto,
                linkerSettings: [.linkedLibrary("log", .when(platforms: [.android]))]),
        .testTarget(name: "MelonKitTests", dependencies: ["MelonKit", "MelonVault"] + crypto),
    ]
)
