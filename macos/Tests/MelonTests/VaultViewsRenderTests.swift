import AppKit
import CryptoKit
import MelonVault
import SwiftUI
import XCTest
@testable import Melon

/// Renders the vault's dialogs and cards to PNGs for a visual check (`MELON_RENDER_DIR=<dir> swift test --filter VaultViewsRender`).
@MainActor
final class VaultViewsRenderTests: XCTestCase {
    func testRender() throws {
        guard let dir = ProcessInfo.processInfo.environment["MELON_RENDER_DIR"] else { throw XCTSkip("set MELON_RENDER_DIR") }
        let words = try XCTUnwrap(Vault.recoveryWords(from: Data(repeating: 0x5A, count: 32)))
        let edKey = B64U.encode(Curve25519.Signing.PrivateKey().publicKey.rawRepresentation)
        let req = VaultKeyRequest(deviceId: "d", name: "Yassine's iPhone", platform: "ios", publicKey: edKey, encPublicKey: "x", requestedAt: 0)
        let views: [(String, AnyView, CGSize)] = [
            ("recovery-setup", AnyView(RecoveryKeyView(words: words, mode: .setup, done: { _ in }, cancel: {})), CGSize(width: 520, height: 480)),
            ("recovery-replace", AnyView(RecoveryKeyView(words: words, mode: .replace, done: { _ in }, cancel: {})), CGSize(width: 520, height: 480)),
            ("recovery-entry", AnyView(RecoveryEntryView(close: {})), CGSize(width: 520, height: 400)),
            ("reset", AnyView(ResetSyncView(close: {})), CGSize(width: 520, height: 330)),
            ("waiting", AnyView(VaultWaitingCard(words: req.words!, close: {}).frame(width: 380)), CGSize(width: 380, height: 260)),
            ("approve", AnyView(VaultApprovalView(request: req, words: req.words!, approve: {}, decline: {}, close: {}).frame(width: 380)), CGSize(width: 380, height: 260)),
        ]
        for (name, v, size) in views {
            let host = NSHostingView(rootView: v.environment(\.colorScheme, .dark))
            host.frame = NSRect(origin: .zero, size: size)
            let fit = host.fittingSize
            if fit.height > 0, name == "waiting" || name == "approve" { host.frame.size.height = fit.height }
            host.layoutSubtreeIfNeeded()
            let rep = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: rep)
            try XCTUnwrap(rep.representation(using: .png, properties: [:])).write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
        }
    }
}
