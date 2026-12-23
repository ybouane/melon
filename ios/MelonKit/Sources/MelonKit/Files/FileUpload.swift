import Foundation

/// Sends a file from the phone into a Space's folder over the Core RPC.
///
/// `fs.uploadChunk` takes the file in pieces at their offsets (a `.melon-part` file the last piece moves into place, so
/// a stopped upload leaves what was there untouched), which gives progress and cancellation. Older Cores only have
/// `fs.upload`, the whole file in one message, so those stop at `FileDownloader.wholeFileLimit`.
public final class FileUploader: Sendable {
    public static let defaultChunkSize = 512 * 1024

    let session: RemoteSession
    let chunkSize: Int

    public init(session: RemoteSession, chunkSize: Int = FileUploader.defaultChunkSize) {
        self.session = session
        self.chunkSize = max(1, chunkSize)
    }

    /// Upload `source` to `path` in the Space (replaced if it exists). `progress` gets the bytes sent so far.
    /// With `overwrite: false` the server refuses a name that's taken after all (one made since the folder was listed).
    public func upload(_ source: URL, spaceId: String, to path: String, overwrite: Bool = true, progress: @escaping @Sendable (Int64) -> Void = { _ in }) async throws {
        let handle = try FileHandle(forReadingFrom: source)
        defer { try? handle.close() }
        let size = Int64((try? FileManager.default.attributesOfItem(atPath: source.path)[.size] as? NSNumber)?.int64Value ?? 0)
        var offset: Int64 = 0
        repeat {
            try Task.checkCancellation()
            let piece = try handle.read(upToCount: chunkSize) ?? Data()
            let final = offset + Int64(piece.count) >= size
            do {
                _ = try await session.call("fs.uploadChunk", [
                    "spaceId": .string(spaceId), "path": .string(path), "dataBase64": .string(piece.base64EncodedString()),
                    "offset": .number(Double(offset)), "final": .bool(final), "overwrite": .bool(overwrite),
                ])
            } catch where offset == 0 && FileDownloader.isMissingMethod(error) {
                try await uploadWhole(source, size: size, spaceId: spaceId, path: path, overwrite: overwrite)
                progress(size)
                return
            }
            offset += Int64(piece.count)
            progress(offset)
            if piece.isEmpty || final { break }
        } while true
    }

    private func uploadWhole(_ source: URL, size: Int64, spaceId: String, path: String, overwrite: Bool) async throws {
        guard size <= FileDownloader.wholeFileLimit else { throw FileTransferError.tooLargeForServer(limit: FileDownloader.wholeFileLimit) }
        let data = try Data(contentsOf: source)
        _ = try await session.call("fs.upload", ["spaceId": .string(spaceId), "path": .string(path), "dataBase64": .string(data.base64EncodedString()), "overwrite": .bool(overwrite)])
    }

    /// `name` in `dir`, numbered (`photo 2.jpg`) when `taken` already has it, as Finder names a copy.
    public static func freeName(_ name: String, in dir: String, taken: Set<String>) -> String {
        let join = { (n: String) in dir.isEmpty || dir == "." ? n : "\(dir)/\(n)" }
        let lower = Set(taken.map { $0.lowercased() })
        guard lower.contains(name.lowercased()) else { return join(name) }
        let base = (name as NSString).deletingPathExtension, ext = (name as NSString).pathExtension
        var n = 2
        while true {
            let candidate = ext.isEmpty ? "\(base) \(n)" : "\(base) \(n).\(ext)"
            if !lower.contains(candidate.lowercased()) { return join(candidate) }
            n += 1
        }
    }
}

/// Files to offer for one that isn't there (a stale link, a moved file), from a `search.files` result: the same name
/// elsewhere first, then the same name with another extension. The desktop's "Did you mean" rule.
public enum FileSuggestions {
    public static func sameName(missing: String, found: [String], max: Int = 8) -> [String] {
        let name = (missing as NSString).lastPathComponent.lowercased()
        let stem = name.contains(".") ? String(name[..<name.lastIndex(of: ".")!]) : name
        let norm = { (p: String) in p.hasPrefix("./") ? String(p.dropFirst(2)) : p }
        let me = norm(missing)
        var exact: [String] = [], near: [String] = []
        for p in found where norm(p) != me {
            let b = (p as NSString).lastPathComponent.lowercased()
            if b == name { exact.append(p) } else if !stem.isEmpty, b.hasPrefix(stem + ".") || b == stem { near.append(p) }
        }
        return Array((exact + near).prefix(max))
    }

    /// The word to search for: the name without its extension.
    public static func query(for missing: String) -> String {
        let name = (missing as NSString).lastPathComponent
        let stem = (name as NSString).deletingPathExtension
        return stem.isEmpty ? name : stem
    }
}
