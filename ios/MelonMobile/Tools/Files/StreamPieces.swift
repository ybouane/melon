import Foundation
import MelonKit

/// The bytes of a file a player streams: read from the computer with `fs.readRange` in 512 KB pieces, kept for a while,
/// as players ask for the same bytes more than once.
nonisolated final class StreamPieces: Sendable {
    static let pieceSize: Int64 = 512 * 1024

    let file: RemoteFile
    private let downloader: FileDownloader
    private let key: String
    private let cache = PieceCache(maxPieces: 48)

    init(file: RemoteFile, session: RemoteSession) {
        self.file = file
        downloader = FileDownloader(session: session)
        key = FileCache.key(environmentId: session.environmentId, file: file)
    }

    func piece(_ index: Int64) async throws -> Data {
        try await cache.get(index) { [downloader, file, key] in
            let offset = index * Self.pieceSize
            let length = min(Self.pieceSize, file.size - offset)
            // Bytes a Save or Share of this file already brought (or is bringing) aren't asked for twice.
            if let there = SharedDownloads.shared.read(key: key, offset: offset, length: length) { return there }
            if let copy = FileCaches.previews.lookup(key: key, name: file.name), let h = try? FileHandle(forReadingFrom: copy) {
                defer { try? h.close() }
                try h.seek(toOffset: UInt64(offset))
                if let d = try h.read(upToCount: Int(length)), d.count == Int(length) { return d }
            }
            return try await downloader.range(file, offset: offset, length: length)
        }
    }

    /// Up to `length` bytes from `offset`, as far as the end of the piece they start in.
    func bytes(_ offset: Int64, _ length: Int) async throws -> Data {
        let index = offset / Self.pieceSize
        let piece = try await piece(index)
        let from = Int(offset - index * Self.pieceSize)
        guard from < piece.count else { throw FileTransferError.changed }
        return piece.subdata(in: from..<min(piece.count, from + length))
    }
}

/// Recently read pieces, and the reads in flight so two requests for one piece share it.
private actor PieceCache {
    let maxPieces: Int
    private var done: [Int64: Data] = [:]
    private var order: [Int64] = []
    private var pending: [Int64: Task<Data, Error>] = [:]

    init(maxPieces: Int) { self.maxPieces = maxPieces }

    func get(_ index: Int64, read: @escaping @Sendable () async throws -> Data) async throws -> Data {
        if let d = done[index] {
            order.removeAll { $0 == index }
            order.append(index)
            return d
        }
        if let t = pending[index] { return try await t.value }
        let t = Task { try await read() }
        pending[index] = t
        defer { pending[index] = nil }
        let d = try await t.value
        done[index] = d
        order.append(index)
        while order.count > maxPieces { done[order.removeFirst()] = nil }
        return d
    }
}
