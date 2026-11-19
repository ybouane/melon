import Foundation
import XCTest
@testable import MelonVault

/// The repo root, from this file's path (packages/swift/MelonVault/Tests/MelonVaultTests/Support.swift).
let repoRoot: URL = {
    var u = URL(fileURLWithPath: #filePath)
    for _ in 0..<6 { u.deleteLastPathComponent() }
    return u
}()

func fixture(_ name: String) throws -> JSONValue {
    let url = repoRoot.appendingPathComponent("core/test/fixtures/\(name)")
    let data = try Data(contentsOf: url)
    return try XCTUnwrap(JSONValue.parse(data), "\(name) isn't valid JSON")
}

func hex(_ s: String) -> Data {
    var d = Data()
    var i = s.startIndex
    while i < s.endIndex {
        let j = s.index(i, offsetBy: 2)
        d.append(UInt8(s[i..<j], radix: 16)!)
        i = j
    }
    return d
}

func b64u(_ s: String?) throws -> Data { try XCTUnwrap(s.flatMap(B64U.decode), "not base64url: \(s ?? "nil")") }

extension JSONValue {
    func str(_ k: String) throws -> String { try XCTUnwrap(self[k]?.stringValue, "missing string \(k)") }
    func int(_ k: String) throws -> Int { try XCTUnwrap(self[k]?.safeIntegerValue, "missing integer \(k)") }
    func obj(_ k: String) throws -> JSONValue { try XCTUnwrap(self[k], "missing \(k)") }
}
