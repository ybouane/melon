#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif
import Foundation
import XCTest
@testable import MelonVault

/// Round trips with the Node reference (core/src/secure/vault.ts), run as `node --import tsx` from core/:
/// Swift seals → Node opens, and Node seals → Swift opens. Skipped when node or core's tsx isn't available.
/// `MELON_NODE` overrides the node binary.
final class NodeInteropTests: XCTestCase {
    static let script = #"""
    import { readFileSync } from "node:fs";
    import { isDeepStrictEqual } from "node:util";
    const core = process.argv[2];
    const vault = await import(core + "/src/secure/vault.ts");
    const { canon, displayFingerprint } = await import(core + "/src/secure/session.ts");
    const input = JSON.parse(readFileSync(process.argv[3], "utf8"));
    const k = input.keyring;
    const b = (s) => Buffer.from(s, "base64url");

    // Swift → Node
    const rec = vault.openRecord(k, input.record.collection, input.record.id, input.record.sealed);
    const movedRec = vault.openRecord(k, input.record.collection, input.record.id + "x", input.record.sealed);
    const env = vault.openEnvelope(input.envelope.sealed, b(input.envelope.recipientPrivateKey), k.accountId, input.envelope.deviceId, k.epoch);
    const recovery = vault.openRecovery(input.recovery.box, b(input.recovery.key), k.accountId);
    const lk = vault.leaseKey(b(k.discoveryKey), input.lease.serverId);
    const urls = vault.openLeaseUrls(lk, input.lease.serverId, input.lease.generation, input.lease.box);

    // Node → Swift
    const data = { title: "Ünïcode — “quotes” 😀\u0001", n: [0.1, 1e21, -0, 1.5e-7, 42], nested: { z: null, a: true } };
    const sealedRecord = vault.sealRecord(k, "history", vault.opaqueId(k, "history", "https://example.com/n"), data);
    const sealedEnvelope = vault.sealEnvelope(k, "dev_swift", b(input.swiftRecipientPublicKey));
    const recoveryKey = Buffer.alloc(32, 0x42);
    const nk = vault.newKeyring("acc_node", recoveryKey);
    const nodeUrls = [{ kind: "lan", url: "wss://10.0.0.2:8443" }];

    process.stdout.write(JSON.stringify({
      record: { canon: rec === null ? null : canon(rec), matches: isDeepStrictEqual(rec, input.record.data), moved: movedRec },
      envelope: { canon: env === null ? null : canon(env), matches: isDeepStrictEqual(env, k) },
      recovery: { matches: isDeepStrictEqual(recovery, k), publicKey: vault.recoveryKeyPair(b(input.recovery.key)).publicKey.toString("base64url") },
      lease: { key: lk.toString("base64url"), matches: isDeepStrictEqual(urls, input.lease.urls) },
      fromNode: {
        data, dataCanon: canon(data), sealedRecord, opaqueId: vault.opaqueId(k, "history", "https://example.com/n"),
        sealedEnvelope,
        statement: vault.envelopeStatement(k.accountId, "dev_swift", k.epoch, sealedEnvelope, "dev_node"),
        recoveryKey: recoveryKey.toString("base64url"), keyring: nk, recoveryBox: vault.sealRecovery(nk), resealedBox: vault.sealRecovery(k),
        leaseUrls: nodeUrls, leaseBox: vault.sealLeaseUrls(lk, input.lease.serverId, 9, nodeUrls),
        fingerprint: displayFingerprint(input.edPublicKey),
      },
    }));
    """#

    static func findNode() -> URL? {
        let fm = FileManager.default
        if let p = ProcessInfo.processInfo.environment["MELON_NODE"], fm.isExecutableFile(atPath: p) { return URL(fileURLWithPath: p) }
        var dirs = (ProcessInfo.processInfo.environment["PATH"] ?? "").split(separator: ":").map(String.init)
        dirs += ["/opt/homebrew/bin", "/usr/local/bin"]
        let nvm = NSHomeDirectory() + "/.nvm/versions/node"
        if let versions = try? fm.contentsOfDirectory(atPath: nvm) {
            dirs += versions.sorted().reversed().map { "\(nvm)/\($0)/bin" }
        }
        return dirs.map { URL(fileURLWithPath: $0).appendingPathComponent("node") }.first { fm.isExecutableFile(atPath: $0.path) }
    }

    func runNode(_ input: JSONValue) throws -> JSONValue {
        guard let node = Self.findNode() else { throw XCTSkip("node not found (set MELON_NODE)") }
        let core = repoRoot.appendingPathComponent("core")
        guard FileManager.default.fileExists(atPath: core.appendingPathComponent("node_modules/tsx").path) else {
            throw XCTSkip("core/node_modules/tsx missing (run the workspace install)")
        }
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("melon-vault-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let scriptURL = dir.appendingPathComponent("interop.mjs"), inputURL = dir.appendingPathComponent("input.json")
        try Data(Self.script.utf8).write(to: scriptURL)
        try input.canonicalData.write(to: inputURL)

        let p = Process()
        p.executableURL = node
        p.currentDirectoryURL = core
        p.arguments = ["--import", "tsx", scriptURL.path, core.path, inputURL.path]
        let out = Pipe(), err = Pipe()
        p.standardOutput = out
        p.standardError = err
        try p.run()
        let stdout = out.fileHandleForReading.readDataToEndOfFile()
        let stderr = err.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        guard p.terminationStatus == 0 else {
            XCTFail("node failed (\(p.terminationStatus)): \(String(decoding: stderr, as: UTF8.self))")
            throw XCTSkip("node failed")
        }
        return try XCTUnwrap(JSONValue.parse(stdout), "node output: \(String(decoding: stdout, as: UTF8.self))")
    }

    func testRoundTripWithNode() throws {
        let recoveryKey = Vault.newRecoveryKey()
        let k = Keyring.new(accountId: "acc_interop", recoveryKey: recoveryKey).rotated()
        let data: JSONValue = [
            "url": "https://example.com/é?q=1&x=\"y\"", "title": "Tab — “quotes” 😀\t\u{1}", "pinned": false, "order": 3,
            "nums": [0.1, 1e21, 1.5e-7, -1.25, 123456789012345680000.0, 5e-324], "keys": ["z": 1, "é": 2, "😀": 3, "｡": 4, "A": .null],
        ]
        let sealedRecord = try Vault.sealRecord(k, collection: "tabs", id: "tab-9", data: data)
        let recipient = Curve25519.KeyAgreement.PrivateKey()
        let sealedEnvelope = try Vault.sealEnvelope(k, deviceId: "dev_phone", encPublicKey: recipient.publicKey)
        let recoveryBox = try Vault.sealRecovery(k)
        let serverId = "ms2_interopinteropinteropinterop"
        let lk = try XCTUnwrap(Vault.leaseKey(k, serverId: serverId))
        let urls: JSONValue = [["kind": "tunnel", "url": "wss://x-y.trycloudflare.com"]]
        let leaseBox = try Vault.sealLeaseUrls(key: lk, serverId: serverId, generation: 5, urls: urls)
        let swiftDevice = Curve25519.KeyAgreement.PrivateKey()
        let ed = Curve25519.Signing.PrivateKey().publicKey

        let r = try runNode([
            "keyring": k.jsonValue,
            "record": ["collection": "tabs", "id": "tab-9", "data": data, "sealed": sealedRecord.jsonValue],
            "envelope": ["sealed": .string(sealedEnvelope), "deviceId": "dev_phone",
                         "recipientPrivateKey": .string(B64U.encode(recipient.rawRepresentation))],
            "recovery": ["key": .string(B64U.encode(recoveryKey)), "box": recoveryBox.jsonValue],
            "lease": ["serverId": .string(serverId), "generation": 5, "urls": urls, "box": leaseBox.jsonValue],
            "swiftRecipientPublicKey": .string(B64U.encode(swiftDevice.publicKey.rawRepresentation)),
            "edPublicKey": .string(B64U.encode(ed.rawRepresentation)),
        ])

        // Swift → Node: everything opens, and canon agrees byte for byte.
        XCTAssertEqual(r["record"]?["matches"], true)
        XCTAssertEqual(r["record"]?["canon"]?.stringValue, data.canonical)
        XCTAssertEqual(r["record"]?["moved"], .null, "Node refuses a moved record too")
        XCTAssertEqual(r["envelope"]?["matches"], true)
        XCTAssertEqual(r["envelope"]?["canon"]?.stringValue, String(decoding: k.canonicalData, as: UTF8.self))
        XCTAssertEqual(r["recovery"]?["matches"], true)
        XCTAssertEqual(r["recovery"]?["publicKey"]?.stringValue, k.recoveryPublicKey)
        XCTAssertEqual(r["lease"]?["key"]?.stringValue, B64U.encode(lk))
        XCTAssertEqual(r["lease"]?["matches"], true)

        // Node → Swift.
        let n = try XCTUnwrap(r["fromNode"])
        let nodeData = try n.obj("data")
        XCTAssertEqual(nodeData.canonical, try n.str("dataCanon"))
        let opaque = try n.str("opaqueId")
        XCTAssertEqual(Vault.opaqueId(k, collection: "history", naturalKey: "https://example.com/n"), opaque)
        XCTAssertEqual(Vault.openRecord(k, collection: "history", id: opaque, record: try n.obj("sealedRecord")), nodeData)
        XCTAssertNil(Vault.openRecord(k, collection: "tabs", id: opaque, record: try n.obj("sealedRecord")))

        let env = try n.str("sealedEnvelope")
        XCTAssertEqual(Vault.openEnvelope(env, encPrivateKey: swiftDevice, accountId: k.accountId, deviceId: "dev_swift", epoch: k.epoch), k)
        XCTAssertNil(Vault.openEnvelope(env, encPrivateKey: swiftDevice, accountId: k.accountId, deviceId: "dev_phone", epoch: k.epoch))
        let st = try XCTUnwrap(Vault.envelopeStatement(accountId: k.accountId, deviceId: "dev_swift", epoch: k.epoch, sealed: env, issuer: "dev_node"))
        XCTAssertEqual(String(decoding: st, as: UTF8.self), try n.str("statement"))

        // Node's newKeyring(acc, R) names the same recovery public key Swift derives, and its box opens with R.
        let nodeR = try b64u(n["recoveryKey"]?.stringValue)
        let nk = try XCTUnwrap(Keyring(json: try n.obj("keyring")))
        XCTAssertEqual(nk.recoveryPublicKey, Vault.recoveryPublicKey(recoveryKey: nodeR))
        XCTAssertEqual(nk.jsonValue, try n.obj("keyring"))
        let rbox = try XCTUnwrap(RecoveryBox(json: try n.obj("recoveryBox")))
        XCTAssertEqual(Vault.openRecovery(rbox, recoveryKey: nodeR, accountId: "acc_node"), nk)
        // Node re-sealing Swift's keyring (no recovery key needed) opens with the Swift-made words.
        let resealed = try XCTUnwrap(RecoveryBox(json: try n.obj("resealedBox")))
        XCTAssertEqual(Vault.openRecovery(resealed, recoveryKey: recoveryKey, accountId: k.accountId), k)

        let lbox = try XCTUnwrap(SealedBox(json: try n.obj("leaseBox")))
        XCTAssertEqual(Vault.openLeaseUrls(key: lk, serverId: serverId, generation: 9, box: lbox), try n.obj("leaseUrls"))

        let fp = try n.str("fingerprint")
        XCTAssertEqual(Vault.displayFingerprint(edPublicKey: ed.rawRepresentation), fp)
        XCTAssertEqual(Vault.deviceWords(ed), fp.split(separator: "-").prefix(3).joined(separator: " ").uppercased())
    }
}
