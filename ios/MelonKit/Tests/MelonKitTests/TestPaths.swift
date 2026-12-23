import Foundation

/// The repository, for fixtures: from this file's path, or `MELON_TEST_REPO` where the tests run away from the
/// checkout (on an Android emulator).
let testRepo: URL = {
    if let path = ProcessInfo.processInfo.environment["MELON_TEST_REPO"], !path.isEmpty { return URL(fileURLWithPath: path, isDirectory: true) }
    // ios/MelonKit/Tests/MelonKitTests/TestPaths.swift
    var url = URL(fileURLWithPath: #filePath)
    for _ in 0..<5 { url.deleteLastPathComponent() }
    return url
}()

let testFixtures = testRepo.appendingPathComponent("ios/MelonKit/Tests/Fixtures")
