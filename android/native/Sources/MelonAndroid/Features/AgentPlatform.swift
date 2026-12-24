import Foundation
import MelonKit

// What the shared agent files need from the platform.

/// iOS's debug counters (`MELON_SCROLL_LOG`): nothing here.
enum PerfProbe {
    static func scroll(_ message: @autoclosure () -> String) {}
    static func body(_ name: StaticString) {}
    static func count(_ name: StaticString, _ n: Int = 1) {}
}

extension AgentImageLoader {
    /// Kotlin decodes pictures: here the bytes only have to look like one (PNG, JPEG, GIF, WebP, BMP, TIFF, HEIC).
    nonisolated static func decode(_ data: Data) -> TabImage? {
        let head = [UInt8](data.prefix(12))
        guard head.count >= 4 else { return nil }
        let signatures: [[UInt8]] = [[0x89, 0x50, 0x4E, 0x47], [0xFF, 0xD8, 0xFF], Array("GIF8".utf8), Array("RIFF".utf8), Array("BM".utf8),
                                     [0x49, 0x49, 0x2A, 0x00], [0x4D, 0x4D, 0x00, 0x2A]]
        if signatures.contains(where: { head.starts(with: $0) }) { return data }
        if head.count >= 12, Array(head[4..<8]) == Array("ftyp".utf8) { return data }
        return nil
    }
}
