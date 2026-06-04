// swift-tools-version:5.9
import PackageDescription

// The native macOS shell (PLAN.md §2.1, §16). AppKit-cored + SwiftUI islands. Builds as a
// SwiftPM executable for fast iteration / CI compile-checks; an .app bundle (Info.plist,
// entitlements, Sparkle, notarization) is produced by tooling for distribution (§16).
let package = Package(
    name: "Commander",
    platforms: [.macOS(.v13)],
    targets: [
        .executableTarget(
            name: "Commander",
            path: "Sources/Commander"
        )
    ]
)
