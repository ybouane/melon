// swift-tools-version: 5.9
// MelonVault: vault v1, Melon's end-to-end encrypted sync (docs/SYNC-E2E.md). Shared by the Mac app (macos/) and
// Melon Mobile (ios/MelonKit). CryptoKit + Foundation only; byte-compatible with core/src/secure/vault.ts.
import PackageDescription

// Android has no CryptoKit: cross builds set MELON_ANDROID=1 to take swift-crypto (same API). Apple builds never resolve it.
let android = Context.environment["MELON_ANDROID"] == "1"
let crypto: [Target.Dependency] = android ? [.product(name: "Crypto", package: "swift-crypto")] : []
let cryptoPackage: [Package.Dependency] = android ? [.package(url: "https://github.com/apple/swift-crypto.git", "3.0.0"..<"6.0.0")] : []

let package = Package(
    name: "MelonVault",
    platforms: [.macOS(.v13), .iOS(.v17)],
    products: [
        .library(name: "MelonVault", targets: ["MelonVault"]),
    ],
    dependencies: cryptoPackage,
    targets: [
        .target(name: "MelonVault", dependencies: crypto),
        .testTarget(name: "MelonVaultTests", dependencies: ["MelonVault"] + crypto),
    ]
)
