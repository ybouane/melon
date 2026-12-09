import AVFoundation
import UniformTypeIdentifiers
import MelonKit

/// A video or audio file of a Space, played while it comes in: AVPlayer asks for byte ranges, and they are read from
/// the computer with `fs.readRange` in 512 KB pieces (kept for a while, as players ask for the same bytes more than
/// once). Nothing is downloaded first, so a long video starts at once and seeking anywhere only fetches what's there.
nonisolated final class RemoteMediaStream: NSObject, AVAssetResourceLoaderDelegate, @unchecked Sendable {
    static let scheme = "melon-stream"
    static let pieceSize: Int64 = 512 * 1024

    let file: RemoteFile
    let asset: AVURLAsset
    private let downloader: FileDownloader
    private let queue = DispatchQueue(label: "melon.media-stream")
    private let pieces: PieceCache
    /// The loading requests being answered, by object, so a cancel stops its reads.
    private var tasks: [ObjectIdentifier: Task<Void, Never>] = [:]

    init(file: RemoteFile, session: RemoteSession) {
        self.file = file
        downloader = FileDownloader(session: session)
        pieces = PieceCache(maxPieces: 48)
        // A scheme of our own makes AVFoundation ask this delegate for the bytes; the file name keeps its extension.
        var c = URLComponents()
        c.scheme = Self.scheme
        c.host = "file"
        c.path = "/" + file.name
        asset = AVURLAsset(url: c.url ?? URL(string: "\(Self.scheme)://file/media")!)
        super.init()
        asset.resourceLoader.setDelegate(self, queue: queue)
    }

    func cancelAll() {
        queue.async { [self] in
            tasks.values.forEach { $0.cancel() }
            tasks.removeAll()
        }
    }

    // MARK: AVAssetResourceLoaderDelegate

    func resourceLoader(_ resourceLoader: AVAssetResourceLoader, shouldWaitForLoadingOfRequestedResource loadingRequest: AVAssetResourceLoadingRequest) -> Bool {
        if let info = loadingRequest.contentInformationRequest {
            let ext = (file.name as NSString).pathExtension
            info.contentType = (UTType(filenameExtension: ext) ?? .movie).identifier
            info.contentLength = file.size
            info.isByteRangeAccessSupported = true
        }
        guard let data = loadingRequest.dataRequest else {
            loadingRequest.finishLoading()
            return true
        }
        let start = data.requestedOffset
        let end = data.requestsAllDataToEndOfResource ? file.size : min(file.size, start + Int64(data.requestedLength))
        let key = ObjectIdentifier(loadingRequest)
        let request = UncheckedRequest(loadingRequest)
        let task = Task { [self] in
            do {
                var offset = start
                while offset < end {
                    try Task.checkCancellation()
                    let index = offset / Self.pieceSize
                    let piece = try await piece(index)
                    let from = Int(offset - index * Self.pieceSize)
                    guard from < piece.count else { throw FileTransferError.changed }
                    let upto = Int(min(Int64(piece.count), end - index * Self.pieceSize))
                    request.value.dataRequest?.respond(with: piece.subdata(in: from..<upto))
                    offset = index * Self.pieceSize + Int64(upto)
                    // Read the next piece ahead while this one plays.
                    if offset < file.size {
                        let next = offset / Self.pieceSize
                        Task { _ = try? await self.piece(next) }
                    }
                }
                request.value.finishLoading()
            } catch is CancellationError {
            } catch {
                request.value.finishLoading(with: error)
            }
            queue.async { [self] in tasks[key] = nil }
        }
        tasks[key] = task
        return true
    }

    func resourceLoader(_ resourceLoader: AVAssetResourceLoader, didCancel loadingRequest: AVAssetResourceLoadingRequest) {
        tasks.removeValue(forKey: ObjectIdentifier(loadingRequest))?.cancel()
    }

    private func piece(_ index: Int64) async throws -> Data {
        try await pieces.get(index) { [downloader, file] in
            let offset = index * Self.pieceSize
            return try await downloader.range(file, offset: offset, length: min(Self.pieceSize, file.size - offset))
        }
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

/// AVAssetResourceLoadingRequest isn't Sendable; it is answered from the read task and AVFoundation allows that.
private nonisolated struct UncheckedRequest: @unchecked Sendable {
    let value: AVAssetResourceLoadingRequest
    init(_ value: AVAssetResourceLoadingRequest) { self.value = value }
}
