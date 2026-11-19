// swift-tools-version: 5.9
// MelonVault: vault v1, Melon's end-to-end encrypted sync (docs/SYNC-E2E.md). Shared by the Mac app (macos/) and
// Melon Mobile (ios/MelonKit). CryptoKit + Foundation only; byte-compatible with core/src/secure/vault.ts.
import PackageDescription

let package = Package(
    name: "MelonVault",
    platforms: [.macOS(.v13), .iOS(.v17)],
    products: [
        .library(name: "MelonVault", targets: ["MelonVault"]),
    ],
    targets: [
        .target(name: "MelonVault"),
        .testTarget(name: "MelonVaultTests", dependencies: ["MelonVault"]),
    ]
)
