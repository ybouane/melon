import CryptoKit
import Foundation
import Testing
@testable import MelonKit

// Noise XX and HPKE against the published vectors the Node reference is checked against (core/test/fixtures), plus the
// identity helpers against values printed by core/src/secure/session.ts (`node --import tsx -e …` in core/).

private let fixtures = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    .appendingPathComponent("core/test/fixtures")

private func hex(_ s: String) -> Data {
    var d = Data(capacity: s.count / 2)
    var i = s.startIndex
    while i < s.endIndex {
        let j = s.index(i, offsetBy: 2)
        d.append(UInt8(s[i..<j], radix: 16)!)
        i = j
    }
    return d
}

private func x(_ h: String) throws -> Curve25519.KeyAgreement.PrivateKey { try .init(rawRepresentation: hex(h)) }

private struct NoiseVectors: Decodable {
    struct V: Decodable {
        let init_prologue, init_static, init_ephemeral, resp_prologue, resp_static, resp_ephemeral, handshake_hash: String
        let messages: [M]
    }
    struct M: Decodable { let payload, ciphertext: String }
    let vectors: [V]
}

private struct HPKEVectors: Decodable {
    struct V: Decodable {
        let info, skRm, pkRm, enc: String
        let encryptions: [E]
    }
    struct E: Decodable { let aad, pt, ct: String }
    let vectors: [V]
}

// MARK: - Noise

@Test func noiseXXMatchesPublishedVectors() throws {
    let fx = try JSONDecoder().decode(NoiseVectors.self, from: Data(contentsOf: fixtures.appendingPathComponent("noise-xx-vectors.json")))
    #expect(!fx.vectors.isEmpty)
    for v in fx.vectors {
        let ini = XXHandshake(initiator: true, staticKey: try x(v.init_static), prologue: hex(v.init_prologue), ephemeral: try x(v.init_ephemeral))
        let resp = XXHandshake(initiator: false, staticKey: try x(v.resp_static), prologue: hex(v.resp_prologue), ephemeral: try x(v.resp_ephemeral))
        var it: HandshakeResult?
        var rt: HandshakeResult?
        for (i, m) in v.messages.enumerated() {
            let fromInit = i % 2 == 0
            if i < 3 {
                let (w, r) = fromInit ? (ini, resp) : (resp, ini)
                let ct = try w.writeMessage(hex(m.payload))
                #expect(ct.hex == m.ciphertext, "handshake message \(i)")
                #expect(try r.readMessage(ct).hex == m.payload)
                if i == 1 { #expect(ini.hash == resp.hash) }
                if i == 2 {
                    it = try ini.finish()
                    rt = try resp.finish()
                    #expect(it!.handshakeHash.hex == v.handshake_hash)
                    #expect(rt!.handshakeHash.hex == v.handshake_hash)
                    #expect(it!.remoteStatic == (try x(v.resp_static)).publicKey.rawRepresentation)
                    #expect(rt!.remoteStatic == (try x(v.init_static)).publicKey.rawRepresentation)
                }
            } else {
                let (w, r) = fromInit ? (it!, rt!) : (rt!, it!)
                let ct = try w.send.encryptWithAd(Data(), hex(m.payload))
                #expect(ct.hex == m.ciphertext, "transport message \(i)")
                #expect(try r.recv.decryptWithAd(Data(), ct).hex == m.payload)
            }
        }
    }
}

private func noisePair() throws -> (HandshakeResult, HandshakeResult) {
    let a = XXHandshake(initiator: true, staticKey: .init(), prologue: Data("p".utf8))
    let b = XXHandshake(initiator: false, staticKey: .init(), prologue: Data("p".utf8))
    _ = try b.readMessage(a.writeMessage(Data()))
    _ = try a.readMessage(b.writeMessage(Data()))
    _ = try b.readMessage(a.writeMessage(Data()))
    return (try a.finish(), try b.finish())
}

@Test func noiseRejectsTamperedReorderedAndReplayedWithoutAdvancing() throws {
    let (a, b) = try noisePair()
    let m1 = try a.send.encryptWithAd(Data(), Data("one".utf8))
    let m2 = try a.send.encryptWithAd(Data(), Data("two".utf8))
    var bad = m1
    bad[0] ^= 1
    #expect(throws: NoiseError.decryptionFailed) { try b.recv.decryptWithAd(Data(), bad) }
    #expect(throws: NoiseError.decryptionFailed) { try b.recv.decryptWithAd(Data(), m2) } // reordered
    #expect(b.recv.nonce == 0)
    #expect(try b.recv.decryptWithAd(Data(), m1) == Data("one".utf8))
    #expect(throws: NoiseError.decryptionFailed) { try b.recv.decryptWithAd(Data(), m1) } // replayed
    #expect(try b.recv.decryptWithAd(Data(), m2) == Data("two".utf8))
    #expect(throws: NoiseError.messageTooShort) { try b.recv.decryptWithAd(Data(), Data([1, 2, 3])) }
}

@Test func noiseRekeyMatchesNodeAndBothSidesAgree() throws {
    // Node: CipherState key=01×32, encrypt("a"), rekey(), encrypt(ad "ad", "after rekey").
    let c = CipherState(key: Data(repeating: 1, count: 32))
    _ = try c.encryptWithAd(Data(), Data("a".utf8))
    c.rekey()
    #expect(try c.encryptWithAd(Data("ad".utf8), Data("after rekey".utf8)).hex
        == "2345bf8653b36d7db2bcb94e844ed63ab42cf1aed37dda63219f09")
    let (a, b) = try noisePair()
    a.send.rekey()
    let m = try a.send.encryptWithAd(Data(), Data("x".utf8))
    #expect(throws: NoiseError.decryptionFailed) { try b.recv.decryptWithAd(Data(), m) }
    b.recv.rekey()
    #expect(try b.recv.decryptWithAd(Data(), m) == Data("x".utf8))
}

@Test func noiseDifferentProloguesNeverAgree() throws {
    let a = XXHandshake(initiator: true, staticKey: .init(), prologue: Data("melon-secure/2\nms2_a".utf8))
    let b = XXHandshake(initiator: false, staticKey: .init(), prologue: Data("melon-secure/2\nms2_b".utf8))
    _ = try b.readMessage(a.writeMessage(Data()))
    #expect(throws: NoiseError.decryptionFailed) { try a.readMessage(b.writeMessage(Data())) }
}

@Test func noiseRefusesLowOrderPointsAndOutOfTurn() throws {
    let a = XXHandshake(initiator: true, staticKey: .init(), prologue: Data())
    _ = try a.writeMessage(Data())
    #expect(throws: NoiseError.outOfTurn) { try a.writeMessage(Data()) }
    // A message 2 whose `e` is the all-zero point (order 1) and (1, …) (order 4): the ee DH must be refused.
    var one = Data(count: 32)
    one[0] = 1
    for low in [Data(count: 32), one] {
        let h = XXHandshake(initiator: true, staticKey: .init(), prologue: Data())
        _ = try h.writeMessage(Data())
        #expect(throws: NoiseError.invalidPublicKey) { try h.readMessage(low + Data(count: 96)) }
    }
}

// MARK: - HPKE

@Test func hpkeOpensTheRFC9180Vectors() throws {
    let fx = try JSONDecoder().decode(HPKEVectors.self, from: Data(contentsOf: fixtures.appendingPathComponent("hpke-vectors.json")))
    #expect(!fx.vectors.isEmpty)
    for v in fx.vectors {
        let sk = try x(v.skRm)
        #expect(sk.publicKey.rawRepresentation.hex == v.pkRm)
        var r = try HPKE.Recipient(privateKey: sk, ciphersuite: MelonHPKE.suite, info: hex(v.info), encapsulatedKey: hex(v.enc))
        for e in v.encryptions {
            #expect(try r.open(hex(e.ct), authenticating: hex(e.aad)).hex == e.pt)
        }
        // The single-shot box layout (enc ‖ ct) opens the first encryption too.
        let first = v.encryptions[0]
        let info = String(decoding: hex(v.info), as: UTF8.self)
        #expect(try MelonHPKE.open(recipient: sk, info: info, sealed: hex(v.enc) + hex(first.ct), aad: hex(first.aad)).hex == first.pt)
    }
}

@Test func hpkeSealOpenRoundTripAndRejections() throws {
    let r = Curve25519.KeyAgreement.PrivateKey()
    let box = try MelonHPKE.seal(recipient: r.publicKey, info: MelonHPKE.grantInfo, plaintext: Data("grant".utf8))
    #expect(box.count == 32 + 5 + 16)
    #expect(try MelonHPKE.open(recipient: r, info: MelonHPKE.grantInfo, sealed: box) == Data("grant".utf8))
    #expect(throws: SealedBoxError.openFailed) { try MelonHPKE.open(recipient: .init(), info: MelonHPKE.grantInfo, sealed: box) }
    #expect(throws: SealedBoxError.openFailed) { try MelonHPKE.open(recipient: r, info: "melon-grant/2", sealed: box) }
    var bad = box
    bad[bad.count - 1] ^= 1
    #expect(throws: SealedBoxError.openFailed) { try MelonHPKE.open(recipient: r, info: MelonHPKE.grantInfo, sealed: bad) }
    #expect(throws: SealedBoxError.tooShort) { try MelonHPKE.open(recipient: r, info: MelonHPKE.grantInfo, sealed: Data(count: 40)) }
}

// MARK: - Identity helpers vs session.ts

private let key0to31 = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8" // bytes 0…31

@Test func serverIdBase32AndFingerprintMatchNode() {
    #expect(MelonSecure.serverId(of: key0to31) == "ms2_hhc3lnvzyqcaqxdxkxsug4sioxemnmpu")
    #expect(MelonSecure.base32(Data("melon".utf8)) == "nvswy33o")
    #expect(MelonSecure.base32(Data([0xff, 0x00, 0x10])) == "74aba")
    #expect(MelonSecure.displayFingerprint(key0to31) == "mmg4-2klg-yqzw-neis-krel-xms3-j72b-fje4")
    #expect(MelonSecure.serverId(of: "not base64!") == nil)
}

@Test func canonicalJSONMatchesNode() {
    let nums: JSON = [0.1, 1e21, 1e-7, 123456789012, -0.5, 1.5e-6, 0.000001, 9007199254740992, 1e300, 100, 1e20, 123.456, -0.0]
        .map { JSON.number($0) }.reduce(into: JSON.array([])) { if case .array(var a) = $0 { a.append($1); $0 = .array(a) } }
    #expect(MelonSecure.canonicalJSON(nums)
        == "[0.1,1e+21,1e-7,123456789012,-0.5,0.0000015,0.000001,9007199254740992,1e+300,100,100000000000000000000,123.456,0]")
    let o: JSON = ["é": 1, "Z": 2, "a": ["\u{2028}": "\u{2028}\u{7f}\u{1f}"], "b": "😀", "\u{ff61}": 3, "😀k": 4]
    #expect(Data(MelonSecure.canonicalJSON(o).utf8).hex
        == "7b225a223a322c2261223a7b22e280a8223a22e280a87f5c7530303166227d2c2262223a22f09f9880222c22c3a9223a312c22f09f98806b223a342c22efbda1223a337d")
    #expect(MelonSecure.canonicalJSON(["b": [1, 2.5, "x\"\\\n\u{1}é/"], "a": nil, "c": ["z": true, "y": -3]])
        == #"{"a":null,"b":[1,2.5,"x\"\\\n\u0001é/"],"c":{"y":-3,"z":true}}"#)
}

@Test func staticCertAndInviteProofMatchNode() {
    #expect(MelonSecure.staticCertMessage(role: .device, id: "dev1", staticPub: Data(repeating: 7, count: 32)).hex
        == "6d656c6f6e2d7374617469632f310a6465766963650a646576310a0707070707070707070707070707070707070707070707070707070707070707")
    #expect(MelonSecure.inviteProof(secret: hex("000102030405060708090a0b0c0d0e0f"), h2: Data(repeating: 0xaa, count: 32), edPub: key0to31)
        == "FQc1e86W8sUdDQX9L2noifg0ipL_QVlLCfLpxtZ_7Ow")
    let id = SecureIdentity.generateDevice(name: "t", platform: "macos")
    #expect(MelonSecure.fromB64u(id.id)?.count == 16)
    #expect(MelonSecure.verify(edPub: id.edPub, message: MelonSecure.staticCertMessage(role: .device, id: id.id,
        staticPub: id.noiseStatic.publicKey.rawRepresentation), signature: id.certificate))
}

@Test func frameCodecLayout() {
    let d = Frame.encode(type: .streamData, flags: Frame.fin, channel: 0x0102_0304, body: Data([9, 8]))
    #expect(d.hex == "05010102030409" + "08")
    let f = Frame.decode(d)!
    #expect(f.type == .streamData && f.flags == 1 && f.channel == 0x0102_0304 && f.body == Data([9, 8]))
    #expect(Frame.decode(Data([1, 1, 0])) == nil)
    #expect(Frame.maxBody == 65535 - 16 - 6)
}
