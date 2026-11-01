// swift-tools-version:5.9
import PackageDescription

// The native macOS shell (PLAN.md §2.1, §16). AppKit-cored + SwiftUI islands. Builds as a
// SwiftPM executable for fast iteration / CI compile-checks; an .app bundle (Info.plist,
// entitlements, Sparkle, notarization) is produced by tooling for distribution (§16).
let package = Package(
    name: "Melon",
    platforms: [.macOS(.v13)],   // base 13+; real Web Extensions light up on 15.4+ (guarded)
    targets: [
        .executableTarget(
            name: "Melon",
            path: "Sources/Melon"
        ),
        .testTarget(
            name: "MelonTests",
            dependencies: ["Melon"],
            path: "Tests/MelonTests"
        ),
    ]
)
