#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif
import Foundation

// The recovery key `R` (32 bytes) shown as 24 BIP-39 English words: 256 bits of entropy + an 8-bit checksum (the first
// byte of SHA-256(R)), split into 24 groups of 11 bits. Only the entropy ↔ words mapping is used (no BIP-39 seed).

/// Why typed recovery words were refused. `index` is 1-based, as shown to people.
public enum RecoveryWordsError: Error, Sendable, Equatable, LocalizedError {
    /// Not 24 words.
    case wrongCount(Int)
    /// This word isn't in the list (nor the unique start of one).
    case unknownWord(index: Int, word: String)
    /// Every word is valid but they don't belong together (a word is wrong or two are swapped).
    case badChecksum

    public var errorDescription: String? {
        switch self {
        case .wrongCount(let n): "A recovery key has 24 words; you entered \(n)."
        case .unknownWord(let i, let w): "Word \(i) (“\(w)”) isn't a recovery-key word. Check its spelling."
        case .badChecksum: "These 24 words don't form a valid recovery key. One of them is probably wrong or out of order."
        }
    }
}

extension Vault {
    /// The 24 words for a 32-byte recovery key (BIP-39 English, standard checksum). nil unless `key` is 32 bytes.
    public static func recoveryWords(from key: Data) -> [String]? {
        guard key.count == 32 else { return nil }
        let bytes = [UInt8](key) + [Data(SHA256.hash(data: key))[0]] // 264 bits
        return (0..<24).map { w in
            var idx = 0
            for b in 0..<11 {
                let bit = w * 11 + b
                idx = idx << 1 | Int(bytes[bit / 8] >> (7 - UInt8(bit % 8)) & 1)
            }
            return BIP39English.words[idx]
        }
    }

    /// The recovery key behind typed words, or nil when they aren't a valid recovery key (use `parseRecoveryWords`
    /// for the reason).
    public static func recoveryKey(fromWords words: String) -> Data? {
        try? parseRecoveryWords(words)
    }

    /// The recovery key behind typed words. Lenient about how they're typed: any whitespace between words, any case,
    /// and a word may be shortened to its first 4 letters or more (BIP-39 guarantees the first 4 letters identify a
    /// word). Throws `RecoveryWordsError` naming the first unknown word, a wrong count, or a bad checksum.
    public static func parseRecoveryWords(_ words: String) throws -> Data {
        let typed = words.lowercased().split(whereSeparator: { $0.isWhitespace }).map(String.init)
        var indices: [Int] = []
        for (i, w) in typed.enumerated() {
            guard let idx = wordIndex(w) else { throw RecoveryWordsError.unknownWord(index: i + 1, word: w) }
            indices.append(idx)
        }
        guard typed.count == 24 else { throw RecoveryWordsError.wrongCount(typed.count) }
        var bytes = [UInt8](repeating: 0, count: 33)
        for (w, idx) in indices.enumerated() {
            for b in 0..<11 where idx >> (10 - b) & 1 == 1 {
                let bit = w * 11 + b
                bytes[bit / 8] |= 1 << (7 - UInt8(bit % 8))
            }
        }
        let key = Data(bytes[0..<32])
        guard Data(SHA256.hash(data: key))[0] == bytes[32] else { throw RecoveryWordsError.badChecksum }
        return key
    }

    /// The word's index: an exact match, or the only word starting with it when it has at least 4 letters.
    static func wordIndex(_ w: String) -> Int? {
        if let i = wordIndexByWord[w] { return i }
        guard w.count >= 4, let i = wordIndexByPrefix[String(w.prefix(4))], BIP39English.words[i].hasPrefix(w) else {
            return nil
        }
        return i
    }

    private static let wordIndexByWord: [String: Int] = Dictionary(
        uniqueKeysWithValues: BIP39English.words.enumerated().map { ($1, $0) })
    private static let wordIndexByPrefix: [String: Int] = Dictionary(
        BIP39English.words.enumerated().map { (String($1.prefix(4)), $0) }, uniquingKeysWith: { a, _ in a })
}
