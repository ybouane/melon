import Foundation
import Observation
import MelonKit

/// Copies of Space files on the phone (previews, and files being saved or shared), pruned by age and size.
enum FileCaches {
    nonisolated static let previews = FileCache(directory: FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        .appending(path: "FilePreviews", directoryHint: .isDirectory))

    static func key(_ ctx: ToolContext, _ f: RemoteFile) -> String { FileCache.key(environmentId: ctx.session.environmentId, file: f) }
}

/// Saving, sharing and uploading Space files from the phone, with one progress card while bytes move: Save to Files
/// (the phone's "download"), Save to Photos, Share, and uploads from Files or Photos into a folder.
@Observable @MainActor
final class FileActions {
    enum Action { case saveToFiles, share, saveToPhotos }

    struct Transfer: Equatable {
        var title: String
        var done: Int64
        var total: Int64
    }

    private(set) var transfer: Transfer?
    var exportURL: IdentifiedURL?
    var shareURL: IdentifiedURL?
    var message: String?
    /// Bumped after an upload or another change, for the folder to list itself again.
    private(set) var changed = 0

    @ObservationIgnored private var task: Task<Void, Never>?

    /// Save, share or add to Photos a file of the Space: from the phone's copy when there is one, else downloaded first.
    func perform(_ action: Action, path: String, ctx: ToolContext, local: URL? = nil) {
        guard transfer == nil else { return }
        task = Task {
            do {
                let url: URL
                if let local { url = local } else { url = try await localCopy(path: path, ctx: ctx) }
                switch action {
                case .saveToFiles: exportURL = IdentifiedURL(url: url)
                case .share: shareURL = IdentifiedURL(url: url)
                case .saveToPhotos:
                    try await PhotoSaver.save(url, isVideo: FileTypes.kind(forPath: path) == .video)
                    Haptics.success()
                    message = L("Saved to your photo library.")
                }
            } catch is CancellationError {
            } catch {
                if !Task.isCancelled { message = error.localizedDescription }
            }
            transfer = nil
        }
    }

    /// The file on the phone: the preview's copy, or downloaded into the cache with progress.
    func localCopy(path: String, ctx: ToolContext) async throws -> URL {
        let stat = try await ctx.session.fsStat(spaceId: ctx.spaceId, path: path)
        guard stat["exists"]?.bool != false else { throw CocoaError(.fileNoSuchFile) }
        guard stat["kind"]?.string != "dir" else { throw FileActionError.folder }
        let f = RemoteFile(spaceId: ctx.spaceId, path: path, size: Int64(stat["size"]?.number ?? 0), mtime: stat["mtime"]?.number)
        let key = FileCaches.key(ctx, f)
        if let cached = FileCaches.previews.lookup(key: key, name: f.name) { return cached }
        let dest = try FileCaches.previews.prepare(key: key, name: f.name)
        transfer = Transfer(title: L("Downloading {name}", ["name": f.name]), done: 0, total: f.size)
        let relay = ByteRelay()
        let watcher = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                if self?.transfer != nil { self?.transfer?.done = relay.value }
                try? await Task.sleep(for: .milliseconds(150))
            }
        }
        defer { watcher.cancel() }
        // The preview may be fetching this very file: then this waits for it.
        try await SharedDownloads.shared.download(f, key: key, to: dest, using: FileDownloader(session: ctx.session)) { relay.set($0) }
        Task.detached(priority: .background) { FileCaches.previews.prune(keep: key) }
        return dest
    }

    /// Upload files from the phone into `dir`, each under a free name there.
    func upload(_ sources: [URL], into dir: String, taken: Set<String>, ctx: ToolContext, scoped: Bool = false, cleanup: Bool = false) {
        guard transfer == nil, !sources.isEmpty else { return }
        task = Task {
            var names = taken
            let sizes = sources.map { Int64((try? $0.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0) }
            let total = sizes.reduce(0, +)
            var before: Int64 = 0
            let relay = ByteRelay()
            let watcher = Task { @MainActor [weak self] in
                while !Task.isCancelled {
                    if self?.transfer != nil { self?.transfer?.done = before + relay.value }
                    try? await Task.sleep(for: .milliseconds(150))
                }
            }
            defer {
                watcher.cancel()
                if cleanup { sources.forEach { try? FileManager.default.removeItem(at: $0.deletingLastPathComponent()) } }
            }
            do {
                for (i, src) in sources.enumerated() {
                    let open = scoped && src.startAccessingSecurityScopedResource()
                    defer { if open { src.stopAccessingSecurityScopedResource() } }
                    let target = FileUploader.freeName(src.lastPathComponent, in: dir, taken: names)
                    names.insert((target as NSString).lastPathComponent)
                    transfer = Transfer(title: sources.count == 1 ? L("Uploading {lastPathComponent}", ["lastPathComponent": src.lastPathComponent]) : L("Uploading {value} of {count}", ["value": i + 1, "count": sources.count]),
                                        done: before, total: total)
                    relay.set(0)
                    try await FileUploader(session: ctx.session).upload(src, spaceId: ctx.spaceId, to: target, overwrite: false) { relay.set($0) }
                    before += sizes[i]
                }
                Haptics.success()
            } catch is CancellationError {
            } catch {
                if !Task.isCancelled { message = error.localizedDescription }
            }
            transfer = nil
            changed += 1
        }
    }

    func cancel() {
        task?.cancel()
        task = nil
        transfer = nil
    }

    func didChange() { changed += 1 }
}

enum FileActionError: LocalizedError {
    case folder
    var errorDescription: String? { L("This is a folder.") }
}

/// Bytes moved so far, written from the transfer's threads and read by the UI.
nonisolated final class ByteRelay: @unchecked Sendable {
    private let lock = NSLock()
    private var v: Int64 = 0
    func set(_ n: Int64) { lock.withLock { v = n } }
    var value: Int64 { lock.withLock { v } }
}

struct IdentifiedURL: Identifiable { var url: URL; var id: String { url.absoluteString } }
