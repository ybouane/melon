#if canImport(Network)
import Foundation
import Testing
@testable import MelonKit

struct MediaServerTests {
    @Test func rangesAsPlayersAskThem() {
        #expect(MediaServer.bytes(nil, size: 10) == 0..<10)
        #expect(MediaServer.bytes("bytes=0-1", size: 10) == 0..<2)
        #expect(MediaServer.bytes("bytes=4-", size: 10) == 4..<10)
        #expect(MediaServer.bytes("bytes=4-99", size: 10) == 4..<10)
        #expect(MediaServer.bytes("bytes=-3", size: 10) == 7..<10)
        #expect(MediaServer.bytes("bytes=10-", size: 10) == nil)
        #expect(MediaServer.bytes("bytes=5-4", size: 10) == nil)
        #expect(MediaServer.bytes("bytes=0-1,3-4", size: 10) == nil)
    }

    @Test func servesOnlyItsOwnAddressInPieces() async throws {
        let file = Data((0..<900_000).map { UInt8(truncatingIfNeeded: $0 &* 31) })
        let server = try MediaServer(name: "clip.mp4", size: Int64(file.count), contentType: "video/mp4", loopbackOnly: true) { offset, length in
            // Shorter than asked, as at the end of a piece.
            file.subdata(in: Int(offset)..<min(file.count, Int(offset) + min(length, 100_000)))
        }
        defer { server.stop() }
        let url = try await server.start(host: "127.0.0.1")

        let (all, whole) = try await URLSession.shared.data(from: url)
        #expect(all == file)
        #expect((whole as? HTTPURLResponse)?.statusCode == 200)

        var request = URLRequest(url: url)
        request.setValue("bytes=500000-500009", forHTTPHeaderField: "Range")
        let (part, partial) = try await URLSession.shared.data(for: request)
        #expect(part == file.subdata(in: 500_000..<500_010))
        #expect((partial as? HTTPURLResponse)?.statusCode == 206)
        #expect((partial as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Range") == "bytes 500000-500009/900000")

        let (_, other) = try await URLSession.shared.data(from: url.deletingLastPathComponent().appendingPathComponent("other.mp4"))
        #expect((other as? HTTPURLResponse)?.statusCode == 404)
    }
}
#endif
