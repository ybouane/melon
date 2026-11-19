// swift-tools-version:6.2
import PackageDescription

// Everything Melon Mobile does that isn't UI: Melon Cloud (account, sync, Space shares and grants), the Core remote
// protocol (pairing, sessions, RPC, events, PTY streams), routes (direct pinned TLS, relay), terminal emulation, models.
// Builds for macOS too so `swift test` runs it against a real Core.
let package = Package(
    name: "MelonKit",
    platforms: [.iOS("26.0"), .macOS(.v15)],
    products: [.library(name: "MelonKit", targets: ["MelonKit"])],
    // Vault v1 (docs/SYNC-E2E.md): end-to-end encrypted sync, shared with the Mac app.
    dependencies: [.package(path: "../../packages/swift/MelonVault")],
    targets: [
        .target(name: "MelonKit", dependencies: ["MelonVault"]),
        .testTarget(name: "MelonKitTests", dependencies: ["MelonKit", "MelonVault"]),
    ]
)
