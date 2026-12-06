import SwiftUI
import MelonKit

/// One file of a Space: code and text in a highlighted, scrollable, editable view; images, SVG, video, audio, PDF and
/// QuickLook documents previewed from a local copy; anything else offered for download. Saving text checks the file's
/// mtime first so a change made on the computer since it was opened isn't silently overwritten.
struct FileEditorView: View {
    let ctx: ToolContext
    let path: String

    enum Phase: Equatable {
        case loading
        case text
        /// A big file: ask before downloading it.
        case confirm
        case downloading(Int64)
        case preview(URL)
        /// Downloaded, but nothing on the phone can show it.
        case noPreview(URL)
        case failed(String)
    }

    /// Text and code open in the editor up to this size; bigger text is previewed read-only.
    static let maxTextBytes: Int64 = 3_000_000
    /// Downloads above this size wait for a tap.
    static let askAboveBytes: Int64 = 25 * 1024 * 1024

    @State private var phase: Phase = .loading
    @State private var kind: FilePreviewKind = .binary
    @State private var file: RemoteFile?
    @State private var content = ""
    @State private var contentID = 0
    @State private var controller = CodeEditorController()
    @State private var image: UIImage?
    @State private var editing = false
    @State private var saving = false
    @State private var conflict = false
    @State private var message: String?
    @State private var exportURL: IdentifiedURL?
    @State private var shareURL: IdentifiedURL?
    @State private var downloadTask: Task<Void, Never>?
    /// A Markdown file shows its source instead of the rendered document (the preview is the default; editing shows
    /// the source either way).
    @State private var markdownSource = false
    @AppStorage("files.wrapLines") private var wraps = true
    @AppStorage("files.lineNumbers") private var lineNumbers = true

    private static let cache = FileCache(directory: FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        .appending(path: "FilePreviews", directoryHint: .isDirectory))

    private var name: String { (path as NSString).lastPathComponent }
    private var language: SyntaxLanguage { if case .text(let l) = kind { l } else { .plain } }
    private var isMarkdown: Bool { language == .markdown }
    private var showsMarkdownPreview: Bool { isMarkdown && !markdownSource && !editing }

    var body: some View {
        Group {
            switch phase {
            case .loading:
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            case .failed(let why):
                StateView(symbol: "doc.questionmark", title: "Can't Open File", message: why, actionTitle: "Try Again") { Task { await load() } }
            case .text where showsMarkdownPreview:
                MarkdownPreview(source: content, ctx: ctx, path: path)
            case .text:
                CodeEditorView(content: content, contentID: contentID, language: language, editable: editing, wraps: wraps,
                               lineNumbers: lineNumbers, controller: controller)
                    .ignoresSafeArea(.container, edges: .bottom)
            case .confirm:
                StateView(symbol: "arrow.down.circle", title: "Download \(name)?",
                          message: "It's \(bytes(file?.size ?? 0)). Melon downloads it from \(ctx.computer) to preview it on this phone.",
                          actionTitle: "Download") { startDownload() }
            case .downloading(let received):
                DownloadProgressView(name: name, received: received, total: file?.size ?? 0) { cancelDownload() }
            case .preview(let url):
                preview(url)
            case .noPreview(let url):
                StateView(symbol: FileTypes.symbol(forPath: path, isDirectory: false), title: "No Preview",
                          message: "The phone can't show this kind of file. Save it to Files or share it to open it in another app.",
                          actionTitle: "Save to Files") { exportURL = IdentifiedURL(url: url) }
            }
        }
        .navigationTitle(name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { toolbar }
        .confirmationDialog("This file changed on \(ctx.computer) since you opened it.", isPresented: $conflict, titleVisibility: .visible) {
            Button("Reload Their Version", role: .destructive) { Task { editing = false; await load() } }
            Button("Overwrite With Mine") { Task { await save(force: true) } }
            Button("Cancel", role: .cancel) {}
        }
        .alert("Files", isPresented: Binding(get: { message != nil }, set: { if !$0 { message = nil } })) {
            Button("OK", role: .cancel) {}
        } message: { Text(message ?? "") }
        .sheet(item: $exportURL) { item in
            DocumentExporter(url: item.url).ignoresSafeArea()
        }
        .sheet(item: $shareURL) { item in
            ActivityView(items: [item.url]).presentationDetents([.medium, .large])
        }
        .task { await load() }
        .onDisappear { downloadTask?.cancel() }
    }

    // MARK: Preview

    @ViewBuilder private func preview(_ url: URL) -> some View {
        switch kind {
        case .image:
            if let image { ZoomableImageView(image: image).ignoresSafeArea(.container, edges: .bottom) }
            else { QuickLookPreview(url: url) }
        case .svg: SVGView(url: url).ignoresSafeArea(.container, edges: .bottom)
        case .video, .audio: MediaPlayerView(url: url)
        case .pdf: PDFPreview(url: url).ignoresSafeArea(.container, edges: .bottom)
        default: QuickLookPreview(url: url)
        }
    }

    // MARK: Toolbar

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        if phase == .text {
            if isMarkdown && !editing {
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        markdownSource.toggle()
                    } label: {
                        Image(systemName: markdownSource ? "doc.richtext" : "doc.plaintext")
                    }
                    .accessibilityLabel(markdownSource ? "Show Preview" : "Show Source")
                }
            }
            ToolbarItem(placement: .primaryAction) {
                if saving { ProgressView() }
                else if editing {
                    Button("Save") { Task { await save(force: false) } }.disabled(!controller.isDirty)
                } else {
                    Button("Edit") {
                        let fromPreview = showsMarkdownPreview
                        editing = true
                        // From a Markdown preview the editor appears first: focus it once it's there.
                        if fromPreview {
                            Task { @MainActor in
                                try? await Task.sleep(for: .milliseconds(80))
                                controller.beginEditing()
                            }
                        } else {
                            controller.beginEditing()
                        }
                    }
                }
            }
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    if !showsMarkdownPreview {
                        Button("Find", systemImage: "magnifyingglass") { controller.find() }
                        Toggle(isOn: $wraps) { Label("Wrap Lines", systemImage: "text.word.spacing") }
                        Toggle(isOn: $lineNumbers) { Label("Line Numbers", systemImage: "list.number") }
                        Divider()
                    }
                    Button("Save to Files", systemImage: "folder") { exportURL = textFileURL().map { IdentifiedURL(url: $0) } }
                    Button("Share", systemImage: "square.and.arrow.up") { shareURL = textFileURL().map { IdentifiedURL(url: $0) } }
                    if editing, controller.isDirty {
                        Divider()
                        Button("Revert Changes", systemImage: "arrow.uturn.backward", role: .destructive) {
                            editing = false
                            contentID += 1
                        }
                    }
                } label: {
                    Image(systemName: "ellipsis")
                }
                .accessibilityLabel("More")
            }
        } else if case .preview(let url) = phase {
            ToolbarItem(placement: .primaryAction) { saveMenu(url) }
        } else if case .noPreview(let url) = phase {
            ToolbarItem(placement: .primaryAction) { saveMenu(url) }
        }
    }

    private func saveMenu(_ url: URL) -> some View {
        Menu {
            Button("Save to Files", systemImage: "folder") { exportURL = IdentifiedURL(url: url) }
            if kind.savesToPhotos {
                Button(kind == .video ? "Save Video" : "Save Image", systemImage: "photo.badge.plus") { Task { await saveToPhotos(url) } }
            }
            Button("Share", systemImage: "square.and.arrow.up") { shareURL = IdentifiedURL(url: url) }
            if kind == .svg || kind == .binary || kind == .document, (file?.size ?? 0) <= Self.maxTextBytes {
                Divider()
                Button("Show as Text", systemImage: "doc.plaintext") {
                    kind = .text(kind == .svg ? .xml : SyntaxLanguage.detect(path: path, firstLine: nil))
                    Task { await loadText() }
                }
            }
        } label: {
            Image(systemName: "square.and.arrow.down")
        }
        .accessibilityLabel("Save or Share")
    }

    // MARK: Loading

    private func load() async {
        phase = .loading
        editing = false
        do {
            let stat = try await ctx.session.fsStat(spaceId: ctx.spaceId, path: path)
            if stat["exists"]?.bool == false { phase = .failed("The file no longer exists."); return }
            if stat["kind"]?.string == "dir" { phase = .failed("This is a folder."); return }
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
            if f.size > Self.askAboveBytes { phase = .confirm } else { startDownload() }
        } catch {
            phase = .failed(error.localizedDescription)
        }
    }

    private func loadText() async {
        phase = .loading
        do {
            let text = try await ctx.session.fsRead(spaceId: ctx.spaceId, path: path)
            content = text
            contentID += 1
            phase = .text
        } catch {
            phase = .failed(error.localizedDescription)
        }
    }

    private func cacheKey(_ f: RemoteFile) -> String { FileCache.key(environmentId: ctx.session.environmentId, file: f) }

    private func startDownload() {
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
                let progress = ProgressRelay()
                let watcher = Task { @MainActor in
                    while !Task.isCancelled {
                        if case .downloading = phase { phase = .downloading(progress.value) }
                        try? await Task.sleep(for: .milliseconds(150))
                    }
                }
                defer { watcher.cancel() }
                try await FileDownloader(session: session).download(f, to: dest) { progress.set($0) }
                Task.detached(priority: .background) { cache.prune(keep: key) }
                await show(dest)
            } catch is CancellationError {
            } catch {
                if Task.isCancelled { return }
                phase = .failed(error.localizedDescription)
            }
        }
    }

    private func cancelDownload() {
        downloadTask?.cancel()
        downloadTask = nil
        phase = .confirm
    }

    private func show(_ url: URL) async {
        switch kind {
        case .image:
            image = await Task.detached(priority: .userInitiated) { ZoomableImageView.load(url) }.value
            phase = .preview(url)
        case .video, .audio:
            if await MediaPlayerView.isPlayable(url) {
                phase = .preview(url)
            } else {
                kind = .document // WebM, MKV…: QuickLook may still manage
                phase = QuickLookPreview.canPreview(url) ? .preview(url) : .noPreview(url)
            }
        case .svg, .pdf:
            phase = .preview(url)
        case .text:
            phase = QuickLookPreview.canPreview(url) ? .preview(url) : .noPreview(url)
        default:
            phase = QuickLookPreview.canPreview(url) ? .preview(url) : .noPreview(url)
        }
    }

    // MARK: Saving

    private func save(force: Bool) async {
        saving = true
        defer { saving = false }
        let text = controller.text
        do {
            if !force {
                let stat = try await ctx.session.fsStat(spaceId: ctx.spaceId, path: path)
                if let now = stat["mtime"]?.number, let opened = file?.mtime, abs(now - opened) > 0.5 {
                    conflict = true
                    return
                }
            }
            try await ctx.session.fsWrite(spaceId: ctx.spaceId, path: path, content: text)
            let stat = try? await ctx.session.fsStat(spaceId: ctx.spaceId, path: path)
            file?.mtime = stat?["mtime"]?.number ?? file?.mtime
            if let size = stat?["size"]?.number { file?.size = Int64(size) }
            content = text
            controller.markSaved()
            editing = false
            controller.endEditing()
            Haptics.success()
        } catch {
            message = error.localizedDescription
        }
    }

    /// The text as shown (edits included) in a temporary file with the file's name, for Save to Files / Share.
    private func textFileURL() -> URL? {
        let dir = FileManager.default.temporaryDirectory.appending(path: "FileExports/\(UUID().uuidString)", directoryHint: .isDirectory)
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let url = dir.appending(path: name.isEmpty ? "file.txt" : name)
            try Data(controller.text.utf8).write(to: url)
            return url
        } catch {
            message = error.localizedDescription
            return nil
        }
    }

    private func saveToPhotos(_ url: URL) async {
        do {
            try await PhotoSaver.save(url, isVideo: kind == .video)
            Haptics.success()
        } catch {
            message = error.localizedDescription
        }
    }

    private func bytes(_ n: Int64) -> String { ByteCountFormatter.string(fromByteCount: n, countStyle: .file) }
}

/// Download progress written from the transfer's threads, read by the UI.
private nonisolated final class ProgressRelay: @unchecked Sendable {
    private let lock = NSLock()
    private var v: Int64 = 0
    func set(_ n: Int64) { lock.withLock { v = n } }
    var value: Int64 { lock.withLock { v } }
}
