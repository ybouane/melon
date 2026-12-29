#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif
import Foundation

/// A file in a Space, as `fs.stat` / `fs.tree` describe it.
public struct RemoteFile: Sendable, Hashable {
    public var spaceId: String
    public var path: String
    public var size: Int64
    public var mtime: Double?
    public init(spaceId: String, path: String, size: Int64, mtime: Double?) {
        self.spaceId = spaceId; self.path = path; self.size = size; self.mtime = mtime
    }
    public var name: String { (path as NSString).lastPathComponent }
}

public enum FileTransferError: Error, LocalizedError, Equatable, Sendable {
    /// The computer's Melon only reads whole files in one message, and this one is bigger than that allows.
    case tooLargeForServer(limit: Int64)
    /// The file's size changed while it was downloading.
    case changed
    case badData

    public var errorDescription: String? {
        switch self {
        case .tooLargeForServer(let limit):
            L("Files over {size} need a newer Melon on the computer to download.", ["size": ByteCountFormatter.string(fromByteCount: limit, countStyle: .file)])
        case .changed: L("The file changed while it was downloading. Try again.")
        case .badData: L("The file came back damaged. Try again.")
        }
    }
}

/// Binary-safe file download over the Core RPC.
///
/// With `fs.readRange` (newer Cores) the file comes in chunks, a few in flight at once, written at their offsets, with
/// progress and cancellation (cancel the Task). Older Cores only have `fs.readBase64`, which sends the whole file as one
/// message; the session refuses messages over 16 MB (and base64 grows data by a third), so those downloads stop at
/// `wholeFileLimit`.
public final class FileDownloader: Sendable {
    public static let wholeFileLimit: Int64 = 10 * 1024 * 1024
    public static let defaultChunkSize = 512 * 1024

    let session: RemoteSession
    let chunkSize: Int
    let parallel: Int

    public init(session: RemoteSession, chunkSize: Int = FileDownloader.defaultChunkSize, parallel: Int = 4) {
        self.session = session
        self.chunkSize = max(1, chunkSize)
        self.parallel = max(1, parallel)
    }

    /// Whether this environment answers `fs.readRange` (nil until the first try).
    public var supportsRanges: Bool? { RangeSupport.shared.get(session.environmentId) }

    /// The first `count` bytes, for sniffing. On an older Core this reads the whole file, so only when it is small.
    public func head(_ file: RemoteFile, count: Int = 4096) async throws -> Data {
        if RangeSupport.shared.get(session.environmentId) != false {
            do {
                let (data, _) = try await readRange(file, offset: 0, length: Int64(min(Int64(count), max(file.size, 1))))
                RangeSupport.shared.set(session.environmentId, true)
                return data
            } catch where Self.isMissingMethod(error) {
                RangeSupport.shared.set(session.environmentId, false)
            }
        }
        guard file.size <= Self.wholeFileLimit else { throw FileTransferError.tooLargeForServer(limit: Self.wholeFileLimit) }
        return try await readWhole(file).prefix(count)
    }

    /// `length` bytes from `offset` (fewer at the end of the file), for streaming a video while it plays. Throws
    /// `tooLargeForServer` on an older Core without `fs.readRange`.
    public func range(_ file: RemoteFile, offset: Int64, length: Int64) async throws -> Data {
        guard RangeSupport.shared.get(session.environmentId) != false else { throw FileTransferError.tooLargeForServer(limit: Self.wholeFileLimit) }
        do {
            let (data, _) = try await readRange(file, offset: offset, length: length)
            RangeSupport.shared.set(session.environmentId, true)
            return data
        } catch where Self.isMissingMethod(error) {
            RangeSupport.shared.set(session.environmentId, false)
            throw FileTransferError.tooLargeForServer(limit: Self.wholeFileLimit)
        }
    }

    /// Download the whole file to `destination` (replaced). `progress` gets the bytes received so far. It comes in
    /// through `part` (a temporary file beside it by default); `wrote` says which bytes of that file are there.
    public func download(_ file: RemoteFile, to destination: URL, progress: @escaping @Sendable (Int64) -> Void = { _ in },
                         part: URL? = nil, wrote: @escaping @Sendable (Range<Int64>) -> Void = { _ in }) async throws {
        let fm = FileManager.default
        try fm.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
        let tmp = part ?? destination.deletingLastPathComponent().appending(path: ".\(UUID().uuidString).part")
        guard fm.createFile(atPath: tmp.path, contents: nil) else { throw CocoaError(.fileWriteUnknown) }
        do {
            if file.size > 0 {
                if RangeSupport.shared.get(session.environmentId) != false {
                    do {
                        try await downloadRanges(file, to: tmp, wrote: wrote, progress: progress)
                        RangeSupport.shared.set(session.environmentId, true)
                    } catch where Self.isMissingMethod(error) {
                        RangeSupport.shared.set(session.environmentId, false)
                        try await downloadWhole(file, to: tmp, progress: progress)
                    }
                } else {
                    try await downloadWhole(file, to: tmp, progress: progress)
                }
            }
            try Task.checkCancellation()
            if fm.fileExists(atPath: destination.path) { try fm.removeItem(at: destination) }
            try fm.moveItem(at: tmp, to: destination)
        } catch {
            try? fm.removeItem(at: tmp)
            throw error
        }
    }

    private func downloadWhole(_ file: RemoteFile, to url: URL, progress: @Sendable (Int64) -> Void) async throws {
        guard file.size <= Self.wholeFileLimit else { throw FileTransferError.tooLargeForServer(limit: Self.wholeFileLimit) }
        let data = try await readWhole(file)
        try data.write(to: url)
        progress(Int64(data.count))
    }

    private func downloadRanges(_ file: RemoteFile, to url: URL, wrote: @Sendable (Range<Int64>) -> Void,
                                progress: @Sendable (Int64) -> Void) async throws {
        let handle = try FileHandle(forWritingTo: url)
        defer { try? handle.close() }
        let size = file.size
        let chunk = Int64(chunkSize)
        // The first chunk alone: it tells whether the method exists before more requests go out.
        var received: Int64 = 0
        var next: Int64 = 0
        var queue: [(offset: Int64, length: Int64)] = []
        func take() -> (Int64, Int64)? {
            if !queue.isEmpty { let q = queue.removeFirst(); return (q.offset, q.length) }
            guard next < size else { return nil }
            let r = (next, min(chunk, size - next))
            next += r.1
            return r
        }
        let first = take()!
        let (head, _) = try await readRange(file, offset: first.0, length: first.1)
        try write(handle, head, at: first.0)
        wrote(first.0..<first.0 + Int64(head.count))
        received += Int64(head.count)
        progress(received)
        if Int64(head.count) < first.1 {
            if head.isEmpty { throw FileTransferError.changed }
            queue.append((first.0 + Int64(head.count), first.1 - Int64(head.count)))
        }
        try await withThrowingTaskGroup(of: (Int64, Int64, Data).self) { group in
            var inFlight = 0
            while true {
                while inFlight < parallel, let (off, len) = take() {
                    group.addTask { [self] in
                        let (d, _) = try await readRange(file, offset: off, length: len)
                        return (off, len, d)
                    }
                    inFlight += 1
                }
                guard let (off, len, data) = try await group.next() else { break }
                inFlight -= 1
                try Task.checkCancellation()
                try write(handle, data, at: off)
                wrote(off..<off + Int64(data.count))
                received += Int64(data.count)
                progress(received)
                if Int64(data.count) < len {
                    // A short read: ask for the rest; nothing at all means the file shrank.
                    if data.isEmpty { throw FileTransferError.changed }
                    queue.append((off + Int64(data.count), len - Int64(data.count)))
                }
            }
        }
        guard received == size else { throw FileTransferError.changed }
    }

    private func write(_ handle: FileHandle, _ data: Data, at offset: Int64) throws {
        try handle.seek(toOffset: UInt64(offset))
        try handle.write(contentsOf: data)
    }

    /// `fs.readRange {spaceId, path, offset, length}` → `{dataBase64, size}` (size = the whole file's size now).
    func readRange(_ file: RemoteFile, offset: Int64, length: Int64) async throws -> (Data, Int64?) {
        let r = try await session.call("fs.readRange", [
            "spaceId": .string(file.spaceId), "path": .string(file.path),
            "offset": .number(Double(offset)), "length": .number(Double(length)),
        ])
        guard let b64 = r["dataBase64"]?.string, let data = Data(base64Encoded: b64) else { throw FileTransferError.badData }
        let total = r["size"]?.number.map { Int64($0) }
        if let total, total != file.size { throw FileTransferError.changed }
        if data.count > length { throw FileTransferError.badData }
        return (data, total)
    }

    func readWhole(_ file: RemoteFile) async throws -> Data {
        let r = try await session.call("fs.readBase64", ["spaceId": .string(file.spaceId), "path": .string(file.path)])
        guard let b64 = r["dataBase64"]?.string, let data = Data(base64Encoded: b64) else { throw FileTransferError.badData }
        return data
    }

    /// The Core has no handler for the method (an older Melon): `not_found` "no handler for method: …".
    public static func isMissingMethod(_ error: Error) -> Bool {
        guard case MelonKitError.server(let code, let message) = error else { return false }
        return message.hasPrefix("no handler for method") || (code == "not_found" && message.contains("fs.readRange"))
    }
}

/// Downloads under way, by `FileCache` key, so a preview, Save and Share of one file fetch it once: asking for a file
/// that is already coming joins it, with its progress. It stops when nobody is waiting for it any more.
public final class SharedDownloads: @unchecked Sendable {
    public static let shared = SharedDownloads()

    private struct Waiter {
        let continuation: CheckedContinuation<Void, Error>
        let progress: @Sendable (Int64) -> Void
    }

    /// (Its changing parts are only touched with `lock` held.)
    private final class Job: @unchecked Sendable {
        let part: URL
        var task: Task<Void, Never>?
        var waiters: [UUID: Waiter] = [:]
        var received: Int64 = 0
        /// The bytes of `part` that have arrived.
        var written = IndexSet()
        init(part: URL) { self.part = part }
    }

    private let lock = NSLock()
    private var jobs: [String: Job] = [:]

    public init() {}

    public func isActive(_ key: String) -> Bool { lock.withLock { jobs[key] != nil } }

    /// Bytes already received by a download under way (for a player streaming the same file); nil when not all there.
    public func read(key: String, offset: Int64, length: Int64) -> Data? {
        guard offset >= 0, length > 0 else { return nil }
        let part: URL? = lock.withLock {
            guard let j = jobs[key], j.written.contains(integersIn: Int(offset)..<Int(offset + length)) else { return nil }
            return j.part
        }
        guard let part, let h = try? FileHandle(forReadingFrom: part) else { return nil }
        defer { try? h.close() }
        guard (try? h.seek(toOffset: UInt64(offset))) != nil, let d = try? h.read(upToCount: Int(length)),
              d.count == Int(length) else { return nil }
        return d
    }

    /// Download `file` to `destination`, or wait for the download of `key` that is already doing so.
    public func download(_ file: RemoteFile, key: String, to destination: URL, using downloader: FileDownloader,
                         progress: @escaping @Sendable (Int64) -> Void = { _ in }) async throws {
        let id = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                lock.lock()
                if Task.isCancelled {
                    lock.unlock()
                    continuation.resume(throwing: CancellationError())
                    return
                }
                let job: Job
                if let running = jobs[key] {
                    job = running
                } else {
                    job = Job(part: destination.deletingLastPathComponent().appending(path: ".\(UUID().uuidString).part"))
                    jobs[key] = job
                    job.task = Task {
                        let result: Result<Void, Error>
                        do {
                            try await downloader.download(file, to: destination, progress: { self.report($0, of: job) },
                                                          part: job.part, wrote: { self.wrote($0, to: job) })
                            result = .success(())
                        } catch {
                            result = .failure(error)
                        }
                        self.finish(job, key: key, result)
                    }
                }
                job.waiters[id] = Waiter(continuation: continuation, progress: progress)
                let received = job.received
                lock.unlock()
                progress(received)
            }
        } onCancel: {
            leave(key: key, id: id)
        }
    }

    private func wrote(_ range: Range<Int64>, to job: Job) {
        guard !range.isEmpty else { return }
        lock.withLock { job.written.insert(integersIn: Int(range.lowerBound)..<Int(range.upperBound)) }
    }

    private func report(_ received: Int64, of job: Job) {
        let listeners = lock.withLock {
            job.received = received
            return job.waiters.values.map(\.progress)
        }
        listeners.forEach { $0(received) }
    }

    private func finish(_ job: Job, key: String, _ result: Result<Void, Error>) {
        let waiters = lock.withLock {
            if jobs[key] === job { jobs[key] = nil }
            let w = Array(job.waiters.values)
            job.waiters.removeAll()
            return w
        }
        waiters.forEach { $0.continuation.resume(with: result) }
    }

    private func leave(key: String, id: UUID) {
        let (waiter, stop): (Waiter?, Task<Void, Never>?) = lock.withLock {
            guard let job = jobs[key], let w = job.waiters.removeValue(forKey: id) else { return (nil, nil) }
            guard job.waiters.isEmpty else { return (w, nil) }
            jobs[key] = nil
            return (w, job.task)
        }
        stop?.cancel()
        waiter?.continuation.resume(throwing: CancellationError())
    }
}

/// Which environments answer `fs.readRange`, remembered for the app's lifetime.
final class RangeSupport: @unchecked Sendable {
    static let shared = RangeSupport()
    private let lock = NSLock()
    private var known: [String: Bool] = [:]
    func get(_ env: String) -> Bool? { lock.withLock { known[env] } }
    func set(_ env: String, _ v: Bool) { lock.withLock { known[env] = v } }
    func reset() { lock.withLock { known.removeAll() } }
}

/// Downloaded files on the phone for previews: `<directory>/<key>/<file name>` (the real name, so QuickLook and
/// AVFoundation see the extension). The key covers the environment, Space, path, size and mtime, so a changed file is
/// fetched again. Old entries go by age, then least-recently-used until the cache fits its size.
public struct FileCache: Sendable {
    public let directory: URL
    public let maxBytes: Int64
    public let maxAge: TimeInterval

    public init(directory: URL, maxBytes: Int64 = 512 * 1024 * 1024, maxAge: TimeInterval = 7 * 24 * 3600) {
        self.directory = directory
        self.maxBytes = maxBytes
        self.maxAge = maxAge
    }

    public static func key(environmentId: String, file: RemoteFile) -> String {
        let raw = "\(environmentId)\u{1}\(file.spaceId)\u{1}\(file.path)\u{1}\(file.size)\u{1}\(file.mtime.map { String(Int64($0)) } ?? "-")"
        return SHA256.hash(data: Data(raw.utf8)).prefix(16).map { String(format: "%02x", $0) }.joined()
    }

    public func url(key: String, name: String) -> URL {
        let safe = name.isEmpty || name == "." || name == ".." ? "file" : name.replacingOccurrences(of: "/", with: "_")
        return directory.appending(path: key, directoryHint: .isDirectory).appending(path: safe)
    }

    /// The cached copy, marked as just used; nil when absent.
    public func lookup(key: String, name: String, now: Date = .now) -> URL? {
        let u = url(key: key, name: name)
        guard FileManager.default.fileExists(atPath: u.path) else { return nil }
        try? FileManager.default.setAttributes([.modificationDate: now], ofItemAtPath: u.deletingLastPathComponent().path)
        return u
    }

    /// Where to download a file before it is cached (the cache folder itself; `download` writes a temp file first).
    public func prepare(key: String, name: String) throws -> URL {
        let u = url(key: key, name: name)
        try FileManager.default.createDirectory(at: u.deletingLastPathComponent(), withIntermediateDirectories: true)
        return u
    }

    public struct Entry: Sendable { public var key: String; public var bytes: Int64; public var used: Date }

    public func entries() -> [Entry] {
        let fm = FileManager.default
        guard let keys = try? fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.contentModificationDateKey]) else { return [] }
        return keys.compactMap { folder in
            guard (try? folder.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true else { return nil }
            let used = (try? fm.attributesOfItem(atPath: folder.path)[.modificationDate] as? Date) ?? .distantPast
            let files = (try? fm.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.fileSizeKey])) ?? []
            let bytes = files.reduce(Int64(0)) { $0 + Int64((try? $1.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0) }
            return Entry(key: folder.lastPathComponent, bytes: bytes, used: used)
        }
    }

    public var totalBytes: Int64 { entries().reduce(0) { $0 + $1.bytes } }

    /// Drop entries older than `maxAge`, then the least recently used until the cache fits `maxBytes` (`keep` stays).
    public func prune(now: Date = .now, keep: String? = nil) {
        let fm = FileManager.default
        var live: [Entry] = []
        for e in entries() {
            if e.key != keep, now.timeIntervalSince(e.used) > maxAge {
                try? fm.removeItem(at: directory.appending(path: e.key))
            } else {
                live.append(e)
            }
        }
        var total = live.reduce(0) { $0 + $1.bytes }
        for e in live.sorted(by: { $0.used < $1.used }) where total > maxBytes && e.key != keep && !SharedDownloads.shared.isActive(e.key) {
            try? fm.removeItem(at: directory.appending(path: e.key))
            total -= e.bytes
        }
    }

    public func clear() { try? FileManager.default.removeItem(at: directory) }
}
