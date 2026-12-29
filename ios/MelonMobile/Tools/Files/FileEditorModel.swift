import Foundation
import Observation
import MelonKit

/// What only the platform can do with a file on the device (play it, decode it).
@MainActor
protocol FilePresenter: AnyObject {
    /// Play a video or audio file while it comes in from the computer. False when it can't be played that way.
    func startStreaming(_ file: RemoteFile, session: RemoteSession) async -> Bool
    /// Get a downloaded copy ready to show. `preview` false: nothing here can show it (the kind may change).
    func prepare(_ url: URL, kind: FilePreviewKind) async -> (preview: Bool, kind: FilePreviewKind)
}

/// One open file of a Space: finding out what it is, copying it over, reading and saving text, without the views
/// (Android runs the same model).
@Observable @MainActor
final class FileEditorModel {
    enum Phase: Equatable {
        case loading
        case text
        /// A big file: ask before copying it to the phone to show it.
        case confirm
        case downloading(Int64)
        case preview(URL)
        /// Video or audio playing from the computer.
        case streaming
        /// Downloaded, but nothing on the phone can show it.
        case noPreview(URL)
        /// Not there: `suggestions` are files of the same name elsewhere.
        case missing
        case failed(String)
    }

    /// What the Save or Share menu works from, when the file isn't text: the phone's copy, or nothing yet.
    struct SaveSource { var local: URL? }

    /// Text and code open in the editor up to this size; bigger text is previewed read-only.
    nonisolated static let maxTextBytes: Int64 = 3_000_000
    /// Downloads above this size wait for a tap.
    nonisolated static let askAboveBytes: Int64 = 25 * 1024 * 1024

    let ctx: ToolContext
    let path: String
    /// Other places the file may be (a link's path taken from the Space's folder instead of the agent's): the first
    /// that exists opens when `path` doesn't.
    let fallbacks: [String]
    @ObservationIgnored weak var presenter: (any FilePresenter)?

    private(set) var phase: Phase = .loading
    private(set) var kind: FilePreviewKind = .binary
    private(set) var file: RemoteFile?
    private(set) var content = ""
    /// Not UTF-8 text: shown, never edited (saving would replace the bytes that couldn't be read).
    private(set) var lossy = false
    /// A new value replaces what the editor shows (a load, a revert).
    private(set) var contentID = 0
    private(set) var saving = false
    /// The file changed on the computer since it was opened: the view asks what to do.
    var conflict = false
    var message: String?
    let actions = FileActions()
    private(set) var suggestions: [String]?
    /// The file shown: `path`, or the fallback that exists.
    private(set) var openPath: String?
    @ObservationIgnored private var downloadTask: Task<Void, Never>?

    init(ctx: ToolContext, path: String, fallbacks: [String] = []) {
        self.ctx = ctx
        self.path = path
        self.fallbacks = fallbacks
    }

    private static var cache: FileCache { FileCaches.previews }

    var shownPath: String { openPath ?? path }
    var name: String { (shownPath as NSString).lastPathComponent }
    var language: SyntaxLanguage { if case .text(let l) = kind { l } else { .plain } }
    var isMarkdown: Bool { language == .markdown }
    var isHTML: Bool { ["html", "htm"].contains((shownPath as NSString).pathExtension.lowercased()) }

    var saveSource: SaveSource? {
        switch phase {
        case .preview(let url), .noPreview(let url): SaveSource(local: url)
        case .streaming, .confirm: SaveSource(local: nil)
        default: nil
        }
    }

    /// Whether the save menu offers "Show as Text".
    var canShowAsText: Bool { (kind == .svg || kind == .binary || kind == .document) && (file?.size ?? 0) <= Self.maxTextBytes }

    // MARK: Loading

    func load() async {
        phase = .loading
        do {
            var path = self.path
            var stat = try await ctx.session.fsStat(spaceId: ctx.spaceId, path: path)
            if stat["exists"]?.bool == false {
                // A link's other reading (from the Space's folder, not the agent's), when that one is there.
                for alt in fallbacks where alt != path {
                    let s = try? await ctx.session.fsStat(spaceId: ctx.spaceId, path: alt)
                    if let s, s["exists"]?.bool != false { path = alt; stat = s; break }
                }
            }
            openPath = path
            if stat["exists"]?.bool == false {
                phase = .missing
                await suggest()
                return
            }
            if stat["kind"]?.string == "dir" { phase = .failed(L("This is a folder.")); return }
            let f = RemoteFile(spaceId: ctx.spaceId, path: path, size: Int64(stat["size"]?.number ?? 0), mtime: stat["mtime"]?.number)
            file = f
            if let named = FileTypes.kind(forPath: path) {
                kind = named
            } else {
                // The name says nothing: look at the first bytes.
                do {
                    let head = try await FileDownloader(session: ctx.session).head(f)
                    kind = FileTypes.sniff(head, path: path)
                } catch FileTransferError.tooLargeForServer {
                    kind = .binary
                }
            }
            if case .text = kind, f.size <= Self.maxTextBytes {
                await loadText()
                return
            }
            if let cached = Self.cache.lookup(key: cacheKey(f), name: name) {
                await show(cached)
                return
            }
            // Video and audio play while they come in; only what the device can't play is copied over first.
            if kind == .video || kind == .audio, await presenter?.startStreaming(f, session: ctx.session) == true {
                phase = .streaming
                return
            }
            if f.size > Self.askAboveBytes { phase = .confirm } else { startDownload() }
        } catch {
            phase = .failed(error.localizedDescription)
        }
    }

    /// Files of this name elsewhere in the Space, as the desktop offers them.
    private func suggest() async {
        suggestions = nil
        let found = (try? await ctx.session.call("search.files", [
            "spaceId": .string(ctx.spaceId), "query": .string(FileSuggestions.query(for: shownPath)), "limit": 300,
        ]))?.array?.compactMap(\.string) ?? []
        suggestions = FileSuggestions.sameName(missing: shownPath, found: found)
    }

    /// Open a binary-looking or vector file in the editor after all.
    func showAsText() async {
        kind = .text(kind == .svg ? .xml : SyntaxLanguage.detect(path: shownPath, firstLine: nil))
        await loadText()
    }

    private func loadText() async {
        phase = .loading
        do {
            let (text, notUTF8) = try await ctx.session.fsRead(spaceId: ctx.spaceId, path: shownPath)
            lossy = notUTF8
            content = text
            contentID += 1
            phase = .text
        } catch {
            phase = .failed(error.localizedDescription)
        }
    }

    private func cacheKey(_ f: RemoteFile) -> String { FileCache.key(environmentId: ctx.session.environmentId, file: f) }

    func startDownload() {
        guard let f = file else { return }
        downloadTask?.cancel()
        phase = .downloading(0)
        let key = cacheKey(f)
        let cache = Self.cache
        let session = ctx.session
        let fileName = name
        downloadTask = Task {
            do {
                let dest = try cache.prepare(key: key, name: fileName)
                let progress = ByteRelay()
                let watcher = Task { @MainActor in
                    while !Task.isCancelled {
                        if case .downloading = phase { phase = .downloading(progress.value) }
                        try? await Task.sleep(for: .milliseconds(150))
                    }
                }
                defer { watcher.cancel() }
                try await SharedDownloads.shared.download(f, key: key, to: dest, using: FileDownloader(session: session)) { progress.set($0) }
                Task.detached(priority: .background) { cache.prune(keep: key) }
                await show(dest)
            } catch is CancellationError {
            } catch {
                if Task.isCancelled { return }
                phase = .failed(error.localizedDescription)
            }
        }
    }

    func cancelDownload() {
        stopDownload()
        phase = .confirm
    }

    /// The file is left.
    func stopDownload() {
        downloadTask?.cancel()
        downloadTask = nil
    }

    /// The player couldn't play the stream after all: copy the file over and show it as a document.
    func streamFailed() {
        guard phase == .streaming, let file else { return }
        kind = .document
        if file.size > Self.askAboveBytes { phase = .confirm } else { startDownload() }
    }

    private func show(_ url: URL) async {
        let ready = await presenter?.prepare(url, kind: kind) ?? (preview: false, kind: kind)
        kind = ready.kind
        phase = ready.preview ? .preview(url) : .noPreview(url)
    }

    // MARK: Editing

    /// The editor goes back to the file as it was opened.
    func revert() { contentID += 1 }

    /// Save the text; false when it wasn't (it changed on the computer: `conflict`, or an error: `message`).
    func save(_ text: String, force: Bool) async -> Bool {
        saving = true
        defer { saving = false }
        do {
            if !force {
                let stat = try await ctx.session.fsStat(spaceId: ctx.spaceId, path: shownPath)
                if let now = stat["mtime"]?.number, let opened = file?.mtime, abs(now - opened) > 0.5 {
                    conflict = true
                    return false
                }
            }
            try await ctx.session.fsWrite(spaceId: ctx.spaceId, path: shownPath, content: text)
            let stat = try? await ctx.session.fsStat(spaceId: ctx.spaceId, path: shownPath)
            file?.mtime = stat?["mtime"]?.number ?? file?.mtime
            if let size = stat?["size"]?.number { file?.size = Int64(size) }
            content = text
            Haptics.success()
            return true
        } catch {
            message = error.localizedDescription
            return false
        }
    }

    /// The text as shown (edits included) in a temporary file with the file's name, for Save to Files / Share.
    func textFile(_ text: String) -> URL? {
        let dir = FileManager.default.temporaryDirectory.appending(path: "FileExports/\(UUID().uuidString)", directoryHint: .isDirectory)
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let url = dir.appending(path: name.isEmpty ? "file.txt" : name)
            try Data(text.utf8).write(to: url)
            return url
        } catch {
            message = error.localizedDescription
            return nil
        }
    }
}
