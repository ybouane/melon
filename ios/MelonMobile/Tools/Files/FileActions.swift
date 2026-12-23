import PhotosUI
import SwiftUI
import UniformTypeIdentifiers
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
                    message = "Saved to your photo library."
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
        transfer = Transfer(title: "Downloading \(f.name)", done: 0, total: f.size)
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
                    transfer = Transfer(title: sources.count == 1 ? "Uploading \(src.lastPathComponent)" : "Uploading \(i + 1) of \(sources.count)",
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
    var errorDescription: String? { "This is a folder." }
}

/// Bytes moved so far, written from the transfer's threads and read by the UI.
nonisolated final class ByteRelay: @unchecked Sendable {
    private let lock = NSLock()
    private var v: Int64 = 0
    func set(_ n: Int64) { lock.withLock { v = n } }
    var value: Int64 { lock.withLock { v } }
}

extension View {
    /// The progress card, the Save to Files and Share sheets, and errors of `actions`.
    func fileActions(_ actions: FileActions) -> some View {
        modifier(FileActionsPresenter(actions: actions))
    }
}

private struct FileActionsPresenter: ViewModifier {
    @Bindable var actions: FileActions

    func body(content: Content) -> some View {
        content
            .overlay(alignment: .bottom) {
                if let t = actions.transfer {
                    TransferCard(transfer: t) { actions.cancel() }
                        .padding(.horizontal, 16)
                        .padding(.bottom, 12)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
            .animation(.spring(duration: 0.35), value: actions.transfer == nil)
            .sheet(item: $actions.exportURL) { item in
                DocumentExporter(url: item.url).ignoresSafeArea()
            }
            .sheet(item: $actions.shareURL) { item in
                ActivityView(items: [item.url]).presentationDetents([.medium, .large])
            }
            .alert("Files", isPresented: Binding(get: { actions.message != nil }, set: { if !$0 { actions.message = nil } })) {
                Button("OK", role: .cancel) {}
            } message: { Text(actions.message ?? "") }
    }
}

private struct TransferCard: View {
    let transfer: FileActions.Transfer
    let cancel: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 6) {
                Text(transfer.title).font(.subheadline.weight(.semibold)).lineLimit(1).truncationMode(.middle)
                ProgressView(value: transfer.total > 0 ? min(1, Double(transfer.done) / Double(transfer.total)) : 0)
                Text(transfer.total > 0
                     ? "\(bytes(transfer.done)) of \(bytes(transfer.total))"
                     : bytes(transfer.done))
                    .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
            }
            Button(action: cancel) {
                Image(systemName: "xmark").font(.subheadline.weight(.semibold)).frame(width: 36, height: 36)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Stop")
        }
        .padding(14)
        .glassEffect(.regular, in: .rect(cornerRadius: 22, style: .continuous))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("transfer-card")
    }

    private func bytes(_ n: Int64) -> String { ByteCountFormatter.string(fromByteCount: n, countStyle: .file) }
}

/// A photo or video picked in Photos, copied to a temporary file with its original name.
struct PickedMedia: Transferable {
    let url: URL

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .movie) { try PickedMedia(copying: $0.file) }
        FileRepresentation(importedContentType: .image) { try PickedMedia(copying: $0.file) }
    }

    init(copying file: URL) throws {
        let dir = FileManager.default.temporaryDirectory.appending(path: "Uploads/\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let dest = dir.appending(path: file.lastPathComponent)
        try FileManager.default.copyItem(at: file, to: dest)
        url = dest
    }
}
