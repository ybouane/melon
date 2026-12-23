#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif
import Foundation
import XCTest
@testable import MelonVault

final class RecoveryWordsTests: XCTestCase {
    /// The 256-bit entropy cases of the `english` section of
    /// https://raw.githubusercontent.com/trezor/python-mnemonic/master/vectors.json (entropy → mnemonic).
    static let vectors: [(String, String)] = [
        ("0000000000000000000000000000000000000000000000000000000000000000", "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art"),
        ("7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f", "legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth title"),
        ("8080808080808080808080808080808080808080808080808080808080808080", "letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic bless"),
        ("ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff", "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo vote"),
        ("68a79eaca2324873eacc50cb9c6eca8cc68ea5d936f98787c60c7ebc74e6ce7c", "hamster diagram private dutch cause delay private meat slide toddler razor book happy fancy gospel tennis maple dilemma loan word shrug inflict delay length"),
        ("9f6a2878b2520799a44ef18bc7df394e7061a224d2c33cd015b157d746869863", "panda eyebrow bullet gorilla call smoke muffin taste mesh discover soft ostrich alcohol speed nation flash devote level hobby quick inner drive ghost inside"),
        ("066dca1a2bb7e8a1db2832148ce9933eea0f3ac9548d793112d9a95c9407efad", "all hour make first leader extend hole alien behind guard gospel lava path output census museum junior mass reopen famous sing advance salt reform"),
        ("f585c11aec520db57dd353c69554b21a89b20fb0650966fa0a9d6f74fd989d8f", "void come effort suffer camp survey warrior heavy shoot primary clutch crush open amazing screen patrol group space point ten exist slush involve unfold"),
    ]

    func testWordlist() {
        let w = BIP39English.words
        XCTAssertEqual(w.count, 2048)
        XCTAssertEqual(w.first, "abandon")
        XCTAssertEqual(w.last, "zoo")
        XCTAssertEqual(Set(w).count, 2048)
        XCTAssertEqual(w, w.sorted())
        // The property prefix matching relies on: the first 4 letters identify a word.
        XCTAssertEqual(Set(w.map { $0.prefix(4) }).count, 2048)
        // Same bytes as the official file (SHA-256 2f5eed53…dbda).
        let file = Data((w.joined(separator: "\n") + "\n").utf8)
        XCTAssertEqual(SHA256.hash(data: file).map { String(format: "%02x", $0) }.joined(),
                       "2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda")
    }

    func testOfficialVectors() throws {
        XCTAssertEqual(Self.vectors.count, 8)
        for (entropy, mnemonic) in Self.vectors {
            XCTAssertEqual(Vault.recoveryWords(from: hex(entropy))?.joined(separator: " "), mnemonic)
            XCTAssertEqual(try Vault.parseRecoveryWords(mnemonic), hex(entropy))
        }
    }

    func testRandomRoundTrip() throws {
        for _ in 0..<50 {
            let r = randomBytes(32)
            let words = try XCTUnwrap(Vault.recoveryWords(from: r))
            XCTAssertEqual(words.count, 24)
            XCTAssertEqual(Vault.recoveryKey(fromWords: words.joined(separator: " ")), r)
        }
        XCTAssertNil(Vault.recoveryWords(from: Data(count: 16)))
    }

    func testLenientInput() throws {
        let (entropy, mnemonic) = Self.vectors[5]
        let key = hex(entropy)
        let words = mnemonic.split(separator: " ").map(String.init)
        // Extra and mixed whitespace, any case.
        XCTAssertEqual(Vault.recoveryKey(fromWords: "  " + words.joined(separator: " \n\t ").uppercased() + "\n"), key)
        XCTAssertEqual(Vault.recoveryKey(fromWords: words.map { $0.prefix(1).uppercased() + $0.dropFirst() }.joined(separator: "  ")), key)
        // 4-letter prefixes (words of 3 letters stay whole), and any longer prefix.
        XCTAssertEqual(Vault.recoveryKey(fromWords: words.map { String($0.prefix(4)) }.joined(separator: " ")), key)
        XCTAssertEqual(Vault.recoveryKey(fromWords: words.map { String($0.prefix(5)) }.joined(separator: " ")), key)
        let abandonArt = Self.vectors[0]
        XCTAssertEqual(Vault.recoveryKey(fromWords: String(repeating: "ABAN ", count: 23) + "art"), hex(abandonArt.0))
    }

    func testRejections() throws {
        let words = Self.vectors[4].1.split(separator: " ").map(String.init)

        var unknown = words
        unknown[6] = "pirvate"
        XCTAssertThrowsError(try Vault.parseRecoveryWords(unknown.joined(separator: " "))) {
            XCTAssertEqual($0 as? RecoveryWordsError, .unknownWord(index: 7, word: "pirvate"))
            XCTAssertTrue(($0 as? LocalizedError)?.errorDescription?.contains("Word 7") == true)
        }
        // A prefix shorter than 4 letters isn't enough, even when it is unique.
        var short = words
        short[0] = "ham"
        XCTAssertThrowsError(try Vault.parseRecoveryWords(short.joined(separator: " "))) {
            XCTAssertEqual($0 as? RecoveryWordsError, .unknownWord(index: 1, word: "ham"))
        }
        // A word longer than its match isn't a prefix.
        var longer = words
        longer[1] = "diagrams"
        XCTAssertThrowsError(try Vault.parseRecoveryWords(longer.joined(separator: " "))) {
            XCTAssertEqual($0 as? RecoveryWordsError, .unknownWord(index: 2, word: "diagrams"))
        }
        // Valid words, wrong checksum: swapping two different words.
        var swapped = words
        swapped.swapAt(0, 1)
        XCTAssertThrowsError(try Vault.parseRecoveryWords(swapped.joined(separator: " "))) {
            XCTAssertEqual($0 as? RecoveryWordsError, .badChecksum)
        }
        var lastWrong = words
        lastWrong[23] = "abandon"
        XCTAssertNil(Vault.recoveryKey(fromWords: lastWrong.joined(separator: " ")))

        XCTAssertThrowsError(try Vault.parseRecoveryWords(words.prefix(23).joined(separator: " "))) {
            XCTAssertEqual($0 as? RecoveryWordsError, .wrongCount(23))
        }
        XCTAssertThrowsError(try Vault.parseRecoveryWords((words + ["zoo"]).joined(separator: " "))) {
            XCTAssertEqual($0 as? RecoveryWordsError, .wrongCount(25))
        }
        XCTAssertThrowsError(try Vault.parseRecoveryWords("")) { XCTAssertEqual($0 as? RecoveryWordsError, .wrongCount(0)) }
    }
}
